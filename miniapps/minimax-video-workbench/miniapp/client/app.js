import { renderMarkdown } from './markdown.mjs';
import { reviewSectionForStage, splitDirectorScript } from './director-review.mjs';
import { classifyAsset, organizeAssets } from './media-groups.mjs';
import { buildProgressTimeline, buildShotOrderTimeline, shotIndexRowText } from './progress-timeline.mjs';

const $ = id => document.getElementById(id);
const notice = text => { $('notice').textContent = text ?? ''; };

const WORKSPACE_HEADER = 'x-mvw-workspace';
let workspaceKey = null;
let workspaceLabel = '';
/** Header values must be ISO-8859-1; workspace directories may hold other characters, so the page percent-encodes the key. */
const workspaceHeader = () => 'v1:' + encodeURIComponent(String(workspaceKey));

async function api(path, options = {}) {
  if (options.method === 'POST') {
    const key = workspaceKey;
    const current = await currentWorkspace().catch(() => ({ key: pageKey }));
    if (key !== current.key || key !== workspaceKey) {
      recheckWorkspace();
      throw new Error('工作区已切换，请核对当前项目后重试');
    }
  }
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
const pageKey = 'ephemeral:' + Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
async function currentWorkspace() {
  const chat = await window.miniapp?.session?.get?.();
  const dir = typeof chat?.workspaceDir === 'string' ? chat.workspaceDir.trim() : '';
  if (dir && /^(?:[a-z]:[\\/]|\/|\\\\)/i.test(dir)) return { key: dir, label: dir };
  const id = chat?.sessionId ?? chat?.chatId ?? chat?.id;
  return { key: id ? 'ephemeral:session-' + encodeURIComponent(String(id)) : pageKey,
    label: '未识别工作区：仅本次会话有效' };
}

let checkingWorkspace = false;
async function syncWorkspace() {
  if (checkingWorkspace) return;
  checkingWorkspace = true;
  try {
    const next = await currentWorkspace().catch(() => ({ key: pageKey, label: '未识别工作区' }));
    if (workspaceKey === next.key) return;
    if (projectDir) saveReviewPref(projectDir);
    settingsCache = null;
    pickerForced = false;
    $('projectState').textContent = '切换中…';
    $('projectPath').textContent = '未绑定项目';
    $('projectPath').title = '';
    $('projectPicker').hidden = true;
    notice('');
    workspaceKey = next.key;
    workspaceLabel = next.label;
    const epoch = ++pageEpoch;
    projectDir = '';
    resetProjectView('');
    await refresh(epoch);
    if (epoch === pageEpoch) void loadEnvironment(epoch);
  } finally { checkingWorkspace = false; }
}

let lastStatus = null;
let projectDir = '';
let settingsCache = null;
let resolutionState = 'unknown';
let projectCandidates = [];
let selectedView = 'overview';
let nextAction = null;
let directorScript = null;
let mediaTimeline = null;
let reviewSection = 'auto';
let selectedShot = null;
let scriptLoad = 0;
/** Incremented on every switch; late responses from older epochs are discarded. */
let pageEpoch = 0;
let pickerForced = false;
let envReport = null;

let versionsData = null;
let versionsProject = '';
let versionsLoaded = false;
let historyMode = false;
let historyEntries = [];
let historyNextCursor = null;
let historyQuery = '';
let historySelected = null;
let historyDetail = null;
let historyDetailToken = 0;
let historyDiff = null;
let historyDiffToken = 0;
let historyCompare = false;
let historyDiffFrom = '';
let historyDiffTo = '';
let historyRaw = false;
let historyDiffMode = 'structured';
let historyChangesOnly = true;
let historySearchTimer = null;
let historyPageToken = 0;

const reviewPrefs = new Map();

const reviewLabels = {
  summary: '项目概览', visual: '视觉与定妆', shots: '逐镜审阅',
  post: '后期音画', notes: '修改意见', full: '完整稿',
};
const stageLabels = {
  script_checkpoint: '审阅剧本', references_checkpoint: '确认定妆', style_checkpoint: '确认风格',
  human_checkpoint: '审核镜头', code_qa_failed: '代码镜头待处理', release_checkpoint: '发布交付', released: '已交付',
};
const statusLabels = { pending: '待开始', in_progress: '进行中', done: '已完成', blocked: '待处理' };
const stageNames = {
  script_author: '剧本创作', script_checkpoint: '审阅剧本', script_sync: '剧本同步', script_sync_from_md: '导演稿同步',
  references_author: '定妆与音色', references_checkpoint: '确认定妆', images: '定妆图生成',
  video_prompt: '镜头提示词', code_video_author: '代码镜头编写', code_render: '代码镜头渲染',
  video_submit: '镜头生成', video_poll: '镜头生成中', media_qa: '镜头质检', shot_review: '镜头审阅',
  style_checkpoint: '确认风格', code_qa_failed: '代码镜头待处理',
  human_checkpoint: '审核镜头', tail: '尾帧提取', vsr: '硬字幕擦除', interpolate: '镜头插帧',
  tts: '旁白配音', bgm: '配乐', asr: '字幕对齐', master_composition: '总剪辑编排',
  master_render: '母版渲染', upscale_shot: 'AI 镜头超分', upscale: '母版超分', interpolate_master: '母版插帧',
  release_checkpoint: '发布交付', released: '已交付', video_regeneration: '镜头再生',
};
const nextLabels = {
  BLOCKED_BY_HUMAN_CHECKPOINT: '有几项需要你确认，去对话里告诉 Agent 你的决定。',
  WORKER_REQUIRED: '有一步后台任务可以跑了，去对话里让 Agent 继续。',
  TICKET_READY: '有一张工单等你处理，去对话里让 Agent 接着做。',
  HUMAN_DOC_EDIT_DETECTED: '导演稿改过了，去对话里让 Agent 同步进剧本。',
  UNKNOWN_JOB_LOCKED: '有生成结果还没确认，先去对话里让 Agent 核实。',
  EXTERNAL_SCRIPT_REQUIRED: '还没有剧本，去对话里让 Agent 导入剧本。',
  RELEASED: '成片已经交付，可以点下面的镜头格或在「素材」里看片。',
};
/** One-line hint under the headline: what the user can say next, and where the film currently stands. */
const nextHints = {
  BLOCKED_BY_HUMAN_CHECKPOINT: '在对话里回复你的决定即可，页面不需要操作。',
  WORKER_REQUIRED: '在对话里说「继续下一步」。',
  TICKET_READY: '在对话里说「继续处理当前工单」。',
  HUMAN_DOC_EDIT_DETECTED: '在对话里说「同步导演稿」。',
  UNKNOWN_JOB_LOCKED: '在对话里说「核实未确认的任务」。',
  EXTERNAL_SCRIPT_REQUIRED: '在对话里说「导入剧本」，或者直接说说想做什么。',
  RELEASED: '如果想修改，在对话里告诉 Agent 要改哪一镜。',
};
/** Six fixed phases of a film, in delivery order. Shot steps are shown as one proportional timeline. */
const journeyPhases = [
  { id: 'script', name: '剧本', match: step => ['script', 'script_checkpoint', 'script_sync', 'script_sync_from_md'].includes(step.stage) },
  { id: 'references', name: '定妆与音色', match: step => ['references', 'references_author', 'references_checkpoint', 'images', 'style_checkpoint'].includes(step.stage) },
  { id: 'shots', name: '镜头制作', match: step => step.stage === 'shot' || step.stage === 'video_prompt' || step.stage === 'video_submit' || step.stage === 'video_poll' || step.stage === 'media_qa' || step.stage === 'shot_review' || step.stage === 'code_video_author' || step.stage === 'code_render' || step.stage === 'human_checkpoint' || step.stage === 'tail' || step.stage === 'video_regeneration' },
  { id: 'audio', name: '音频与字幕', match: step => ['audio', 'tts', 'bgm', 'asr'].includes(step.stage) },
  { id: 'master', name: '总剪辑', match: step => ['master', 'master_composition', 'master_render', 'upscale', 'interpolate_master'].includes(step.stage) },
  { id: 'release', name: '交付', match: step => ['release', 'release_checkpoint', 'released'].includes(step.stage) },
];
const phaseStatusLabel = status => ({ done: '已完成', in_progress: '进行中', blocked: '待你处理', pending: '未开始' }[status] ?? '未开始');
/** Steps that belong to one shot (a shotId) — the timeline items; everything else is process-level. */
const isShotStep = step => Boolean(step.shotId);
const envStatusLabels = {
  ok: '就绪', reusable: '可复用', missing: '缺失', incompatible: '版本不兼容', path_error: '路径错误',
  service_offline: '服务未启动', unknown: '无法判断', unchecked: '未检查',
};
const envOverallLabels = { ready: '已核查项就绪', partial: '有待处理项', blocked: '有缺项', unknown: '等待 Agent' };
const changeLabels = {
  added: '新增', removed: '删除', modified: '修改', moved: '移位', 'moved-modified': '移位并修改', unchanged: '未变化',
};

const reviewKey = dir => 'mwv.review:' + dir;
function loadReviewPref(dir) {
  if (!dir) return null;
  try { const raw = localStorage.getItem(reviewKey(dir)); if (raw) return JSON.parse(raw); } catch { /* storage may be unavailable */ }
  return reviewPrefs.get(dir) ?? null;
}
function saveReviewPref(dir) {
  if (!dir) return;
  const value = { reviewSection, selectedShot };
  reviewPrefs.set(dir, value);
  try { localStorage.setItem(reviewKey(dir), JSON.stringify(value)); } catch { /* storage may be unavailable */ }
}

function resetProjectView(dir) {
  directorScript = null;
  mediaTimeline = null;
  envReport = null;
  versionsData = null; versionsProject = ''; versionsLoaded = false;
  historyMode = false; historyEntries = []; historyNextCursor = null; historyQuery = '';
  historySelected = null; historyDetail = null; historyDiff = null; historyCompare = false;
  historyDiffFrom = ''; historyDiffTo = ''; historyRaw = false; historyDiffMode = 'structured';
  historyChangesOnly = true; historyDetailToken++; historyDiffToken++; historyPageToken++;
  if (historySearchTimer) { clearTimeout(historySearchTimer); historySearchTimer = null; }
  $('envFeatures').replaceChildren();
  $('envBlocking').replaceChildren();
  $('envSummaryText').textContent = '还没检查过运行环境。需要时在对话里让 Agent 检查。';
  $('envSummaryPill').textContent = '未检测'; $('envSummaryPill').className = 'pill';
  $('envOverall').textContent = '未检测'; $('envOverall').className = 'pill';
  $('envHeadline').textContent = '这里只显示 Agent 最近一次检查的结果。';
  lastStatus = null;
  nextAction = null;
  scriptLoad++;
  reviewSection = 'auto';
  selectedShot = null;
  $('historyLayout').hidden = true;
  $('historyList').replaceChildren();
  $('historyMeta').textContent = '';
  $('historyTitle').textContent = '选择一个版本查看';
  $('historyBadges').replaceChildren();
  $('historySummary').textContent = '';
  $('historyBody').replaceChildren();
  $('historyDiffBar').hidden = true;
  $('historySearch').value = '';
  $('versionChip').hidden = true; $('versionChip').textContent = ''; $('versionChip').setAttribute('aria-pressed', 'false');
  $('scriptDoc').hidden = false;
  const prefs = dir ? loadReviewPref(dir) : null;
  if (prefs) { reviewSection = prefs.reviewSection ?? 'auto'; selectedShot = prefs.selectedShot ?? null; }
  $('media').textContent = dir ? '正在加载素材…' : '选择项目后查看素材。';
  showScriptMessage(dir ? '正在加载导演稿…' : '选择项目后查看导演稿。');
  $('journey').hidden = true;
  $('journeyPhases').replaceChildren();
  $('journeyShot').replaceChildren();
  $('journeyShot').hidden = true;
  $('journeyNow').replaceChildren();
  $('steps').replaceChildren();
  $('progressWrap').hidden = true;
  $('progressFill').style.width = '0%';
  $('progressPercent').textContent = '';
  $('progressCount').textContent = '';
  $('currentStage').textContent = dir ? '加载中' : '等待项目';
  $('budget').textContent = dir ? '加载中…' : '在 MiniMax Code 对话中创建或打开项目后显示进度';
  renderNext(null);
}

const pickerMessages = {
  diagnostics: '项目文件存在损坏或归属不一致，为避免误建新项目已停止自动加载。请修复文件或选择其他项目。',
  ambiguous: '当前工作区内发现多个视频项目，请选择要打开的项目。',
  none: '当前工作区内还没有有效的视频项目。可在对话中让 Agent 新建项目、导入剧本或打开已有项目。',
  unknown: '无法确认当前工作区路径，停在选择页；不会回退到其他工作区或旧版全局路径。',
};

function renderPicker(info) {
  const picker = $('projectPicker');
  picker.hidden = false;
  const forced = Boolean(info.forced);
  $('pickerState').textContent = forced ? '切换项目' : (info.state ?? 'unknown');
  $('pickerMessage').textContent = forced
    ? '选择要切换的项目；切换后会停止旧轮询、清空预览并作废旧审批。已启动的任务仍记在原项目下。'
    : (pickerMessages[info.state] ?? '请选择当前工作区的项目。');
  const list = $('pickerCandidates');
  list.replaceChildren();
  const candidates = info.candidates ?? [];
  if (!candidates.length) {
    const empty = document.createElement('li');
    empty.className = 'muted';
    empty.textContent = forced ? '当前工作区内没有发现其他有效项目。' : '没有可显示的项目。';
    list.append(empty);
  }
  for (const item of candidates) {
    const entry = document.createElement('li');
    const button = document.createElement('button');
    button.dataset.selectProject = item.dir;
    const current = info.current && item.dir === info.current;
    button.textContent = (item.name || item.projectId || '项目') + (current ? '（当前）' : '') + ' · ' + item.dir;
    entry.append(button);
    list.append(entry);
  }
  const diagnosticsBox = $('pickerDiagnostics');
  diagnosticsBox.replaceChildren();
  const diagnostics = info.diagnostics ?? [];
  if (diagnostics.length) {
    diagnosticsBox.hidden = false;
    const heading = document.createElement('strong');
    heading.textContent = '诊断信息';
    const ul = document.createElement('ul');
    for (const entry of diagnostics) {
      const li = document.createElement('li');
      li.textContent = (entry.code ?? 'ERROR') + '：' + (entry.message ?? '') + (entry.path ? '（' + entry.path + '）' : '');
      ul.append(li);
    }
    diagnosticsBox.append(heading, ul);
  } else diagnosticsBox.hidden = true;
  const legacy = $('pickerLegacy');
  if (info.legacyHint?.path) {
    legacy.hidden = false;
    legacy.textContent = '迁移提示：旧版全局项目路径 ' + info.legacyHint.path + ' 已停用，不会自动激活。' + (info.legacyHint.message ?? '');
  } else legacy.hidden = true;
  $('pickerCancel').hidden = !forced;
  $('pickerClear').hidden = !(forced || info.current);
  projectCandidates = candidates;
}

function renderPickerFromSettings(settings) {
  if (projectDir && !pickerForced) { $('projectPicker').hidden = true; return; }
  renderPicker({
    state: settings.resolution?.state ?? 'unknown',
    current: projectDir || null,
    candidates: settings.resolution?.candidates ?? [],
    diagnostics: settings.resolution?.diagnostics ?? [],
    legacyHint: settings.legacyHint ?? null,
    forced: pickerForced,
  });
}

async function loadSettings(epoch) {
  const settings = await api('/api/settings');
  if (epoch !== undefined && epoch !== pageEpoch) return null;
  settingsCache = settings;
  resolutionState = settings.resolution?.state ?? 'unknown';
  $('engineState').textContent = settings.engineReady ? '引擎就绪' : '引擎未就绪';
  $('engineState').className = 'pill ' + (settings.engineReady ? 'done' : 'blocked');
  $('workspaceState').textContent = '工作区：' + (settings.workspace?.label ?? workspaceLabel ?? '未识别工作区');
  const nextDir = settings.projectDir ?? '';
  if (nextDir !== projectDir) {
    if (projectDir) saveReviewPref(projectDir);
    projectDir = nextDir;
    resetProjectView(projectDir);
  }
  $('projectState').textContent = settings.project?.title || settings.project?.name
    || (projectDir ? projectDir.split(/[\\/]/).filter(Boolean).at(-1) : '尚未选择项目');
  $('projectPath').textContent = projectDir || '未绑定项目';
  $('projectPath').title = projectDir || '';
  renderPickerFromSettings(settings);
  if (settings.engineError) notice('引擎错误：' + settings.engineError.message + '（仍可在「环境管理」查看诊断记录）');
  else if (settings.generationModeOverridden) {
    notice('providers.yaml 设置了 generationMode: platform；工作台固定使用宿主模式，直连平台请改用 mvw CLI 或独立 MCP。');
  }
  return settings;
}

// The shot strip lives in the overview journey and is rebuilt whenever the media timeline arrives, so the
// six-phase cards and the per-step list keep their open/closed state.
function shotTimelineCaption(shotSteps) {
  const doneShots = shotSteps.filter(step => step.status === 'done').length;
  return '镜头 ' + shotSteps.length + ' 步 · 按成片顺序' + (doneShots === shotSteps.length ? ' · 全部完成' : ' · 已完成 ' + doneShots + ' / ' + shotSteps.length);
}

function buildShotStrip(shotSteps) {
  const media = mediaTimeline?.segments?.length ? mediaTimeline : null;
  const { segments, totalSec } = buildProgressTimeline(shotSteps, media, statusLabels);
  const timeline = renderCompactTimeline(segments, totalSec, { caption: shotTimelineCaption(shotSteps) });
  // Same data hook as the director's shot index: the global click handler switches to the script tab and opens that shot.
  for (const button of timeline.querySelectorAll('.mini-timeline-seg')) button.dataset.reviewShot = button.dataset.shot;
  return timeline;
}

function renderProgressTimeline() {
  if (!lastStatus) return;
  const host = $('journeyShot');
  const shotSteps = (lastStatus.stepsSnapshot ?? []).filter(isShotStep);
  if (!host || !shotSteps.length) return;
  host.replaceChildren(buildShotStrip(shotSteps));
  host.hidden = false;
}

function phaseStatusOf(steps) {
  if (!steps.length) return 'pending';
  if (steps.some(step => step.status === 'in_progress')) return 'in_progress';
  if (steps.some(step => step.status === 'blocked')) return 'blocked';
  if (steps.every(step => step.status === 'done')) return 'done';
  return 'in_progress';
}

function phaseCountText(phase, steps) {
  if (!steps.length) return '还没有步骤';
  if (phase.id === 'shots') {
    const shots = steps.filter(isShotStep);
    const doneShots = shots.filter(step => step.status === 'done').length;
    if (shots.length) return '镜头 ' + doneShots + ' / ' + shots.length;
  }
  const done = steps.filter(step => step.status === 'done').length;
  return done + ' / ' + steps.length + ' 步';
}

/** Group the flat step list into the six fixed phases; shot steps stay together as one film strip. */
function groupPhases(items) {
  const shotSteps = items.filter(isShotStep);
  const rest = items.filter(step => !isShotStep(step));
  return journeyPhases.map(phase => ({
    phase,
    steps: phase.id === 'shots' ? shotSteps : rest.filter(step => phase.match(step)),
  }));
}

function renderJourney(items) {
  const host = $('journey');
  const list = $('journeyPhases');
  const shotBox = $('journeyShot');
  const now = $('journeyNow');
  list.replaceChildren();
  shotBox.replaceChildren();
  shotBox.hidden = true;
  if (!items.length) { host.hidden = true; now.replaceChildren(); return; }
  const phases = groupPhases(items).map(entry => ({ ...entry, status: phaseStatusOf(entry.steps) }));
  const current = phases.find(entry => entry.status === 'in_progress')
    ?? phases.find(entry => entry.status === 'blocked')
    ?? [...phases].reverse().find(entry => entry.status === 'done')
    ?? phases[0];
  now.replaceChildren(document.createTextNode('当前阶段：'), Object.assign(document.createElement('strong'), { textContent: current.phase.name }));
  phases.forEach((entry, index) => {
    const li = document.createElement('li');
    li.className = 'journey-phase is-' + entry.status + (entry === current && entry.status !== 'done' ? ' is-now' : '');
    const top = document.createElement('div');
    top.className = 'journey-phase-top';
    const num = document.createElement('span');
    num.className = 'journey-phase-index';
    num.textContent = String(index + 1);
    const name = document.createElement('span');
    name.className = 'journey-phase-name';
    name.textContent = entry.phase.name;
    top.append(num, name);
    const count = document.createElement('span');
    count.className = 'journey-phase-count';
    count.textContent = phaseCountText(entry.phase, entry.steps) + ' · ' + phaseStatusLabel(entry.status);
    li.append(top, count);
    list.append(li);
  });
  host.hidden = false;
}

function stepDetail(step) {
  const item = document.createElement('li');
  const detail = document.createElement('details');
  detail.className = 'step-item is-' + step.status;
  if (['in_progress', 'blocked'].includes(step.status)) detail.open = true;
  const summary = document.createElement('summary');
  const title = document.createElement('span');
  title.className = 'step-title';
  const titleText = String(step.title ?? '').trim();
  const stageLabel = stageNames[step.stage] ?? '';
  title.textContent = stageLabel && titleText === stageLabel ? '「' + stageLabel + '」' + (statusLabels[step.status] ?? '') : titleText;
  const badge = document.createElement('span');
  badge.className = 'pill ' + step.status;
  badge.textContent = statusLabels[step.status] ?? step.status;
  summary.append(title, badge);
  const body = document.createElement('div');
  body.className = 'step-body';
  const parts = [];
  if (step.shotId) parts.push('镜头：' + step.shotId);
  const stageName = stageNames[step.stage] ?? journeyPhases.find(phase => phase.id !== 'shots' && phase.match(step))?.name;
  parts.push('阶段：' + (stageName ?? (step.shotId ? '镜头制作' : step.stage ?? '—')));
  parts.push('状态：' + (statusLabels[step.status] ?? step.status));
  body.textContent = parts.join(' · ');
  detail.append(summary, body);
  item.append(detail);
  return item;
}

/**
 * Overview: the stage now, the six phases of the film, the shot strip in delivery order, and a quiet
 * per-step list grouped by phase. Everything here is read-only; actions live in the chat.
 */
function renderStatus(status) {
  lastStatus = status;
  const cap = status.budgetCap;
  $('budget').textContent = (cap === null || cap === undefined
    ? '预估费用 ' + status.estimatedCost + '（未设预算上限）'
    : '预估费用 ' + status.estimatedCost + ' / 预算上限 ' + cap) + ' · 剧本修订 ' + status.revision + ' · ' + status.assetCount + ' 件素材';
  const items = status.stepsSnapshot ?? [];
  const done = items.filter(step => step.status === 'done').length;
  const total = items.length;
  const percent = total ? Math.round(done / total * 100) : 0;
  const active = items.find(step => step.stage === status.stage || ['in_progress', 'blocked'].includes(step.status));
  $('currentStage').textContent = stageLabels[status.stage] ?? active?.title ?? '制作进行中';
  $('progressCount').textContent = total ? done + ' / ' + total + ' 已完成' : '';
  const wrap = $('progressWrap');
  const bar = $('progressBar');
  const fill = $('progressFill');
  wrap.hidden = !total;
  bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-valuenow', String(percent));
  fill.style.width = percent + '%';
  $('progressPercent').textContent = percent + '%';
  renderJourney(items);
  renderProgressTimeline();
  const allSteps = $('allSteps');
  allSteps.hidden = !total;
  const steps = $('steps');
  steps.replaceChildren();
  for (const { phase, steps: phaseSteps, status: phaseStatus } of groupPhases(items).map(entry => ({ ...entry, status: phaseStatusOf(entry.steps) }))) {
    if (!phaseSteps.length) continue;
    const group = document.createElement('details');
    group.className = 'step-group';
    group.open = phaseStatus === 'in_progress' || phaseStatus === 'blocked';
    const groupSummary = document.createElement('summary');
    const groupName = document.createElement('span');
    groupName.textContent = phase.name;
    const groupCount = document.createElement('span');
    groupCount.className = 'step-group-count';
    groupCount.textContent = phaseCountText(phase, phaseSteps) + ' · ' + phaseStatusLabel(phaseStatus);
    groupSummary.append(groupName, groupCount);
    const list = document.createElement('ol');
    list.className = 'step-group-list';
    for (const step of phaseSteps) list.append(stepDetail(step));
    group.append(groupSummary, list);
    const item = document.createElement('li');
    item.append(group);
    steps.append(item);
  }
}

/** Fetch only the delivery timeline (via /api/assets) so the overview shot strip has real durations without opening the assets tab. */
async function loadTimeline(epoch) {
  try {
    const body = await api('/api/assets');
    if (epoch !== undefined && epoch !== pageEpoch) return;
    const view = organizeAssets(body.assets ?? [], body.context || {});
    const shotStage = view.stages.find(stage => stage.id === 'shots');
    mediaTimeline = shotStage?.groups?.[0]?.timeline ?? null;
    renderProgressTimeline();
  } catch { /* keep whatever timeline the status already drew */ }
}

function renderNext(next) {
  nextAction = next;
  $('nextBox').textContent = next?.ticket?.role === 'host_media'
    ? '在 MiniMax Code 对话中处理媒体工单，或提交已有素材。'
    : nextLabels[next?.code] ?? '在 MiniMax Code 对话中新建或打开项目后查看当前任务。';
  $('nextHint').textContent = next?.ticket
    ? '在对话里把这张工单交给 Agent 继续处理。'
    : (nextHints[next?.code] ?? '需要做什么，都可以在对话里说。');
  $('nextDetail').hidden = !next?.ticket;
  $('nextRaw').textContent = next?.ticket ? JSON.stringify(next.ticket, null, 2) : '';
}

async function loadView() {
  if (!projectDir) {
    showScriptMessage('在 MiniMax Code 对话中创建或打开项目后查看导演稿。');
    $('media').textContent = '在 MiniMax Code 对话中创建或打开项目后查看素材。';
  } else if (selectedView === 'script') await loadScript();
  else if (selectedView === 'assets') await loadMedia();
}

function renderEmptyProject(settings) {
  lastStatus = null;
  $('budget').textContent = '在 MiniMax Code 对话中创建或打开项目后显示进度';
  $('journey').hidden = true;
  $('journeyPhases').replaceChildren();
  $('journeyShot').replaceChildren();
  $('journeyShot').hidden = true;
  $('journeyNow').replaceChildren();
  $('steps').replaceChildren();
  $('progressWrap').hidden = true;
  $('progressFill').style.width = '0%';
  $('progressPercent').textContent = '';
  $('progressCount').textContent = '';
  $('allSteps').hidden = true;
  $('currentStage').textContent = '等待项目';
  renderNext(null);
}

async function refresh(epoch = pageEpoch) {
  const mine = epoch;
  try {
    const settings = await loadSettings(mine);
    if (!settings || mine !== pageEpoch) return;
    if (!projectDir || !settings.engineReady) {
      renderEmptyProject(settings);
      await loadView();
      return;
    }
    const status = await post('/api/operation', { command: 'status' });
    if (mine !== pageEpoch) return;
    const next = await post('/api/operation', { command: 'next' });
    if (mine !== pageEpoch) return;
    renderStatus(status.result);
    renderNext(next.result);
    await Promise.all([loadTimeline(mine), loadView()]);
    if (mine !== pageEpoch) return;
  } catch (error) { if (mine === pageEpoch) notice(error.message); }
}

function assetMediaSrc(asset) {
  return '/api/media?assetId=' + encodeURIComponent(asset.id) + '&workspace=' + encodeURIComponent(workspaceKey);
}

function assetBaseName(localPath) {
  const value = String(localPath ?? '');
  const index = value.lastIndexOf('/');
  return index < 0 ? value : value.slice(index + 1);
}

function appendAssetCaption(figure, asset, options = {}) {
  const caption = document.createElement('figcaption');
  const head = document.createElement('span');
  head.className = 'asset-caption-head';
  head.textContent = options.title || (asset.id + ' · ' + (asset.kind || 'file'));
  caption.append(head);
  if (options.subtitle) {
    const sub = document.createElement('span');
    sub.className = 'asset-caption-sub';
    sub.textContent = options.subtitle;
    caption.append(sub);
  }
  if (options.publishPath) {
    const pub = document.createElement('span');
    pub.className = 'asset-caption-sub';
    pub.textContent = '发布文件：' + options.publishPath;
    caption.append(pub);
  }
  const pathLine = document.createElement('span');
  pathLine.className = 'asset-caption-path';
  pathLine.textContent = options.path || asset.localPath || '';
  caption.append(pathLine);
  figure.append(caption);
  return caption;
}

function createMediaElement(asset, options = {}) {
  const kind = String(asset.kind ?? '').toLowerCase();
  const { type } = classifyAsset(asset);
  let node = null;
  if (type === 'video') {
    node = document.createElement('video');
    node.controls = true;
    node.preload = options.preload || 'metadata';
  } else if (type === 'audio' && kind !== 'subtitle') {
    node = document.createElement('audio');
    node.controls = true;
    node.preload = options.preload || 'metadata';
  } else if (type === 'image') {
    node = document.createElement('img');
    node.loading = 'lazy';
    node.alt = asset.id || 'asset';
  }
  if (node) node.src = assetMediaSrc(asset);
  return node;
}

function renderAssetFigure(asset, options = {}) {
  const figure = document.createElement('figure');
  const node = createMediaElement(asset, options);
  if (node) figure.append(node);
  if (String(asset.kind ?? '').toLowerCase() === 'subtitle') {
    const badge = document.createElement('div');
    badge.className = 'asset-file-badge';
    badge.textContent = 'JSON';
    figure.append(badge);
  }
  appendAssetCaption(figure, asset, options);
  return figure;
}

function renderShotFigure(item, options = {}) {
  const figure = document.createElement('figure');
  figure.className = 'asset-shot';
  const asset = item.asset;
  const meta = asset.metadata || {};
  figure.append(createMediaElement(asset, { preload: options.preload || 'metadata' }));
  const titleParts = ['镜头 ' + item.shotId];
  if (meta.duration) titleParts.push(Math.round(Number(meta.duration)) + 's');
  if (meta.width && meta.height) titleParts.push(meta.width + '×' + meta.height);
  const history = Boolean(options.history || item.history);
  appendAssetCaption(figure, asset, {
    title: titleParts.join(' · '),
    subtitle: history ? ('第 ' + item.attempt + ' 次渲染 · ' + item.renderId) : ('当前渲染 · ' + item.renderId),
    path: asset.localPath,
  });
  return figure;
}

function renderAudioFigure(item, options = {}) {
  const figure = document.createElement('figure');
  const asset = item.asset;
  figure.append(createMediaElement(asset, { preload: options.preload || 'metadata' }));
  const role = asset.metadata?.role;
  const kindLabel = role === 'tts' ? '配音' : role === 'dialogue' ? '对白' : (asset.kind || 'audio');
  appendAssetCaption(figure, asset, {
    title: asset.id + ' · ' + kindLabel,
    subtitle: item.subtitle ? ('含字幕 · ' + assetBaseName(item.subtitle.localPath)) : null,
  });
  return figure;
}

function renderMasterFigure(item, options = {}) {
  const figure = document.createElement('figure');
  const asset = item.asset;
  const meta = asset.metadata || {};
  if (item.current) {
    const head = document.createElement('div');
    head.className = 'asset-master-head';
    head.append(makeBadge('当前成片', 'current'));
    figure.append(head);
  }
  figure.append(createMediaElement(asset, { preload: options.preload || 'metadata' }));
  const titleParts = [asset.id];
  if (meta.width && meta.height) titleParts.push(meta.width + '×' + meta.height);
  if (meta.fps) titleParts.push(meta.fps + 'fps');
  if (meta.duration) titleParts.push(Math.round(Number(meta.duration)) + 's');
  appendAssetCaption(figure, asset, {
    title: titleParts.join(' · '),
    publishPath: item.publishPath || null,
  });
  return figure;
}

function renderHistoryItem(item) {
  if (item.kind === 'shot') {
    const details = document.createElement('details');
    details.className = 'asset-history-item';
    const summary = document.createElement('summary');
    summary.textContent = '镜头 ' + item.shotId + ' · ' + item.renderId;
    const body = document.createElement('div');
    body.className = 'asset-history-slot';
    body.append(renderShotFigure(item, { preload: 'none', history: true }));
    details.append(summary, body);
    return details;
  }
  if (item.kind === 'master') return renderMasterFigure(item, { preload: 'none' });
  if (item.kind === 'audio') return renderAudioFigure(item, { preload: 'none' });
  return renderAssetFigure(item.asset, { preload: 'none' });
}

function formatTimelineTime(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  const total = Math.round(value);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return minutes ? (minutes + ':' + String(rest).padStart(2, '0')) : (rest + 's');
}

function formatTimelineClock(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(value / 60);
  const rest = Math.floor(value % 60);
  return minutes + ':' + String(rest).padStart(2, '0');
}

function timelineTickStep(totalSec) {
  if (totalSec <= 30) return 5;
  if (totalSec <= 90) return 10;
  if (totalSec <= 240) return 30;
  return 60;
}

/**
 * Render the current shots as a proportional film timeline: one segment per shot, width proportional to its screen
 * time, in delivery order, with a time ruler above and a detail stage below that shows the selected shot's video.
 */
function renderShotTimeline(group) {
  const itemsById = new Map(group.items.map(item => [item.shotId, item]));
  const segments = (group.timeline?.segments ?? []).filter(segment => itemsById.has(segment.shotId));
  const totalSec = Math.max(1, Number(group.timeline?.totalSec) || segments.reduce((max, s) => Math.max(max, s.endSec), 0));
  const wrap = document.createElement('div');
  wrap.className = 'shot-timeline';
  const head = document.createElement('div');
  head.className = 'timeline-head';
  const caption = document.createElement('div');
  caption.className = 'timeline-caption';
  caption.textContent = '成片时间轴 · ' + segments.length + ' 个镜头 · ' + formatTimelineClock(totalSec);
  head.append(caption);
  const scroller = document.createElement('div');
  scroller.className = 'timeline-scroll';
  const canvas = document.createElement('div');
  canvas.className = 'timeline-canvas';
  const track = document.createElement('div');
  track.className = 'timeline-track';
  const playhead = document.createElement('div');
  playhead.className = 'timeline-playhead';
  playhead.hidden = true;
  const detailSlot = document.createElement('div');
  detailSlot.className = 'timeline-detail';
  let selectedId = segments[0]?.shotId ?? group.items[0]?.shotId ?? null;
  const buttons = [];

  const clearPlayhead = () => { playhead.hidden = true; };
  const placePlayhead = timeSec => {
    playhead.style.left = (Math.min(Math.max(timeSec, 0), totalSec) / totalSec * 100) + '%';
    playhead.hidden = false;
  };
  const syncPlayhead = segment => {
    clearPlayhead();
    const video = detailSlot.querySelector('video');
    if (!video || !segment) return;
    const base = segment.startSec;
    const place = () => {
      if (!Number.isFinite(video.currentTime)) return;
      placePlayhead(base + video.currentTime);
    };
    video.addEventListener('timeupdate', place);
    video.addEventListener('ended', () => { clearPlayhead(); placePlayhead(segment.endSec); });
    video.addEventListener('pause', place);
    video.addEventListener('play', place);
    place();
  };

  const select = shotId => {
    const item = itemsById.get(shotId);
    const segment = segments.find(entry => entry.shotId === shotId);
    if (!item || !segment) return;
    selectedId = shotId;
    clearPlayhead();
    for (const button of buttons) button.setAttribute('aria-pressed', button.dataset.shot === shotId ? 'true' : 'false');
    detailSlot.replaceChildren();
    const card = document.createElement('div');
    card.className = 'timeline-detail-card';
    const stick = document.createElement('button');
    stick.type = 'button';
    stick.className = 'timeline-detail-stick';
    stick.style.left = Math.min(100, Math.max(0, segment.startSec / totalSec * 100)) + '%';
    stick.style.width = Math.max(0.6, (segment.endSec - segment.startSec) / totalSec * 100) + '%';
    stick.textContent = '镜头 ' + shotId;
    card.append(stick);
    const meta = item.asset.metadata || {};
    const metaLine = document.createElement('p');
    metaLine.className = 'timeline-detail-meta';
    const parts = [
      formatTimelineClock(segment.startSec) + ' – ' + formatTimelineClock(segment.endSec),
      formatTimelineTime(segment.durationSec),
      item.renderId,
    ];
    if (meta.width && meta.height) parts.push(meta.width + '×' + meta.height);
    parts.push('当前渲染 · 第 ' + item.attempt + ' 次');
    metaLine.textContent = parts.join(' · ');
    const figure = document.createElement('figure');
    figure.className = 'asset-shot timeline-shot-figure';
    figure.append(createMediaElement(item.asset, { preload: 'metadata' }));
    appendAssetCaption(figure, item.asset, { title: '镜头 ' + item.shotId, path: item.asset.localPath });
    card.append(metaLine);
    card.append(figure);
    detailSlot.append(card);
    syncPlayhead(segment);
  };

  const step = timelineTickStep(totalSec);
  const ruler = document.createElement('div');
  ruler.className = 'timeline-ruler';
  for (let t = 0; t <= totalSec + 0.01; t += step) {
    const tick = document.createElement('span');
    tick.className = 'timeline-tick';
    tick.style.left = (Math.min(t, totalSec) / totalSec * 100) + '%';
    tick.textContent = formatTimelineTime(t);
    ruler.append(tick);
  }

  for (const segment of segments) {
    const item = itemsById.get(segment.shotId);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'timeline-seg';
    button.dataset.shot = segment.shotId;
    button.title = '镜头 ' + segment.shotId + ' · ' + formatTimelineClock(segment.startSec) + ' – ' + formatTimelineClock(segment.endSec) + ' · ' + formatTimelineTime(segment.durationSec);
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', segment.shotId === selectedId ? 'true' : 'false');
    button.style.flexGrow = String(Math.max(segment.durationSec, 0.001));
    const video = createMediaElement(item.asset, { preload: 'none' });
    video.muted = true;
    video.controls = false;
    video.tabIndex = -1;
    const overlay = document.createElement('span');
    overlay.className = 'timeline-seg-label';
    const idLabel = document.createElement('span');
    idLabel.className = 'timeline-seg-id';
    idLabel.textContent = segment.shotId;
    const durLabel = document.createElement('span');
    durLabel.className = 'timeline-seg-dur';
    durLabel.textContent = formatTimelineTime(segment.durationSec);
    overlay.append(idLabel, durLabel);
    button.append(video, overlay);
    button.addEventListener('click', () => select(segment.shotId));
    button.addEventListener('mouseenter', () => { if (video.preload === 'none') video.preload = 'metadata'; });
    track.append(button);
    buttons.push(button);
  }

  track.append(playhead);
  track.append(ruler);
  canvas.append(track);
  scroller.append(canvas);
  const tick = () => {
    const width = scroller.clientWidth;
    canvas.style.width = Math.max(width, 720) + 'px';
  };
  tick();
  if (typeof ResizeObserver === 'function') new ResizeObserver(tick).observe(scroller);
  head.append(scroller);
  wrap.append(head, detailSlot);
  if (selectedId) select(selectedId);
  return wrap;
}

/**
 * Compact, information-only film timeline shared by the overview progress steps and the director's shot order:
 * one segment per shot, width proportional to screen time, in delivery order. Each segment carries a status/to class
 * and an optional label; clicking a segment invokes onSelect(shotId). No video is rendered here.
 */
function renderCompactTimeline(segments, totalSec, options = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'mini-timeline';
  const safeTotal = Math.max(1, Number(totalSec) || segments.reduce((max, s) => Math.max(max, Number(s.endSec) || 0), 0));
  const head = document.createElement('div');
  head.className = 'mini-timeline-head';
  const caption = document.createElement('span');
  caption.className = 'mini-timeline-caption';
  caption.textContent = options.caption || ('成片时间轴 · ' + segments.length + ' 个镜头 · ' + formatTimelineClock(safeTotal));
  head.append(caption);
  if (options.note) {
    const note = document.createElement('span');
    note.className = 'mini-timeline-note';
    note.textContent = options.note;
    head.append(note);
  }
  const track = document.createElement('div');
  track.className = 'mini-timeline-track';
  const ruler = document.createElement('div');
  ruler.className = 'mini-timeline-ruler';
  const step = timelineTickStep(safeTotal);
  for (let t = 0; t <= safeTotal + 0.01; t += step) {
    const tick = document.createElement('span');
    tick.className = 'mini-timeline-tick';
    tick.style.left = (Math.min(t, safeTotal) / safeTotal * 100) + '%';
    tick.textContent = formatTimelineTime(t);
    ruler.append(tick);
  }
  track.append(ruler);
  for (const segment of segments) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mini-timeline-seg' + (segment.status ? ' is-' + segment.status : '') + (segment.selected ? ' is-selected' : '') + (segment.extraClass ? ' ' + segment.extraClass : '');
    button.dataset.shot = segment.shotId;
    const range = formatTimelineClock(segment.startSec) + ' – ' + formatTimelineClock(segment.endSec);
    const title = (segment.title || ('镜头 ' + segment.shotId)) + ' · ' + range + ' · ' + formatTimelineTime(segment.durationSec) + (segment.statusLabel ? ' · ' + segment.statusLabel : '');
    button.title = title;
    button.setAttribute('aria-label', title);
    if (segment.selected) button.setAttribute('aria-current', 'true');
    button.style.flexGrow = String(Math.max(Number(segment.durationSec) || 0, 0.001));
    const idLabel = document.createElement('span');
    idLabel.className = 'mini-timeline-seg-id';
    idLabel.textContent = segment.label != null ? segment.label : segment.shotId;
    button.append(idLabel);
    const durLabel = document.createElement('span');
    durLabel.className = 'mini-timeline-seg-dur';
    durLabel.textContent = formatTimelineTime(segment.durationSec);
    button.append(durLabel);
    if (typeof options.onSelect === 'function') {
      button.addEventListener('click', () => options.onSelect(segment.shotId));
    }
    track.append(button);
  }
  const scroller = document.createElement('div');
  scroller.className = 'mini-timeline-scroll';
  const canvas = document.createElement('div');
  canvas.className = 'mini-timeline-canvas';
  canvas.append(track);
  scroller.append(canvas);
  wrap.append(head, scroller);
  return wrap;
}

