import { renderMarkdown } from './markdown.mjs';
import { splitDirectorScript } from './director-review.mjs';
import { classifyAsset, organizeAssets } from './media-groups.mjs';

const $ = id => document.getElementById(id);
const notice = text => { const el = $('notice'); if (el) el.textContent = text ?? ''; };

const WORKSPACE_HEADER = 'x-mvw-workspace';
let workspaceKey = null;
let workspaceLabel = '';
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

const pageKey = 'ephemeral:' + Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
async function currentWorkspace() {
  const chat = await window.miniapp?.session?.get?.();
  const dir = typeof chat?.workspaceDir === 'string' ? chat.workspaceDir.trim() : '';
  if (dir && /^(?:[a-z]:[\\/]|\/|\\\\)/i.test(dir)) return { key: dir, label: dir };
  const id = chat?.sessionId ?? chat?.chatId ?? chat?.id;
  return {
    key: id ? 'ephemeral:session-' + encodeURIComponent(String(id)) : pageKey,
    label: '未识别工作区：仅本次会话有效',
  };
}

// ======================== App State ========================

let lastStatus = null;
let lastStatusSig = '';
let projectDir = '';
let settingsCache = null;
let selectedView = 'overview';
let nextAction = null;
let directorScript = null;
let assetsView = null;
let mediaTimeline = null;
let pageEpoch = 0;
let pickerForced = false;
let envReport = null;

// Unified Viewer State
let unifiedShots = [];
let timelineModel = { segments: [], totalSec: 0 };
let currentMasterItem = null;
let selectedFilmId = '__master__'; // '__master__' or shotId
let masterActiveShotId = null;     // live shot currently playing inside Master
let currentTimelineSec = 0;        // exact timestamp currently on timeline scrubber
let pendingShotSeekSec = null;     // seek offset when scrubbing across shots
let timelineScrubbing = false;
let stageOverrideAsset = null;     // { kind, asset, title, meta } when previewing anchor/audio/history from Dock
let renderedStageMediaKey = '';
let dockTab = 'filmstrip';         // 'filmstrip' | 'references' | 'audio' | 'history'
let filmFilter = 'all';            // 'all' | 'ai' | 'code'
let audioFilter = 'all';           // 'all' | 'voices' | 'music' | 'subtitles'
let historyFilter = 'all';         // 'all' | 'master' | 'shot' | 'audio'
let scriptChapter = 'full_script'; // 'full_script' | 'shot' | 'summary' | 'visual' | 'audio' | 'post' | 'notes' | 'full'
let chapterPage = 0;               // sub-page inside multi-section chapters (zero scroll!)
let corkboardOpen = false;
let corkFilter = 'all';
let corkPage = 0;
const CORK_PAGE_SIZE = 6;
let thumbObserver = null;

// Version History State (Secondary View)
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

let copyToastTimer = null;

// ======================== Labels & Maps ========================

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
  BLOCKED_BY_HUMAN_CHECKPOINT: '有确认项等你决定，可点击右上快捷话术复制到对话发给 Agent。',
  WORKER_REQUIRED: '有后台制作任务可以继续执行，去对话里告诉 Agent「继续下一步」。',
  TICKET_READY: '当前工单已就绪，去对话里让 Agent 接着推进。',
  HUMAN_DOC_EDIT_DETECTED: '导演稿有改动，去对话里让 Agent 同步剧本。',
  UNKNOWN_JOB_LOCKED: '有生成任务尚未核实，先在对话里让 Agent 核查。',
  EXTERNAL_SCRIPT_REQUIRED: '还没有剧本，去对话里让 Agent 导入或创作剧本。',
  RELEASED: '完整成片已交付！可直接点击底部胶片带第一位「★ 完整成片」或时间轴任意镜段查看。',
};
const nextHints = {
  BLOCKED_BY_HUMAN_CHECKPOINT: '页面只读不扣费，确认或修改意见发给对话 Agent 即可。',
  WORKER_REQUIRED: '在对话里说「继续下一步」。',
  TICKET_READY: '在对话里说「继续处理当前工单」。',
  HUMAN_DOC_EDIT_DETECTED: '在对话里说「同步导演稿」。',
  UNKNOWN_JOB_LOCKED: '在对话里说「核实未确认的任务」。',
  EXTERNAL_SCRIPT_REQUIRED: '在对话里说「导入剧本」，或直接描述你想拍什么。',
  RELEASED: '如需精修某一镜，点击右侧「复制：改这镜」即可。',
};
const journeyPhases = [
  { id: 'script', name: '剧本', match: step => ['script', 'script_checkpoint', 'script_sync', 'script_sync_from_md'].includes(step.stage) },
  { id: 'references', name: '定妆', match: step => ['references', 'references_author', 'references_checkpoint', 'images', 'style_checkpoint'].includes(step.stage) },
  { id: 'shots', name: '镜头', match: step => step.stage === 'shot' || ['video_prompt', 'video_submit', 'video_poll', 'media_qa', 'shot_review', 'code_video_author', 'code_render', 'human_checkpoint', 'tail', 'video_regeneration'].includes(step.stage) },
  { id: 'audio', name: '配音配乐', match: step => ['audio', 'tts', 'bgm', 'asr'].includes(step.stage) },
  { id: 'master', name: '后期与总剪辑', match: step => ['master', 'master_composition', 'master_render', 'vsr', 'upscale_shot', 'upscale', 'interpolate', 'interpolate_master'].includes(step.stage) },
  { id: 'release', name: '交付', match: step => ['release', 'release_checkpoint', 'released'].includes(step.stage) },
];
const envStatusLabels = {
  ok: '就绪', reusable: '可复用', missing: '缺失', incompatible: '版本不兼容', path_error: '路径错误',
  service_offline: '服务未启动', unknown: '无法判断', unchecked: '未检查',
};
const envOverallLabels = { ready: '全部就绪', partial: '有待处理项', blocked: '有缺项', unknown: '待核查' };
const changeLabels = {
  added: '新增', removed: '删除', modified: '修改', moved: '移位', 'moved-modified': '移位并修改', unchanged: '未变化',
};
const isShotStep = step => Boolean(step?.shotId);

// ======================== Theme & Utilities ========================

function applyTheme(theme) {
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}
try {
  const saved = localStorage.getItem('mvw.theme');
  if (saved === 'dark' || saved === 'light') applyTheme(saved);
} catch { /* ignore */ }

function toggleTheme() {
  const isDark = document.documentElement.dataset.theme === 'dark'
    || (!document.documentElement.dataset.theme && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  const next = isDark ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem('mvw.theme', next); } catch { /* ignore */ }
}

function showToast(message) {
  const toast = $('copyToast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add('is-visible');
  if (copyToastTimer) clearTimeout(copyToastTimer);
  copyToastTimer = setTimeout(() => { toast.classList.remove('is-visible'); copyToastTimer = null; }, 2400);
}

async function copyPrompt(text) {
  const content = String(text ?? '').trim();
  if (!content) return;
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(content);
    else throw new Error('fallback');
  } catch {
    const area = document.createElement('textarea');
    area.value = content;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    area.remove();
  }
  showToast('已复制话术，去对话里粘贴发给 Agent');
}

function isMediaPlaying() {
  for (const el of document.querySelectorAll('video, audio')) {
    if (!el.paused && !el.ended && el.readyState > 0) return true;
  }
  return false;
}

function assetMediaSrc(asset) {
  return '/api/media?assetId=' + encodeURIComponent(asset.id) + '&workspace=' + encodeURIComponent(workspaceKey);
}

function formatDuration(seconds) {
  const v = Number(seconds);
  if (!Number.isFinite(v) || v <= 0) return '';
  const total = Math.round(v);
  if (total < 60) return total + 's';
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}

function formatClock(seconds) {
  const v = Math.max(0, Number(seconds) || 0);
  const m = Math.floor(v / 60);
  const s = Math.floor(v % 60);
  return m + ':' + String(s).padStart(2, '0');
}

function assetBaseName(localPath) {
  const value = String(localPath ?? '').replace(/\\/g, '/');
  const idx = value.lastIndexOf('/');
  return idx < 0 ? value : value.slice(idx + 1);
}

