import { renderMarkdown } from './markdown.mjs';
import { reviewSectionForStage, splitDirectorScript } from './director-review.mjs';

const $ = id => document.getElementById(id);
const notice = text => { $('notice').textContent = text ?? ''; };

const WORKSPACE_HEADER = 'x-mvw-workspace';
let workspaceKey = null;
let workspaceLabel = '';
/** Header values must be ISO-8859-1; workspace directories may hold other characters, so the page percent-encodes the key. */
const workspaceHeader = () => 'v1:' + encodeURIComponent(String(workspaceKey));

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { ...(options.headers ?? {}), [WORKSPACE_HEADER]: workspaceHeader() } });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  if (!response.ok || (body && body.ok === false)) {
    const error = body?.error ?? {};
    throw new Error((error.code ? error.code + ': ' : '') + (error.message ?? '请求失败'));
  }
  return body;
}
const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Identify the workspace of the chat this page is open in. Without it nothing is remembered. */
async function resolveWorkspace() {
  try {
    const host = window.miniapp;
    if (!host?.session?.get) throw new Error('unsupported');
    const chat = await host.session.get();
    const dir = typeof chat?.workspaceDir === 'string' ? chat.workspaceDir.trim() : '';
    if (dir) { workspaceKey = dir; workspaceLabel = dir; return; }
    if (chat) { workspaceKey = 'default'; workspaceLabel = '默认工作区（当前对话没有指定项目目录）'; return; }
    throw new Error('no chat');
  } catch {
    workspaceKey = 'ephemeral:' + Date.now().toString(36) + Math.random().toString(36).slice(2);
    workspaceLabel = '未识别工作区：本次打开不保存项目绑定';
  }
}

let lastStatus = null;
let projectDir = '';
let selectedView = 'overview';
let nextAction = null;
let directorScript = null;
let reviewSection = 'auto';
let selectedShot = null;
let scriptLoad = 0;
const reviewLabels = {
  summary: '项目概览', visual: '视觉与定妆', shots: '逐镜审阅',
  post: '后期音画', notes: '修改意见', full: '完整稿',
};
const stageLabels = {
  script_checkpoint: '审阅剧本', references_checkpoint: '确认定妆',
  human_checkpoint: '审核镜头', release_checkpoint: '发布交付', released: '已交付',
};
const statusLabels = { pending: '待开始', in_progress: '进行中', done: '已完成', blocked: '待处理' };
const nextLabels = {
  BLOCKED_BY_HUMAN_CHECKPOINT: '请在 MiniMax Code 对话里处理当前审批。',
  WORKER_REQUIRED: '可以运行当前后台步骤。',
  TICKET_READY: '请在 MiniMax Code 对话里处理当前工单。',
  HUMAN_DOC_EDIT_DETECTED: '导演稿有更改，请在对话中同步剧本。',
  UNKNOWN_JOB_LOCKED: '有结果未确认的生成任务，请先在对话中核实。',
  EXTERNAL_SCRIPT_REQUIRED: '请在「导入剧本」中填写 YAML 或 JSON。',
  RELEASED: '成片已交付，可在「素材」中查看。',
};

async function loadSettings() {
  const settings = await api('/api/settings');
  $('workspaceState').textContent = settings.workspace?.persistent ? '工作区：' + workspaceLabel : workspaceLabel;
  $('engineDir').value = settings.engineDir ?? '';
  $('projectDir').value = settings.projectDir ?? '';
  $('engineState').textContent = settings.engineReady ? '引擎就绪' : '引擎未就绪';
  $('engineState').className = 'pill ' + (settings.engineReady ? 'done' : 'blocked');
  if (projectDir !== (settings.projectDir ?? '')) {
    directorScript = null;
    reviewSection = 'auto';
    selectedShot = null;
    scriptLoad++;
  }
  projectDir = settings.projectDir ?? '';
  $('projectState').textContent = projectDir.split(/[\\/]/).filter(Boolean).at(-1) ?? '尚未选择项目';
  $('projectState').title = projectDir;
  if (!projectDir || !settings.engineReady) $('projectSettings').open = true;
  if (settings.engineError) notice('引擎错误：' + settings.engineError.message);
  else if (settings.generationModeOverridden) {
    notice('providers.yaml 设置了 generationMode: platform；工作台固定使用宿主模式，直连平台请改用 mvw CLI 或独立 MCP。');
  }
  return settings;
}