function defaultAssetStage(stage) {
  const value = String(stage ?? '').toLowerCase();
  if (value.includes('release')) return 'masters';
  if (value.includes('reference') || value.includes('visual') || value.includes('style')) return 'references';
  if (value.includes('audio') || value.includes('bgm') || value.includes('asr') || value.includes('post') || value.includes('subtitle')) return 'audio';
  return 'shots';
}

async function loadMedia() {
  const epoch = pageEpoch;
  const body = await api('/api/assets');
  if (epoch !== pageEpoch) return;
  const assets = body.assets ?? [];
  const box = $('media');
  box.replaceChildren();
  if (!assets.length) { box.innerHTML = '<p class="muted">项目还没有登记素材。</p>'; return; }
  const view = organizeAssets(assets, body.context || {});
  const shotStage = view.stages.find(stage => stage.id === 'shots');
  mediaTimeline = shotStage?.groups?.[0]?.timeline ?? null;
  // The shot strip may have been built before the assets arrived (status usually lands first); rebuild it now.
  renderProgressTimeline();
  const summary = document.createElement('p');
  summary.className = 'muted media-summary';
  const top = view.stages.filter(stage => stage.count > 0).map(stage => stage.label + ' ' + stage.count);
  summary.textContent = '当前项目素材：' + top.join(' · ') + '。镜头按成片时间轴排列，点选片段查看对应视频。审阅帧是 Agent 审片用的中间产物，不在此展示；同一路径的重复登记已去重，历史版本和旧音频记录折叠在对应阶段底部，展开即可查看。';
  box.append(summary);
  const openStage = defaultAssetStage(body.context?.stage);
  for (const stage of view.stages) {
    if (!stage.count && !stage.history?.count) continue;
    const section = document.createElement('details');
    section.className = 'asset-stage';
    section.open = stage.id === openStage;
    const summaryEl = document.createElement('summary');
    const title = document.createElement('span');
    title.className = 'asset-stage-title';
    title.textContent = stage.label + ' · ' + stage.countLabel;
    summaryEl.append(title);
    if (stage.note) {
      const note = document.createElement('span');
      note.className = 'asset-stage-note';
      note.textContent = stage.note;
      summaryEl.append(note);
    }
    section.append(summaryEl);
    const stageBody = document.createElement('div');
    stageBody.className = 'asset-stage-body';
    for (const group of stage.groups ?? []) {
      if (!group.items?.length) continue;
      const groupEl = document.createElement('div');
      groupEl.className = 'asset-group';
      const heading = document.createElement('h3');
      heading.textContent = group.label;
      if (group.type === 'shot' && group.timeline?.segments?.length) {
        groupEl.append(heading, renderShotTimeline(group));
        stageBody.append(groupEl);
        continue;
      }
      const grid = document.createElement('div');
      grid.className = 'grid';
      for (const item of group.items) {
        let node;
        if (item.kind === 'shot') node = renderShotFigure(item);
        else if (item.kind === 'audio') node = renderAudioFigure(item);
        else if (item.kind === 'master') node = renderMasterFigure(item);
        else if (item.kind === 'file') node = renderAssetFigure(item.asset, { title: (item.note ? item.note + ' · ' : '') + item.asset.id, preload: 'none' });
        else node = renderAssetFigure(item.asset);
        grid.append(node);
      }
      groupEl.append(heading, grid);
      stageBody.append(groupEl);
    }
    if (stage.history?.count) {
      const history = document.createElement('details');
      history.className = 'asset-history';
      const historySummary = document.createElement('summary');
      historySummary.textContent = stage.history.label;
      history.append(historySummary);
      const mount = document.createElement('div');
      mount.className = 'asset-history-body';
      let built = false;
      const build = () => {
        if (built) return;
        built = true;
        for (const item of stage.history.items ?? []) mount.append(renderHistoryItem(item));
      };
      history.addEventListener('toggle', () => { if (history.open) build(); });
      history.append(mount);
      stageBody.append(history);
    }
    section.append(stageBody);
    box.append(section);
  }
}