function stripMdInline(text) {
  return String(text ?? '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// ======================== Workspace Sync & Reset ========================

let checkingWorkspace = false;
async function syncWorkspace() {
  if (checkingWorkspace) return;
  checkingWorkspace = true;
  try {
    const next = await currentWorkspace().catch(() => ({ key: pageKey, label: '未识别工作区' }));
    if (workspaceKey === next.key) return;
    settingsCache = null;
    pickerForced = false;
    $('projectState').textContent = '切换中…';
    $('projectPath').textContent = '未绑定项目';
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

function resetProjectView(dir) {
  lastStatus = null;
  lastStatusSig = '';
  nextAction = null;
  directorScript = null;
  assetsView = null;
  mediaTimeline = null;
  unifiedShots = [];
  timelineModel = { segments: [], totalSec: 0 };
  currentMasterItem = null;
  selectedFilmId = '__master__';
  masterActiveShotId = null;
  currentTimelineSec = 0;
  pendingShotSeekSec = null;
  timelineScrubbing = false;
  stageOverrideAsset = null;
  renderedStageMediaKey = '';
  dockTab = 'filmstrip';
  filmFilter = 'all';
  audioFilter = 'all';
  historyFilter = 'all';
  scriptChapter = 'full_script';
  chapterPage = 0;
  corkboardOpen = false;
  corkFilter = 'all';
  corkPage = 0;

  versionsData = null; versionsProject = ''; versionsLoaded = false;
  historyMode = false; historyEntries = []; historyNextCursor = null; historyQuery = '';
  historySelected = null; historyDetail = null; historyDiff = null; historyCompare = false;
  historyDiffFrom = ''; historyDiffTo = ''; historyRaw = false; historyDiffMode = 'structured';
  historyChangesOnly = true; historyDetailToken++; historyDiffToken++; historyPageToken++;
  if (historySearchTimer) { clearTimeout(historySearchTimer); historySearchTimer = null; }

  $('corkboardOverlay').hidden = true;
  $('historyLayout').hidden = true;
  $('historyList').replaceChildren();
  $('historyMeta').textContent = '';
  $('historyTitle').textContent = '选择一个版本查看';
  $('historyBadges').replaceChildren();
  $('historySummary').textContent = '';
  $('historyBody').replaceChildren();
  $('historyDiffBar').hidden = true;
  $('historySearch').value = '';
  $('versionChip').hidden = true;
  $('versionChip').textContent = '';
  $('versionChip').setAttribute('aria-pressed', 'false');

  $('journey').hidden = true;
  $('journeyPhases').replaceChildren();
  $('journeyNow').textContent = '';
  $('steps').replaceChildren();
  $('allSteps').hidden = true;
  $('progressWrap').hidden = true;
  $('progressFill').style.width = '0%';
  $('progressPercent').textContent = '';
  $('progressCount').textContent = '';
  $('quickPrompts').replaceChildren();
  $('currentStage').textContent = dir ? '加载中' : '等待项目';
  $('budget').textContent = dir ? '加载中…' : '在 MiniMax Code 对话中创建或打开项目后显示进度';
  $('filmTimelineWrap').hidden = true;
  $('filmstrip').replaceChildren();
  $('media').replaceChildren();
  $('filmstripStats').textContent = '';
  $('scriptDoc').textContent = dir ? '正在加载剧本…' : '选择项目后即可在这里零滚动阅读剧本。';
  $('scriptDetails').hidden = true;
  $('scriptShotHeader').hidden = true;
  renderNext(null);
  syncOverlayVisibility();
}

function syncToggleButtonStates() {
  const switchBtn = $('switchProject');
  if (switchBtn) switchBtn.setAttribute('aria-pressed', String(Boolean(pickerForced && !$('projectPicker').hidden)));
  const corkBtn = $('filmstripCorkboardBtn');
  if (corkBtn) corkBtn.setAttribute('aria-pressed', String(Boolean(corkboardOpen)));
  const stepsBtn = $('toggleStepsBtn');
  if (stepsBtn) stepsBtn.setAttribute('aria-pressed', String(Boolean(!$('allSteps').hidden && $('allSteps').open)));
}

function syncOverlayVisibility() {
  const hasProject = Boolean(projectDir && settingsCache?.engineReady);
  $('starterCard').hidden = hasProject;
  $('progressRibbon').hidden = !hasProject;
  const showMain = hasProject && !corkboardOpen && !historyMode;
  $('viewerMain').hidden = !showMain;
  $('filmstripCard').hidden = !hasProject || historyMode;
  $('corkboardOverlay').hidden = !hasProject || !corkboardOpen || historyMode;
  $('historyLayout').hidden = !hasProject || !historyMode;
  syncToggleButtonStates();
}

// ======================== Project Picker & Settings ========================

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
    ? '选择要切换的视频项目；切换后工作台自动刷新为该项目的成片、剧本与素材。'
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
    button.type = 'button';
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
    legacy.textContent = '迁移提示：旧版全局项目路径 ' + info.legacyHint.path + ' 已停用。' + (info.legacyHint.message ?? '');
  } else legacy.hidden = true;
  $('pickerCancel').hidden = !forced;
  $('pickerClear').hidden = !(forced || info.current);
}

function renderPickerFromSettings(settings) {
  if (projectDir && !pickerForced) { $('projectPicker').hidden = true; return; }
  if (!pickerForced && settings.resolution?.state === 'none' && !(settings.resolution?.diagnostics?.length)) {
    $('projectPicker').hidden = true;
    return;
  }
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
  $('engineState').textContent = settings.engineReady ? '引擎就绪' : '引擎未就绪';
  $('engineState').className = 'pill ' + (settings.engineReady ? 'done' : 'blocked');
  $('engineState').hidden = Boolean(settings.engineReady);
  $('workspaceState').textContent = '工作区：' + (settings.workspace?.label ?? workspaceLabel ?? '未识别工作区');
  const nextDir = settings.projectDir ?? '';
  if (nextDir !== projectDir) {
    projectDir = nextDir;
    resetProjectView(projectDir);
  }
  $('projectState').textContent = settings.project?.title || settings.project?.name
    || (projectDir ? projectDir.split(/[\\/]/).filter(Boolean).at(-1) : 'MiniReel');
  $('projectPath').textContent = projectDir || '未绑定项目';
  $('projectPath').title = projectDir || '';
  renderPickerFromSettings(settings);
  if (settings.engineError) notice('引擎错误：' + settings.engineError.message + '（可在「环境」查看详情）');
  else if (settings.generationModeOverridden) notice('工作台固定使用宿主模式运行。');
  else notice('');
  syncOverlayVisibility();
  return settings;
}

// ======================== Progress Ribbon & Quick Prompts ========================

function phaseStatusOf(steps) {
  if (!steps.length) return 'pending';
  if (steps.some(step => step.status === 'in_progress')) return 'in_progress';
  if (steps.some(step => step.status === 'blocked')) return 'blocked';
  if (steps.every(step => step.status === 'done')) return 'done';
  return 'in_progress';
}

function phaseCountText(phase, steps) {
  if (!steps.length) return '待开始';
  if (phase.id === 'shots') {
    const shots = steps.filter(isShotStep);
    const doneShots = shots.filter(step => step.status === 'done').length;
    if (shots.length) return doneShots + '/' + shots.length;
  }
  const done = steps.filter(step => step.status === 'done').length;
  return done + '/' + steps.length;
}

function groupPhases(items) {
  const shotSteps = items.filter(isShotStep);
  const rest = items.filter(step => !isShotStep(step));
  return journeyPhases.map(phase => ({
    phase,
    steps: phase.id === 'shots' ? shotSteps : rest.filter(step => phase.match(step)),
  }));
}

function buildQuickPrompts(status, next) {
  const stage = status?.stage ?? '';
  const code = next?.code ?? '';
  if (stage === 'script_checkpoint') {
    return [
      { label: '复制：通过剧本', prompt: '我看完剧本了，确认通过，请继续下一步生成定妆与参考图。', primary: true },
      { label: '复制：改剧本', prompt: '剧本我先提一点修改意见：', primary: false },
    ];
  }
  if (stage === 'references_checkpoint' || stage === 'style_checkpoint') {
    return [{ label: '复制：确认定妆', prompt: '定妆图和视觉风格确认通过，请继续生成镜头。', primary: true }];
  }
  if (stage === 'human_checkpoint' || stage === 'code_qa_failed') {
    const activeId = activeScriptShotId();
    const shotHint = activeId ? '镜头 ' + activeId : '当前镜头';
    return [
      { label: '复制：审核通过', prompt: '镜头我看完了，全部审核通过，继续下一步。', primary: true },
      { label: '复制：改这镜', prompt: '帮我重新调整 ' + shotHint + '：', primary: false },
    ];
  }
  if (stage === 'release_checkpoint') {
    return [{ label: '复制：确认交付', prompt: '完整成片我检查过了，确认发布交付！', primary: true }];
  }
  if (code === 'HUMAN_DOC_EDIT_DETECTED') return [{ label: '复制：同步导演稿', prompt: '请同步我刚修改过的导演稿。', primary: true }];
  if (code === 'EXTERNAL_SCRIPT_REQUIRED') return [{ label: '复制：导入剧本', prompt: '帮我导入剧本。', primary: true }];
  if (stage === 'released' || code === 'RELEASED') {
    return [];
  }
  return [{ label: '复制：继续下一步', prompt: '继续下一步制作。', primary: true }];
}

function renderQuickPrompts() {
  const host = $('quickPrompts');
  if (!host) return;
  host.replaceChildren();
  for (const item of buildQuickPrompts(lastStatus, nextAction)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-xs ' + (item.primary ? 'btn-primary' : 'btn-soft');
    btn.dataset.copyPrompt = item.prompt;
    btn.textContent = item.label;
    host.append(btn);
  }
}

function stepDetail(step) {
  const item = document.createElement('li');
  const detail = document.createElement('details');
  detail.className = 'step-item is-' + step.status;
  if (['in_progress', 'blocked'].includes(step.status)) detail.open = true;
  const summary = document.createElement('summary');
  const title = document.createElement('span');
  const titleText = String(step.title ?? '').trim();
  const stageLabel = stageNames[step.stage] ?? '';
  title.textContent = stageLabel && titleText === stageLabel ? '「' + stageLabel + '」' : titleText;
  const badge = document.createElement('span');
  badge.className = 'pill ' + step.status;
  badge.textContent = statusLabels[step.status] ?? step.status;
  summary.append(title, badge);
  const body = document.createElement('div');
  body.className = 'step-body';
  const parts = [];
  if (step.shotId) parts.push('镜头：' + step.shotId);
  parts.push('阶段：' + (stageNames[step.stage] ?? step.stage ?? '—'));
  body.textContent = parts.join(' · ');
  detail.append(summary, body);
  item.append(detail);
  return item;
}

function renderStatus(status) {
  lastStatus = status;
  const cap = status.budgetCap;
  const costText = cap === null || cap === undefined ? '预估 ¥' + status.estimatedCost : '预估 ¥' + status.estimatedCost + ' / ¥' + cap;
  $('budget').textContent = costText;

  const items = status.stepsSnapshot ?? [];
  const done = items.filter(step => step.status === 'done').length;
  const total = items.length;
  const percent = total ? Math.round(done / total * 100) : 0;
  const active = items.find(step => step.stage === status.stage || ['in_progress', 'blocked'].includes(step.status));
  $('currentStage').textContent = stageLabels[status.stage] ?? active?.title ?? '制作中';
  $('currentStage').className = 'pill ' + (status.stage === 'released' ? 'done' : status.blocker ? 'blocked' : 'in_progress');

  $('progressWrap').hidden = !total;
  $('progressBar').setAttribute('aria-valuenow', String(percent));
  $('progressFill').style.width = percent + '%';
  $('progressPercent').textContent = percent + '%';
  $('progressCount').textContent = total ? '(' + done + '/' + total + ')' : '';

  const phasesHost = $('journeyPhases');
  phasesHost.replaceChildren();
  if (items.length) {
    const grouped = groupPhases(items).map(entry => ({ ...entry, status: phaseStatusOf(entry.steps) }));
    const current = grouped.find(e => e.status === 'in_progress')
      ?? grouped.find(e => e.status === 'blocked')
      ?? [...grouped].reverse().find(e => e.status === 'done')
      ?? grouped[0];
    $('journeyNow').textContent = status.stage === 'released' ? '全部完成' : ('进行中：' + current.phase.name);
    grouped.forEach((entry, idx) => {
      const li = document.createElement('li');
      li.className = 'phase-chip is-' + entry.status;
      const mark = entry.status === 'done' ? '✓' : entry.status === 'blocked' ? '!' : String(idx + 1);
      const countSuffix = entry.phase.id === 'shots' && entry.steps.length ? ' ' + phaseCountText(entry.phase, entry.steps) : '';
      li.textContent = mark + ' ' + entry.phase.name + countSuffix;
      phasesHost.append(li);
      if (idx < grouped.length - 1) {
        const sep = document.createElement('li');
        sep.className = 'phase-sep';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = '›';
        phasesHost.append(sep);
      }
    });
    $('journey').hidden = false;
  } else $('journey').hidden = true;

  const toggleBtn = $('toggleStepsBtn');
  if (toggleBtn) toggleBtn.hidden = !total;
  const stepsEl = $('steps');
  stepsEl.replaceChildren();
  for (const { phase, steps: phaseSteps, status: phaseStatus } of groupPhases(items).map(e => ({ ...e, status: phaseStatusOf(e.steps) }))) {
    if (!phaseSteps.length) continue;
    const group = document.createElement('details');
    group.className = 'step-group';
    group.open = phaseStatus === 'in_progress' || phaseStatus === 'blocked';
    const gs = document.createElement('summary');
    const gn = document.createElement('span');
    gn.textContent = phase.name;
    const gc = document.createElement('span');
    gc.className = 'step-group-count';
    gc.textContent = phaseCountText(phase, phaseSteps);
    gs.append(gn, gc);
    const list = document.createElement('ol');
    list.className = 'step-group-list';
    for (const s of phaseSteps) list.append(stepDetail(s));
    group.append(gs, list);
    const li = document.createElement('li');
    li.append(group);
    stepsEl.append(li);
  }
  renderQuickPrompts();
}

function renderNext(next) {
  nextAction = next;
  $('nextBox').textContent = next?.ticket?.role === 'host_media'
    ? '在 MiniMax Code 对话中处理媒体工单，或提交已有素材。'
    : nextLabels[next?.code] ?? '在 MiniMax Code 对话中新建或打开项目后查看当前任务。';
  $('nextHint').textContent = next?.ticket
    ? '在对话里把这张工单交给 Agent 继续处理。'
    : (nextHints[next?.code] ?? '需要做什么，都可以直接发给对话里的 Agent。');
  $('nextDetail').hidden = !next?.ticket;
  $('nextRaw').textContent = next?.ticket ? JSON.stringify(next.ticket, null, 2) : '';
  renderQuickPrompts();
}

// ======================== Structured Shot Script Parser (Zero-Squish, Zero-Scroll!) ========================

function parseShotReview(reviewText) {
  const text = String(reviewText ?? '');
  const lines = text.split(/\r?\n/);
  const beats = [];
  const checks = [];

  // Parse Markdown tables inside review (typically: 时间段 | 景别/运镜 | 画面动作 | 台词/旁白)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('|') || !line.includes('|')) continue;
    const sep = (lines[i + 1] ?? '').trim();
    if (!/^\|?[\s:|-]+\|[\s:|-]*$/.test(sep)) continue;
    const headers = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(h => stripMdInline(h));
    i += 2;
    while (i < lines.length && lines[i].trim().startsWith('|')) {
      const cells = lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => stripMdInline(c));
      if (cells.some(Boolean)) {
        const beat = { time: '', camera: '', action: '', dialogue: '', extras: [] };
        headers.forEach((h, idx) => {
          const val = cells[idx] ?? '';
          if (!val || val === '—' || val === '-' || val === '无') return;
          if (/时间|时长|节拍/.test(h)) beat.time = val;
          else if (/景别|运镜|镜头|构图|视角/.test(h)) beat.camera = val;
          else if (/画面|动作|内容|视觉|演什么/.test(h)) beat.action = val;
          else if (/台词|旁白|对白|口播|解说|语音/.test(h)) beat.dialogue = val;
          else beat.extras.push({ label: h, value: val });
        });
        beats.push(beat);
      }
      i++;
    }
    i--;
  }

  // Parse checklist items, filtering out empty placeholder items like "（未提供验收项）"
  for (const line of lines) {
    const m = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (m) {
      const itemText = stripMdInline(m[2]);
      if (itemText && !/^[（(]?未提供验收项[）)]?$|^暂无$|^无$/.test(itemText)) {
        checks.push({ done: m[1].toLowerCase() === 'x', text: itemText });
      }
    }
  }

  const dialogueList = beats.map(b => b.dialogue).filter(Boolean);
  let dialogue = dialogueList.join(' ');
  // Fallback ONLY inside review text (never inside technical details like voice_octopus!)
  if (!dialogue && !beats.length) {
    const m = /(?:台词|旁白|对白|口播|解说词)[^：\n]*[：:]\s*[「“"']?([^\n」”"']{4,220})[」”"']?/.exec(text);
    if (m && m[1] && !/^[a-z0-9_-]+$/i.test(m[1].trim())) dialogue = stripMdInline(m[1]);
  }
  return { beats, checks, dialogue };
}

function detectShotEngine(scriptShot, asset) {
  const hay = [
    scriptShot?.review, scriptShot?.details, scriptShot?.label,
    asset?.localPath, asset?.id, asset?.metadata?.engine, asset?.metadata?.provider,
  ].filter(Boolean).join(' ').toLowerCase();
  if (/(hyperframes|代码|code_video|code_render|motion|remotion|manim|h4|html|svg|chart|data-card|引擎：\s*code)/.test(hay)) {
    return 'code';
  }
  return 'ai';
}

function cleanShotTitle(scriptShot, step, shotId) {
  if (scriptShot?.label) {
    const parts = scriptShot.label.split('·').map(s => s.trim()).filter(Boolean);
    if (parts.length >= 2 && parts[1] && parts[1] !== shotId) return parts[1];
  }
  if (step?.title) {
    const cleaned = String(step.title).replace(/^镜头\s*/i, '').replace(shotId, '').replace(/^[\s·:-]+/, '').trim();
    if (cleaned) return cleaned;
  }
  return '镜头 ' + shotId;
}