function renderExplicitRequests(status) {
  const requests = status.explicitRequests ?? {};
  const select = $('interpolateShots');
  const previous = new Set([...select.selectedOptions].map(option => option.value));
  const shots = (status.stepsSnapshot ?? []).filter(step => step.shotId);
  select.replaceChildren(...shots.map(step => new Option(step.title.replace(/^镜头\s*/, ''), step.shotId)));
  for (const option of select.options) option.selected = previous.has(option.value);
  const requested = requests.interpolateShots ?? [];
  const parts = [];
  if (requested.length) parts.push('镜头：' + requested.join('、'));
  if (requests.interpolateMaster) parts.push('成片母版');
  $('interpolateState').textContent = parts.length
    ? `已申请（${requests.interpolateMultiplier ?? 2}×）：${parts.join('；')}`
    : '尚未申请插帧。';
}

function renderStatus(status) {
  lastStatus = status;
  renderExplicitRequests(status);
  $('budget').textContent = `预估花费 ${status.estimatedCost} / ${status.budgetCap} · 剧本修订 ${status.revision} · ${status.assetCount} 件素材`;
  const steps = $('steps');
  const items = status.stepsSnapshot ?? [];
  const done = items.filter(step => step.status === 'done').length;
  const active = items.find(step => ['in_progress', 'blocked'].includes(step.status));
  $('currentStage').textContent = stageLabels[status.stage] ?? active?.title ?? '制作进行中';
  $('progressCount').textContent = items.length ? `${done} / ${items.length} 已完成` : '';
  const bar = $('progressBar');
  bar.hidden = !items.length;
  bar.max = Math.max(items.length, 1);
  bar.value = done;
  $('allSteps').hidden = !items.length;
  steps.replaceChildren();
  for (const step of items) {
    const item = document.createElement('li');
    const badge = document.createElement('span');
    badge.className = 'pill ' + step.status;
    badge.textContent = statusLabels[step.status] ?? step.status;
    item.append(step.title, badge);
    steps.append(item);
  }
}

function renderNext(next) {
  nextAction = next;
  const localWorker = next?.ticket?.context?.localWorker;
  $('nextBox').textContent = next?.ticket?.role === 'host_media'
    ? '在 MiniMax Code 对话中处理媒体工单，或提交已有素材。'
    : nextLabels[next?.code] ?? '选择项目后查看当前任务。';
  $('runWorkers').textContent = localWorker === 'bgm' ? '使用本机配乐备选' : '运行后台步骤';
  $('runWorkers').hidden = next?.code !== 'WORKER_REQUIRED' && !localWorker;
  $('reviewNow').hidden = !['BLOCKED_BY_HUMAN_CHECKPOINT', 'HUMAN_DOC_EDIT_DETECTED'].includes(next?.code);
  $('toChat').hidden = !next || ['WORKER_REQUIRED', 'RELEASED', 'EXTERNAL_SCRIPT_REQUIRED'].includes(next.code);
  $('toChat').textContent = next?.code === 'BLOCKED_BY_HUMAN_CHECKPOINT' ? '在对话中申请审批' : '发到 MiniMax Code 对话';
  $('nextDetail').hidden = !next?.ticket;
  $('nextRaw').textContent = next?.ticket ? JSON.stringify(next.ticket, null, 2) : '';
}

async function loadView() {
  if (!projectDir) {
    showScriptMessage('选择项目后查看导演稿。');
    $('media').textContent = '选择项目后查看素材。';
  } else if (selectedView === 'script') await loadScript();
  else if (selectedView === 'assets') await loadMedia();
}

async function refresh() {
  try {
    const settings = await loadSettings();
    if (!projectDir || !settings.engineReady) {
      lastStatus = null;
      $('budget').textContent = '尚无项目数据';
      $('steps').replaceChildren();
      $('progressBar').hidden = true;
      $('progressCount').textContent = '';
      $('allSteps').hidden = true;
      $('currentStage').textContent = '等待项目';
      renderNext(null);
      await loadView();
      return;
    }
    const status = await post('/api/operation', { command: 'status' });
    const next = await post('/api/operation', { command: 'next' });
    renderStatus(status.result);
    renderNext(next.result);
    await loadView();
  } catch (error) { notice(error.message); }
}

async function loadMedia() {
  const { assets } = await api('/api/assets');
  const box = $('media');
  box.textContent = '';
  for (const asset of assets) {
    const figure = document.createElement('figure');
    const src = '/api/media?assetId=' + encodeURIComponent(asset.id) + '&workspace=' + encodeURIComponent(workspaceKey);
    const kind = String(asset.kind ?? '');
    let node;
    if (/video/.test(kind) || /\.(mp4|mov|webm)$/i.test(asset.localPath)) { node = document.createElement('video'); node.controls = true; node.preload = 'metadata'; }
    else if (/audio|music|voice|tts|bgm/.test(kind) || /\.(mp3|wav|m4a|aac|flac)$/i.test(asset.localPath)) { node = document.createElement('audio'); node.controls = true; node.preload = 'metadata'; }
    else if (/\.(png|jpe?g|webp|gif|avif)$/i.test(asset.localPath)) { node = document.createElement('img'); node.loading = 'lazy'; node.alt = asset.id; }
    if (node) { node.src = src; figure.append(node); }
    const caption = document.createElement('figcaption');
    caption.textContent = asset.id + ' · ' + kind + ' · ' + asset.localPath;
    figure.append(caption);
    box.append(figure);
  }
  if (!assets.length) box.innerHTML = '<p class="muted">项目还没有登记素材。</p>';
}