function showScriptMessage(message) {
  $('reviewToolbar').hidden = true;
  $('shotNavigation').hidden = true;
  $('scriptDetails').hidden = true;
  if (!historyMode) {
    $('historyLayout').hidden = true;
    $('scriptDoc').hidden = false;
  }
  $('scriptDoc').textContent = message;
}

function appendShotIndex(shots) {
  if (!shots.length) return;
  const heading = document.createElement('h3');
  heading.textContent = '镜头顺序';
  const list = document.createElement('ol');
  list.className = 'shot-index';
  // One timeline in delivery order: the same proportional segments as the overview progress and the assets page.
  // Segments keep the data-review-shot hook so the existing click handler opens that shot's review.
  const media = mediaTimeline?.segments?.length ? mediaTimeline : null;
  const { segments, totalSec } = buildShotOrderTimeline(shots, media);
  const timelineItem = document.createElement('li');
  timelineItem.className = 'shot-index-timeline';
  const timeline = renderCompactTimeline(segments, totalSec, {
    caption: '镜头顺序 · ' + segments.length + ' 个镜头 · ' + formatTimelineClock(totalSec),
    onSelect: shotId => { reviewSection = 'shots'; selectedShot = shotId; saveReviewPref(projectDir); renderReview(); },
  });
  for (const button of timeline.querySelectorAll('.mini-timeline-seg')) button.dataset.reviewShot = button.dataset.shot;
  timelineItem.append(timeline);
  list.append(timelineItem);
  // A readable single-line index under the timeline: every shot's label in delivery order as text, so the full
  // titles stay visible without repeating 24 buttons; the timeline segment opens the shot's review.
  const index = document.createElement('li');
  index.className = 'shot-index-rows';
  const itemsById = new Map(shots.map(shot => [shot.id, shot]));
  for (const segment of segments) {
    const shot = itemsById.get(segment.shotId);
    if (!shot) continue;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'shot-index-row';
    row.dataset.reviewShot = shot.id;
    row.textContent = shotIndexRowText(shot, segment, formatTimelineClock);
    index.append(row);
  }
  list.append(index);
  $('scriptDoc').append(heading, list);
}