function buildExcerpt(parsed, scriptShot) {
  if (parsed.beats.length) {
    const parts = [parsed.beats[0].action, parsed.beats[0].camera].filter(Boolean);
    if (parts.length) {
      const joined = parts.join(' · ');
      return joined.length > 96 ? joined.slice(0, 96) + '…' : joined;
    }
  }
  const raw = stripMdInline(String(scriptShot?.review || '').replace(/^#{1,6}\s+.*$/gm, ''));
  return raw ? (raw.length > 96 ? raw.slice(0, 96) + '…' : raw) : '点击查看这一镜详细剧本';
}

// ======================== Unified Shot, Timeline & Master Model ========================

function rebuildUnifiedModel() {
  const shotStage = assetsView?.stages?.find(s => s.id === 'shots');
  const currentShotItems = shotStage?.groups?.find(g => g.id === 'current')?.items ?? [];
  mediaTimeline = shotStage?.groups?.find(g => g.id === 'current')?.timeline ?? null;

  const masterStage = assetsView?.stages?.find(s => s.id === 'masters');
  currentMasterItem = masterStage?.groups?.[0]?.items?.[0] ?? null;

  const assetByShot = new Map(currentShotItems.map(item => [item.shotId, item]));
  const timelineByShot = new Map((mediaTimeline?.segments ?? []).map(seg => [seg.shotId, seg]));
  const scriptByShot = new Map((directorScript?.shots ?? []).map(s => [s.id, s]));
  const stepByShot = new Map((lastStatus?.stepsSnapshot ?? []).filter(isShotStep).map(s => [s.shotId, s]));

  const orderedIds = [];
  const pushId = id => { if (id && !orderedIds.includes(id)) orderedIds.push(id); };
  for (const seg of mediaTimeline?.segments ?? []) pushId(seg.shotId);
  for (const s of directorScript?.shots ?? []) pushId(s.id);
  for (const item of currentShotItems) pushId(item.shotId);
  for (const s of (lastStatus?.stepsSnapshot ?? []).filter(isShotStep)) pushId(s.shotId);

  unifiedShots = orderedIds.map((id, idx) => {
    const assetItem = assetByShot.get(id) ?? null;
    const seg = timelineByShot.get(id) ?? null;
    const scriptShot = scriptByShot.get(id) ?? null;
    const step = stepByShot.get(id) ?? null;
    const labelDurMatch = /(\d+(?:\.\d+)?)\s*秒/.exec(scriptShot?.label ?? '');
    const durationSec = Number(seg?.durationSec ?? assetItem?.asset?.metadata?.duration ?? labelDurMatch?.[1] ?? 0) || 0;
    const status = step?.status ?? (assetItem ? 'done' : 'pending');
    const parsed = parseShotReview(scriptShot?.review);
    const sceneMatch = /^\*\*场次\*\*[：:]\s*(.+)$/m.exec(scriptShot?.details ?? '');
    const scene = sceneMatch ? stripMdInline(sceneMatch[1]) : '';
    return {
      id,
      index: idx + 1,
      title: cleanShotTitle(scriptShot, step, id),
      scene,
      durationSec,
      status,
      assetItem,
      asset: assetItem?.asset ?? null,
      scriptShot,
      parsed,
      engine: detectShotEngine(scriptShot, assetItem?.asset),
      dialogue: parsed.dialogue,
      excerpt: buildExcerpt(parsed, scriptShot),
    };
  });

  // Build proportional film timeline model
  let cursor = 0;
  const segments = unifiedShots.map(shot => {
    const seg = timelineByShot.get(shot.id);
    const dur = shot.durationSec > 0 ? shot.durationSec : 5;
    const startSec = Number.isFinite(seg?.startSec) ? Number(seg.startSec) : cursor;
    const endSec = startSec + dur;
    cursor = Math.max(cursor, endSec);
    return {
      shotId: shot.id,
      title: shot.title,
      engine: shot.engine,
      status: shot.status,
      startSec,
      endSec,
      durationSec: dur,
    };
  });
  const totalSec = Math.max(
    Number(mediaTimeline?.totalSec) || 0,
    Number(currentMasterItem?.asset?.metadata?.duration) || 0,
    cursor
  );
  timelineModel = { segments, totalSec };

  // Validate selectedFilmId
  const hasMaster = Boolean(currentMasterItem);
  if (selectedFilmId === '__master__' && !hasMaster && unifiedShots.length) {
    selectedFilmId = lastStatus?.active_shot_id && unifiedShots.some(s => s.id === lastStatus.active_shot_id)
      ? lastStatus.active_shot_id
      : unifiedShots[0].id;
  } else if (selectedFilmId !== '__master__' && !unifiedShots.some(s => s.id === selectedFilmId)) {
    selectedFilmId = hasMaster ? '__master__' : (unifiedShots[0]?.id ?? '__master__');
  }
}

function getVisibleFilmShots(filter = filmFilter) {
  if (filter === 'all') return unifiedShots;
  return unifiedShots.filter(shot => shot.engine === filter);
}

function activeScriptShotId() {
  if (selectedFilmId && selectedFilmId !== '__master__') return selectedFilmId;
  if (masterActiveShotId && unifiedShots.some(s => s.id === masterActiveShotId)) return masterActiveShotId;
  return unifiedShots[0]?.id ?? null;
}

// ======================== Pure Continuous Cinema Time Scrubber ========================

function timelineTickStep(totalSec) {
  if (totalSec <= 30) return 5;
  if (totalSec <= 90) return 15;
  if (totalSec <= 260) return 30;
  return 60;
}

function findShotSegmentAt(timeSec) {
  const { segments } = timelineModel;
  if (!segments.length) return null;
  return segments.find(s => timeSec >= s.startSec && timeSec < s.endSec)
    ?? (timeSec <= 0 ? segments[0] : segments.at(-1));
}

function syncFilmstripPlayingHighlight(shotId, { scroll = false } = {}) {
  const strip = $('filmstrip');
  if (!strip) return;
  for (const card of strip.querySelectorAll('.film-card[data-select-film]')) {
    const id = card.dataset.selectFilm;
    const isPlaying = selectedFilmId === '__master__' && id !== '__master__' && id === shotId;
    card.classList.toggle('is-playing-shot', isPlaying);
    if (isPlaying && scroll && dockTab === 'filmstrip') {
      card.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
    }
  }
}

function renderFilmTimeline() {
  const wrap = $('filmTimelineWrap');
  const ruler = $('timelineRuler');
  const notches = $('timelineNotches');
  const track = $('timelineTrack');
  if (!wrap || !ruler || !notches || !track) return;

  const { segments, totalSec } = timelineModel;
  if (totalSec <= 0) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  track.setAttribute('aria-valuemax', String(Math.round(totalSec)));

  $('timelineCaption').textContent = '时间轴 · 总长 ' + formatClock(totalSec) + '（可点击或拖拽到任意时间点）';

  // Clean time ruler ticks (pure time, zero shot-id crowding!)
  ruler.replaceChildren();
  const step = timelineTickStep(totalSec);
  for (let t = 0; t <= totalSec; t += step) {
    const tick = document.createElement('span');
    tick.className = 'timeline-tick';
    tick.style.left = (Math.min(t, totalSec) / totalSec * 100) + '%';
    tick.textContent = formatClock(t);
    ruler.append(tick);
  }
  if (totalSec % step > step * 0.25) {
    const endTick = document.createElement('span');
    endTick.className = 'timeline-tick';
    endTick.style.left = '100%';
    endTick.textContent = formatClock(totalSec);
    ruler.append(endTick);
  }

  // Subtle 1px hairline cut notches between shots (scales cleanly even to 100+ shots!)
  notches.replaceChildren();
  for (let i = 1; i < segments.length; i++) {
    const pct = Math.min(100, Math.max(0, segments[i].startSec / totalSec * 100));
    const n = document.createElement('span');
    n.className = 'timeline-notch';
    n.style.left = pct + '%';
    notches.append(n);
  }

  updateTimelinePlayheadUI();
}

function updateTimelinePlayheadUI(currentTimeSec = null, { scrollFilmstrip = false } = {}) {
  const playhead = $('timelinePlayhead');
  const fill = $('timelineFill');
  const band = $('timelineShotBand');
  const readout = $('timelineReadout');
  const copyBtn = $('copyTimecodeBtn');
  const track = $('timelineTrack');
  const { segments, totalSec } = timelineModel;
  if (!playhead || !fill || !readout || !totalSec) return;

  let t = currentTimeSec;
  if (t === null) {
    if (selectedFilmId !== '__master__') {
      const seg = segments.find(s => s.shotId === selectedFilmId);
      t = seg ? seg.startSec : 0;
    } else {
      t = currentTimelineSec || 0;
    }
  }
  const clamped = Math.min(Math.max(0, t), totalSec);
  currentTimelineSec = clamped;
  const pct = (clamped / totalSec * 100);

  playhead.hidden = false;
  playhead.style.left = pct + '%';
  fill.style.width = pct + '%';
  if (track) track.setAttribute('aria-valuenow', String(Math.round(clamped)));

  const hit = selectedFilmId === '__master__'
    ? findShotSegmentAt(clamped)
    : (segments.find(s => s.shotId === selectedFilmId) ?? findShotSegmentAt(clamped));

  // Highlight active shot span quietly on the rail
  if (band && hit) {
    band.hidden = false;
    band.style.left = (Math.min(100, Math.max(0, hit.startSec / totalSec * 100))) + '%';
    band.style.width = (Math.max(0.5, hit.durationSec / totalSec * 100)) + '%';
  } else if (band) {
    band.hidden = true;
  }

  const activeId = hit?.shotId ?? null;
  if (selectedFilmId === '__master__' && activeId && activeId !== masterActiveShotId) {
    masterActiveShotId = activeId;
    syncFilmstripPlayingHighlight(activeId, { scroll: scrollFilmstrip });
    if (scriptChapter === 'full_script') syncFullScriptActiveHighlight(activeId, { scroll: true });
    else if (scriptChapter === 'shot') renderScriptPanel();
  } else if (selectedFilmId === '__master__') {
    syncFilmstripPlayingHighlight(activeId, { scroll: scrollFilmstrip });
    if (scriptChapter === 'full_script') syncFullScriptActiveHighlight(activeId, { scroll: false });
  }

  const timeStr = formatClock(clamped);
  readout.textContent = timeStr + ' / ' + formatClock(totalSec) + (activeId ? ' · ' + activeId : '');
  if (copyBtn) {
    copyBtn.dataset.copyPrompt = activeId
      ? '视频在 ' + timeStr + '（镜头 ' + activeId + '）处，帮我修改一下：'
      : '视频在 ' + timeStr + ' 处，帮我修改一下：';
  }
}

function scrubTimelineTo(targetSec, { commit = true } = {}) {
  const { totalSec } = timelineModel;
  if (!totalSec) return;
  const clamped = Math.min(Math.max(0, targetSec), totalSec);
  const hit = findShotSegmentAt(clamped);

  if (stageOverrideAsset) {
    stageOverrideAsset = null;
    renderStage(true);
    renderMergedDock();
  }

  // Master playback: seek to ANY exact second directly!
  if (selectedFilmId === '__master__' && currentMasterItem?.asset) {
    const video = $('viewerStage')?.querySelector('video');
    if (video && Number.isFinite(clamped)) {
      video.currentTime = clamped;
    }
    updateTimelinePlayheadUI(clamped, { scrollFilmstrip: commit });
    return;
  }

  // Single-shot mode: seek inside current shot OR jump smoothly to the shot covering targetSec
  if (hit) {
    const offset = Math.max(0, Math.min(hit.durationSec, clamped - hit.startSec));
    if (selectedFilmId === hit.shotId) {
      const video = $('viewerStage')?.querySelector('video');
      if (video) video.currentTime = offset;
      updateTimelinePlayheadUI(clamped);
    } else if (commit) {
      pendingShotSeekSec = offset;
      selectFilmItem(hit.shotId, { scrollIntoView: true, switchToFilmstrip: true });
      updateTimelinePlayheadUI(clamped);
    } else {
      updateTimelinePlayheadUI(clamped);
    }
  }
}

function bindStageVideoToTimeline(video, mode, shotId = null) {
  if (!video) return;
  const seg = shotId ? timelineModel.segments.find(s => s.shotId === shotId) : null;
  if (mode === 'shot' && pendingShotSeekSec !== null) {
    const seekTarget = pendingShotSeekSec;
    pendingShotSeekSec = null;
    const applySeek = () => {
      if (Number.isFinite(seekTarget)) video.currentTime = seekTarget;
    };
    if (video.readyState >= 1) applySeek();
    else video.addEventListener('loadedmetadata', applySeek, { once: true });
  }
  const sync = () => {
    if (timelineScrubbing || !Number.isFinite(video.currentTime)) return;
    if (mode === 'master') updateTimelinePlayheadUI(video.currentTime);
    else if (seg) updateTimelinePlayheadUI(seg.startSec + Math.min(video.currentTime, seg.durationSec));
  };
  video.addEventListener('timeupdate', sync);
  video.addEventListener('seeked', sync);
  video.addEventListener('play', sync);
  video.addEventListener('pause', sync);
  sync();
}

// ======================== Merged Bottom Dock (Filmstrip + Anchors + Audio + History) ========================

function collectDockAssets() {
  const refStage = assetsView?.stages?.find(s => s.id === 'references');
  const audioStage = assetsView?.stages?.find(s => s.id === 'audio');
  const shotStage = assetsView?.stages?.find(s => s.id === 'shots');
  const masterStage = assetsView?.stages?.find(s => s.id === 'masters');

  const references = refStage?.groups?.flatMap(g => g.items ?? []) ?? [];
  const audioVoices = (audioStage?.groups?.find(g => g.id === 'voices')?.items ?? []).map(item => ({ ...item, _audioGroup: 'voices' }));
  const audioMusic = (audioStage?.groups?.find(g => g.id === 'music')?.items ?? []).map(item => ({ ...item, _audioGroup: 'music' }));
  const audioSubs = (audioStage?.groups?.find(g => g.id === 'subtitles')?.items ?? []).map(item => ({ ...item, _audioGroup: 'subtitles' }));
  const audioAll = [...audioVoices, ...audioMusic, ...audioSubs];

  const historyItems = [
    ...(masterStage?.history?.items ?? []).map(item => ({ ...item, _tag: '历史成片', _histGroup: 'master' })),
    ...(shotStage?.history?.items ?? []).map(item => ({ ...item, _tag: '历史渲染', _histGroup: 'shot' })),
    ...(audioStage?.history?.items ?? []).map(item => ({ ...item, _tag: '历史音频', _histGroup: 'audio' })),
  ];
  return { references, audioAll, audioVoices, audioMusic, audioSubs, historyItems };
}

function ensureThumbObserver() {
  if (thumbObserver || typeof IntersectionObserver !== 'function') return thumbObserver;
  thumbObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const vid = entry.target;
      if (vid.dataset.lazySrc && !vid.src) {
        vid.src = vid.dataset.lazySrc;
        vid.preload = 'metadata';
        delete vid.dataset.lazySrc;
      }
      thumbObserver.unobserve(vid);
    }
  }, { root: $('filmstrip'), rootMargin: '140px' });
  return thumbObserver;
}

function renderMergedDock() {
  const { references, audioAll, historyItems } = collectDockAssets();
  const filmCount = unifiedShots.length + (currentMasterItem ? 1 : 0);

  const setCount = (id, n) => {
    const el = $(id);
    if (!el) return;
    el.textContent = String(n);
    el.hidden = n <= 0;
  };
  setCount('dockCountFilm', filmCount);
  setCount('dockCountRef', references.length);
  setCount('dockCountAudio', audioAll.length);
  setCount('dockCountHistory', historyItems.length);

  const histTab = document.querySelector('[data-dock-tab="history"]');
  if (histTab) histTab.hidden = historyItems.length === 0;
  if (dockTab === 'history' && historyItems.length === 0) dockTab = 'filmstrip';

  for (const btn of document.querySelectorAll('[data-dock-tab]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.dockTab === dockTab));
  }

  const isFilm = dockTab === 'filmstrip';
  $('filmstrip').hidden = !isFilm;
  $('filmstripControls').hidden = !isFilm;
  $('audioControls').hidden = dockTab !== 'audio';
  $('historyControls').hidden = dockTab !== 'history';
  $('media').hidden = isFilm;

  if (isFilm) {
    renderFilmstrip();
  } else {
    renderDockMediaRail(dockTab, collectDockAssets());
  }
}

function renderFilmstrip() {
  const strip = $('filmstrip');
  if (!strip) return;
  if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
  strip.replaceChildren();

  const totalSec = timelineModel.totalSec;
  const aiCount = unifiedShots.filter(s => s.engine === 'ai').length;
  const codeCount = unifiedShots.filter(s => s.engine === 'code').length;

  $('filmstripStats').textContent = '';

  for (const btn of document.querySelectorAll('[data-film-filter]')) {
    const f = btn.dataset.filmFilter;
    btn.setAttribute('aria-pressed', String(f === filmFilter));
    if (f === 'all') btn.textContent = '全部 ' + unifiedShots.length;
    else if (f === 'ai') btn.textContent = 'AI ' + aiCount;
    else if (f === 'code') btn.textContent = '代码 ' + codeCount;
  }

  const observer = ensureThumbObserver();

  // Slot #1: ★ 完整成片
  if (currentMasterItem || unifiedShots.length) {
    const masterBtn = document.createElement('button');
    masterBtn.type = 'button';
    masterBtn.className = 'film-card is-master' + (selectedFilmId === '__master__' && !stageOverrideAsset ? ' is-selected' : '');
    masterBtn.dataset.selectFilm = '__master__';
    masterBtn.setAttribute('role', 'option');
    masterBtn.setAttribute('aria-selected', String(selectedFilmId === '__master__'));

    const thumb = document.createElement('div');
    thumb.className = 'film-thumb';
    if (currentMasterItem?.asset) {
      const vid = document.createElement('video');
      vid.src = assetMediaSrc(currentMasterItem.asset) + '#t=1.2';
      vid.muted = true;
      vid.playsInline = true;
      vid.preload = 'metadata';
      vid.tabIndex = -1;
      thumb.append(vid);
    } else {
      const ph = document.createElement('span');
      ph.className = 'film-thumb-placeholder';
      ph.textContent = '★';
      thumb.append(ph);
    }
    const idBadge = document.createElement('span');
    idBadge.className = 'film-id-badge';
    idBadge.textContent = '★ 完整成片';
    thumb.append(idBadge);
    const dur = formatDuration(currentMasterItem?.asset?.metadata?.duration || totalSec);
    if (dur) {
      const durBadge = document.createElement('span');
      durBadge.className = 'film-dur-badge';
      durBadge.textContent = dur;
      thumb.append(durBadge);
    }

    const title = document.createElement('div');
    title.className = 'film-card-title';
    title.textContent = currentMasterItem ? '全片成片预览' : '成片待合成';

    const foot = document.createElement('div');
    foot.className = 'film-card-foot';
    const meta = currentMasterItem?.asset?.metadata || {};
    foot.innerHTML = '<span>' + (meta.width && meta.height ? meta.width + '×' + meta.height : '总成片') + '</span>'
      + '<span>' + (currentMasterItem ? '可播放' : '制作中') + '</span>';

    const bar = document.createElement('div');
    bar.className = 'film-status-bar ' + (currentMasterItem ? 'is-done' : 'is-in_progress');

    masterBtn.append(thumb, title, foot, bar);
    strip.append(masterBtn);
  }

  // Slots #2..N: Shots with real frame thumbnails!
  const visibleShots = getVisibleFilmShots(filmFilter);
  if (!visibleShots.length && !currentMasterItem) {
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.style.padding = '16px 8px';
    empty.textContent = '当前还没有分镜，生成剧本后将在这里展示完整故事板胶片带。';
    strip.append(empty);
    return;
  }

  for (const shot of visibleShots) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isPlayingShot = selectedFilmId === '__master__' && !stageOverrideAsset && masterActiveShotId === shot.id;
    btn.className = 'film-card'
      + (selectedFilmId === shot.id && !stageOverrideAsset ? ' is-selected' : '')
      + (isPlayingShot ? ' is-playing-shot' : '');
    btn.dataset.selectFilm = shot.id;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(selectedFilmId === shot.id));

    const thumb = document.createElement('div');
    thumb.className = 'film-thumb';
    if (shot.asset) {
      const vid = document.createElement('video');
      vid.muted = true;
      vid.playsInline = true;
      vid.tabIndex = -1;
      const thumbUrl = assetMediaSrc(shot.asset) + '#t=0.6';
      if (observer) {
        vid.dataset.lazySrc = thumbUrl;
        observer.observe(vid);
      } else {
        vid.src = thumbUrl;
        vid.preload = 'metadata';
      }
      thumb.append(vid);
    } else {
      const ph = document.createElement('span');
      ph.className = 'film-thumb-placeholder';
      ph.textContent = shot.id;
      thumb.append(ph);
    }
    const idBadge = document.createElement('span');
    idBadge.className = 'film-id-badge';
    idBadge.textContent = shot.id;
    thumb.append(idBadge);
    if (shot.durationSec) {
      const durBadge = document.createElement('span');
      durBadge.className = 'film-dur-badge';
      durBadge.textContent = formatDuration(shot.durationSec);
      thumb.append(durBadge);
    }

    const title = document.createElement('div');
    title.className = 'film-card-title';
    title.textContent = shot.title;
    title.title = shot.id + ' · ' + shot.title;

    const foot = document.createElement('div');
    foot.className = 'film-card-foot';
    const typeSpan = document.createElement('span');
    typeSpan.textContent = shot.engine === 'code' ? '代码动效' : 'AI 实拍';
    const statusSpan = document.createElement('span');
    statusSpan.textContent = statusLabels[shot.status] ?? shot.status;
    foot.append(typeSpan, statusSpan);

    const bar = document.createElement('div');
    bar.className = 'film-status-bar is-' + shot.status;

    btn.append(thumb, title, foot, bar);
    strip.append(btn);
  }
}

