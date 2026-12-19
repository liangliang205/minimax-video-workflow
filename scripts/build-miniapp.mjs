// Build the Mini App package directory and ZIP without touching other plugins.
import { cp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));
const source = join(repo, 'miniapps', 'minimax-video-workbench');
const outRoot = join(repo, 'miniapps', 'dist');
const target = join(outRoot, 'minimax-video-workbench');

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (~crc) >>> 0;
}

async function walk(dir, prefix = '') {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) files.push(...await walk(join(dir, entry.name), relative));
    else files.push(relative);
  }
  return files.sort();
}

/** Minimal ZIP writer: forward-slash entry names, deflate, no external tooling. */
export function zipBuffer(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const compressed = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, compressed);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8); header.writeUInt16LE(8, 10); header.writeUInt16LE(0, 12); header.writeUInt16LE(0x21, 14);
    header.writeUInt32LE(crc, 16); header.writeUInt32LE(compressed.length, 20); header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(nameBytes.length, 28); header.writeUInt16LE(0, 30); header.writeUInt16LE(0, 32);
    header.writeUInt16LE(0, 34); header.writeUInt16LE(0, 36); header.writeUInt32LE(0, 38); header.writeUInt32LE(offset, 42);
    central.push(header, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralBuffer = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuffer, end]);
}

const include = ['.minimax-plugin', 'package.json', 'icon.png', 'actria-icon.png', 'servers.mcp.json', 'skills', 'miniapp', 'README.md', 'INSTALL.md'];

await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });
for (const entry of include) {
  if (!existsSync(join(source, entry))) throw new Error('missing package entry: ' + entry);
  await cp(join(source, entry), join(target, entry), { recursive: true });
}

const manifest = JSON.parse(await readFile(join(target, '.minimax-plugin/plugin.json'), 'utf8'));
const zip = join(outRoot, `${manifest.name}-${manifest.version}.zip`);
await rm(zip, { force: true });
const names = await walk(target);
const entries = [];
for (const name of names) entries.push({ name, data: await readFile(join(target, name)) });
await writeFile(zip, zipBuffer(entries));
console.log(JSON.stringify({ directory: target, zip, entries: names.length }, null, 2));

if (process.argv.includes('--bundle')) {
  const { execFileSync } = await import('node:child_process');
  const version = manifest.version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid Actria version');
  // Keep existing GitHub Release download URLs stable after the rebrand.
  const root = `MiniReel-${version}`;
  const files = execFileSync('git', ['ls-files', '-z', '--',
    'README.md', 'package.json', 'pnpm-lock.yaml', 'tsconfig.json',
    'config/providers.example.yaml', 'config/comfyui-music3.api.json',
    'src/**/*.ts', 'src/*.ts', 'scripts/*.mjs', 'scripts/adapters/*.py',
    'agent-kit/*.md', 'docs/*.md', 'templates/*.md',
  ], { cwd: repo, encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const file of files.filter(name => name.startsWith('src/'))) {
    const stem = 'dist/' + file.slice(4, -3);
    files.push(stem + '.js', stem + '.d.ts');
  }
  const guide = (await readFile(join(repo, 'miniapps', 'install-guide.md'), 'utf8')).replaceAll('{{version}}', version);
  const bundle = [
    { name: `${root}/README-安装指南.md`, data: Buffer.from(guide) },
    ...entries.map(({ name, data }) => ({ name: `${root}/miniapp/${manifest.name}/${name}`, data })),
  ];
  for (const file of files.sort()) {
    bundle.push({ name: `${root}/engine/${file}`, data: await readFile(join(repo, file)) });
  }
  const output = join(outRoot, `${root}-install-bundle.zip`);
  await writeFile(output, zipBuffer(bundle));
  console.log(output);
}