function renderReview() {
  if (!directorScript || historyMode) return;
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
  $('scriptDoc').hidden = false;
  $('historyLayout').hidden = true;
  $('reviewToolbar').hidden = recommended === 'full' && !Object.keys(chapters).length;
  $('shotNavigation').hidden = true;
  $('scriptDetails').hidden = true;
  $('scriptDetails').open = false;
  if (section === 'shots' && shots.length) {
    const match = shots.findIndex(shot => shot.id === (selectedShot ?? lastStatus?.active_shot_id));
    const index = Math.max(0, match);
    const shot = shots[index];
    const select = $('reviewShot');
    select.replaceChildren(...shots.map(entry => new Option(entry.label, entry.id)));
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
  const epoch = pageEpoch;
  const dir = projectDir;
  try {
    const [text, versions] = await Promise.all([
      fetch('/api/script', { headers: { [WORKSPACE_HEADER]: workspaceHeader() } })
        .then(async response => ({ ok: response.ok, status: response.status, text: response.ok ? await response.text() : '' })),
      loadVersions().catch(() => null),
    ]);
    if (request !== scriptLoad || epoch !== pageEpoch || projectDir !== dir) return;
    renderVersionChip();
    if (!text.text.trim()) {
      directorScript = null;
      if (!historyMode) showScriptMessage(text.ok || text.status === 404 ? '当前项目暂无导演稿。' : '导演稿读取失败，请刷新后重试。');
      return;
    }
    directorScript = splitDirectorScript(text.text);
    if (!historyMode) renderReview();
  } catch {
    if (request === scriptLoad && epoch === pageEpoch && !historyMode) showScriptMessage('导演稿读取失败，请刷新后重试。');
  }
}

// ---------------------------------------------------------------- version history (read-only)

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function makeBadge(text, kind = '') {
  const span = document.createElement('span');
  span.className = 'badge' + (kind ? ' ' + kind : '');
  span.textContent = text;
  return span;
}

function changeBadge(change) {
  const label = changeLabels[change] ?? change;
  const kind = change === 'added' ? 'added' : change === 'removed' ? 'removed'
    : change === 'moved' || change === 'moved-modified' ? 'restore'
    : change === 'modified' ? 'current' : '';
  return makeBadge(label, kind);
}

function noteEl(text, kind = '') {
  const p = document.createElement('p');
  p.className = 'history-note' + (kind ? ' ' + kind : '');
  p.textContent = text;
  return p;
}

function currentVersionCommit() {
  return versionsData?.currentCommit ?? versionsData?.entries?.find(entry => entry.current)?.commit ?? null;
}

function renderVersionChip() {
  const chip = $('versionChip');
  if (!versionsData?.available || versionsData.currentRevision == null) {
    chip.hidden = true; chip.textContent = ''; chip.setAttribute('aria-pressed', 'false');
    return;
  }
  chip.hidden = false;
  const dirty = Boolean(versionsData.current?.dirty);
  chip.textContent = 'V' + versionsData.currentRevision + (dirty ? ' · 有未同步修改' : '');
  chip.setAttribute('aria-pressed', String(historyMode));
  chip.title = historyMode ? '返回当前稿' : (dirty ? '查看版本历史与未同步修改差异' : '查看剧本版本历史与只读对比');
}

async function loadVersions(force = false) {
  if (!projectDir) return null;
  if (!force && versionsLoaded && versionsProject === projectDir) return versionsData;
  const dir = projectDir;
  const epoch = pageEpoch;
  try {
    const body = await api('/api/script/versions?limit=30');
    if (epoch !== pageEpoch || projectDir !== dir) return null;
    versionsProject = dir; versionsLoaded = true; versionsData = body.result;
    renderVersionChip();
    return versionsData;
  } catch (error) {
    if (epoch === pageEpoch && projectDir === dir) {
      versionsProject = dir; versionsLoaded = true;
      versionsData = { available: false, message: error.message, entries: [], total: 0, currentRevision: null, current: null };
      renderVersionChip();
    }
    return versionsData;
  }
}

function renderHistoryListLoading() {
  if (historyEntries.length) return;
  const list = $('historyList');
  list.replaceChildren();
  const li = document.createElement('li');
  li.className = 'muted';
  li.textContent = '正在读取版本历史…';
  list.append(li);
}

function renderHistoryList() {
  const list = $('historyList');
  list.replaceChildren();
  if (versionsData?.available) {
    $('historyMeta').textContent = '共 ' + (versionsData.total ?? historyEntries.length) + ' 个版本'
      + (versionsData.query ? '（筛选：' + versionsData.query + '）' : '') + (versionsData.current?.dirty ? ' · 当前稿有未同步修改' : '');
  } else {
    $('historyMeta').textContent = '';
  }
  if (!historyEntries.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = historyQuery ? '没有匹配的版本。' : '还没有可显示的历史版本。';
    list.append(li);
  }
  for (const entry of historyEntries) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'history-item';
    button.dataset.historyCommit = entry.commit;
    if (entry.commit === historySelected) button.setAttribute('aria-current', 'true');
    const top = document.createElement('span');
    top.className = 'history-item-top';
    const rev = document.createElement('span');
    rev.className = 'history-rev';
    rev.textContent = 'V' + (entry.revision ?? '?');
    top.append(rev);
    if (entry.current) top.append(makeBadge('当前', 'current'));
    if (entry.published === true) top.append(makeBadge('已发布', 'published'));
    if (entry.restoredFrom) top.append(makeBadge('恢复来源', 'restore'));
    if (entry.conflict) top.append(makeBadge('修订冲突', 'warn'));
    if (entry.parseError) top.append(makeBadge('旧格式', 'warn'));
    const title = document.createElement('span');
    title.className = 'history-item-title';
    title.textContent = entry.summary || entry.subject || entry.shortCommit;
    const sub = document.createElement('span');
    sub.className = 'history-item-sub';
    sub.textContent = [entry.changeSummary, formatDate(entry.committedAt), entry.shortCommit].filter(Boolean).join(' · ');
    button.append(top, title, sub);
    li.append(button);
    list.append(li);
  }
  $('historyMore').hidden = !historyNextCursor;
}