function renderDockMediaRail(tab, { references, audioAll, audioVoices, audioMusic, audioSubs, historyItems }) {
  const rail = $('media');
  if (!rail) return;
  rail.replaceChildren();

  if (tab === 'references') {
    $('filmstripStats').textContent = references.length ? '点击任意定妆/参考图即可在上方大屏高清查看' : '暂无定妆图';
    if (!references.length) {
      rail.innerHTML = '<div class="muted" style="padding:18px 8px;">当前项目还没有定妆或参考图片。</div>';
      return;
    }
    for (const item of references) {
      const asset = item.asset;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'dock-asset-card' + (stageOverrideAsset?.asset?.id === asset.id ? ' is-active' : '');
      card.dataset.previewAssetId = asset.id;
      card.dataset.previewKind = 'image';
      card.dataset.previewTitle = asset.id;

      const thumb = document.createElement('div');
      thumb.className = 'dock-asset-thumb';
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.src = assetMediaSrc(asset);
      img.alt = asset.id;
      thumb.append(img);

      const title = document.createElement('div');
      title.className = 'film-card-title';
      title.textContent = asset.id;
      const sub = document.createElement('div');
      sub.className = 'film-card-foot';
      sub.textContent = assetBaseName(asset.localPath);

      card.append(thumb, title, sub);
      rail.append(card);
    }
    return;
  }

  if (tab === 'audio') {
    $('filmstripStats').textContent = '';
    const counts = { all: audioAll.length, voices: audioVoices.length, music: audioMusic.length, subtitles: audioSubs.length };
    if (audioFilter !== 'all' && !counts[audioFilter]) audioFilter = 'all';
    for (const btn of document.querySelectorAll('[data-audio-filter]')) {
      const f = btn.dataset.audioFilter;
      btn.setAttribute('aria-pressed', String(f === audioFilter));
      btn.hidden = f !== 'all' && !counts[f];
      if (f === 'all') btn.textContent = '全部 ' + counts.all;
      else if (f === 'voices') btn.textContent = '配音 ' + counts.voices;
      else if (f === 'music') btn.textContent = '配乐 ' + counts.music;
      else if (f === 'subtitles') btn.textContent = '字幕 ' + counts.subtitles;
    }
    const visibleAudio = audioFilter === 'all' ? audioAll : audioAll.filter(item => item._audioGroup === audioFilter);
    if (!visibleAudio.length) {
      rail.innerHTML = '<div class="muted" style="padding:18px 8px;">当前分类下没有配音、配乐或字幕素材。</div>';
      return;
    }
    for (const item of visibleAudio) {
      const asset = item.asset;
      const isSubtitle = String(asset.kind ?? '').toLowerCase() === 'subtitle';
      const isMusic = item._audioGroup === 'music';
      const shotMatch = /(?:tts|voice|shot)[-_](s\d+|shot[_-]?\d+)/i.exec(asset.id + ' ' + asset.localPath);
      const linkedShotId = shotMatch?.[1] ?? '';

      let roleLabel = isSubtitle ? '字幕' : isMusic ? '配乐' : '配音';
      if (/dialogue/i.test(asset.id)) roleLabel = '全片对白';
      else if (/mix/i.test(asset.id)) roleLabel = '全片混音';

      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'dock-asset-card' + (stageOverrideAsset?.asset?.id === asset.id ? ' is-active' : '');
      card.dataset.previewAssetId = asset.id;
      card.dataset.previewKind = isSubtitle ? 'file' : 'audio';
      card.dataset.previewTitle = linkedShotId ? (linkedShotId + ' · ' + roleLabel) : (roleLabel + ' · ' + asset.id);
      if (linkedShotId) card.dataset.previewShotId = linkedShotId;

      const thumb = document.createElement('div');
      thumb.className = 'dock-asset-thumb ' + (isMusic ? 'is-music' : 'is-audio');
      const wave = document.createElement('span');
      wave.className = 'dock-audio-wave';
      wave.setAttribute('aria-hidden', 'true');
      const heights = isSubtitle ? [8, 8, 8, 8] : isMusic ? [10, 20, 14, 22, 12] : [8, 18, 22, 12, 16];
      for (const h of heights) {
        const bar = document.createElement('i');
        bar.style.height = h + 'px';
        wave.append(bar);
      }
      thumb.append(wave);

      const badge = document.createElement('span');
      badge.className = 'film-id-badge';
      badge.textContent = linkedShotId || roleLabel;
      thumb.append(badge);
      if (item.subtitle) {
        const subBadge = document.createElement('span');
        subBadge.className = 'film-dur-badge';
        subBadge.textContent = '含字幕';
        thumb.append(subBadge);
      }

      const title = document.createElement('div');
      title.className = 'film-card-title';
      title.textContent = linkedShotId ? (linkedShotId + ' ' + roleLabel) : roleLabel;
      title.title = asset.id;

      const foot = document.createElement('div');
      foot.className = 'film-card-foot';
      foot.textContent = assetBaseName(asset.localPath);

      card.append(thumb, title, foot);
      rail.append(card);
    }
    return;
  }

  if (tab === 'history') {
    $('filmstripStats').textContent = '';
    const counts = {
      all: historyItems.length,
      master: historyItems.filter(i => i._histGroup === 'master').length,
      shot: historyItems.filter(i => i._histGroup === 'shot').length,
      audio: historyItems.filter(i => i._histGroup === 'audio').length,
    };
    if (historyFilter !== 'all' && !counts[historyFilter]) historyFilter = 'all';
    for (const btn of document.querySelectorAll('[data-history-filter]')) {
      const f = btn.dataset.historyFilter;
      btn.setAttribute('aria-pressed', String(f === historyFilter));
      btn.hidden = f !== 'all' && !counts[f];
      if (f === 'all') btn.textContent = '全部 ' + counts.all;
      else if (f === 'master') btn.textContent = '成片 ' + counts.master;
      else if (f === 'shot') btn.textContent = '镜头 ' + counts.shot;
      else if (f === 'audio') btn.textContent = '音频 ' + counts.audio;
    }
    const visibleHistory = historyFilter === 'all' ? historyItems : historyItems.filter(i => i._histGroup === historyFilter);
    for (const item of visibleHistory) {
      const asset = item.asset;
      const { type } = classifyAsset(asset);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'dock-asset-card' + (stageOverrideAsset?.asset?.id === asset.id ? ' is-active' : '');
      card.dataset.previewAssetId = asset.id;
      card.dataset.previewKind = type;
      card.dataset.previewTitle = item.shotId ? ('历史 · ' + item.shotId + ' #' + item.attempt) : ('历史 · ' + asset.id);

      const thumb = document.createElement('div');
      thumb.className = 'dock-asset-thumb';
      if (type === 'video') {
        const vid = document.createElement('video');
        vid.src = assetMediaSrc(asset) + '#t=0.5';
        vid.muted = true;
        vid.preload = 'none';
        card.addEventListener('mouseenter', () => { if (vid.preload === 'none') vid.preload = 'metadata'; }, { once: true });
        thumb.append(vid);
      } else if (type === 'image') {
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.src = assetMediaSrc(asset);
        thumb.append(img);
      } else {
        const ph = document.createElement('span');
        ph.className = 'film-thumb-placeholder';
        ph.textContent = type === 'audio' ? '♪' : 'FILE';
        thumb.append(ph);
      }
      const badge = document.createElement('span');
      badge.className = 'film-id-badge';
      badge.textContent = item._tag || '历史';
      thumb.append(badge);

      const title = document.createElement('div');
      title.className = 'film-card-title';
      title.textContent = item.renderId || asset.id;
      const sub = document.createElement('div');
      sub.className = 'film-card-foot';
      sub.textContent = assetBaseName(asset.localPath);

      card.append(thumb, title, sub);
      rail.append(card);
    }
  }
}

function findAssetById(assetId) {
  if (!assetsView) return null;
  for (const stage of assetsView.stages ?? []) {
    for (const g of stage.groups ?? []) {
      for (const item of g.items ?? []) {
        if (item.asset?.id === assetId) return item.asset;
      }
    }
    for (const item of stage.history?.items ?? []) {
      if (item.asset?.id === assetId) return item.asset;
    }
  }
  return null;
}

// ======================== Left Visual Stage ========================

function renderStage(force = false) {
  const stageEl = $('viewerStage');
  if (!stageEl) return;

  if (stageOverrideAsset) {
    const { kind, asset, title } = stageOverrideAsset;
    $('stageBackToFilm').hidden = false;

    const key = 'override:' + asset.id;
    if (!force && renderedStageMediaKey === key) return;
    renderedStageMediaKey = key;
    stageEl.replaceChildren();

    if (kind === 'image') {
      const img = document.createElement('img');
      img.src = assetMediaSrc(asset);
      img.alt = title || asset.id;
      stageEl.append(img);
    } else if (kind === 'audio') {
      const box = document.createElement('div');
      box.className = 'stage-audio-box';
      const icon = document.createElement('div');
      icon.className = 'stage-empty-icon';
      icon.textContent = '♪';
      const h = document.createElement('strong');
      h.textContent = title || asset.id;
      const sub = document.createElement('span');
      sub.style.fontSize = '12px';
      sub.style.opacity = '0.72';
      sub.textContent = assetBaseName(asset.localPath);
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'metadata';
      audio.src = assetMediaSrc(asset);
      box.append(icon, h, sub, audio);
      stageEl.append(box);
    } else if (kind === 'file') {
      stageEl.append(buildStageEmpty('▤', title || asset.id, '字幕/数据文件：' + assetBaseName(asset.localPath)));
    } else {
      const vid = document.createElement('video');
      vid.controls = true;
      vid.preload = 'metadata';
      vid.src = assetMediaSrc(asset);
      stageEl.append(vid);
    }
    return;
  }

  $('stageBackToFilm').hidden = true;

  if (selectedFilmId === '__master__') {
    if (currentMasterItem?.asset) {
      const asset = currentMasterItem.asset;
      const key = 'master:' + asset.id;
      if (!force && renderedStageMediaKey === key) return;
      renderedStageMediaKey = key;
      stageEl.replaceChildren();
      const vid = document.createElement('video');
      vid.controls = true;
      vid.preload = 'metadata';
      vid.src = assetMediaSrc(asset);
      stageEl.append(vid);
      bindStageVideoToTimeline(vid, 'master');
    } else {
      const key = 'master:empty';
      if (!force && renderedStageMediaKey === key) return;
      renderedStageMediaKey = key;
      stageEl.replaceChildren(buildStageEmpty('★', '完整成片尚未渲染', '可先点击下方任意分镜预览，或复制话术让 Agent 继续推进。', '继续下一步制作，帮我推进到总剪辑合成成片。', '复制：继续推进'));
    }
    return;
  }

  const shot = unifiedShots.find(s => s.id === selectedFilmId);
  if (!shot) {
    const key = 'shot:none';
    if (!force && renderedStageMediaKey === key) return;
    renderedStageMediaKey = key;
    stageEl.replaceChildren(buildStageEmpty('▶', '还没有可播放的画面', '在对话里让 Agent 推进制作后，镜头视频会自动出现在下方胶片带。'));
    return;
  }

  if (shot.asset) {
    const key = 'shot:' + shot.asset.id;
    if (!force && renderedStageMediaKey === key) return;
    renderedStageMediaKey = key;
    stageEl.replaceChildren();
    const vid = document.createElement('video');
    vid.controls = true;
    vid.preload = 'metadata';
    vid.src = assetMediaSrc(shot.asset);
    stageEl.append(vid);
    bindStageVideoToTimeline(vid, 'shot', shot.id);
  } else {
    const key = 'shot-empty:' + shot.id;
    if (!force && renderedStageMediaKey === key) return;
    renderedStageMediaKey = key;
    stageEl.replaceChildren(buildStageEmpty('🎬', '镜头 ' + shot.id + ' 暂未渲染画面', '当前状态：' + (statusLabels[shot.status] ?? shot.status) + '。右侧可以先阅读这一镜的剧本与台词。', '帮我继续生成镜头 ' + shot.id + '。', '复制：生成这一镜'));
  }
}

function buildStageEmpty(icon, title, desc, copyText = '', btnLabel = '') {
  const box = document.createElement('div');
  box.className = 'stage-empty';
  const ic = document.createElement('div');
  ic.className = 'stage-empty-icon';
  ic.textContent = icon;
  const st = document.createElement('strong');
  st.textContent = title;
  const p = document.createElement('p');
  p.textContent = desc;
  box.append(ic, st, p);
  if (copyText) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary btn-xs';
    btn.dataset.copyPrompt = copyText;
    btn.textContent = btnLabel || '复制话术';
    box.append(btn);
  }
  return box;
}

// ======================== Dedicated Zero-Scroll Script Reader (Mode A) ========================

// ======================== Decoupled Visual / Audio / Post Chapter Helpers ========================