function showScriptMessage(message) {
  $('reviewToolbar').hidden = true;
  $('shotNavigation').hidden = true;
  $('scriptDetails').hidden = true;
  $('scriptDoc').textContent = message;
}

function appendShotIndex(shots) {
  if (!shots.length) return;
  const heading = document.createElement('h3');
  heading.textContent = '镜头顺序';
  const list = document.createElement('ol');
  list.className = 'shot-index';
  for (const shot of shots) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.textContent = shot.label;
    button.dataset.reviewShot = shot.id;
    item.append(button);
    list.append(item);
  }
  $('scriptDoc').append(heading, list);
}

function renderReview() {
  const { chapters, shots, full } = directorScript;
  const sections = {
    summary: chapters.summary, visual: [chapters.visual, chapters.anchors].filter(Boolean).join('\n\n'),
    shots: chapters.shots, post: chapters.post, notes: chapters.notes, full,
  };
  const suggested = reviewSectionForStage(lastStatus?.stage, nextAction?.code, directorScript);
  const recommended = sections[suggested] ? suggested : Object.keys(sections).find(key => sections[key]) ?? 'full';
  if (reviewSection !== 'auto' && !sections[reviewSection]) reviewSection = 'auto';
  const section = reviewSection === 'auto' ? recommended : reviewSection;
  const chooser = $('reviewSection');
  chooser.replaceChildren(new Option('当前阶段 · ' + reviewLabels[recommended], 'auto'),
    ...Object.keys(sections).filter(key => sections[key]).map(key => new Option(reviewLabels[key], key)));
  chooser.value = reviewSection;
  $('reviewToolbar').hidden = recommended === 'full' && !Object.keys(chapters).length;
  $('shotNavigation').hidden = true;
  $('scriptDetails').hidden = true;
  $('scriptDetails').open = false;
  if (section === 'shots' && shots.length) {
    const match = shots.findIndex(shot => shot.id === (selectedShot ?? lastStatus?.active_shot_id));
    const index = Math.max(0, match);
    const shot = shots[index];
    const select = $('reviewShot');
    select.replaceChildren(...shots.map(shot => new Option(shot.label, shot.id)));
    select.value = shot.id;
    $('previousShot').disabled = index === 0;
    $('nextShot').disabled = index === shots.length - 1;
    $('shotNavigation').hidden = false;
    $('scriptDoc').innerHTML = renderMarkdown(shot.review);
    $('scriptDetails').hidden = !shot.details;
    $('scriptDetailDoc').innerHTML = renderMarkdown(shot.details);
    return;
  }
  $('scriptDoc').innerHTML = renderMarkdown(sections[section]);
  if (section === 'summary') appendShotIndex(shots);
}

async function loadScript() {
  const request = ++scriptLoad;
  try {
    const response = await fetch('/api/script', { headers: { [WORKSPACE_HEADER]: workspaceHeader() } });
    const text = response.ok ? await response.text() : '';
    if (request !== scriptLoad) return;
    if (!text.trim()) {
      directorScript = null;
      showScriptMessage(response.ok || response.status === 404 ? '当前项目暂无导演稿。' : '导演稿读取失败，请刷新后重试。');
      return;
    }
    directorScript = splitDirectorScript(text);
    renderReview();
  } catch {
    if (request === scriptLoad) showScriptMessage('导演稿读取失败，请刷新后重试。');
  }
}

$('reviewSection').addEventListener('change', event => {
  reviewSection = event.target.value;
  if (reviewSection === 'auto') selectedShot = null;
  renderReview();
});
$('reviewShot').addEventListener('change', event => {
  selectedShot = event.target.value;
  renderReview();
});

const tabs = [...document.querySelectorAll('[role=tab]')];
async function selectTab(target) {
  selectedView = target.getAttribute('aria-controls');
  for (const tab of tabs) {
    const selected = tab === target;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !selected;
  }
  await loadView();
}

document.querySelector('[role=tablist]').addEventListener('keydown', event => {
  const index = tabs.indexOf(event.target);
  if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const focus = { Home: 0, End: tabs.length - 1, ArrowLeft: (index + tabs.length - 1) % tabs.length,
    ArrowRight: (index + 1) % tabs.length }[event.key];
  tabs[focus].focus();
  void selectTab(tabs[focus]).catch(error => notice(error.message));
});