async function fetchVersionsPage({ cursor = null, append = false } = {}) {
  if (!projectDir) return;
  const dir = projectDir;
  const epoch = pageEpoch;
  const token = ++historyPageToken;
  const params = new URLSearchParams();
  params.set('limit', '30');
  if (historyQuery) params.set('query', historyQuery);
  if (cursor) params.set('cursor', cursor);
  if (!append) renderHistoryListLoading();
  try {
    const body = await api('/api/script/versions?' + params.toString());
    if (epoch !== pageEpoch || projectDir !== dir || token !== historyPageToken) return;
    versionsData = body.result; versionsProject = dir; versionsLoaded = true;
    const entries = body.result.entries ?? [];
    historyEntries = append ? [...historyEntries, ...entries] : entries;
    historyNextCursor = body.result.nextCursor ?? null;
    if (!append && historySelected && !historyEntries.some(entry => entry.commit === historySelected)) historySelected = null;
    renderVersionChip();
    renderHistoryList();
    if (!body.result.available) renderHistoryUnavailable();
  } catch (error) {
    if (epoch !== pageEpoch || projectDir !== dir || token !== historyPageToken) return;
    versionsData = { available: false, message: error.message, entries: [], total: 0, currentRevision: null, current: null };
    historyEntries = []; historyNextCursor = null;
    renderVersionChip(); renderHistoryList(); renderHistoryUnavailable();
  }
}

function renderHistoryUnavailable() {
  const message = versionsData?.message || '当前项目没有可用的版本历史。';
  $('historyTitle').textContent = '版本历史不可用';
  $('historyBadges').replaceChildren();
  $('historySummary').textContent = '';
  $('historyDiffBar').hidden = true;
  $('historyCompare').hidden = true; $('historyRawMode').hidden = true;
  $('historyTextMode').hidden = true; $('historyYamlMode').hidden = true;
  $('historyBody').replaceChildren(noteEl(message + ' 版本历史只读取项目自身的 Git 仓库；需要历史对比时请在对话中让 Agent 检查项目仓库。', 'warn'));
}