function splitH3Blocks(markdown) {
  const raw = String(markdown ?? '').replace(/^##[ \t]+.+\r?\n*/m, '').trim();
  if (!raw) return [];
  const lines = raw.split(/\r?\n/);
  const blocks = [];
  let current = { title: '', lines: [] };
  for (const line of lines) {
    const m = /^###[ \t]+(.+?)\s*$/.exec(line);
    if (m) {
      if (current.title || current.lines.some(l => l.trim())) blocks.push({ title: current.title, body: current.lines.join('\n').trim() });
      current = { title: m[1], lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.title || current.lines.some(l => l.trim())) blocks.push({ title: current.title, body: current.lines.join('\n').trim() });
  return blocks;
}

/** Convert wide 5-column anchor tables (锚点 ID | 名称 | 描述 | 变体 | 需定妆) into clean zero-overflow bullet entries. */
function simplifyAnchorTables(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const sep = (lines[i + 1] ?? '').trim();
    if (line.startsWith('|') && /^\|?[\s:|-]+\|[\s:|-]*$/.test(sep)) {
      const headers = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(h => stripMdInline(h));
      const isAnchorTable = headers.some(h => /锚点/.test(h)) && headers.some(h => /描述|外貌|音色/.test(h));
      if (isAnchorTable) {
        i += 2;
        while (i < lines.length && lines[i].trim().startsWith('|')) {
          const cells = lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => stripMdInline(c));
          const id = cells[0] || '';
          const name = cells[1] || id;
          const desc = cells[2] || '';
          if (name || desc) out.push('- **' + name + '**' + (id && id !== name ? '（`' + id + '`）' : '') + '：' + desc);
          i++;
        }
        i--;
        continue;
      }
    }
    out.push(lines[i]);
  }
  return out.join('\n');
}

function buildDecoupledChapters(ch = {}) {
  const visualParts = [];
  const audioParts = [];
  const postParts = [];

  // 1. Split 二、视觉与音频总纲 into visual vs audio bullets
  if (ch.visual) {
    for (const block of splitH3Blocks(ch.visual)) {
      if (/音频|配音|配乐|声音|声线|音色/.test(block.title) && !/画风|视觉/.test(block.title)) {
        audioParts.push((block.title ? '### ' + block.title + '\n\n' : '') + block.body);
      } else {
        const keepVisual = [];
        const movedAudio = [];
        for (const line of block.body.split(/\r?\n/)) {
          if (/^\s*[-*]\s+\*{0,2}(?:音频策略|配音策略|配乐策略|声音策略|音色策略)\*{0,2}[：:]/.test(line)) {
            movedAudio.push(line);
          } else {
            keepVisual.push(line);
          }
        }
        if (keepVisual.some(l => l.trim())) {
          visualParts.push((block.title ? '### ' + block.title + '\n\n' : '') + keepVisual.join('\n').trim());
        }
        if (movedAudio.length) {
          audioParts.push('### 音频策略\n\n' + movedAudio.join('\n'));
        }
      }
    }
  }

  // 2. Split 三、实体锚点一览 into visual anchors (角色/场景/道具/排除) vs audio anchors (音色)
  if (ch.anchors) {
    for (const block of splitH3Blocks(ch.anchors)) {
      const cleanBody = simplifyAnchorTables(block.body);
      if (/音色|声线|配音|声音/.test(block.title)) {
        audioParts.push('### ' + block.title + '\n\n' + cleanBody);
      } else {
        visualParts.push((block.title ? '### ' + block.title + '\n\n' : '') + cleanBody);
      }
    }
  }

  // 3. Split 五、后期音画 into audio (配音轨/配乐/音效) vs visual post (字幕/转场与母版)
  if (ch.post) {
    for (const block of splitH3Blocks(ch.post)) {
      const trimmed = block.body.trim();
      if (!trimmed || /^[（(]?无[）)]?$/.test(trimmed)) continue;
      if (/配音|配乐|音效|混音|bgm|音频/i.test(block.title)) {
        audioParts.push('### ' + block.title + '\n\n' + trimmed);
      } else {
        postParts.push((block.title ? '### ' + block.title + '\n\n' : '') + trimmed);
      }
    }
  }

  return {
    summary: ch.summary ? ch.summary.replace(/^##[ \t]+.+\r?\n*/m, '').trim() : '',
    visual: visualParts.join('\n\n').trim(),
    audio: audioParts.join('\n\n').trim(),
    post: postParts.join('\n\n').trim(),
    notes: ch.notes ? ch.notes.replace(/^##[ \t]+.+\r?\n*/m, '').trim() : '',
  };
}

function getAvailableChapters() {
  const decoupled = buildDecoupledChapters(directorScript?.chapters ?? {});
  const list = [];
  if (unifiedShots.length) list.push({ key: 'full_script', label: '剧本' });
  if (decoupled.summary) list.push({ key: 'summary', label: '概览' });
  if (decoupled.visual) list.push({ key: 'visual', label: '视觉' });
  if (decoupled.audio) list.push({ key: 'audio', label: '音频' });
  list.push({ key: 'post', label: '后期' });
  if (decoupled.notes) list.push({ key: 'notes', label: '意见' });
  if (!list.length && directorScript?.full) list.push({ key: 'full', label: '全文' });
  return list;
}

function parseSpeakerLine(text) {
  const cleaned = String(text ?? '').trim();
  const m = /^([^\s：:]{1,12})[：:]\s*(.+)$/.exec(cleaned);
  if (m) return { speaker: m[1], line: m[2].trim() };
  return { speaker: '', line: cleaned };
}

function syncFullScriptActiveHighlight(shotId, { scroll = false } = {}) {
  const root = $('scriptDoc')?.querySelector('.screenplay-doc');
  if (!root) return;
  for (const el of root.querySelectorAll('.script-sentence')) {
    const active = Boolean(shotId && el.dataset.scriptSeekShot === shotId);
    el.classList.toggle('is-active', active);
    if (active && scroll) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
}

function renderFullFilmScript(doc) {
  const root = document.createElement('article');
  root.className = 'screenplay-doc';
  const segByShot = new Map(timelineModel.segments.map(s => [s.shotId, s]));
  const activeId = masterActiveShotId || unifiedShots[0]?.id || null;

  // Group shots cleanly by consecutive Scene (场次), and merge consecutive lines by the same Speaker
  let currentSceneName = null;
  let currentSceneEl = null;
  let currentSpeaker = null;
  let currentParaEl = null;

  const ensureScene = sceneName => {
    if (currentSceneEl && sceneName === currentSceneName) return currentSceneEl;
    currentSceneName = sceneName;
    currentSpeaker = null;
    currentParaEl = null;
    const sec = document.createElement('section');
    sec.className = 'screenplay-scene';
    if (sceneName) {
      const h = document.createElement('h4');
      h.className = 'screenplay-scene-title';
      h.textContent = sceneName;
      sec.append(h);
    }
    root.append(sec);
    currentSceneEl = sec;
    return sec;
  };

  for (const shot of unifiedShots) {
    const seg = segByShot.get(shot.id);
    const startSec = seg?.startSec ?? 0;
    const sceneEl = ensureScene(shot.scene || '');

    if (shot.dialogue) {
      const { speaker, line } = parseSpeakerLine(shot.dialogue);
      if (!currentParaEl || speaker !== currentSpeaker) {
        currentSpeaker = speaker;
        const turn = document.createElement('div');
        turn.className = 'screenplay-turn';
        if (speaker) {
          const sp = document.createElement('span');
          sp.className = 'screenplay-speaker';
          sp.textContent = speaker;
          turn.append(sp);
        }
        const p = document.createElement('p');
        p.className = 'screenplay-para';
        turn.append(p);
        sceneEl.append(turn);
        currentParaEl = p;
      } else {
        currentParaEl.append(document.createTextNode(' '));
      }
      const span = document.createElement('span');
      span.className = 'script-sentence' + (shot.id === activeId ? ' is-active' : '');
      span.dataset.scriptSeekShot = shot.id;
      span.dataset.scriptSeekSec = String(startSec);
      span.title = formatClock(startSec) + ' · ' + shot.id + '（点击跳到这里）';
      span.textContent = line;
      currentParaEl.append(span);
    } else if (shot.excerpt) {
      currentSpeaker = null;
      currentParaEl = null;
      const p = document.createElement('p');
      p.className = 'screenplay-para';
      const span = document.createElement('span');
      span.className = 'script-sentence screenplay-silent' + (shot.id === activeId ? ' is-active' : '');
      span.dataset.scriptSeekShot = shot.id;
      span.dataset.scriptSeekSec = String(startSec);
      span.title = formatClock(startSec) + ' · ' + shot.id + '（点击跳到这里）';
      span.textContent = '（画面：' + shot.excerpt + '）';
      p.append(span);
      sceneEl.append(p);
    }
  }
  doc.replaceChildren(root);
}

function buildPostEnhanceSection() {
  const allAssets = [];
  for (const stage of assetsView?.stages ?? []) {
    for (const g of stage.groups ?? []) for (const item of g.items ?? []) if (item.asset) allAssets.push(item.asset);
    for (const item of stage.history?.items ?? []) if (item.asset) allAssets.push(item.asset);
  }
  const upscaledAssets = allAssets.filter(a => String(a.kind ?? '').toLowerCase() === 'upscaled');
  const interpAssets = allAssets.filter(a => String(a.kind ?? '').toLowerCase() === 'interpolated');
  const steps = lastStatus?.stepsSnapshot ?? [];
  const upscaleSteps = steps.filter(s => ['upscale', 'upscale_shot'].includes(s.stage));
  const interpSteps = steps.filter(s => ['interpolate', 'interpolate_master'].includes(s.stage));

  const statusText = (assets, stList) => {
    if (stList.some(s => s.status === 'in_progress')) return '进行中';
    if (assets.length) return '已生成 ' + assets.length + ' 项';
    if (stList.some(s => s.status === 'done')) return '已完成';
    return '未启用（按需发起）';
  };

  const wrap = document.createElement('div');
  wrap.className = 'beat-card';
  wrap.style.marginTop = '8px';

  const heading = document.createElement('h3');
  heading.textContent = '超分与插帧（画质增强）';
  heading.style.margin = '0 0 4px';
  wrap.append(heading);

  const uRow = document.createElement('div');
  uRow.className = 'beat-block';
  uRow.innerHTML = '<span class="beat-block-label">2K 超分：</span>' + statusText(upscaledAssets, upscaleSteps);
  wrap.append(uRow);

  const iRow = document.createElement('div');
  iRow.className = 'beat-block';
  iRow.innerHTML = '<span class="beat-block-label">帧率插帧：</span>' + statusText(interpAssets, interpSteps);
  wrap.append(iRow);

  const actions = document.createElement('div');
  actions.style.display = 'flex';
  actions.style.flexWrap = 'wrap';
  actions.style.gap = '6px';
  actions.style.marginTop = '6px';

  const btnUpscale = document.createElement('button');
  btnUpscale.type = 'button';
  btnUpscale.className = 'btn btn-xs btn-soft';
  btnUpscale.dataset.copyPrompt = '请帮我对当前项目的 AI 镜头做 2K 超分。';
  btnUpscale.textContent = '复制：AI 镜头 2K 超分';

  const btnInterp = document.createElement('button');
  btnInterp.type = 'button';
  btnInterp.className = 'btn btn-xs btn-soft';
  btnInterp.dataset.copyPrompt = '请帮我对当前项目的完整成片做 ×2 插帧（提升流畅度）。';
  btnInterp.textContent = '复制：成片 ×2 插帧';

  const btnShotInterp = document.createElement('button');
  btnShotInterp.type = 'button';
  btnShotInterp.className = 'btn btn-xs';
  const curId = activeScriptShotId();
  btnShotInterp.dataset.copyPrompt = curId
    ? ('请帮我对镜头 ' + curId + ' 做 ×2 插帧。')
    : '请帮我对指定镜头做 ×2 插帧。';
  btnShotInterp.textContent = curId ? ('复制：' + curId + ' ×2 插帧') : '复制：单镜插帧';

  actions.append(btnUpscale, btnInterp, btnShotInterp);
  wrap.append(actions);
  return wrap;
}

function renderScriptPanel() {
  const bar = $('scriptChapterBar');
  const doc = $('scriptDoc');
  const details = $('scriptDetails');
  const detailDoc = $('scriptDetailDoc');
  const shotHeader = $('scriptShotHeader');
  const pager = $('scriptPager');
  const reviseBtn = $('copyReviseShot');
  const indicator = $('scriptPageIndicator');

  bar.replaceChildren();
  details.hidden = true;
  details.open = false;
  shotHeader.hidden = true;
  reviseBtn.hidden = true;

  if (!directorScript) {
    doc.innerHTML = '<p class="muted">当前项目还没有导演稿。可在对话中让 Agent 创作或导入剧本。</p>';
    pager.hidden = true;
    return;
  }

  const isSingleShotMode = selectedFilmId !== '__master__' && unifiedShots.length > 0;
  const available = getAvailableChapters();
  if (isSingleShotMode) {
    scriptChapter = 'shot';
    const tag = document.createElement('span');
    tag.style.fontSize = '12.5px';
    tag.style.fontWeight = '700';
    tag.style.color = 'var(--muted)';
    tag.textContent = '分镜剧本';
    bar.append(tag);
  } else {
    if (!available.some(c => c.key === scriptChapter)) {
      scriptChapter = unifiedShots.length ? 'full_script' : (available[0]?.key ?? 'full');
    }
    for (const item of available) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip-btn';
      btn.dataset.scriptChapter = item.key;
      btn.setAttribute('aria-pressed', String(item.key === scriptChapter));
      btn.textContent = item.label;
      bar.append(btn);
    }
  }

  // Whole-film synced screenplay view (★ 完整成片 → 剧本)
  if (!isSingleShotMode && scriptChapter === 'full_script' && unifiedShots.length) {
    pager.hidden = true;
    renderFullFilmScript(doc);
    return;
  }

  // Mode A: Single-Shot Structured Card (with Prev/Next Shot pager)
  if (scriptChapter === 'shot' && unifiedShots.length) {
    pager.hidden = false;
    const targetId = activeScriptShotId();
    const shotIndex = Math.max(0, unifiedShots.findIndex(s => s.id === targetId));
    const shot = unifiedShots[shotIndex] ?? unifiedShots[0];

    shotHeader.hidden = false;
    $('scriptShotTitle').textContent = '镜 ' + shot.index + ' · ' + shot.id + ' · ' + shot.title;
    const badges = $('scriptShotBadges');
    badges.replaceChildren();
    const engSpan = document.createElement('span');
    engSpan.className = 'shot-meta-tag' + (shot.engine === 'code' ? ' is-code' : '');
    engSpan.textContent = shot.engine === 'code' ? '代码动效' : 'AI 实拍';
    badges.append(engSpan);
    if (shot.durationSec) {
      badges.append(document.createTextNode('· ' + formatDuration(shot.durationSec)));
    }
    const stSpan = document.createElement('span');
    stSpan.className = 'shot-meta-tag' + (shot.status === 'done' ? ' is-done' : '');
    stSpan.textContent = '· ' + (statusLabels[shot.status] ?? shot.status);
    badges.append(stSpan);

    doc.replaceChildren();

    if (shot.dialogue) {
      const q = document.createElement('div');
      q.className = 'dialogue-quote';
      const lbl = document.createElement('span');
      lbl.className = 'dialogue-label';
      lbl.textContent = '台词 / 旁白';
      q.append(lbl, document.createTextNode(shot.dialogue));
      doc.append(q);
    }

    if (shot.parsed.beats.length) {
      const list = document.createElement('div');
      list.className = 'beat-list';
      for (const beat of shot.parsed.beats) {
        const card = document.createElement('div');
        card.className = 'beat-card';
        if (beat.time && shot.parsed.beats.length > 1) {
          const timeRow = document.createElement('div');
          timeRow.className = 'beat-time-row';
          timeRow.textContent = '节拍 · ' + beat.time;
          card.append(timeRow);
        }
        const grid = document.createElement('div');
        grid.className = 'beat-grid';
        if (beat.camera) {
          const col = document.createElement('div');
          col.className = 'beat-block';
          const lbl = document.createElement('span');
          lbl.className = 'beat-block-label';
          lbl.textContent = '景别/运镜：';
          col.append(lbl, document.createTextNode(beat.camera));
          grid.append(col);
        }
        if (beat.action) {
          const col = document.createElement('div');
          col.className = 'beat-block';
          const lbl = document.createElement('span');
          lbl.className = 'beat-block-label';
          lbl.textContent = '画面动作：';
          col.append(lbl, document.createTextNode(beat.action));
          grid.append(col);
        }
        if (grid.childNodes.length) card.append(grid);
        for (const extra of beat.extras) {
          const ex = document.createElement('div');
          ex.className = 'beat-block';
          const lbl = document.createElement('span');
          lbl.className = 'beat-block-label';
          lbl.textContent = extra.label + '：';
          ex.append(lbl, document.createTextNode(extra.value));
          card.append(ex);
        }
        list.append(card);
      }
      doc.append(list);

      if (shot.parsed.checks.length) {
        const ul = document.createElement('ul');
        ul.className = 'beat-check-list';
        for (const chk of shot.parsed.checks) {
          const li = document.createElement('li');
          li.textContent = (chk.done ? '☑ ' : '☐ ') + chk.text;
          ul.append(li);
        }
        doc.append(ul);
      }
    } else if (shot.scriptShot?.review) {
      const bodyWrap = document.createElement('div');
      bodyWrap.innerHTML = renderMarkdown(shot.scriptShot.review);
      doc.append(bodyWrap);
    } else {
      doc.innerHTML = '<p class="muted">这一镜暂无分镜正文描述。</p>';
    }

    if (shot.scriptShot?.details) {
      details.hidden = false;
      detailDoc.innerHTML = renderMarkdown(shot.scriptShot.details);
    }

    indicator.textContent = (shotIndex + 1) + ' / ' + unifiedShots.length;
    $('previousShot').disabled = shotIndex <= 0;
    $('nextShot').disabled = shotIndex >= unifiedShots.length - 1;
    reviseBtn.hidden = false;
    reviseBtn.dataset.copyPrompt = '帮我修改镜头 ' + shot.id + '（' + shot.title + '）：';
    return;
  }

  // Non-shot chapters (概览 / 视觉 / 音频 / 后期 / 意见): cleanly decoupled, zero horizontal scroll!
  pager.hidden = true;
  const decoupled = buildDecoupledChapters(directorScript.chapters ?? {});
  const markdownMap = {
    summary: decoupled.summary || directorScript.full,
    visual: decoupled.visual,
    audio: decoupled.audio,
    post: decoupled.post,
    notes: decoupled.notes,
    full: directorScript.full,
  };
  const content = markdownMap[scriptChapter] || (scriptChapter === 'post' ? '' : (directorScript.full || ''));
  doc.innerHTML = content ? renderMarkdown(content) : '';
  if (scriptChapter === 'post') {
    doc.append(buildPostEnhanceSection());
  }
  const readerBox = $('scriptReaderBox');
  if (readerBox) readerBox.scrollTop = 0;
}

// ======================== Mode B: Director Corkboard (6 Cards / Screen) ========================

function renderCorkboard() {
  const filtered = getVisibleFilmShots(corkFilter);
  const totalPages = Math.max(1, Math.ceil(filtered.length / CORK_PAGE_SIZE));
  if (corkPage >= totalPages) corkPage = totalPages - 1;
  if (corkPage < 0) corkPage = 0;

  $('corkboardCount').textContent = filtered.length + ' 镜';
  for (const btn of document.querySelectorAll('[data-cork-filter]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.corkFilter === corkFilter));
  }

  const grid = $('corkboardGrid');
  grid.replaceChildren();
  const slice = filtered.slice(corkPage * CORK_PAGE_SIZE, (corkPage + 1) * CORK_PAGE_SIZE);
  if (!slice.length) {
    grid.innerHTML = '<div class="muted" style="grid-column:1/-1;padding:36px;text-align:center;">当前筛选下没有镜头。</div>';
  } else {
    for (const shot of slice) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'cork-card' + (shot.id === selectedFilmId ? ' is-selected' : '');
      card.dataset.corkSelectShot = shot.id;

      const top = document.createElement('div');
      top.className = 'cork-card-top';
      const idEl = document.createElement('span');
      idEl.className = 'cork-id';
      idEl.textContent = shot.id;
      const rightBadges = document.createElement('div');
      rightBadges.style.display = 'flex';
      rightBadges.style.gap = '4px';
      const eng = document.createElement('span');
      eng.className = 'pill ' + (shot.engine === 'code' ? 'code' : 'ai');
      eng.textContent = shot.engine === 'code' ? '代码' : 'AI';
      rightBadges.append(eng);
      if (shot.durationSec) {
        const d = document.createElement('span');
        d.className = 'pill';
        d.textContent = formatDuration(shot.durationSec);
        rightBadges.append(d);
      }
      top.append(idEl, rightBadges);

      const title = document.createElement('div');
      title.className = 'cork-title';
      title.textContent = shot.title;

      const excerpt = document.createElement('div');
      excerpt.className = 'cork-excerpt';
      excerpt.textContent = shot.dialogue ? '🎙 ' + shot.dialogue + ' — ' + shot.excerpt : shot.excerpt;

      const foot = document.createElement('div');
      foot.className = 'cork-foot';
      foot.innerHTML = '<span>' + (statusLabels[shot.status] ?? shot.status) + '</span><span>点此看片精读 →</span>';

      card.append(top, title, excerpt, foot);
      grid.append(card);
    }
  }
  $('corkboardPageInfo').textContent = '第 ' + (corkPage + 1) + ' / ' + totalPages + ' 屏';
  $('corkboardPrev').disabled = corkPage <= 0;
  $('corkboardNext').disabled = corkPage >= totalPages - 1;
}

// ======================== Selection & Navigation Helpers ========================

function selectFilmItem(filmId, options = {}) {
  stageOverrideAsset = null;
  selectedFilmId = filmId;
  chapterPage = 0;
  if (filmId === '__master__') {
    if (!masterActiveShotId && unifiedShots.length) masterActiveShotId = unifiedShots[0].id;
    scriptChapter = unifiedShots.length ? 'full_script' : (directorScript?.chapters?.summary ? 'summary' : 'full');
  } else {
    scriptChapter = 'shot';
  }
  if (dockTab !== 'filmstrip' && options.switchToFilmstrip) dockTab = 'filmstrip';
  renderFilmTimeline();
  renderMergedDock();
  renderStage();
  renderScriptPanel();
  renderQuickPrompts();

  if (options.scrollIntoView && dockTab === 'filmstrip') {
    const el = $('filmstrip')?.querySelector('[data-select-film="' + CSS.escape(filmId) + '"]');
    el?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  }
}

function stepFilmItem(delta) {
  const items = [];
  if (currentMasterItem || unifiedShots.length) items.push('__master__');
  for (const s of getVisibleFilmShots(filmFilter)) items.push(s.id);
  if (!items.length) return;
  const idx = items.indexOf(selectedFilmId);
  const nextIdx = Math.min(items.length - 1, Math.max(0, (idx < 0 ? 0 : idx) + delta));
  if (nextIdx !== idx || stageOverrideAsset) {
    selectFilmItem(items[nextIdx], { scrollIntoView: true, switchToFilmstrip: true });
  }
}

// ======================== Data Loaders ========================

async function loadAssetsAndScript(epoch) {
  const dir = projectDir;
  const [assetsResult, scriptResult] = await Promise.all([
    api('/api/assets').catch(() => null),
    fetch('/api/script', { headers: { [WORKSPACE_HEADER]: workspaceHeader() } })
      .then(async res => ({ ok: res.ok, text: res.ok ? await res.text() : '' }))
      .catch(() => ({ ok: false, text: '' })),
    loadVersions().catch(() => null),
  ]);
  if (epoch !== pageEpoch || projectDir !== dir) return;

  if (assetsResult) assetsView = organizeAssets(assetsResult.assets ?? [], assetsResult.context || {});
  directorScript = scriptResult.text?.trim() ? splitDirectorScript(scriptResult.text) : null;

  rebuildUnifiedModel();
  renderFilmTimeline();
  renderMergedDock();
  renderStage();
  renderScriptPanel();
  if (corkboardOpen) renderCorkboard();
  renderVersionChip();
}

async function refresh(epoch = pageEpoch, { silent = false } = {}) {
  const mine = epoch;
  try {
    const settings = await loadSettings(mine);
    if (!settings || mine !== pageEpoch) return;
    if (!projectDir || !settings.engineReady) { syncOverlayVisibility(); return; }
    const status = await post('/api/operation', { command: 'status' });
    if (mine !== pageEpoch) return;
    const next = await post('/api/operation', { command: 'next' });
    if (mine !== pageEpoch) return;

    const sig = JSON.stringify({
      stage: status.result?.stage,
      rev: status.result?.revision,
      serial: status.result?.serial,
      assets: status.result?.assetCount,
      done: (status.result?.stepsSnapshot ?? []).filter(s => s.status === 'done').length,
      next: next.result?.code,
    });
    if (silent && sig === lastStatusSig) return;
    lastStatusSig = sig;

    renderStatus(status.result);
    renderNext(next.result);
    await loadAssetsAndScript(mine);
  } catch (error) {
    if (mine === pageEpoch && !silent) notice(error.message);
  }
}

// ======================== Secondary View: Script Version History (Read-Only) ========================

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('zh-CN', { hour12: false });
}
function makeBadge(text, kind = '') {
  const span = document.createElement('span');
  span.className = 'badge' + (kind ? ' ' + kind : '');
  span.textContent = text;
  return span;
}
function changeBadge(change) {
  const kind = change === 'added' ? 'added' : change === 'removed' ? 'removed'
    : change === 'moved' || change === 'moved-modified' ? 'restore' : change === 'modified' ? 'current' : '';
  return makeBadge(changeLabels[change] ?? change, kind);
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
  chip.textContent = '历史 · V' + versionsData.currentRevision + (versionsData.current?.dirty ? ' *' : '');
  chip.setAttribute('aria-pressed', String(historyMode));
}
async function loadVersions(force = false) {
  if (!projectDir) return null;
  if (!force && versionsLoaded && versionsProject === projectDir) return versionsData;
  const dir = projectDir; const epoch = pageEpoch;
  try {
    const body = await api('/api/script/versions?limit=30');
    if (epoch !== pageEpoch || projectDir !== dir) return null;
    versionsProject = dir; versionsLoaded = true; versionsData = body.result;
    renderVersionChip(); return versionsData;
  } catch (error) {
    if (epoch === pageEpoch && projectDir === dir) {
      versionsProject = dir; versionsLoaded = true;
      versionsData = { available: false, message: error.message, entries: [], total: 0, currentRevision: null, current: null };
      renderVersionChip();
    }
    return versionsData;
  }
}
function renderHistoryList() {
  const list = $('historyList');
  list.replaceChildren();
  $('historyMeta').textContent = versionsData?.available
    ? '共 ' + (versionsData.total ?? historyEntries.length) + ' 个版本' + (versionsData.current?.dirty ? ' · 有未同步修改' : '') : '';
  if (!historyEntries.length) {
    list.innerHTML = '<li class="muted">' + (historyQuery ? '没有匹配的版本。' : '还没有可显示的历史版本。') + '</li>';
  }
  for (const entry of historyEntries) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'history-item'; button.dataset.historyCommit = entry.commit;
    if (entry.commit === historySelected) button.setAttribute('aria-current', 'true');
    const top = document.createElement('span'); top.className = 'history-item-top';
    const rev = document.createElement('span'); rev.className = 'history-rev'; rev.textContent = 'V' + (entry.revision ?? '?');
    top.append(rev);
    if (entry.current) top.append(makeBadge('当前', 'current'));
    if (entry.published === true) top.append(makeBadge('已发布', 'published'));
    if (entry.restoredFrom) top.append(makeBadge('恢复来源', 'restore'));
    if (entry.conflict) top.append(makeBadge('修订冲突', 'warn'));
    const title = document.createElement('span'); title.className = 'history-item-title'; title.textContent = entry.summary || entry.subject || entry.shortCommit;
    const sub = document.createElement('span'); sub.className = 'history-item-sub'; sub.textContent = [entry.changeSummary, formatDate(entry.committedAt), entry.shortCommit].filter(Boolean).join(' · ');
    button.append(top, title, sub); li.append(button); list.append(li);
  }
  $('historyMore').hidden = !historyNextCursor;
}
async function fetchVersionsPage({ cursor = null, append = false } = {}) {
  if (!projectDir) return;
  const dir = projectDir; const epoch = pageEpoch; const token = ++historyPageToken;
  const params = new URLSearchParams({ limit: '30' });
  if (historyQuery) params.set('query', historyQuery);
  if (cursor) params.set('cursor', cursor);
  if (!append && !historyEntries.length) $('historyList').innerHTML = '<li class="muted">正在读取版本历史…</li>';
  try {
    const body = await api('/api/script/versions?' + params.toString());
    if (epoch !== pageEpoch || projectDir !== dir || token !== historyPageToken) return;
    versionsData = body.result; versionsProject = dir; versionsLoaded = true;
    historyEntries = append ? [...historyEntries, ...(body.result.entries ?? [])] : (body.result.entries ?? []);
    historyNextCursor = body.result.nextCursor ?? null;
    if (!append && historySelected && !historyEntries.some(e => e.commit === historySelected)) historySelected = null;
    renderVersionChip(); renderHistoryList();
    if (!body.result.available) renderHistoryUnavailable();
  } catch (error) {
    if (epoch !== pageEpoch || projectDir !== dir || token !== historyPageToken) return;
    versionsData = { available: false, message: error.message, entries: [], total: 0, currentRevision: null, current: null };
    historyEntries = []; historyNextCursor = null;
    renderVersionChip(); renderHistoryList(); renderHistoryUnavailable();
  }
}
function renderHistoryUnavailable() {
  $('historyTitle').textContent = '版本历史不可用'; $('historyBadges').replaceChildren(); $('historySummary').textContent = '';
  $('historyDiffBar').hidden = true; $('historyCompare').hidden = true; $('historyRawMode').hidden = true;
  $('historyTextMode').hidden = true; $('historyYamlMode').hidden = true; $('historyRestoreCopy').hidden = true;
  $('historyBody').replaceChildren(noteEl(versionsData?.message || '当前项目没有可用的版本历史。', 'warn'));
}
async function enterHistory(commit) {
  if (!projectDir) return;
  corkboardOpen = false; historyMode = true;
  historyCompare = false; historyDiff = null; historyRaw = false; historyDiffMode = 'structured';
  syncOverlayVisibility(); renderVersionChip();
  historyQuery = ''; $('historySearch').value = '';
  await fetchVersionsPage({ cursor: null, append: false });
  if (!historyMode) return;
  if (!versionsData?.available) { renderHistoryUnavailable(); return; }
  const target = commit && historyEntries.some(e => e.commit === commit) ? commit : (versionsData.currentCommit || historyEntries[0]?.commit);
  if (target) await selectHistoryVersion(target);
}
function exitHistory() { historyMode = false; historyCompare = false; historyDiff = null; syncOverlayVisibility(); renderVersionChip(); }
function versionOptionLabel(commit) {
  const entry = historyEntries.find(item => item.commit === commit);
  if (entry) return 'V' + (entry.revision ?? '?') + ' · ' + (entry.changeSummary || entry.summary || entry.shortCommit);
  if (commit === currentVersionCommit()) return '当前 V' + (versionsData?.currentRevision ?? '?');
  return commit.slice(0, 7);
}
function fillDiffSelect(select, value) {
  const commits = historyEntries.map(e => e.commit);
  const extra = [];
  for (const c of [currentVersionCommit(), value]) if (c && !commits.includes(c) && !extra.includes(c)) extra.push(c);
  select.replaceChildren(...[...commits, ...extra].map(c => new Option(versionOptionLabel(c), c)));
  select.value = value;
}
function defaultComparePair(commit) {
  const cur = currentVersionCommit();
  const other = historyEntries.find(e => e.commit !== (cur || commit))?.commit || commit;
  if (cur && commit && commit !== cur) return { from: commit, to: cur };
  if (commit && cur && commit === cur) return { from: other, to: cur };
  return { from: other || commit || '', to: cur || commit || other || '' };
}
function syncHistoryControls() {
  const detail = historyDetail; const cur = currentVersionCommit();
  const cmpAvail = Boolean(cur && detail && detail.commit !== cur);
  $('historyCompare').hidden = !cmpAvail && !historyCompare;
  $('historyCompare').textContent = historyCompare ? '退出对比' : '与当前版对比';
  $('historyRawMode').hidden = historyCompare || !detail;
  $('historyRawMode').textContent = historyRaw ? '查看渲染稿' : '查看原文';
  $('historyTextMode').hidden = !historyCompare; $('historyYamlMode').hidden = !historyCompare;
  $('historyDiffBar').hidden = !historyCompare;
  const restoreBtn = $('historyRestoreCopy');
  if (detail && !detail.current && detail.restorable !== false) {
    restoreBtn.hidden = false;
    const rev = detail.revision != null ? 'V' + detail.revision : detail.shortCommit;
    restoreBtn.dataset.copyPrompt = '请帮我预览将剧本恢复到历史版本 ' + rev + '（' + detail.shortCommit + '）的影响，确认后再恢复。';
  } else restoreBtn.hidden = true;
  if (historyCompare) {
    if (!historyDiffFrom) historyDiffFrom = historySelected || cur || historyEntries[0]?.commit || '';
    if (!historyDiffTo) historyDiffTo = cur || historyEntries[0]?.commit || '';
    fillDiffSelect($('diffFrom'), historyDiffFrom); fillDiffSelect($('diffTo'), historyDiffTo);
    $('diffChangesOnly').checked = historyChangesOnly;
  }
}
async function selectHistoryVersion(commit) {
  if (!commit) return;
  historySelected = commit;
  if (historyCompare) { const pair = defaultComparePair(commit); historyDiffFrom = pair.from; historyDiffTo = pair.to; historyDiff = null; }
  else { historyRaw = false; historyDiff = null; }
  renderHistoryList();
  const dir = projectDir; const epoch = pageEpoch; const token = ++historyDetailToken;
  $('historyTitle').textContent = '读取版本…'; $('historyBadges').replaceChildren(); $('historySummary').textContent = ''; $('historyBody').replaceChildren();
  try {
    const body = await api('/api/script/version?commit=' + encodeURIComponent(commit));
    if (epoch !== pageEpoch || projectDir !== dir || token !== historyDetailToken) return;
    historyDetail = body.result; renderHistoryDetail();
  } catch (error) {
    if (epoch !== pageEpoch || projectDir !== dir || token !== historyDetailToken) return;
    historyDetail = null; $('historyTitle').textContent = '读取失败'; $('historyBody').replaceChildren(noteEl(error.message, 'warn'));
  }
}
function renderHistoryDetail() {
  const detail = historyDetail; if (!detail) return;
  syncHistoryControls();
  $('historyTitle').textContent = (detail.revision != null ? 'V' + detail.revision : '历史版本') + ' · ' + (detail.summary || detail.subject || detail.shortCommit);
  const badges = $('historyBadges'); badges.replaceChildren();
  if (detail.current) badges.append(makeBadge('当前工作稿', 'current'));
  if (detail.published === true) badges.append(makeBadge('已发布', 'published'));
  if (detail.restoredFrom) badges.append(makeBadge('恢复来源 V' + (detail.restoredFrom.revision ?? '?'), 'restore'));
  if (detail.conflict) badges.append(makeBadge('修订冲突', 'warn'));
  const parts = [detail.shortCommit, formatDate(detail.committedAt), detail.author];
  if (detail.shotCount != null) parts.push(detail.shotCount + ' 个镜头');
  $('historySummary').textContent = parts.filter(Boolean).join(' · ');
  if (historyCompare) {
    if (!historyDiff || historyDiff.from?.commit !== historyDiffFrom || historyDiff.to?.commit !== historyDiffTo) void runHistoryDiff().catch(err => notice(err.message));
    else renderCompareBody();
    return;
  }
  const body = $('historyBody'); body.replaceChildren();
  if (detail.current && versionsData?.current?.dirty) {
    const det = document.createElement('details'); det.className = 'diff-panel'; det.open = true;
    const sum = document.createElement('summary'); sum.textContent = '当前工作稿有未同步修改';
    det.append(sum, renderDiffLines(versionsData.current?.dirtyDiff || '')); body.append(det);
  }
  const md = typeof detail.markdown === 'string' ? detail.markdown : '';
  if (historyRaw || detail.markdownSource === 'raw' || detail.parseError) {
    const pre = document.createElement('pre'); pre.style.whiteSpace = 'pre-wrap'; pre.textContent = md || '（无文本）'; body.append(pre);
  } else if (md.trim()) {
    const art = document.createElement('article'); art.innerHTML = renderMarkdown(md); body.append(art);
  } else body.append(noteEl('该版本没有可显示的导演稿文本。'));
}
async function runHistoryDiff() {
  if (!historyCompare || !historyDiffFrom || !historyDiffTo) return;
  if (historyDiffFrom === historyDiffTo) { historyDiff = null; renderCompareBody(); return; }
  const dir = projectDir; const epoch = pageEpoch; const token = ++historyDiffToken;
  $('historyBody').replaceChildren(noteEl('正在对比版本差异…'));
  try {
    const body = await api('/api/script/diff?from=' + encodeURIComponent(historyDiffFrom) + '&to=' + encodeURIComponent(historyDiffTo));
    if (epoch !== pageEpoch || projectDir !== dir || token !== historyDiffToken) return;
    historyDiff = body.result; renderCompareBody();
  } catch (error) {
    if (epoch !== pageEpoch || projectDir !== dir || token !== historyDiffToken) return;
    $('historyBody').replaceChildren(noteEl('对比失败：' + error.message, 'warn'));
  }
}
function renderDiffLines(text) {
  const box = document.createElement('div'); box.className = 'diff-lines';
  const value = String(text ?? '');
  if (!value.trim()) { box.innerHTML = '<span class="diff-line meta">（没有差异内容）</span>'; return box; }
  for (const line of value.split(/\r?\n/)) {
    const span = document.createElement('span');
    let cls = 'diff-line';
    if (line.startsWith('@@')) cls += ' hunk';
    else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) cls += ' meta';
    else if (line.startsWith('+')) cls += ' add';
    else if (line.startsWith('-')) cls += ' del';
    span.className = cls; span.textContent = line || ' '; box.append(span);
  }
  return box;
}
function renderFieldDiff(field) {
  const wrap = document.createElement('div'); wrap.className = 'diff-field';
  const label = document.createElement('div'); label.className = 'diff-label';
  label.textContent = (field.label ?? field.key) + (field.change && field.change !== 'unchanged' ? ' · ' + (changeLabels[field.change] ?? field.change) : '');
  wrap.append(label);
  if (field.change !== 'added' && (field.change !== 'unchanged' || field.before)) {
    const before = document.createElement('div'); before.className = 'diff-before'; before.textContent = String(field.before ?? '（空）'); wrap.append(before);
  }
  if (field.change !== 'removed' && (field.change !== 'unchanged' || field.after)) {
    const after = document.createElement('div'); after.className = 'diff-after'; after.textContent = String(field.after ?? '（空）'); wrap.append(after);
  }
  return wrap;
}
function renderCompareBody() {
  const body = $('historyBody'); body.replaceChildren();
  if (historyDiffFrom === historyDiffTo) { body.append(noteEl('选择的起点与终点是同一版本，请更换其中一个版本。')); return; }
  const diff = historyDiff;
  if (!diff || diff.from?.commit !== historyDiffFrom || diff.to?.commit !== historyDiffTo) return;
  const stats = diff.stats ?? {};
  $('historySummary').textContent = 'V' + (diff.from.revision ?? '?') + ' → V' + (diff.to.revision ?? '?')
    + (diff.comparable ? ' · 分镜 ' + stats.shotsBefore + '→' + stats.shotsAfter + ' · 修改 ' + stats.modified + ' · 新增 ' + stats.added + ' · 删除 ' + stats.removed : '');
  const makePanel = title => { const s = document.createElement('section'); s.className = 'diff-panel'; const h = document.createElement('h3'); h.textContent = title; s.append(h); return s; };
  if (historyDiffMode === 'yaml' || historyDiffMode === 'text' || !diff.comparable) {
    const p = makePanel(historyDiffMode === 'yaml' ? 'YAML 逐行差异' : '导演稿逐行文本差异');
    p.append(renderDiffLines(historyDiffMode === 'yaml' ? diff.yamlDiff : diff.textDiff));
    body.append(p); return;
  }
  const ov = (diff.overview?.fields ?? []).filter(f => !historyChangesOnly || f.change !== 'unchanged');
  if (ov.length) { const p = makePanel('概览'); for (const f of ov) p.append(renderFieldDiff(f)); body.append(p); }
  const sh = (diff.shots?.items ?? []).filter(s => !historyChangesOnly || s.change !== 'unchanged');
  if (sh.length) {
    const p = makePanel('分镜改动');
    for (const shot of sh) {
      const node = document.createElement('div'); node.className = 'diff-item';
      const head = document.createElement('div'); head.className = 'diff-item-head';
      head.append(document.createTextNode('镜头 ' + shot.shotId), changeBadge(shot.change)); node.append(head);
      for (const f of (shot.fields ?? []).filter(field => !historyChangesOnly || field.change !== 'unchanged')) node.append(renderFieldDiff(f));
      p.append(node);
    }
    body.append(p);
  }
  if (!body.childNodes.length) body.append(noteEl('所选两个版本之间没有检测到结构化改动。'));
}

