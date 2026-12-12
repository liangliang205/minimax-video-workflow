// Build the Mini App package directory and ZIP without touching other plugins.
import { cp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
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

/** Write a small solid PNG so the manifest icon always exists in the package. */
export function pngIcon(size = 128) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const border = x < 6 || y < 6 || x >= size - 6 || y >= size - 6;
      const play = Math.abs(x - size / 2) * 1.6 < (size / 2 - y - 20) && x > size / 2 - 10;
      const [r, g, b] = border ? [76, 141, 255] : play ? [255, 255, 255] : [23, 26, 33];
      const at = row + 1 + x * 4;
      raw[at] = r; raw[at + 1] = g; raw[at + 2] = b; raw[at + 3] = 255;
    }
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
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

const include = ['.minimax-plugin', 'package.json', 'servers.mcp.json', 'skills', 'miniapp', 'README.md', 'INSTALL.md'];

await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });
for (const entry of include) {
  if (!existsSync(join(source, entry))) throw new Error('missing package entry: ' + entry);
  await cp(join(source, entry), join(target, entry), { recursive: true });
}
await writeFile(join(target, 'icon.png'), pngIcon());

const manifest = JSON.parse(await readFile(join(target, '.minimax-plugin/plugin.json'), 'utf8'));
const zip = join(outRoot, `${manifest.name}-${manifest.version}.zip`);
await rm(zip, { force: true });
const names = await walk(target);
const entries = [];
for (const name of names) entries.push({ name, data: await readFile(join(target, name)) });
await writeFile(zip, zipBuffer(entries));
console.log(JSON.stringify({ directory: target, zip, entries: names.length }, null, 2));