function renderHistoryEmpty() {
  $('historyTitle').textContent = '选择一个版本查看';
  $('historyBadges').replaceChildren();
  $('historySummary').textContent = '';
  $('historyDiffBar').hidden = true;
  $('historyCompare').hidden = true; $('historyRawMode').hidden = true;
  $('historyTextMode').hidden = true; $('historyYamlMode').hidden = true;
  $('historyBody').replaceChildren(noteEl('从左侧选择历史版本即可只读预览导演稿；可使用「与当前版对比」或选择任意两个版本进行结构化对比。'));
}

async function enterHistory(commit) {
  if (!projectDir) return;
  historyMode = true;
  historyCompare = false; historyDiff = null; historyRaw = false; historyDiffMode = 'structured';
  $('scriptDoc').hidden = true; $('scriptDetails').hidden = true;
  $('reviewToolbar').hidden = true; $('shotNavigation').hidden = true;
  $('historyLayout').hidden = false;
  renderVersionChip();
  historyQuery = '';
  $('historySearch').value = '';
  await fetchVersionsPage({ cursor: null, append: false });
  if (!historyMode) return;
  if (!versionsData?.available) { renderHistoryUnavailable(); return; }
  const target = commit && historyEntries.some(entry => entry.commit === commit)
    ? commit : (versionsData.currentCommit || historyEntries[0]?.commit);
  if (target) await selectHistoryVersion(target);
  else renderHistoryEmpty();
}

function exitHistory() {
  historyMode = false;
  historyCompare = false; historyDiff = null;
  $('historyLayout').hidden = true;
  $('scriptDoc').hidden = false;
  renderVersionChip();
  if (directorScript) renderReview();
  else void loadScript();
}

function versionOptionLabel(commit) {
  const entry = historyEntries.find(item => item.commit === commit);
  if (entry) return 'V' + (entry.revision ?? '?') + ' · ' + (entry.changeSummary || entry.summary || entry.shortCommit);
  if (commit === currentVersionCommit()) return '当前 V' + (versionsData?.currentRevision ?? '?') + ' · ' + commit.slice(0, 7);
  return commit.slice(0, 7);
}

function fillDiffSelect(select, value) {
  const commits = historyEntries.map(entry => entry.commit);
  const extra = [];
  for (const candidate of [currentVersionCommit(), value]) {
    if (candidate && !commits.includes(candidate) && !extra.includes(candidate)) extra.push(candidate);
  }
  select.replaceChildren(...[...commits, ...extra].map(commit => new Option(versionOptionLabel(commit), commit)));
  select.value = value;
}

function syncHistoryControls() {
  const detail = historyDetail;
  const currentCommit = currentVersionCommit();
  const compareAvailable = Boolean(currentCommit && detail && detail.commit !== currentCommit);
  const compareBtn = $('historyCompare');
  compareBtn.hidden = !compareAvailable && !historyCompare;
  compareBtn.textContent = historyCompare ? '退出对比' : '与当前版对比';
  compareBtn.setAttribute('aria-pressed', String(historyCompare));
  const rawBtn = $('historyRawMode');
  rawBtn.hidden = historyCompare || !detail;
  rawBtn.textContent = historyRaw ? '查看渲染稿' : '查看原文';
  rawBtn.setAttribute('aria-pressed', String(historyRaw));
  $('historyTextMode').hidden = !historyCompare;
  $('historyYamlMode').hidden = !historyCompare;
  $('historyTextMode').setAttribute('aria-pressed', String(historyDiffMode === 'text'));
  $('historyYamlMode').setAttribute('aria-pressed', String(historyDiffMode === 'yaml'));
  $('historyDiffBar').hidden = !historyCompare;
  $('historyBadges').hidden = !$('historyBadges').childNodes.length;
  if (historyCompare) {
    if (!historyDiffFrom) historyDiffFrom = historySelected || currentCommit || historyEntries[0]?.commit || '';
    if (!historyDiffTo) historyDiffTo = currentCommit || historyEntries[0]?.commit || '';
    fillDiffSelect($('diffFrom'), historyDiffFrom);
    fillDiffSelect($('diffTo'), historyDiffTo);
    $('diffChangesOnly').checked = historyChangesOnly;
  }
}

function defaultComparePair(commit) {
  const currentCommit = currentVersionCommit();
  const other = historyEntries.find(entry => entry.commit !== (currentCommit || commit))?.commit || commit;
  if (currentCommit && commit && commit !== currentCommit) return { from: commit, to: currentCommit };
  if (commit && currentCommit && commit === currentCommit) return { from: other, to: currentCommit };
  return { from: other || commit || '', to: currentCommit || commit || other || '' };
}

async function selectHistoryVersion(commit) {
  if (!commit) return;
  historySelected = commit;
  if (historyCompare) {
    const pair = defaultComparePair(commit);
    historyDiffFrom = pair.from; historyDiffTo = pair.to;
    historyDiff = null;
  } else {
    historyRaw = false;
    historyDiff = null;
  }
  renderHistoryList();
  const dir = projectDir;
  const epoch = pageEpoch;
  const token = ++historyDetailToken;
  $('historyTitle').textContent = '读取版本…';
  $('historyBadges').replaceChildren();
  $('historySummary').textContent = '';
  $('historyBody').replaceChildren();
  try {
    const body = await api('/api/script/version?commit=' + encodeURIComponent(commit));
    if (epoch !== pageEpoch || projectDir !== dir || token !== historyDetailToken) return;
    historyDetail = body.result;
    renderHistoryDetail();
  } catch (error) {
    if (epoch !== pageEpoch || projectDir !== dir || token !== historyDetailToken) return;
    historyDetail = null;
    $('historyTitle').textContent = '读取失败';
    $('historySummary').textContent = '';
    $('historyBody').replaceChildren(noteEl(error.message, 'warn'));
  }
}

function renderHistoryDetail() {
  const detail = historyDetail;
  if (!detail) return;
  syncHistoryControls();
  $('historyTitle').textContent = (detail.revision != null ? 'V' + detail.revision : '历史版本') + ' · ' + (detail.summary || detail.subject || detail.shortCommit);
  const badges = $('historyBadges');
  badges.replaceChildren();
  if (detail.current) badges.append(makeBadge('当前工作稿', 'current'));
  if (detail.published === true) badges.append(makeBadge('已发布', 'published'));
  else if (detail.published === false) badges.append(makeBadge('未发布', ''));
  if (detail.restoredFrom) badges.append(makeBadge('恢复来源：' + (detail.restoredFrom.revision != null ? 'V' + detail.restoredFrom.revision : '历史版本'), 'restore'));
  if (detail.conflict) badges.append(makeBadge('与当前修订号重复', 'warn'));
  if (detail.parseError) badges.append(makeBadge('旧格式', 'warn'));
  badges.hidden = !badges.childNodes.length;
  const summaryParts = [detail.shortCommit, formatDate(detail.committedAt), detail.author];
  if (detail.shotCount != null) summaryParts.push(detail.shotCount + ' 个镜头');
  if (detail.changedShotIds?.length) summaryParts.push('涉及镜头 ' + detail.changedShotIds.join('、'));
  if (detail.restoredFrom?.note) summaryParts.push('恢复备注：' + detail.restoredFrom.note);
  $('historySummary').textContent = summaryParts.filter(Boolean).join(' · ');
  if (historyCompare) {
    if (!historyDiff || historyDiff.from?.commit !== historyDiffFrom || historyDiff.to?.commit !== historyDiffTo) {
      void runHistoryDiff().catch(error => notice(error.message));
    } else {
      renderCompareBody();
    }
    return;
  }
  renderDetailBody(detail);
}

function unsyncedBlock() {
  const details = document.createElement('details');
  details.className = 'diff-panel';
  details.open = true;
  const summary = document.createElement('summary');
  summary.textContent = '当前工作稿有未同步修改（相对上次提交）';
  details.append(summary, renderDiffLines(versionsData.current?.dirtyDiff || '（没有可显示的差异内容）'));
  return details;
}

function renderDetailBody(detail) {
  const body = $('historyBody');
  body.replaceChildren();
  if (detail.parseError) body.append(noteEl('该历史版本使用旧格式或无法解析，只展示原始文本，不能作为恢复目标：' + detail.parseError, 'warn'));
  if (detail.conflict) body.append(noteEl('这个版本的修订号与当前相同，可能来自并行或旧分支；仅供参考。', 'warn'));
  if (detail.markdownSource === 'rebuilt') body.append(noteEl('该历史提交未保存 script.md，以下内容由历史 script.yaml 重建。' + (detail.markdownNote ? ' ' + detail.markdownNote : ''), 'accent'));
  else if (detail.markdownSource === 'raw') body.append(noteEl(detail.markdownNote || '仅能展示该历史版本的原始文本。', 'accent'));
  if (detail.current && versionsData?.current?.dirty) body.append(unsyncedBlock());
  const markdown = typeof detail.markdown === 'string' ? detail.markdown : '';
  if (historyRaw || detail.markdownSource === 'raw' || detail.parseError) {
    const pre = document.createElement('pre');
    pre.textContent = markdown || '（该版本没有可显示的导演稿文本）';
    body.append(pre);
  } else if (markdown.trim()) {
    const article = document.createElement('article');
    article.className = 'script-preview';
    article.innerHTML = renderMarkdown(markdown);
    body.append(article);
  } else {
    body.append(noteEl('该版本没有可显示的导演稿文本。'));
  }
  if (detail.markdownExtra) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = '旧导演稿中额外的手写文字';
    const pre = document.createElement('pre');
    pre.textContent = detail.markdownExtra;
    details.append(summary, pre);
    body.append(details);
  }
}

async function runHistoryDiff() {
  if (!historyCompare) { historyDiff = null; return; }
  if (!historyDiffFrom || !historyDiffTo) return;
  if (historyDiffFrom === historyDiffTo) {
    historyDiff = null;
    renderCompareBody();
    return;
  }
  const dir = projectDir;
  const epoch = pageEpoch;
  const token = ++historyDiffToken;
  $('historySummary').textContent = '正在对比版本…';
  $('historyBody').replaceChildren(noteEl('正在对比…'));
  try {
    const body = await api('/api/script/diff?from=' + encodeURIComponent(historyDiffFrom) + '&to=' + encodeURIComponent(historyDiffTo));
    if (epoch !== pageEpoch || projectDir !== dir || token !== historyDiffToken) return;
    historyDiff = body.result;
    renderCompareBody();
  } catch (error) {
    if (epoch !== pageEpoch || projectDir !== dir || token !== historyDiffToken) return;
    historyDiff = null;
    $('historySummary').textContent = '';
    $('historyBody').replaceChildren(noteEl('对比失败：' + error.message, 'warn'));
  }
}

function renderDiffLines(text) {
  const box = document.createElement('div');
  box.className = 'diff-lines';
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', '逐行差异');
  const value = String(text ?? '');
  if (!value.trim()) {
    const line = document.createElement('span');
    line.className = 'diff-line meta';
    line.textContent = '（没有差异内容）';
    box.append(line);
    return box;
  }
  for (const line of value.split(/\r?\n/)) {
    const span = document.createElement('span');
    let cls = 'diff-line';
    if (line.startsWith('@@')) cls += ' hunk';
    else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) cls += ' meta';
    else if (line.startsWith('+')) cls += ' add';
    else if (line.startsWith('-')) cls += ' del';
    span.className = cls;
    span.textContent = line || ' ';
    box.append(span);
  }
  return box;
}