// ======================== Environment (Read-Only) ========================

function renderEnvReport(report) {
  envReport = report;
  const summary = report.summary ?? {};
  const overall = envOverallLabels[summary.overall] ?? summary.overall ?? '未知';
  const pillClass = 'pill ' + (summary.overall === 'ready' ? 'ok' : summary.overall === 'partial' ? 'reusable' : summary.overall === 'unknown' ? 'unknown' : 'missing');
  $('envOverall').textContent = overall; $('envOverall').className = pillClass;
  $('envSummaryPill').textContent = overall; $('envSummaryPill').className = pillClass;
  $('envHeadline').textContent = summary.headline ?? '';
  $('envSummaryText').textContent = (summary.headline ?? '') + (report.generatedAt ? ' · 最近回填 ' + new Date(report.generatedAt).toLocaleString() : '');

  const hasAlert = summary.overall === 'blocked' || summary.overall === 'partial';
  $('envTabDot').hidden = !hasAlert;

  const blocking = $('envBlocking'); blocking.replaceChildren();
  const featureLabels = Object.fromEntries((report.features ?? []).map(item => [item.id, item.label]));
  const issues = [];
  for (const id of summary.blockedFeatures ?? []) issues.push('阻塞：' + (featureLabels[id] ?? id));
  for (const id of summary.optionalMissing ?? []) issues.push('可选未就绪：' + (featureLabels[id] ?? id));
  for (const action of (report.nextActions ?? []).slice(0, 6)) {
    issues.push((featureLabels[action.feature] ?? action.feature) + ' · ' + (envStatusLabels[action.status] ?? action.status) + ' · ' + action.label);
  }
  for (const text of issues) { const li = document.createElement('li'); li.textContent = text; blocking.append(li); }

  const box = $('envFeatures'); box.replaceChildren();
  if (!report.features?.length) { box.innerHTML = '<p class="env-meta">尚无核查结果。点击右上「复制：让 Agent 检查环境」即可回填。</p>'; return; }
  for (const item of report.features ?? []) {
    const detail = document.createElement('details'); detail.className = 'env-item';
    const sum = document.createElement('summary');
    const nameEl = document.createElement('strong'); nameEl.textContent = item.label;
    const pill = document.createElement('span'); pill.className = 'pill ' + item.status; pill.textContent = envStatusLabels[item.status] ?? item.status;
    const note = document.createElement('span'); note.className = 'muted'; note.textContent = item.summary + (item.optional ? ' · 可选' : '');
    sum.append(nameEl, pill, note); detail.append(sum);
    const body = document.createElement('div'); body.className = 'env-item-body';
    for (const check of item.checks ?? []) {
      const row = document.createElement('div'); row.className = 'env-check';
      const head = document.createElement('div'); head.className = 'row';
      const label = document.createElement('strong'); label.textContent = check.label;
      const badge = document.createElement('span'); badge.className = 'pill ' + check.status; badge.textContent = envStatusLabels[check.status] ?? check.status;
      head.append(label, badge); row.append(head);
      const locText = [check.path, check.version].filter(Boolean).join(' · ');
      if (locText) { const loc = document.createElement('div'); loc.className = 'path'; loc.textContent = locText; row.append(loc); }
      if (check.detail) { const d = document.createElement('div'); d.textContent = check.detail; row.append(d); }
      if (check.action) { const a = document.createElement('div'); a.textContent = '下一步：' + check.action; row.append(a); }
      body.append(row);
    }
    detail.append(body); box.append(detail);
  }
}