async function run(command, args) {
  try {
    const { result } = await post('/api/operation', { command, args });
    notice('已完成：' + command);
    if (result?.stage) renderStatus(result);
    return result;
  } catch (error) { notice(error.message); return null; }
}

document.addEventListener('click', async event => {
  const target = event.target.closest('button');
  if (!target) return;
  try {
    if (tabs.includes(target)) await selectTab(target);
    else if (target.id === 'reviewNow') {
      reviewSection = 'auto';
      selectedShot = null;
      await selectTab($('scriptTab'));
      $('scriptTab').focus();
    } else if (target.dataset.reviewShot) {
      reviewSection = 'shots';
      selectedShot = target.dataset.reviewShot;
      renderReview();
      $('reviewShot').focus();
    } else if (['previousShot', 'nextShot'].includes(target.id)) {
      const select = $('reviewShot');
      const index = select.selectedIndex + (target.id === 'previousShot' ? -1 : 1);
      selectedShot = select.options[index].value;
      renderReview();
    }
    else if (target.id === 'saveEngine') { await post('/api/settings', { engineDir: $('engineDir').value }); notice('引擎目录已更新'); await refresh(); }
    else if (target.id === 'switchProject') { await post('/api/settings', { projectDir: $('projectDir').value }); notice('已切换项目'); await refresh(); }
    else if (target.id === 'requestInterpolate') {
      if (!projectDir) return notice('请先选择项目');
      const shotIds = [...$('interpolateShots').selectedOptions].map(option => option.value);
      const master = $('interpolateMaster').checked;
      if (!shotIds.length && !master) return notice('请选择镜头或勾选成片母版');
      await post('/api/explicit-request', {
        decision: { type: 'request_interpolate', shotIds, master, multiplier: Number($('interpolateMultiplier').value) },
        expectedSerial: lastStatus?.serial,
      });
      notice('已登记插帧申请');
      await refresh();
    }
    else if (target.id === 'refresh') await refresh();
    else if (target.id === 'createProject') {
      await run('project-init', {
        projectDir: $('newDir').value.trim(),
        project: {
          project_id: $('newId').value.trim(), title: $('newTitle').value.trim() || undefined,
          brief: $('newBrief').value.trim() || undefined, resolution: $('newResolution').value,
          aspectRatio: $('newRatio').value, budgetCap: Number($('newBudget').value), initMode: 'm4_default',
        },
        sourceBrief: $('newBrief').value.trim() || undefined,
      });
      await refresh();
    } else if (target.id === 'importScript') {
      const text = $('scriptText').value.trim();
      if (!text) return notice('请先粘贴剧本');
      let script;
      try { script = JSON.parse(text); }
      catch { script = text; }
      await run('import-script', { script });
      await refresh();
    } else if (target.id === 'runWorkers') {
      target.disabled = true;
      try {
        await post('/api/run-workers', nextAction?.ticket?.context?.localWorker === 'bgm' ? { operation: 'bgm' } : {});
        notice('后台步骤已启动');
        await pollJob();
      } catch (error) {
        target.disabled = false;
        throw error;
      }
    } else if (target.id === 'toChat') {
      const api = window.miniapp;
      if (!api?.host?.composer?.append) return notice('当前宿主不支持把内容加入聊天输入框');
      const instruction = nextAction?.code === 'BLOCKED_BY_HUMAN_CHECKPOINT'
        ? '请读取视频制作工作台的当前检查点，在 MiniMax Code 对话里用原生问卷向我申请审批。'
        : '请读取视频制作工作台的当前工单并继续。';
      await api.host.composer.append(instruction + '\n项目：' + projectDir + '\n阶段：' + (lastStatus?.stage ?? ''));
      notice('已加入聊天输入框，发送仍由你确认');
    }
  } catch (error) { notice(error.message); }
});

async function pollJob() {
  const job = await api('/api/job');
  if (!job) return;
  $('runWorkers').disabled = job.status === 'running';
  $('job').textContent = job.status === 'running' ? '后台步骤运行中…' : job.error ? '失败：' + job.error.message : '后台步骤已完成';
  if (job.status === 'running') {
    setTimeout(() => { void pollJob().catch(error => notice(error.message)); }, 2000);
    return;
  }
  await refresh();
}

async function start() {
  await resolveWorkspace();
  await refresh();
}
void start().catch(error => notice(error.message));
const preferences = window.miniapp?.host?.ui?.subscribe?.(({ theme }) => {
  document.documentElement.dataset.theme = theme;
});
addEventListener('pagehide', () => preferences?.dispose(), { once: true });