function renderTokens(tokens, side) {
  const box = document.createElement('div');
  box.className = side === 'before' ? 'diff-before' : 'diff-after';
  for (const token of tokens ?? []) {
    if (!token || !token.text) continue;
    if (token.changed) {
      const span = document.createElement('span');
      span.className = side === 'before' ? 'tok-del' : 'tok-ins';
      span.textContent = token.text;
      box.append(span);
    } else {
      box.append(document.createTextNode(token.text));
    }
  }
  return box;
}

function renderFieldDiff(field) {
  const wrap = document.createElement('div');
  wrap.className = 'diff-field';
  const label = document.createElement('div');
  label.className = 'diff-label';
  label.textContent = (field.label ?? field.key) + (field.change && field.change !== 'unchanged' ? ' · ' + (changeLabels[field.change] ?? field.change) : '');
  wrap.append(label);
  if (field.inline && (field.inline.before?.length || field.inline.after?.length)) {
    if (field.change !== 'added' && field.inline.before?.length) wrap.append(renderTokens(field.inline.before, 'before'));
    if (field.change !== 'removed' && field.inline.after?.length) wrap.append(renderTokens(field.inline.after, 'after'));
    return wrap;
  }
  if (field.change !== 'added' && (field.change !== 'unchanged' || field.before)) {
    const before = document.createElement('div');
    before.className = 'diff-before';
    before.textContent = field.before === '' ? '（空）' : String(field.before ?? '');
    wrap.append(before);
  }
  if (field.change !== 'removed' && (field.change !== 'unchanged' || field.after)) {
    const after = document.createElement('div');
    after.className = 'diff-after';
    after.textContent = field.after === '' ? '（空）' : String(field.after ?? '');
    wrap.append(after);
  }
  return wrap;
}

function renderCompareBody() {
  const body = $('historyBody');
  body.replaceChildren();
  if (historyDiffFrom === historyDiffTo) {
    $('historySummary').textContent = '请选择两个不同的版本进行对比。';
    body.append(noteEl('选择的起点与终点是同一版本，请更换其中一个版本。'));
    return;
  }
  const diff = historyDiff;
  if (!diff) return;
  if (diff.from?.commit !== historyDiffFrom || diff.to?.commit !== historyDiffTo) return;
  const fromLabel = 'V' + (diff.from.revision ?? '?') + '（' + diff.from.shortCommit + '）';
  const toLabel = 'V' + (diff.to.revision ?? '?') + '（' + diff.to.shortCommit + '）';
  const stats = diff.stats ?? {};
  const statsText = diff.comparable
    ? '分镜 ' + stats.shotsBefore + ' → ' + stats.shotsAfter + ' · 时长 ' + stats.durationBefore + ' → ' + stats.durationAfter + ' 秒 · 修改 ' + stats.modified + ' · 新增 ' + stats.added + ' · 删除 ' + stats.removed + ' · 移位 ' + stats.moved
    : '无法结构化对比';
  $('historySummary').textContent = fromLabel + ' → ' + toLabel + ' · ' + statsText + (diff.notes?.length ? ' · ' + diff.notes.join('；') : '');

  const makePanel = title => {
    const section = document.createElement('section');
    section.className = 'diff-panel';
    const heading = document.createElement('h3');
    heading.textContent = title;
    section.append(heading);
    return section;
  };
  const appendFields = (panel, fields) => {
    const list = (fields ?? []).filter(field => !historyChangesOnly || field.change !== 'unchanged');
    for (const field of list) panel.append(renderFieldDiff(field));
    return list.length;
  };

  if (historyDiffMode === 'yaml' || historyDiffMode === 'text') {
    const panel = makePanel(historyDiffMode === 'yaml' ? '原始 YAML 逐行差异' : '导演稿逐行文本差异');
    panel.append(renderDiffLines(historyDiffMode === 'yaml' ? diff.yamlDiff : diff.textDiff));
    body.append(panel);
    return;
  }

  if (!diff.comparable) {
    body.append(noteEl('至少一个版本无法解析为结构化剧本，以下仅展示逐行文本对比。', 'warn'));
    const panel = makePanel('导演稿逐行文本差异');
    panel.append(renderDiffLines(diff.textDiff));
    body.append(panel);
  } else {
    const overview = makePanel('概览');
    if (appendFields(overview, diff.overview?.fields)) body.append(overview);

    const anchors = diff.anchors?.items ?? [];
    const exclusions = diff.anchors?.exclusions ?? [];
    if (anchors.length || exclusions.length) {
      const panel = makePanel('角色与场景');
      for (const item of anchors) {
        const node = document.createElement('div');
        node.className = 'diff-item';
        const head = document.createElement('div');
        head.className = 'diff-item-head';
        head.append(document.createTextNode((item.name ?? item.id) + '（' + (item.kind ?? 'anchor') + ' · ' + item.id + '）'), changeBadge(item.change));
        const meta = document.createElement('div');
        meta.className = 'diff-item-meta';
        meta.textContent = [item.summary, item.referencedBy?.length ? '被这些镜头引用：' + item.referencedBy.join('、') : null].filter(Boolean).join(' · ');
        node.append(head);
        if (meta.textContent) node.append(meta);
        appendFields(node, item.fields);
        panel.append(node);
      }
      for (const item of exclusions) {
        const node = document.createElement('div');
        node.className = 'diff-item';
        const head = document.createElement('div');
        head.className = 'diff-item-head';
        head.append(document.createTextNode('排除项 ' + item.id), changeBadge(item.change));
        node.append(head);
        appendFields(node, item.fields);
        panel.append(node);
      }
      body.append(panel);
    }

    const shotItems = (diff.shots?.items ?? []).filter(shot => !historyChangesOnly || shot.change !== 'unchanged');
    if (shotItems.length) {
      const panel = makePanel('分镜');
      for (const shot of shotItems) {
        const node = document.createElement('div');
        node.className = 'diff-item';
        const head = document.createElement('div');
        head.className = 'diff-item-head';
        const title = shot.titleBefore || shot.titleAfter;
        head.append(document.createTextNode('镜头 ' + shot.shotId + (title ? ' · ' + title : '')), changeBadge(shot.change));
        const meta = document.createElement('div');
        meta.className = 'diff-item-meta';
        const parts = [];
        if (shot.moved) parts.push('位置：第 ' + (shot.indexBefore != null ? shot.indexBefore + 1 : '—') + ' 位 → 第 ' + (shot.indexAfter != null ? shot.indexAfter + 1 : '—') + ' 位');
        if (shot.engineBefore && shot.engineAfter && shot.engineBefore !== shot.engineAfter) parts.push('引擎：' + shot.engineBefore + ' → ' + shot.engineAfter);
        else if (shot.engineAfter || shot.engineBefore) parts.push('引擎：' + (shot.engineAfter ?? shot.engineBefore));
        if (shot.summary) parts.push(shot.summary);
        meta.textContent = parts.join(' · ');
        node.append(head);
        if (meta.textContent) node.append(meta);
        appendFields(node, shot.fields);
        if (!historyChangesOnly && shot.unchangedFields?.length) {
          const unchanged = document.createElement('div');
          unchanged.className = 'diff-item-meta';
          unchanged.textContent = '未变化字段：' + shot.unchangedFields.join('、');
          node.append(unchanged);
        }
        panel.append(node);
      }
      if ((diff.shots.orderBefore ?? []).join(',') !== (diff.shots.orderAfter ?? []).join(',')) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = '查看镜头顺序变化';
        const pre = document.createElement('pre');
        pre.textContent = '之前：' + (diff.shots.orderBefore ?? []).join(' → ') + '\n之后：' + (diff.shots.orderAfter ?? []).join(' → ');
        details.append(summary, pre);
        panel.append(details);
      }
      body.append(panel);
    }

    const postGroups = (diff.post ?? []).filter(group => (group.fields ?? []).some(field => !historyChangesOnly || field.change !== 'unchanged'));
    if (postGroups.length) {
      const panel = makePanel('声音与字幕');
      for (const group of postGroups) {
        const node = document.createElement('div');
        node.className = 'diff-item';
        const head = document.createElement('div');
        head.className = 'diff-item-head';
        head.textContent = group.label ?? group.key;
        node.append(head);
        appendFields(node, group.fields);
        panel.append(node);
      }
      body.append(panel);
    }

    const metadata = makePanel('制作参数');
    if (appendFields(metadata, diff.metadata?.fields)) body.append(metadata);
  }

  const related = diff.relatedFiles ?? [];
  if (related.length || diff.relatedNote) {
    const panel = document.createElement('section');
    panel.className = 'diff-panel';
    const heading = document.createElement('h3');
    heading.textContent = '关联文件';
    panel.append(heading);
    if (diff.relatedNote) {
      const note = document.createElement('p');
      note.className = 'diff-item-meta';
      note.textContent = diff.relatedNote;
      panel.append(note);
    }
    if (related.length) {
      const list = document.createElement('ul');
      list.className = 'related-list';
      const categoryLabels = { code: '代码', composition: '合成', other: '其他' };
      for (const file of related) {
        const li = document.createElement('li');
        li.append(makeBadge(categoryLabels[file.category] ?? file.category ?? '文件', ''));
        const code = document.createElement('code');
        code.textContent = file.path;
        li.append(code);
        const metaText = [file.kind, file.shotId].filter(Boolean).join(' · ');
        if (metaText) {
          const meta = document.createElement('span');
          meta.className = 'muted';
          meta.textContent = metaText;
          li.append(meta);
        }
        list.append(li);
      }
      panel.append(list);
    } else {
      const empty = document.createElement('p');
      empty.className = 'diff-item-meta';
      empty.textContent = '没有关联文件变化。';
      panel.append(empty);
    }
    body.append(panel);
  } else if (!historyChangesOnly || diff.comparable) {
    const panel = document.createElement('section');
    panel.className = 'diff-panel';
    const heading = document.createElement('h3');
    heading.textContent = '关联文件';
    panel.append(heading);
    const empty = document.createElement('p');
    empty.className = 'diff-item-meta';
    empty.textContent = '两个版本的剧本改动没有关联的代码或合成文件变化。';
    panel.append(empty);
    body.append(panel);
  }
}

// ---------------------------------------------------------------- environment (read-only)