async function loadEnvironment(epoch = pageEpoch) {
  try {
    const report = await api('/api/env/findings');
    if (epoch !== pageEpoch) return;
    renderEnvReport(report);
  } catch (error) {
    if (epoch === pageEpoch) $('envHeadline').textContent = '环境检测失败：' + error.message;
  }
}

// ======================== Tabs, Unified Back Stack & Mouse Side-Button ========================

const tabs = [...document.querySelectorAll('[role=tab]')];
let lastBackHandledAt = 0;

function hasSecondaryView() {
  return Boolean(pickerForced || historyMode || corkboardOpen || selectedView !== 'overview' || stageOverrideAsset);
}

function pushSecondaryState(kind) {
  try {
    if (window.history?.state?.mvwSecondary !== kind) {
      window.history.pushState({ mvwSecondary: kind }, '');
    }
  } catch { /* ignore in restricted origins */ }
}

function clearSecondaryHistoryFlag() {
  try {
    if (!hasSecondaryView() && window.history?.state?.mvwSecondary) {
      window.history.replaceState(null, '');
    }
  } catch { /* ignore */ }
}

async function navigateBack({ fromPopstate = false } = {}) {
  const now = Date.now();
  if (now - lastBackHandledAt < 120) return false;
  if (!hasSecondaryView()) return false;
  lastBackHandledAt = now;

  if (pickerForced) {
    pickerForced = false;
    $('projectPicker').hidden = true;
    syncToggleButtonStates();
  } else if (historyMode) {
    exitHistory();
  } else if (corkboardOpen) {
    corkboardOpen = false;
    syncOverlayVisibility();
  } else if (selectedView !== 'overview') {
    const overviewTab = $('overviewTab');
    if (overviewTab) await selectTab(overviewTab, { skipPush: true });
  } else if (stageOverrideAsset) {
    stageOverrideAsset = null;
    renderStage(true);
    renderMergedDock();
  }
  if (!fromPopstate) clearSecondaryHistoryFlag();
  return true;
}

async function selectTab(target, { skipPush = false } = {}) {
  selectedView = target.getAttribute('aria-controls');
  for (const tab of tabs) {
    const selected = tab === target;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !selected;
  }
  if (selectedView !== 'overview' && !skipPush) pushSecondaryState('tab:' + selectedView);
  if (selectedView === 'env') await loadEnvironment(pageEpoch);
}

async function switchProject(target) {
  const epoch = ++pageEpoch;
  pickerForced = false; projectDir = ''; resetProjectView('');
  $('projectState').textContent = '切换中…'; $('projectPath').textContent = target ?? '未绑定项目'; $('projectPicker').hidden = true;
  try {
    await post('/api/settings', { projectDir: target });
    if (epoch !== pageEpoch) return;
    notice(target ? '已切换项目' : '已清除当前工作区项目绑定');
    await refresh(epoch); await loadEnvironment(epoch);
  } catch (error) {
    if (epoch !== pageEpoch) return;
    notice('切换失败：' + error.message); await refresh(epoch);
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
    pushSecondaryState('picker');
    syncToggleButtonStates();
  } catch (error) { notice(error.message); }
}

// ======================== Event Listeners ========================

function timeFromPointerEvent(event) {
  const track = $('timelineTrack');
  if (!track || !timelineModel.totalSec) return 0;
  const rect = track.getBoundingClientRect();
  if (!rect.width) return 0;
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  return ratio * timelineModel.totalSec;
}

function showTimelineHoverTip(event) {
  const tip = $('timelineHoverTip');
  const track = $('timelineTrack');
  if (!tip || !track || !timelineModel.totalSec) return;
  const rect = track.getBoundingClientRect();
  if (!rect.width) return;
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  const sec = ratio * timelineModel.totalSec;
  const hit = findShotSegmentAt(sec);
  tip.textContent = formatClock(sec) + (hit ? ' · ' + hit.shotId : '');
  tip.style.left = (Math.min(96, Math.max(4, ratio * 100))) + '%';
  tip.hidden = false;
}

