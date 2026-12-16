import { dirname, join, resolve, isAbsolute } from 'node:path';
import { mkdir } from 'node:fs/promises';

const hyperVersion = '0.10.46';
const ffVersion = '8.0.1';
export const hyperRoot = dataDir => resolve(dataDir, 'tools', 'hyperframes-' + hyperVersion);
export const hyperEntry = dataDir => join(hyperRoot(dataDir), 'node_modules', 'hyperframes', 'bin', 'hyperframes.mjs');
const revision = '09ced71023636e9bc8cdf9cdecfb2625d1e691e8';
export const seedFiles = [
  ['seedvr2_ema_3b_fp16.safetensors', 6783018808, '2fd0e03a3dad24e07086750360727ca437de4ecd456f769856e960ae93e2b304'],
  ['ema_vae_fp16.safetensors', 501324814, '20678548f420d98d26f11442d3528f8b8c94e57ee046ef93dbb7633da8612ca1'],
];
const guides = {
  vsr_executable: ['https://github.com/YaoFANGUK/video-subtitle-remover/releases', '选择匹配显卡的 VSR 版本，核对命令行参数后设置 MVW_VSR_EXECUTABLE 和 MVW_VSR_WEIGHTS。'],
  interpolate_nodes: ['https://github.com/Fannovel16/ComfyUI-Frame-Interpolation', '通过 ComfyUI Manager 安装缺少的 Frame Interpolation 和 VideoHelperSuite，按节点说明配置 rife49.pth，重启后复检。'],
  upscale_nodes: ['https://github.com/numz/ComfyUI-SeedVR2_VideoUpscaler', '确认超分节点版本和模型目录。使用 SeedVR2 3B FP16 时可指定 MVW_SEEDVR2_DIR，重新检测后分别批准 DiT 和 VAE。'],
  local_nodes: ['https://github.com/Comfy-Org/ComfyUI', '按 config/comfyui-music3.api.json 核对 Music3 节点和模型文件名，在已有实例中补齐后复检。'],
};

export async function productionItems(feature, check, { env, deps, dataDir, platform }) {
  const id = check.id;
  if (check.status === 'missing' && feature.id === 'media' && ['ffmpeg','ffprobe'].includes(id)) {
    const source = { publisher: 'Gyan / WinGet', url: 'https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg/' + ffVersion };
    if (platform === 'win32' && await deps.which('winget', env)) {
      return [{ kind: 'package', id: 'package.ffmpeg', title: 'FFmpeg 和 ffprobe', version: ffVersion, source,
        description: 'WinGet 用户级安装 Gyan.FFmpeg，不升级已有版本。可能需要重启宿主刷新 PATH。',
        writes: { paths: ['%LOCALAPPDATA%/Microsoft/WinGet/Packages', '用户 PATH'] },
        permissions: { modifiesPath: true, affectsOtherProjects: true, license: 'GPL，批准即同意该包及 WinGet 源协议' } }];
    }
    return [{ kind: 'manual', source: { url: 'https://ffmpeg.org/download.html' }, manualSteps: ['安装包含 ffprobe 的 FFmpeg 发行包，配置 tools.ffmpeg 和 tools.ffprobe 后复检。'] }];
  }
  if (id === 'hyperframes_cli' && check.status === 'missing') {
    const source = { publisher: 'HeyGen / npm', url: 'https://www.npmjs.com/package/hyperframes/v/' + hyperVersion };
    const npm = await findNpm(deps, env);
    if (!npm) return [{ kind: 'manual', source, manualSteps: ['安装 Node.js 和 npm 后复检，或将 MVW_HYPERFRAMES_BIN 指向 bin/hyperframes.mjs。'] }];
    return [{ kind: 'package', id: 'package.hyperframes', title: 'HyperFrames CLI', version: hyperVersion, source,
      target: hyperRoot(dataDir), writes: { paths: [hyperRoot(dataDir), 'npm 用户缓存'], pullsDependencies: true },
      description: '使用 npm 安装到独立目录，不执行安装脚本。复检后按提示绑定 CLI 入口，浏览器需单独检查。' }];
  }
  if (id === 'seedvr2_weights' && env.MVW_SEEDVR2_DIR && isAbsolute(env.MVW_SEEDVR2_DIR)) {
    return seedFiles.filter(([name]) => check.meta?.missing?.includes(name)).map(([name, bytes, sha256]) => ({
      kind: 'download', id: 'seedvr2.' + name, title: name, version: revision.slice(0, 8),
      target: join(env.MVW_SEEDVR2_DIR, name), size: { downloadBytes: bytes, installBytes: bytes },
      permissions: { affectsOtherProjects: true },
      source: { publisher: 'numz / Hugging Face', url: 'https://huggingface.co/numz/SeedVR2_comfyUI/resolve/' + revision + '/' + name, sha256 },
    }));
  }
  if (guides[id] && !check.label.includes('AnimeVideo')) {
    const [url, step] = guides[id];
    return [{ kind: 'manual', source: { url }, manualSteps: [step, url] }];
  }
  return [];
}

async function findNpm(deps, env) {
  const npm = await deps.which('npm', env);
  if (!npm) return null;
  if (process.platform !== 'win32') return [npm];
  const cli = join(dirname(npm), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return (await deps.statPath(cli)).isFile ? [process.execPath, cli] : null;
}

// Only fixed package recipes are executable. Plan files never supply commands or arguments.
export async function runPackage(item, { deps, env, dataDir }, verifyOnly = false) {
  const run = async (exe, args) => {
    const result = await deps.runVersion(exe, args, 15 * 60 * 1000);
    if (!result.ok) throw new Error(result.output || '包管理器执行失败');
  };
  if (item.id === 'package.ffmpeg' && item.version === ffVersion) {
    const winget = await deps.which('winget', env);
    if (!winget) throw new Error('未找到 WinGet');
    const selector = ['--id', 'Gyan.FFmpeg', '--exact', '--source', 'winget', '--version', ffVersion, '--disable-interactivity'];
    if (!verifyOnly) await run(winget, ['install', ...selector, '--scope', 'user', '--no-upgrade', '--accept-package-agreements', '--accept-source-agreements']);
    await run(winget, ['list', '--id', 'Gyan.FFmpeg', '--exact', '--disable-interactivity']);
    return;
  }
  if (item.id === 'package.hyperframes' && item.version === hyperVersion && item.target === hyperRoot(dataDir)) {
    if (!verifyOnly) {
      const npm = await findNpm(deps, env);
      if (!npm) throw new Error('未找到 npm');
      await mkdir(item.target, { recursive: true });
      await run(npm[0], [...npm.slice(1), 'install', '--prefix', item.target, '--ignore-scripts', '--no-audit', '--no-fund',
        '--registry=https://registry.npmjs.org', 'hyperframes@' + hyperVersion]);
    }
    await run(process.execPath, [hyperEntry(dataDir), '--version']);
    return;
  }
  throw new Error('不支持的安装包或安装位置，请重新生成计划');
}