function renderEnvReport(report) {
  envReport = report;
  const summary = report.summary ?? {};
  const overall = envOverallLabels[summary.overall] ?? summary.overall ?? '未知';
  $('envOverall').textContent = overall;
  $('envOverall').className = 'pill ' + (summary.overall === 'ready' ? 'ok' : summary.overall === 'partial' ? 'reusable' : summary.overall === 'unknown' ? 'unknown' : 'missing');
  $('envSummaryPill').textContent = overall;
  $('envSummaryPill').className = $('envOverall').className;
  $('envHeadline').textContent = summary.headline ?? '';
  $('envSummaryText').textContent = (summary.headline ?? '') + (report.generatedAt ? ' · 最近回填 ' + new Date(report.generatedAt).toLocaleString() : '');
  const blocking = $('envBlocking');
  blocking.replaceChildren();
  const featureLabels = Object.fromEntries((report.features ?? []).map(item => [item.id, item.label]));
  const issues = [];
  for (const id of summary.blockedFeatures ?? []) issues.push('阻塞：' + (featureLabels[id] ?? id));
  for (const id of summary.optionalMissing ?? []) issues.push('可选未就绪：' + (featureLabels[id] ?? id));
  for (const action of (report.nextActions ?? []).slice(0, 6)) issues.push((featureLabels[action.feature] ?? action.feature) + ' · ' + (envStatusLabels[action.status] ?? action.status) + ' · ' + action.label);
  if (!issues.length && !report.features?.length) issues.push('可在对话中让 Agent 核查并回填已有工具与环境。');
  for (const text of issues) {
    const li = document.createElement('li');
    li.textContent = text;
    blocking.append(li);
  }
  const box = $('envFeatures');
  box.replaceChildren();
  if (!report.features?.length) {
    const empty = document.createElement('p');
    empty.className = 'env-meta';
    empty.textContent = '尚无核查结果。请在对话中让 Agent 核查环境并回填结果，页面只读展示回填内容。';
    box.append(empty);
    return;
  }
  for (const item of report.features ?? []) {
    const detail = document.createElement('details');
    detail.className = 'env-item';
    const summaryEl = document.createElement('summary');
    const nameEl = document.createElement('strong');
    nameEl.textContent = item.label;
    const pill = document.createElement('span');
    pill.className = 'pill ' + item.status;
    pill.textContent = envStatusLabels[item.status] ?? item.status;
    const note = document.createElement('span');
    note.className = 'muted';
    note.textContent = item.summary + (item.optional ? ' · 可选' : '');
    summaryEl.append(nameEl, pill, note);
    detail.append(summaryEl);
    const body = document.createElement('div');
    body.className = 'env-item-body';
    const impact = document.createElement('p');
    impact.className = 'muted';
    impact.textContent = '影响：' + (item.impact ?? '—');
    body.append(impact);
    for (const check of item.checks ?? []) {
      const row = document.createElement('div');
      row.className = 'env-check';
      const head = document.createElement('div');
      head.className = 'row';
      const label = document.createElement('strong');
      label.textContent = check.label;
      const badge = document.createElement('span');
      badge.className = 'pill ' + check.status;
      badge.textContent = envStatusLabels[check.status] ?? check.status;
      head.append(label, badge);
      if (check.required === false) {
        const optional = document.createElement('span');
        optional.className = 'pill';
        optional.textContent = '可选';
        head.append(optional);
      }
      row.append(head);
      const location = document.createElement('div');
      location.className = 'path';
      location.textContent = [check.path, check.version].filter(Boolean).join(' · ');
      if (location.textContent) row.append(location);
      if (check.detail) {
        const desc = document.createElement('div');
        desc.textContent = check.detail;
        row.append(desc);
      }
      if (check.action) {
        const action = document.createElement('div');
        action.textContent = '下一步：' + check.action;
        row.append(action);
      }
      const stamp = document.createElement('div');
      stamp.className = 'env-meta';
      stamp.textContent = '最近检测：' + (check.lastCheckedAt ?? report.generatedAt ?? '—');
      row.append(stamp);
      body.append(row);
    }
    detail.append(body);
    box.append(detail);
  }
}

async function loadEnvironment(epoch = pageEpoch) {
  try {
    const report = await api('/api/env/findings');
    if (epoch !== pageEpoch) return;
    renderEnvReport(report);
  } catch (error) {
    if (epoch !== pageEpoch) return;
    $('envHeadline').textContent = '环境检测失败：' + error.message;
    $('envSummaryText').textContent = '环境检测失败：' + error.message;
  }
}

async function selectTab(target) {
  selectedView = target.getAttribute('aria-controls');
  for (const tab of tabs) {
    const selected = tab === target;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !selected;
  }
  await loadView();
  if (selectedView === 'env') await loadEnvironment(pageEpoch);
}

async function switchProject(target) {
  saveReviewPref(projectDir);
  const epoch = ++pageEpoch;
  pickerForced = false;
  projectDir = '';
  resetProjectView('');
  $('projectState').textContent = '切换中…';
  $('projectPath').textContent = target ?? '未绑定项目';
  $('projectPicker').hidden = true;
  try {
    await post('/api/settings', { projectDir: target });
    if (epoch !== pageEpoch) return;
    notice(target ? '已切换项目；旧审批已作废，旧轮询已停止' : '已清除当前工作区项目绑定');
    await refresh(epoch);
    await loadEnvironment(epoch);
  } catch (error) {
    if (epoch !== pageEpoch) return;
    notice('切换失败：' + error.message);
    await refresh(epoch);
  }
}

async function openSwitchPicker() {
  const epoch = pageEpoch;
  try {
    const data = await api('/api/projects');
    if (epoch !== pageEpoch) return;
    pickerForced = true;
    renderPicker({
      state: data.state, current: data.projectDir ?? projectDir, candidates: data.candidates ?? [],
      diagnostics: data.diagnostics ?? [], legacyHint: data.legacyHint ?? null, forced: true,
    });
    $('projectPicker').hidden = false;
    $('projectPicker').scrollIntoView({ block: 'nearest' });
  } catch (error) { notice(error.message); }
}

const tabs = [...document.querySelectorAll('[role=tab]')];

$('reviewSection').addEventListener('change', event => {
  reviewSection = event.target.value;
  if (reviewSection === 'auto') selectedShot = null;
  saveReviewPref(projectDir);
  renderReview();
});
$('reviewShot').addEventListener('change', event => {
  selectedShot = event.target.value;
  saveReviewPref(projectDir);
  renderReview();
});
$('diffFrom').addEventListener('change', event => {
  historyDiffFrom = event.target.value;
  historyDiff = null;
  void runHistoryDiff().catch(error => notice(error.message));
});
$('diffTo').addEventListener('change', event => {
  historyDiffTo = event.target.value;
  historyDiff = null;
  void runHistoryDiff().catch(error => notice(error.message));
});
$('diffChangesOnly').addEventListener('change', event => {
  historyChangesOnly = event.target.checked;
  if (historyCompare && historyDiff) renderCompareBody();
});
$('historySearch').addEventListener('input', event => {
  historyQuery = event.target.value.trim();
  if (historySearchTimer) clearTimeout(historySearchTimer);
  historySearchTimer = setTimeout(() => {
    historySearchTimer = null;
    void fetchVersionsPage({ cursor: null, append: false }).then(async () => {
      if (!historyMode || !versionsData?.available) return;
      const target = historySelected && historyEntries.some(entry => entry.commit === historySelected)
        ? historySelected : historyEntries[0]?.commit;
      if (target) await selectHistoryVersion(target);
      else renderHistoryEmpty();
    }).catch(error => notice(error.message));
  }, 260);
});

document.querySelector('[role=tablist]').addEventListener('keydown', event => {
  const index = tabs.indexOf(event.target);
  if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const focus = { Home: 0, End: tabs.length - 1, ArrowLeft: (index + tabs.length - 1) % tabs.length,
    ArrowRight: (index + 1) % tabs.length }[event.key];
  tabs[focus].focus();
  void selectTab(tabs[focus]).catch(error => notice(error.message));
});

document.addEventListener('click', async event => {
  const target = event.target.closest('button');
  if (!target) return;
  try {
    if (tabs.includes(target)) await selectTab(target);
    else if (target.dataset.openTab) {
      const tab = tabs.find(item => item.getAttribute('aria-controls') === target.dataset.openTab);
      if (tab) await selectTab(tab);
    }
    else if (target.dataset.selectProject) await switchProject(target.dataset.selectProject);
    else if (target.id === 'switchProject') await openSwitchPicker();
    else if (target.id === 'pickerCancel') {
      pickerForced = false;
      if (settingsCache) renderPickerFromSettings(settingsCache);
      $('projectPicker').hidden = Boolean(projectDir);
    } else if (target.id === 'pickerClear') {
      await switchProject(null);
    } else if (target.id === 'versionChip') {
      if (historyMode) exitHistory();
      else await enterHistory();
    } else if (target.id === 'historyExit') {
      exitHistory();
    } else if (target.id === 'historyMore') {
      if (historyNextCursor) await fetchVersionsPage({ cursor: historyNextCursor, append: true });
    } else if (target.dataset.historyCommit) {
      if (historyCompare) {
        const commit = target.dataset.historyCommit;
        const currentCommit = currentVersionCommit();
        if (currentCommit && commit !== currentCommit) { historyDiffFrom = commit; historyDiffTo = currentCommit; }
        else {
          historyDiffTo = commit;
          historyDiffFrom = historyEntries.find(entry => entry.commit !== commit)?.commit || historyDiffFrom;
          if (historyDiffFrom === historyDiffTo) historyDiffFrom = currentCommit && currentCommit !== commit ? currentCommit : historyDiffFrom;
        }
      }
      await selectHistoryVersion(target.dataset.historyCommit);
    } else if (target.id === 'historyCompare') {
      if (!historyMode) return;
      historyCompare = !historyCompare;
      historyDiff = null;
      if (historyCompare) {
        const pair = defaultComparePair(historySelected || currentVersionCommit());
        historyDiffFrom = pair.from; historyDiffTo = pair.to;
        historyDiffMode = 'structured';
        if (historyDetail) renderHistoryDetail();
        else void runHistoryDiff();
      } else if (historyDetail) {
        renderHistoryDetail();
      }
    } else if (target.id === 'historyRawMode') {
      historyRaw = !historyRaw;
      if (historyDetail) renderHistoryDetail();
    } else if (target.id === 'historyTextMode') {
      historyDiffMode = historyDiffMode === 'text' ? 'structured' : 'text';
      syncHistoryControls();
      if (historyDiff) renderCompareBody();
    } else if (target.id === 'historyYamlMode') {
      historyDiffMode = historyDiffMode === 'yaml' ? 'structured' : 'yaml';
      syncHistoryControls();
      if (historyDiff) renderCompareBody();
    } else if (target.id === 'diffSwap') {
      const swap = historyDiffFrom; historyDiffFrom = historyDiffTo; historyDiffTo = swap;
      historyDiff = null;
      syncHistoryControls();
      await runHistoryDiff();
    } else if (target.dataset.reviewShot) {
      if (historyMode) exitHistory();
      reviewSection = 'shots';
      selectedShot = target.dataset.reviewShot;
      saveReviewPref(projectDir);
      if (selectedView !== 'script') {
        const scriptTab = tabs.find(tab => tab.getAttribute('aria-controls') === 'script');
        if (scriptTab) selectTab(scriptTab);
      }
      renderReview();
      $('reviewShot').focus();
    } else if (['previousShot', 'nextShot'].includes(target.id)) {
      const select = $('reviewShot');
      const index = select.selectedIndex + (target.id === 'previousShot' ? -1 : 1);
      if (index < 0 || index >= select.options.length) return;
      selectedShot = select.options[index].value;
      saveReviewPref(projectDir);
      renderReview();
    } else if (target.id === 'refresh') {
      versionsLoaded = false;
      await refresh(pageEpoch);
      await loadEnvironment(pageEpoch);
      if (selectedView === 'script' && historyMode && projectDir) await enterHistory(historySelected || undefined);
    }
  } catch (error) { notice(error.message); }
});

function recheckWorkspace() {
  if (!document.hidden) void syncWorkspace().catch(error => notice(error.message));
}
recheckWorkspace();
addEventListener('focus', async () => {
  await syncWorkspace().catch(error => notice(error.message));
  if (workspaceKey && selectedView === 'env') await loadEnvironment(pageEpoch);
});
document.addEventListener('visibilitychange', recheckWorkspace);
setInterval(() => { if (workspaceKey !== pageKey) recheckWorkspace(); }, 2500);
const preferences = window.miniapp?.host?.ui?.subscribe?.(({ theme }) => {
  document.documentElement.dataset.theme = theme;
});
addEventListener('pagehide', () => preferences?.dispose(), { once: true });