const timelineTrackEl = $('timelineTrack');
if (timelineTrackEl) {
  timelineTrackEl.addEventListener('pointermove', event => {
    showTimelineHoverTip(event);
    if (timelineScrubbing) scrubTimelineTo(timeFromPointerEvent(event), { commit: false });
  });
  timelineTrackEl.addEventListener('pointerleave', () => {
    if (!timelineScrubbing) {
      const tip = $('timelineHoverTip');
      if (tip) tip.hidden = true;
    }
  });
  timelineTrackEl.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    timelineScrubbing = true;
    timelineTrackEl.classList.add('is-scrubbing');
    try { timelineTrackEl.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    showTimelineHoverTip(event);
    scrubTimelineTo(timeFromPointerEvent(event), { commit: false });
  });
  const endScrub = event => {
    if (!timelineScrubbing) return;
    timelineScrubbing = false;
    timelineTrackEl.classList.remove('is-scrubbing');
    try { timelineTrackEl.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    scrubTimelineTo(timeFromPointerEvent(event), { commit: true });
    const tip = $('timelineHoverTip');
    if (tip) tip.hidden = true;
  };
  timelineTrackEl.addEventListener('pointerup', endScrub);
  timelineTrackEl.addEventListener('pointercancel', endScrub);
  timelineTrackEl.addEventListener('keydown', event => {
    if (!timelineModel.totalSec) return;
    if (event.key === 'ArrowLeft') { event.preventDefault(); scrubTimelineTo(currentTimelineSec - 5, { commit: true }); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); scrubTimelineTo(currentTimelineSec + 5, { commit: true }); }
  });
}

$('diffFrom').addEventListener('change', e => { historyDiffFrom = e.target.value; historyDiff = null; void runHistoryDiff(); });
$('diffTo').addEventListener('change', e => { historyDiffTo = e.target.value; historyDiff = null; void runHistoryDiff(); });
$('diffChangesOnly').addEventListener('change', e => { historyChangesOnly = e.target.checked; if (historyCompare && historyDiff) renderCompareBody(); });
$('historySearch').addEventListener('input', e => {
  historyQuery = e.target.value.trim();
  if (historySearchTimer) clearTimeout(historySearchTimer);
  historySearchTimer = setTimeout(() => {
    historySearchTimer = null;
    void fetchVersionsPage({ cursor: null, append: false }).then(async () => {
      if (!historyMode || !versionsData?.available) return;
      const target = historySelected && historyEntries.some(item => item.commit === historySelected) ? historySelected : historyEntries[0]?.commit;
      if (target) await selectHistoryVersion(target);
    });
  }, 260);
});

document.querySelector('[role=tablist]').addEventListener('keydown', event => {
  const index = tabs.indexOf(event.target);
  if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const focus = { Home: 0, End: tabs.length - 1, ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length }[event.key];
  tabs[focus].focus();
  void selectTab(tabs[focus]).catch(err => notice(err.message));
});

document.addEventListener('keydown', event => {
  const tag = (event.target?.tagName ?? '').toLowerCase();
  if (['input', 'textarea', 'select', 'video', 'audio'].includes(tag)) return;
  if (event.target?.getAttribute?.('role') === 'tab') return;
  if (event.key === 'Escape' || (event.altKey && event.key === 'ArrowLeft')) {
    if (hasSecondaryView()) {
      event.preventDefault();
      void navigateBack();
      return;
    }
  }
  if (selectedView !== 'overview' || !projectDir || historyMode) return;
  if (event.key === 'ArrowLeft') {
    if (corkboardOpen) { corkPage = Math.max(0, corkPage - 1); renderCorkboard(); }
    else stepFilmItem(-1);
  } else if (event.key === 'ArrowRight') {
    if (corkboardOpen) { corkPage++; renderCorkboard(); }
    else stepFilmItem(1);
  }
});

// Mouse Side-Button Back support (both native WebView popstate AND raw button === 3)
window.addEventListener('popstate', () => {
  if (hasSecondaryView()) void navigateBack({ fromPopstate: true });
});
window.addEventListener('mouseup', event => {
  if (event.button === 3 && hasSecondaryView()) {
    event.preventDefault();
    void navigateBack();
  }
});
window.addEventListener('auxclick', event => {
  if (event.button === 3 && hasSecondaryView()) event.preventDefault();
});

document.addEventListener('click', async event => {
  // Click any sentence in the human-readable full screenplay to seek directly to that moment
  const seekSentence = event.target.closest?.('.script-sentence[data-script-seek-shot]');
  if (seekSentence) {
    const shotId = seekSentence.dataset.scriptSeekShot;
    const startSec = Number(seekSentence.dataset.scriptSeekSec) || 0;
    masterActiveShotId = shotId;
    scrubTimelineTo(startSec, { commit: true });
    syncFullScriptActiveHighlight(shotId, { scroll: false });
    return;
  }
  const target = event.target.closest('button');
  if (!target) return;
  try {
    if (target.dataset.copyPrompt) { await copyPrompt(target.dataset.copyPrompt); return; }
    if (tabs.includes(target)) {
      const targetView = target.getAttribute('aria-controls');
      // Clicking an already-active secondary tab (环境 / 帮助) toggles it closed back to 看片台
      if (targetView !== 'overview' && selectedView === targetView) {
        const overviewTab = $('overviewTab');
        if (overviewTab) await selectTab(overviewTab, { skipPush: true });
        clearSecondaryHistoryFlag();
        return;
      }
      // Clicking 看片台 while a secondary overlay is open closes all overlays cleanly
      if (targetView === 'overview' && (pickerForced || historyMode || corkboardOpen)) {
        pickerForced = false;
        $('projectPicker').hidden = true;
        if (historyMode) exitHistory();
        corkboardOpen = false;
        syncOverlayVisibility();
        clearSecondaryHistoryFlag();
      }
      await selectTab(target);
      return;
    }
    if (target.dataset.openTab) {
      const tab = tabs.find(t => t.getAttribute('aria-controls') === target.dataset.openTab);
      if (tab) await selectTab(tab);
      return;
    }
    if (target.dataset.backToViewer) {
      const overviewTab = $('overviewTab');
      if (overviewTab) await selectTab(overviewTab, { skipPush: true });
      clearSecondaryHistoryFlag();
      return;
    }
    if (target.id === 'toggleStepsBtn') {
      const box = $('allSteps');
      const nextOpen = box.hidden || !box.open;
      box.hidden = !nextOpen;
      box.open = nextOpen;
      target.textContent = nextOpen ? '收起 ▴' : '明细 ▾';
      syncToggleButtonStates();
      return;
    }
    if (target.id === 'themeToggle') { toggleTheme(); return; }
    if (target.id === 'switchProject') {
      if (pickerForced && !$('projectPicker').hidden) {
        pickerForced = false;
        $('projectPicker').hidden = true;
        syncToggleButtonStates();
        clearSecondaryHistoryFlag();
      } else {
        await openSwitchPicker();
      }
      return;
    }
    if (target.dataset.selectProject) { await switchProject(target.dataset.selectProject); return; }
    if (target.id === 'pickerCancel') { pickerForced = false; $('projectPicker').hidden = true; syncToggleButtonStates(); clearSecondaryHistoryFlag(); return; }
    if (target.id === 'pickerClear') { await switchProject(null); return; }
    if (target.id === 'refresh') {
      versionsLoaded = false; lastStatusSig = '';
      await refresh(pageEpoch); await loadEnvironment(pageEpoch);
      if (historyMode && projectDir) await enterHistory(historySelected || undefined);
      showToast('已刷新最新项目状态');
      return;
    }

    // Merged Bottom Dock Tabs (成片与分镜 / 定妆图 / 配音配乐 / 历史素材)
    if (target.dataset.dockTab) {
      dockTab = target.dataset.dockTab;
      renderMergedDock();
      return;
    }

    // Filmstrip & Stage Controls
    if (target.dataset.selectFilm) {
      if (corkboardOpen) { corkboardOpen = false; syncOverlayVisibility(); }
      selectFilmItem(target.dataset.selectFilm);
      return;
    }
    if (target.dataset.filmFilter) { filmFilter = target.dataset.filmFilter; renderFilmstrip(); return; }
    if (target.dataset.audioFilter) { audioFilter = target.dataset.audioFilter; renderMergedDock(); return; }
    if (target.dataset.historyFilter) { historyFilter = target.dataset.historyFilter; renderMergedDock(); return; }
    if (target.id === 'stagePrev') { stepFilmItem(-1); return; }
    if (target.id === 'stageNext') { stepFilmItem(1); return; }
    if (target.id === 'stageBackToFilm') {
      stageOverrideAsset = null; renderStage(true); renderMergedDock(); return;
    }

    // Preview Dock Asset (Anchor Image / Audio / History Render) on Left Stage
    if (target.dataset.previewAssetId) {
      const asset = findAssetById(target.dataset.previewAssetId);
      if (asset) {
        stageOverrideAsset = {
          kind: target.dataset.previewKind || classifyAsset(asset).type,
          asset,
          title: target.dataset.previewTitle || asset.id,
          meta: assetBaseName(asset.localPath),
        };
        const linkedShot = target.dataset.previewShotId;
        if (linkedShot && unifiedShots.some(s => s.id === linkedShot)) {
          masterActiveShotId = linkedShot;
          selectedFilmId = linkedShot;
          scriptChapter = 'shot';
          renderScriptPanel();
        }
        renderStage(true);
        renderMergedDock();
        pushSecondaryState('preview');
      }
      return;
    }

    // Full-film screenplay line click: seek Master straight to that shot's timestamp!
    if (target.dataset.scriptSeekShot) {
      const shotId = target.dataset.scriptSeekShot;
      const startSec = Number(target.dataset.scriptSeekSec) || 0;
      masterActiveShotId = shotId;
      scrubTimelineTo(startSec, { commit: true });
      syncFullScriptActiveHighlight(shotId, { scroll: false });
      return;
    }

    // Script Chapters & Pager
    if (target.dataset.scriptChapter) {
      scriptChapter = target.dataset.scriptChapter;
      chapterPage = 0;
      renderScriptPanel();
      return;
    }
    if (target.dataset.jumpShot) {
      selectFilmItem(target.dataset.jumpShot, { scrollIntoView: true, switchToFilmstrip: true });
      return;
    }
    if (target.id === 'previousShot' || target.id === 'nextShot') {
      const delta = target.id === 'previousShot' ? -1 : 1;
      if (scriptChapter === 'shot' && unifiedShots.length) {
        const curId = activeScriptShotId();
        const idx = Math.max(0, unifiedShots.findIndex(s => s.id === curId));
        const next = unifiedShots[idx + delta];
        if (next) {
          if (selectedFilmId === '__master__' && !stageOverrideAsset && currentMasterItem?.asset) {
            const seg = timelineModel.segments.find(s => s.shotId === next.id);
            const vid = $('viewerStage')?.querySelector('video');
            masterActiveShotId = next.id;
            if (vid && seg) vid.currentTime = seg.startSec;
            updateTimelinePlayheadUI(seg?.startSec ?? 0);
            renderScriptPanel();
          } else {
            selectFilmItem(next.id, { scrollIntoView: true });
          }
        }
      } else {
        chapterPage = Math.max(0, chapterPage + delta);
        renderScriptPanel();
      }
      return;
    }

    // Mode B: Director Corkboard
    if (target.id === 'scriptCorkboardBtn' || target.id === 'filmstripCorkboardBtn') {
      corkboardOpen = !corkboardOpen;
      if (corkboardOpen) { historyMode = false; corkPage = 0; renderCorkboard(); pushSecondaryState('corkboard'); }
      else clearSecondaryHistoryFlag();
      syncOverlayVisibility();
      return;
    }
    if (target.id === 'corkboardExit') { corkboardOpen = false; syncOverlayVisibility(); clearSecondaryHistoryFlag(); return; }
    if (target.dataset.corkFilter) { corkFilter = target.dataset.corkFilter; corkPage = 0; renderCorkboard(); return; }
    if (target.id === 'corkboardPrev') { corkPage = Math.max(0, corkPage - 1); renderCorkboard(); return; }
    if (target.id === 'corkboardNext') { corkPage++; renderCorkboard(); return; }
    if (target.dataset.corkSelectShot) {
      corkboardOpen = false; syncOverlayVisibility();
      selectFilmItem(target.dataset.corkSelectShot, { scrollIntoView: true, switchToFilmstrip: true });
      return;
    }

    // Secondary View: Version History
    if (target.id === 'versionChip') {
      if (historyMode) { exitHistory(); clearSecondaryHistoryFlag(); }
      else { pushSecondaryState('history'); await enterHistory(); }
      return;
    }
    if (target.id === 'historyExit') { exitHistory(); clearSecondaryHistoryFlag(); return; }
    if (target.id === 'historyMore') { if (historyNextCursor) await fetchVersionsPage({ cursor: historyNextCursor, append: true }); return; }
    if (target.dataset.historyCommit) {
      if (historyCompare) {
        const commit = target.dataset.historyCommit;
        const cur = currentVersionCommit();
        if (cur && commit !== cur) { historyDiffFrom = commit; historyDiffTo = cur; }
        else historyDiffTo = commit;
      }
      await selectHistoryVersion(target.dataset.historyCommit);
      return;
    }
    if (target.id === 'historyCompare') {
      if (!historyMode) return;
      historyCompare = !historyCompare; historyDiff = null;
      if (historyCompare) {
        const pair = defaultComparePair(historySelected || currentVersionCommit());
        historyDiffFrom = pair.from; historyDiffTo = pair.to; historyDiffMode = 'structured';
      }
      if (historyDetail) renderHistoryDetail();
      else if (historyCompare) void runHistoryDiff();
      return;
    }
    if (target.id === 'historyRawMode') { historyRaw = !historyRaw; if (historyDetail) renderHistoryDetail(); return; }
    if (target.id === 'historyTextMode') { historyDiffMode = historyDiffMode === 'text' ? 'structured' : 'text'; syncHistoryControls(); if (historyDiff) renderCompareBody(); return; }
    if (target.id === 'historyYamlMode') { historyDiffMode = historyDiffMode === 'yaml' ? 'structured' : 'yaml'; syncHistoryControls(); if (historyDiff) renderCompareBody(); return; }
    if (target.id === 'diffSwap') { const t = historyDiffFrom; historyDiffFrom = historyDiffTo; historyDiffTo = t; historyDiff = null; syncHistoryControls(); await runHistoryDiff(); return; }
  } catch (error) { notice(error.message); }
});

// ======================== Auto-Sync & Gentle Polling ========================

function recheckWorkspace() {
  if (!document.hidden) void syncWorkspace().catch(error => notice(error.message));
}
recheckWorkspace();

addEventListener('focus', async () => {
  await syncWorkspace().catch(error => notice(error.message));
  if (workspaceKey && projectDir && !isMediaPlaying()) void refresh(pageEpoch, { silent: true });
  if (workspaceKey && selectedView === 'env') await loadEnvironment(pageEpoch);
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    recheckWorkspace();
    if (workspaceKey && projectDir && !isMediaPlaying()) void refresh(pageEpoch, { silent: true });
  }
});
setInterval(() => {
  if (document.hidden) return;
  if (workspaceKey !== pageKey) recheckWorkspace();
  if (workspaceKey && projectDir && !isMediaPlaying() && !historyMode) void refresh(pageEpoch, { silent: true });
}, 6000);

const preferences = window.miniapp?.host?.ui?.subscribe?.(({ theme }) => { if (theme) applyTheme(theme); });
addEventListener('pagehide', () => preferences?.dispose(), { once: true });
