import { renderMarkdown } from './markdown.mjs';
import { splitDirectorScript } from './director-review.mjs';
import { classifyAsset, organizeAssets } from './media-groups.mjs';

const $ = id => document.getElementById(id);
const iconSvg = (name, px = 0) => {
  const style = px ? ' style="width:' + px + 'px;height:' + px + 'px"' : '';
  return '<svg class="ri" aria-hidden="true"' + style + '><use href="#ri-' + name + '"/></svg>';
};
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
let projectTracks = null;
let projectTracksSig = '';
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
let stageOverrideAsset = null;     // Temporary preview payload (visual / audio / post_clip / post_compare / video / file)
let savedMasterPlayback = null;    // { time, wasPlaying } remembered when entering temporary preview from Master
let pendingMasterRestore = null;   // restored right after Master video mounts on exitTempPreview()
let stageSafeAreaOn = false;       // Post-mode broadcast/subtitle safe-area overlay toggle
let activeStageCleanup = null;     // Cleanup callback for Audio Studio RAF/AudioContext or clip loop
let renderedStageMediaKey = '';
let dockTab = 'filmstrip';         // 'filmstrip' | 'references' | 'audio' | 'history'
let filmFilter = 'all';            // 'all' | 'ai' | 'code'
let audioFilter = 'all';           // 'all' | 'voices' | 'music' | 'subtitles'
let historyFilter = 'all';         // 'all' | 'master' | 'shot' | 'audio'
let storageInfo = null;
let storageProject = null;
let selectedCompactLevel = 'l2';   // 'l1' | 'l2' | 'l3'
let scriptChapter = 'summary'; // 'summary' | 'full_script' | 'shot' | 'visual' | 'audio' | 'post' | 'notes' | 'full'
let chapterPage = 0;               // sub-page inside multi-section chapters (zero scroll!)
let corkboardOpen = false;
let corkFilter = 'all';
let corkPage = 0;
const CORK_PAGE_SIZE = 6;
let thumbObserver = null;
let lastFilmstripKey = '';
let lastDockRailKey = '';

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
  references_author: '定妆与音色', references_review: '定妆与音色复查', references_checkpoint: '确认定妆', images: '定妆图生成',
  video_prompt: '镜头提示词', code_video_author: '代码镜头编写', code_render: '代码镜头渲染',
  video_submit: '镜头生成', video_poll: '镜头生成中', media_qa: '镜头质检', shot_review: '镜头审阅',
  style_checkpoint: '确认风格', code_qa_failed: '代码镜头待处理',
  human_checkpoint: '审核镜头', tail: '尾帧提取', vsr: '硬字幕擦除', interpolate: '镜头插帧', post_review: '后处理复查',
  tts: '旁白配音', bgm: '配乐', asr: '字幕对齐', audio_review: '音频与字幕复查', master_composition: '总剪辑编排',
  master_render: '母版渲染', master_review: '成片复查', upscale_shot: 'AI 镜头超分', upscale: '母版超分', interpolate_master: '母版插帧',
  release_checkpoint: '发布交付', released: '已交付', video_regeneration: '镜头再生',
};
const nextLabels = {
  BLOCKED_BY_HUMAN_CHECKPOINT: '有确认项等你决定，可点击右上快捷话术复制到对话发给 Agent。',
  WORKER_REQUIRED: '有后台制作任务可以继续执行，去对话里告诉 Agent「继续下一步」。',
  TICKET_READY: '当前工单已就绪，去对话里让 Agent 接着推进。',
  HUMAN_DOC_EDIT_DETECTED: '导演稿有改动，去对话里让 Agent 同步剧本。',
  UNKNOWN_JOB_LOCKED: '有生成任务尚未核实，先在对话里让 Agent 核查。',
  EXTERNAL_SCRIPT_REQUIRED: '还没有剧本，去对话里让 Agent 导入或创作剧本。',
  RELEASED: '完整成片已交付！可直接点击素材区第一位「★ 完整成片」或时间轴任意镜段查看。',
};
const nextHints = {
  BLOCKED_BY_HUMAN_CHECKPOINT: '页面只读不扣费，确认或修改意见发给对话 Agent 即可。',
  WORKER_REQUIRED: '在对话里说「继续下一步」。',
  TICKET_READY: '在对话里说「继续处理当前工单」。',
  HUMAN_DOC_EDIT_DETECTED: '在对话里说「同步导演稿」。',
  UNKNOWN_JOB_LOCKED: '在对话里说「核实未确认的任务」。',
  EXTERNAL_SCRIPT_REQUIRED: '在对话里说「导入剧本」，或直接描述你想拍什么。',
  RELEASED: '如需精修某一镜，点击「改这镜」即可。',
};
const journeyPhases = [
  { id: 'script', name: '剧本', match: step => ['script', 'script_checkpoint', 'script_sync', 'script_sync_from_md'].includes(step.stage) },
  { id: 'references', name: '定妆', match: step => ['references', 'references_author', 'references_review', 'references_checkpoint', 'images', 'style_checkpoint'].includes(step.stage) },
  { id: 'shots', name: '镜头', match: step => step.stage === 'shot' || ['video_prompt', 'video_submit', 'video_poll', 'media_qa', 'shot_review', 'code_video_author', 'code_render', 'human_checkpoint', 'tail', 'video_regeneration'].includes(step.stage) },
  { id: 'audio', name: '音频', match: step => ['audio', 'tts', 'bgm', 'asr', 'audio_review'].includes(step.stage) },
  { id: 'master', name: '后期', match: step => ['master', 'master_composition', 'master_render', 'master_review', 'vsr', 'upscale_shot', 'upscale', 'interpolate', 'interpolate_master', 'post_review'].includes(step.stage) },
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

// ======================== Host Theme Sync & Utilities ========================

function applyTheme(theme) {
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}
try { localStorage.removeItem('mvw.theme'); } catch { /* always follow MiniMax Code host theme */ }
void Promise.resolve(window.miniapp?.host?.ui?.get?.()).then(ui => {
  if (ui?.theme) applyTheme(ui.theme);
}).catch(() => {});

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
  if (revision.active) revision.close();
  lastStatus = null;
  $('productionBoard').dataset.stage = '';
  $('currentStage').setAttribute('aria-expanded','false');
  lastStatusSig = '';
  nextAction = null;
  directorScript = null;
  assetsView = null;
  projectTracks = null;
  projectTracksSig = '';
  mediaTimeline = null;
  unifiedShots = [];
  timelineModel = { segments: [], totalSec: 0 };
  currentMasterItem = null;
  selectedFilmId = '__master__';
  masterActiveShotId = null;
  currentTimelineSec = 0;
  pendingShotSeekSec = null;
  timelineScrubbing = false;
  cleanupStagePreview();
  stageOverrideAsset = null;
  savedMasterPlayback = null;
  pendingMasterRestore = null;
  stageSafeAreaOn = false;
  renderedStageMediaKey = '';
  dockTab = 'filmstrip';
  filmFilter = 'all';
  audioFilter = 'all';
  historyFilter = 'all';
  storageInfo = null;
  storageProject = null;
  selectedCompactLevel = 'l2';
  scriptChapter = 'summary';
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
  $('filmstripMasterSlot')?.replaceChildren();
  $('filmstrip').replaceChildren();
  $('media').replaceChildren();
  lastFilmstripKey = '';
  lastDockRailKey = '';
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
  syncProgress();
  const showMain = hasProject && !corkboardOpen && !historyMode;
  $('viewerMain').hidden = !showMain;
  arrangeReview();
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
    || (projectDir ? projectDir.split(/[\\/]/).filter(Boolean).at(-1) : '幕序');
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
  if (steps.some(step => step.status === 'blocked')) return 'blocked';
  if (steps.every(step => step.status === 'pending')) return 'pending';
  if (steps.every(step => step.status === 'done')) return 'done';
  return 'in_progress';
}

function phaseCountText(phase, steps) {
  if (!steps.length) return '待开始';
  if (phase.id === 'shots') {
    const shots = steps.filter(isShotStep);
    const ids = new Set(shots.map(s => s.shotId));
    const unfinished = new Set(shots.filter(s => s.status !== 'done').map(s => s.shotId));
    if (ids.size) return (ids.size - unfinished.size) + '/' + ids.size;
  }
  const done = steps.filter(step => step.status === 'done').length;
  return done + '/' + steps.length;
}

function groupPhases(items) {
  const shotPhase = journeyPhases.find(p => p.id === 'shots');
  const inShots = step => isShotStep(step) || shotPhase.match(step);
  const shotSteps = items.filter(inShots);
  const rest = items.filter(step => !inShots(step));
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
    return [
      { label: '复制：审核通过', prompt: '镜头我看完了，全部审核通过，继续下一步。', primary: true },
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

function formatUsageDisplay(status) {
  if (!status) return { ribbon: '—', metricLabel: 'MiniMax 额度', metricValue: '—', boardLine: '', title: '' };
  const isQuota = status.billingMode === 'quota' || (status.billingMode == null && status.generationMode === 'host' && status.budgetCap == null);
  const u = status.usageSummary;
  const parts = [];
  const detailParts = [];
  if (u) {
    if (u.videoSec > 0 || u.videoCalls > 0) {
      parts.push('AI ' + u.videoSec + 's');
      const resEntries = Object.entries(u.videoByRes ?? {}).filter(([, v]) => v && v.sec > 0);
      const resNote = resEntries.length ? '（' + resEntries.map(([r, v]) => r + ' ' + v.sec + 's').join(' / ') + '）' : '';
      detailParts.push('AI 视频 ' + u.videoCalls + ' 次 / ' + u.videoSec + 's' + resNote);
    }
    if (u.imageCount > 0) {
      parts.push(u.imageCount + ' 图');
      detailParts.push('生图 ' + u.imageCount + ' 张');
    }
    if (u.speechChars > 0) {
      const k = u.speechChars >= 1000 ? (u.speechChars / 1000).toFixed(1).replace(/\.0$/, '') + 'k 字' : u.speechChars + ' 字';
      parts.push('配音 ' + k);
      detailParts.push('云端配音 ' + u.speechChars + ' 计费字');
    }
    if (u.musicCalls > 0) {
      parts.push('配乐 ' + u.musicCalls + ' 次');
      detailParts.push('云端配乐 ' + u.musicCalls + ' 次');
    }
    if (u.asrCalls > 0) {
      detailParts.push('云端转写 ' + u.asrCalls + ' 次');
    }
  }
  const codeNote = u?.codeShots > 0 ? (' · 代码 ' + u.codeShots + ' 镜 0 消耗') : '';
  const derivedNote = u?.source === 'derived' ? '（按已生成成片与工单推导）' : '';

  if (isQuota) {
    const compact = parts.length ? parts.slice(0, 2).join(' · ') : '0 消耗';
    const ribbon = parts.length ? ('MiniMax 额度 · ' + parts.join(' · ')) : 'MiniMax 额度 · 0 消耗';
    const boardLine = detailParts.length
      ? ('MiniMax 额度：' + detailParts.join(' · ') + codeNote)
      : ('MiniMax 额度：仅本地制作（0 云端调用' + (u?.codeShots ? '，代码 ' + u.codeShots + ' 镜' : '') + '）');
    const title = boardLine + derivedNote + '；实际剩余额度以 MiniMax 账号为准';
    return { ribbon, metricLabel: 'MiniMax 额度', metricValue: compact, boardLine, title };
  }

  const cap = status.budgetCap;
  const costText = status.estimatedCost == null
    ? '预估费用未提供'
    : (cap === null || cap === undefined ? '预估 ¥' + status.estimatedCost : '预估 ¥' + status.estimatedCost + ' / ¥' + cap);
  const title = detailParts.length ? (costText + ' · ' + detailParts.join(' · ') + codeNote) : costText;
  return {
    ribbon: costText,
    metricLabel: '预估费用',
    metricValue: status.estimatedCost == null ? '—' : '¥' + status.estimatedCost,
    boardLine: detailParts.length ? (costText + ' · ' + detailParts.join(' · ')) : costText,
    title,
  };
}

function renderStatus(status) {
  lastStatus = status;
  const usage = formatUsageDisplay(status);
  $('budget').textContent = usage.ribbon;
  $('budget').title = usage.title;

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
      const countSuffix = entry.phase.id === 'shots' && entry.steps.length ? ' ' + phaseCountText(entry.phase, entry.steps) : '';
      if (entry.status === 'done') {
        li.innerHTML = iconSvg('check') + '<span></span>';
        li.querySelector('span').textContent = entry.phase.name + countSuffix;
      } else {
        const mark = entry.status === 'blocked' ? '!' : String(idx + 1);
        li.textContent = mark + ' ' + entry.phase.name + countSuffix;
      }
      phasesHost.append(li);
      if (idx < grouped.length - 1) {
        const sep = document.createElement('li');
        sep.className = 'phase-sep' + (entry.status === 'done' ? ' is-done' : '');
        sep.setAttribute('aria-hidden', 'true');
        phasesHost.append(sep);
      }
    });
    $('journey').hidden = false;
  } else $('journey').hidden = true;

  const toggleBtn = $('toggleStepsBtn');
  if (toggleBtn) toggleBtn.hidden = !total;
  const stepsEl = $('steps');
  const expanded = new Set([...stepsEl.querySelectorAll('details.step-group[open]')].map(d=>d.dataset.phase));
  stepsEl.replaceChildren();
  $('boardPercent').textContent = total ? percent + '%' : status.stage === 'released' ? '100%' : '—';
  $('boardProgress').firstElementChild.style.width = percent+'%';
  $('boardPhases').replaceChildren();
  for (const { phase, steps: phaseSteps, status: phaseStatus } of groupPhases(items).map(e => ({ ...e, status: phaseStatusOf(e.steps) }))) {
    const state = !phaseSteps.length && status.stage === 'released' ? 'untracked' : phaseStatus;
    const marker = document.createElement('span');
    marker.textContent = phase.name;
    marker.className = state;
    marker.title = statusLabels[state] ?? '无任务记录';
    $('boardPhases').append(marker);
    const group = document.createElement('details');
    group.className = 'step-group' + (phaseSteps.length ? '' : ' empty');
    group.dataset.phase = phase.id;
    group.open = $('productionBoard').dataset.stage === status.stage && expanded.has(phase.id);
    const gs = document.createElement('summary');
    const gn = document.createElement('span');
    gn.textContent = phase.name;
    const gc = document.createElement('span');
    gc.className = 'step-group-count';
    const count = phaseSteps.length && (phase.id === 'shots' || state === 'in_progress') ? phaseCountText(phase, phaseSteps) : '';
    gc.textContent = (count && state !== 'blocked' ? count : statusLabels[state]) ?? '无任务记录';
    if (!phaseSteps.length) gs.tabIndex = -1;
    gs.append(gn, gc);
    const list = document.createElement('ol');
    list.className = 'step-group-list';
    for (const s of phaseSteps) list.append(stepDetail(s));
    group.append(gs, list);
    const li = document.createElement('li');
    li.className = state;
    li.append(group);
    const task = (phase.id === 'shots' && status.active_shot_id
      ? phaseSteps.find(s => s.shotId === status.active_shot_id && ['blocked', 'in_progress'].includes(s.status))
      : null) ?? phaseSteps.find(s => s.status === state);
    if (task && ['blocked','in_progress'].includes(state)) {
      const hint = document.createElement('div');
      hint.className = 'board-task';
      hint.textContent = [task.shotId,task.title || stageNames[task.stage] || statusLabels[state]].filter(Boolean).join(' · ');
      li.append(hint);
    }
    if (phase.id === 'shots' && status.backgroundVideo?.shotId) {
      const bg = status.backgroundVideo;
      const bgLabel = bg.status === 'ready_for_qa' ? '后台已就绪' : bg.status === 'failed' ? '后台生成失败' : '后台生成中';
      const bgHint = document.createElement('div');
      bgHint.className = 'board-task';
      bgHint.textContent = bgLabel + ' · ' + bg.shotId;
      li.append(bgHint);
    }
    stepsEl.append(li);
  }
  syncProgress();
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
  updateBoardMetrics();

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

  const track = $('timelineTrack');
  const { segments, totalSec } = timelineModel;
  if (!playhead || !fill || !totalSec) return;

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


}

function scrubTimelineTo(targetSec, { commit = true } = {}) {
  const { totalSec } = timelineModel;
  if (!totalSec) return;
  const clamped = Math.min(Math.max(0, targetSec), totalSec);
  const hit = findShotSegmentAt(clamped);

  if (stageOverrideAsset) {
    cleanupStagePreview();
    stageOverrideAsset = null;
    savedMasterPlayback = null;
    pendingMasterRestore = { time: clamped, wasPlaying: false };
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
  if (mode === 'master') {
    const id = currentMasterItem?.asset?.id;
    const measure = () => {
      if (video.isConnected && video.videoHeight) {
        measuredMaster = {id,ratio:video.videoWidth/video.videoHeight,duration:video.duration};
        updateBoardMetrics();
        arrangeReview();
      }
    };
    if (video.readyState) measure();
    else video.addEventListener('loadedmetadata',measure,{once:true});
  }
  mountTransport(video, { mode, shotId });
  const seg = shotId ? timelineModel.segments.find(s => s.shotId === shotId) : null;
  if (mode === 'master' && pendingMasterRestore) {
    const restore = pendingMasterRestore;
    pendingMasterRestore = null;
    const applyRestore = () => {
      if (Number.isFinite(restore.time)) {
        const cap = Number.isFinite(video.duration) && video.duration > 0 ? Math.min(video.duration, restore.time) : restore.time;
        video.currentTime = Math.max(0, cap);
      }
      if (restore.wasPlaying) video.play().catch(() => {});
    };
    if (video.readyState >= 1) applyRestore();
    else video.addEventListener('loadedmetadata', applyRestore, { once: true });
  } else if (mode === 'shot' && pendingShotSeekSec !== null) {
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
  }, { root: $('filmstripDock'), rootMargin: '140px' });
  return thumbObserver;
}

function renderMergedDock() {
  const { historyItems } = collectDockAssets();

  const histTab = document.querySelector('[data-dock-tab="history"]');
  if (histTab) histTab.hidden = historyItems.length === 0;
  if (dockTab === 'history' && historyItems.length === 0) dockTab = 'filmstrip';

  for (const btn of document.querySelectorAll('[data-dock-tab]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.dockTab === dockTab));
  }

  const isFilm = dockTab === 'filmstrip';
  $('filmstripDock').hidden = !isFilm;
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

function syncFilmstripSelection() {
  const roots = [$('filmstripMasterSlot'), $('filmstrip')].filter(Boolean);
  for (const root of roots) {
    for (const card of root.querySelectorAll('.film-card[data-select-film]')) {
      const id = card.dataset.selectFilm;
      const selected = selectedFilmId === id && !stageOverrideAsset;
      const playing = selectedFilmId === '__master__' && !stageOverrideAsset && id !== '__master__' && masterActiveShotId === id;
      card.classList.toggle('is-selected', selected);
      card.classList.toggle('is-playing-shot', playing);
      card.setAttribute('aria-selected', String(selectedFilmId === id));
    }
  }
}

function renderFilmstrip() {
  const strip = $('filmstrip');
  const masterSlot = $('filmstripMasterSlot');
  if (!strip) return;

  const totalSec = timelineModel.totalSec;
  const aiCount = unifiedShots.filter(s => s.engine === 'ai').length;
  const codeCount = unifiedShots.filter(s => s.engine === 'code').length;
  const visibleShots = getVisibleFilmShots(filmFilter);

  $('filmstripStats').textContent = '';

  for (const btn of document.querySelectorAll('[data-film-filter]')) {
    const f = btn.dataset.filmFilter;
    btn.setAttribute('aria-pressed', String(f === filmFilter));
    if (f === 'all') btn.textContent = '全部 ' + unifiedShots.length;
    else if (f === 'ai') btn.textContent = 'AI ' + aiCount;
    else if (f === 'code') btn.textContent = '代码 ' + codeCount;
  }

  const masterAsset = currentMasterItem?.asset;
  const nextKey = JSON.stringify([
    projectDir ?? '',
    filmFilter,
    unifiedShots.length,
    aiCount,
    codeCount,
    totalSec,
    masterAsset
      ? [masterAsset.id, masterAsset.localPath, masterAsset.metadata?.duration ?? '', masterAsset.metadata?.width ?? '', masterAsset.metadata?.height ?? '']
      : null,
    visibleShots.map(s => [s.id, s.asset?.id ?? '', s.asset?.localPath ?? '', s.title, s.engine, s.status, s.durationSec ?? '']),
  ]);

  if (nextKey === lastFilmstripKey && strip.childElementCount > 0) {
    syncFilmstripSelection();
    return;
  }

  const keepScroll = lastFilmstripKey !== '' && strip.dataset.renderedProject === (projectDir ?? '') && strip.dataset.renderedFilter === filmFilter;
  const prevScrollLeft = keepScroll ? strip.scrollLeft : 0;
  const prevScrollTop = keepScroll ? strip.scrollTop : 0;

  if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
  strip.replaceChildren();
  masterSlot?.replaceChildren();
  strip.dataset.renderedProject = projectDir ?? '';
  strip.dataset.renderedFilter = filmFilter;
  lastFilmstripKey = nextKey;

  const observer = ensureThumbObserver();
  const lazyVideos = [];

  // Slot #1: ★ 完整成片 (Pinned sticky on left with clean optical Liquid Glass & zero duplicate copy)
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
      ph.innerHTML = iconSvg('star', 18);
      thumb.append(ph);
    }
    const idBadge = document.createElement('span');
    idBadge.className = 'film-id-badge';
    idBadge.innerHTML = iconSvg('star') + ' 完整成片';
    thumb.append(idBadge);
    const dur = formatDuration(currentMasterItem?.asset?.metadata?.duration || totalSec);
    if (dur) {
      const durBadge = document.createElement('span');
      durBadge.className = 'film-dur-badge';
      durBadge.textContent = dur;
      thumb.append(durBadge);
    }

    const foot = document.createElement('div');
    foot.className = 'film-card-foot';
    const meta = currentMasterItem?.asset?.metadata || {};
    const leftSpan = document.createElement('span');
    leftSpan.textContent = meta.width && meta.height ? (meta.width + '×' + meta.height) : '全片总览';
    const rightSpan = document.createElement('span');
    rightSpan.textContent = currentMasterItem
      ? (unifiedShots.length ? unifiedShots.length + ' 镜' : '已合成')
      : '合成中';
    foot.append(leftSpan, rightSpan);

    const bar = document.createElement('div');
    bar.className = 'film-status-bar ' + (currentMasterItem ? 'is-done' : 'is-in_progress');

    masterBtn.append(thumb, foot, bar);
    if (masterSlot) {
      masterSlot.hidden = false;
      masterSlot.append(masterBtn);
    } else {
      strip.append(masterBtn);
    }
  } else if (masterSlot) {
    masterSlot.hidden = true;
  }

  // Slots #2..N: Shots with real frame thumbnails!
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
        lazyVideos.push(vid);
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
  if (keepScroll) {
    strip.scrollTo({ left: prevScrollLeft, top: prevScrollTop, behavior: 'instant' });
  }
  if (observer) {
    for (const vid of lazyVideos) observer.observe(vid);
  }
  $('filmstripDock')?.classList.toggle('is-scrolled', strip.scrollLeft > 4);
  requestAnimationFrame(() => refreshLiquidGlass());
}

function syncDockMediaActive(rail) {
  const activeId = stageOverrideAsset?.asset?.id ?? '';
  for (const card of rail.querySelectorAll('.dock-asset-card[data-preview-asset-id]')) {
    card.classList.toggle('is-active', Boolean(activeId && card.dataset.previewAssetId === activeId));
  }
}

function renderDockMediaRail(tab, { references, audioAll, audioVoices, audioMusic, audioSubs, historyItems }) {
  const rail = $('media');
  if (!rail) return;

  const activeFilter = tab === 'audio' ? audioFilter : tab === 'history' ? historyFilter : '';
  const listForKey = tab === 'references' ? references : tab === 'audio' ? audioAll : historyItems;
  const railKey = JSON.stringify([
    projectDir ?? '',
    tab,
    activeFilter,
    listForKey.map(item => [item.asset?.id ?? '', item.asset?.localPath ?? '', Boolean(item.asset?.prunedAt), Boolean(item.subtitle)]),
  ]);

  if (railKey === lastDockRailKey && rail.childElementCount > 0) {
    syncDockMediaActive(rail);
    return;
  }

  const keepScroll = lastDockRailKey !== '' && rail.dataset.renderedProject === (projectDir ?? '') && rail.dataset.renderedTab === tab && rail.dataset.renderedFilter === activeFilter;
  const prevScrollLeft = keepScroll ? rail.scrollLeft : 0;
  rail.dataset.renderedProject = projectDir ?? '';
  rail.dataset.renderedTab = tab;
  rail.dataset.renderedFilter = activeFilter;
  lastDockRailKey = railKey;
  rail.replaceChildren();
  const restoreScroll = () => { if (keepScroll) rail.scrollTo({ left: prevScrollLeft, behavior: 'instant' }); };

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
    restoreScroll();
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
    restoreScroll();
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
      const pruned = Boolean(asset.prunedAt);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'dock-asset-card'
        + (stageOverrideAsset?.asset?.id === asset.id ? ' is-active' : '')
        + (pruned ? ' is-pruned' : '');
      if (pruned) {
        card.disabled = true;
        card.title = '该历史素材已通过归档精简释放，元数据保留于清单';
      } else {
        card.dataset.previewAssetId = asset.id;
        card.dataset.previewKind = type;
        card.dataset.previewTitle = item.shotId ? ('历史 · ' + item.shotId + ' #' + item.attempt) : ('历史 · ' + asset.id);
      }

      const thumb = document.createElement('div');
      thumb.className = 'dock-asset-thumb';
      if (pruned) {
        const ph = document.createElement('span');
        ph.className = 'dock-pruned-label';
        ph.textContent = '已归档释放';
        thumb.append(ph);
      } else if (type === 'video') {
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
        ph.innerHTML = type === 'audio' ? iconSvg('music', 18) : iconSvg('file', 18);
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
      sub.textContent = pruned
        ? ('已释放' + (asset.bytes ? ' · ' + formatBytes(asset.bytes) : ''))
        : assetBaseName(asset.localPath);

      card.append(thumb, title, sub);
      rail.append(card);
    }
    restoreScroll();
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

// ======================== Unified Multi-Mode Left Stage & Temporary Preview Mode ========================

function cleanupStagePreview() {
  if (typeof activeStageCleanup === 'function') {
    try { activeStageCleanup(); } catch { /* ignore */ }
    activeStageCleanup = null;
  }
}

const safeAreaDefaults = { top: 6, bottom: 8, left: 6, right: 6, subBottom: 8, subHeight: 13 };
function currentSafeArea() {
  const saved = (typeof prefs !== 'undefined' && prefs?.safeArea) ? prefs.safeArea : null;
  return { ...safeAreaDefaults, ...(saved || {}) };
}
function isSafeAreaCustom(area) {
  return ['top', 'bottom', 'left', 'right', 'subBottom', 'subHeight'].some(k => area[k] !== safeAreaDefaults[k]);
}
function formatSafeAreaTag(area) {
  const sides = area.left === area.right ? ('左右 ' + area.left + '%') : ('左 ' + area.left + '% 右 ' + area.right + '%');
  return '安全区 · 上 ' + area.top + '% 下 ' + area.bottom + '% ' + sides;
}
function formatSafeAreaShort(area) {
  if (area.left === area.right && area.top === safeAreaDefaults.top) {
    return '底 ' + area.bottom + '% · 侧 ' + area.left + '%';
  }
  return '上' + area.top + ' 下' + area.bottom + ' 左' + area.left + ' 右' + area.right + '%';
}
function updateSafeAreaOverlayUI(bottomPct = null, sidePct = null) {
  const overlay = $('stageSafeAreaOverlay');
  if (!overlay) return;
  if (bottomPct !== null) {
    safeAreaDefaults.bottom = bottomPct;
    safeAreaDefaults.subBottom = bottomPct;
  }
  if (sidePct !== null) {
    safeAreaDefaults.left = sidePct;
    safeAreaDefaults.right = sidePct;
  }
  const area = currentSafeArea();
  overlay.style.setProperty('--safe-top', area.top + '%');
  overlay.style.setProperty('--safe-bottom', area.bottom + '%');
  overlay.style.setProperty('--safe-left', area.left + '%');
  overlay.style.setProperty('--safe-right', area.right + '%');
  overlay.style.setProperty('--safe-sub-bottom', area.subBottom + '%');
  overlay.style.setProperty('--safe-sub-h', area.subHeight + '%');
  const tag = $('safeAreaTag');
  if (tag) tag.textContent = formatSafeAreaTag(area);
  const subLabel = $('safeSubLabel');
  if (subLabel) subLabel.textContent = '字幕安全区域 · 底 ' + area.subBottom + '%–' + (area.subBottom + area.subHeight) + '%';
  const resetBtn = $('safeAreaReset');
  if (resetBtn) resetBtn.hidden = !isSafeAreaCustom(area);
  const hideForAudio = stageOverrideAsset?.mode === 'audio';
  overlay.hidden = !stageSafeAreaOn || hideForAudio;
  const shortText = formatSafeAreaShort(area);
  for (const btn of document.querySelectorAll('[data-toggle-safe-area]')) {
    btn.setAttribute('aria-pressed', String(stageSafeAreaOn));
    const right = btn.querySelector('.ed-row-right');
    if (right) right.textContent = shortText;
  }
}

function syncRightPreviewHighlights() {
  const activeKey = stageOverrideAsset?.previewKey || '';
  for (const el of document.querySelectorAll('[data-preview-key]')) {
    const on = Boolean(activeKey && el.dataset.previewKey === activeKey);
    el.classList.toggle('is-active', on);
    if (el.hasAttribute('aria-pressed')) el.setAttribute('aria-pressed', String(on));
  }
  updateSafeAreaOverlayUI();
}

function enterTempPreview(preview) {
  // Capture Master playback timestamp the FIRST time we leave normal playback into Temporary Preview Mode
  if (!stageOverrideAsset && selectedFilmId === '__master__') {
    const vid = $('viewerStage')?.querySelector('video');
    savedMasterPlayback = {
      time: vid && Number.isFinite(vid.currentTime) ? vid.currentTime : currentTimelineSec,
      wasPlaying: Boolean(vid && !vid.paused && !vid.ended),
    };
    try { vid?.pause(); } catch { /* ignore */ }
  }
  cleanupStagePreview();
  stageOverrideAsset = preview;
  renderStage(true);
  renderMergedDock();
  syncRightPreviewHighlights();
  pushSecondaryState('preview');
}

function exitTempPreview({ restoreMaster = true } = {}) {
  cleanupStagePreview();
  stageOverrideAsset = null;
  if (restoreMaster && savedMasterPlayback && selectedFilmId === '__master__') {
    pendingMasterRestore = savedMasterPlayback;
  }
  savedMasterPlayback = null;
  renderStage(true);
  renderMergedDock();
  syncRightPreviewHighlights();
  clearSecondaryHistoryFlag();
}

function renderVisualStageMode(stageEl, preview) {
  const items = preview.items?.length ? preview.items : (preview.asset ? [{ asset: preview.asset, label: preview.title || preview.asset.id, kind: preview.kind || 'image' }] : []);
  const activeIndex = Math.max(0, Math.min(items.length - 1, preview.activeIndex ?? 0));
  const current = items[activeIndex];
  const wrap = document.createElement('div');
  wrap.className = 'stage-visual-wrap';

  if (preview.compareMode && items.length >= 2) {
    const grid = document.createElement('div');
    grid.className = 'stage-visual-compare';
    for (const item of items.slice(0, 2)) {
      const fig = document.createElement('figure');
      if (item.kind === 'video') {
        const v = document.createElement('video');
        v.src = assetMediaSrc(item.asset);
        v.controls = true;
        v.preload = 'metadata';
        fig.append(v);
      } else {
        const img = document.createElement('img');
        img.src = assetMediaSrc(item.asset);
        img.alt = item.label || '';
        fig.append(img);
      }
      const cap = document.createElement('figcaption');
      cap.textContent = item.label || item.asset.id;
      fig.append(cap);
      grid.append(fig);
    }
    wrap.append(grid);
  } else if (current?.asset) {
    if (current.kind === 'video') {
      const v = document.createElement('video');
      v.src = assetMediaSrc(current.asset);
      v.controls = true;
      v.preload = 'metadata';
      wrap.append(v);
    } else {
      const img = document.createElement('img');
      img.src = assetMediaSrc(current.asset);
      img.alt = current.label || preview.title || '';
      wrap.append(img);
    }
  } else {
    wrap.append(buildStageEmpty('◈', preview.title || '暂无预览画面', '该项目尚未生成对应的参考图或镜头画面。'));
  }

  // Bottom floating HUD: caption + multi-variant / compare switchers
  if (items.length > 1 || preview.title) {
    const hud = document.createElement('div');
    hud.className = 'stage-bottom-hud';
    if (items.length > 1) {
      items.forEach((item, idx) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'stage-hud-btn';
        b.textContent = item.label || ('图 ' + (idx + 1));
        b.setAttribute('aria-pressed', String(!preview.compareMode && idx === activeIndex));
        b.addEventListener('click', () => {
          preview.activeIndex = idx;
          preview.compareMode = false;
          renderStage(true);
        });
        hud.append(b);
      });
      const cmp = document.createElement('button');
      cmp.type = 'button';
      cmp.className = 'stage-hud-btn is-icon';
      cmp.innerHTML = iconSvg('compare');
      cmp.setAttribute('aria-label', '并排对比');
      cmp.title = '并排对比';
      cmp.setAttribute('aria-pressed', String(Boolean(preview.compareMode)));
      cmp.addEventListener('click', () => {
        preview.compareMode = !preview.compareMode;
        renderStage(true);
      });
      hud.append(cmp);
    } else {
      const lbl = document.createElement('span');
      lbl.className = 'stage-hud-label';
      lbl.textContent = preview.title + (preview.subtitle ? ' · ' + preview.subtitle : '');
      hud.append(lbl);
    }
    wrap.append(hud);
  }
  stageEl.append(wrap);
}

function renderAudioStudioMode(stageEl, preview) {
  const tracks = preview.tracks?.length
    ? preview.tracks
    : (preview.asset ? [{ key: 'single', label: preview.title || '音频试听', asset: preview.asset }] : []);
  let activeKey = preview.activeTrackKey && tracks.some(t => t.key === preview.activeTrackKey)
    ? preview.activeTrackKey
    : (tracks[0]?.key ?? 'single');
  const getTrack = () => tracks.find(t => t.key === activeKey) ?? tracks[0];

  const studio = document.createElement('div');
  studio.className = 'stage-audio-studio';

  const avatar = document.createElement('div');
  avatar.className = 'audio-studio-avatar';
  if (preview.avatarAsset) {
    const img = document.createElement('img');
    img.src = assetMediaSrc(preview.avatarAsset);
    img.alt = preview.title || '';
    avatar.append(img);
  } else {
    avatar.innerHTML = iconSvg(preview.isMusic ? 'music' : 'mic');
  }

  const titleEl = document.createElement('div');
  titleEl.className = 'audio-studio-title';
  titleEl.textContent = preview.title || '音频试听';

  const subEl = document.createElement('div');
  subEl.className = 'audio-studio-sub';
  subEl.textContent = preview.subtitle || (getTrack()?.asset ? assetBaseName(getTrack().asset.localPath) : '');

  const canvas = document.createElement('canvas');
  canvas.className = 'audio-wave-canvas';
  canvas.width = 440;
  canvas.height = 62;

  const audio = document.createElement('audio');
  audio.preload = 'metadata';
  audio.crossOrigin = 'anonymous';
  const curTrack = getTrack();
  if (curTrack?.asset) audio.src = assetMediaSrc(curTrack.asset);

  // Optional RVC A/B Switcher (原始配音 / 最终转声)
  let abWrap = null;
  if (tracks.length > 1) {
    abWrap = document.createElement('div');
    abWrap.className = 'audio-ab-switch';
    for (const tr of tracks) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'audio-ab-btn';
      btn.textContent = tr.label;
      btn.setAttribute('aria-pressed', String(tr.key === activeKey));
      btn.addEventListener('click', () => {
        if (tr.key === activeKey) return;
        const keepTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
        const keepPlaying = !audio.paused && !audio.ended;
        activeKey = tr.key;
        preview.activeTrackKey = tr.key;
        for (const b of abWrap.querySelectorAll('.audio-ab-btn')) {
          b.setAttribute('aria-pressed', String(b === btn));
        }
        audio.src = assetMediaSrc(tr.asset);
        const onLoaded = () => {
          if (Number.isFinite(audio.duration) && keepTime < audio.duration) audio.currentTime = keepTime;
          if (keepPlaying) audio.play().catch(() => {});
        };
        audio.addEventListener('loadedmetadata', onLoaded, { once: true });
      });
      abWrap.append(btn);
    }
  }

  // Independent Scrubber (never mutates bottom full-film timeline)
  const scrubRow = document.createElement('div');
  scrubRow.className = 'audio-scrubber-row';
  const curTimeEl = document.createElement('span');
  curTimeEl.textContent = '0:00';
  const range = document.createElement('input');
  range.type = 'range';
  range.className = 'audio-scrubber-range';
  range.min = '0';
  range.max = '100';
  range.step = '0.1';
  range.value = '0';
  const durTimeEl = document.createElement('span');
  durTimeEl.textContent = '0:00';
  scrubRow.append(curTimeEl, range, durTimeEl);

  const playBtn = document.createElement('button');
  playBtn.type = 'button';
  playBtn.className = 'audio-play-circle';
  playBtn.setAttribute('aria-label', '播放或暂停试听');
  playBtn.innerHTML = iconSvg('play');

  studio.append(avatar, titleEl, subEl, canvas);
  if (abWrap) studio.append(abWrap);
  studio.append(scrubRow, playBtn, audio);
  stageEl.append(studio);

  // Web Audio real-time waveform visualizer with graceful idle bar curve
  const ctx2d = canvas.getContext('2d');
  let audioCtx = null;
  let analyser = null;
  let freqData = null;
  let rafId = 0;
  let disposed = false;

  const ensureAnalyser = () => {
    if (analyser || !window.AudioContext && !window.webkitAudioContext) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
      const src = audioCtx.createMediaElementSource(audio);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 128;
      src.connect(analyser);
      analyser.connect(audioCtx.destination);
      freqData = new Uint8Array(analyser.frequencyBinCount);
    } catch {
      analyser = null;
    }
  };

  const BAR_COUNT = 44;
  const drawWave = ts => {
    if (disposed || !ctx2d) return;
    const W = canvas.width;
    const H = canvas.height;
    ctx2d.clearRect(0, 0, W, H);
    const playing = !audio.paused && !audio.ended;
    if (playing && analyser && freqData) analyser.getByteFrequencyData(freqData);
    const ratio = audio.duration > 0 ? Math.min(1, audio.currentTime / audio.duration) : 0;
    const gap = 4;
    const barW = (W - gap * (BAR_COUNT - 1)) / BAR_COUNT;

    for (let i = 0; i < BAR_COUNT; i++) {
      const norm = i / (BAR_COUNT - 1);
      const envelope = Math.sin(norm * Math.PI);
      let amp;
      if (playing && freqData) {
        const bin = Math.min(freqData.length - 1, Math.floor(norm * (freqData.length * 0.72)));
        amp = 0.14 + (freqData[bin] / 255) * 0.86;
      } else if (playing) {
        amp = 0.20 + Math.abs(Math.sin(ts * 0.005 + i * 0.45)) * 0.65 * (0.4 + 0.6 * envelope);
      } else {
        amp = 0.16 + Math.abs(Math.sin(i * 0.62 + 0.8)) * 0.48 * (0.35 + 0.65 * envelope);
      }
      const h = Math.max(5, amp * (H - 8));
      const x = i * (barW + gap);
      const y = (H - h) / 2;
      const grad = ctx2d.createLinearGradient(0, y, 0, y + h);
      if (norm <= ratio) {
        grad.addColorStop(0, '#ff2e5b');
        grad.addColorStop(1, '#ff8652');
      } else {
        grad.addColorStop(0, 'rgba(255, 255, 255, 0.52)');
        grad.addColorStop(1, 'rgba(255, 255, 255, 0.22)');
      }
      ctx2d.fillStyle = grad;
      ctx2d.beginPath();
      ctx2d.roundRect ? ctx2d.roundRect(x, y, barW, h, 3) : ctx2d.rect(x, y, barW, h);
      ctx2d.fill();
    }
    rafId = requestAnimationFrame(drawWave);
  };
  rafId = requestAnimationFrame(drawWave);

  const syncAudioUI = () => {
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    curTimeEl.textContent = formatClock(cur);
    durTimeEl.textContent = formatClock(dur);
    if (dur > 0) {
      range.max = String(dur);
      range.value = String(Math.min(dur, cur));
    }
    playBtn.innerHTML = !audio.paused && !audio.ended ? iconSvg('pause') : iconSvg('play');
  };

  range.addEventListener('input', () => {
    const v = Number(range.value);
    if (Number.isFinite(v)) audio.currentTime = v;
    syncAudioUI();
  });
  playBtn.addEventListener('click', () => {
    if (audio.paused || audio.ended) {
      ensureAnalyser();
      if (audioCtx?.state === 'suspended') audioCtx.resume().catch(() => {});
      audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  });
  audio.addEventListener('loadedmetadata', syncAudioUI);
  audio.addEventListener('timeupdate', syncAudioUI);
  audio.addEventListener('play', syncAudioUI);
  audio.addEventListener('pause', syncAudioUI);
  audio.addEventListener('ended', syncAudioUI);

  if (preview.autoplay !== false && curTrack?.asset) {
    ensureAnalyser();
    if (audioCtx?.state === 'suspended') audioCtx.resume().catch(() => {});
    audio.play().catch(() => {});
  }

  activeStageCleanup = () => {
    disposed = true;
    if (rafId) cancelAnimationFrame(rafId);
    try { audio.pause(); } catch { /* ignore */ }
    try { audioCtx?.close(); } catch { /* ignore */ }
  };
}

function renderPostClipMode(stageEl, preview) {
  if (!currentMasterItem?.asset) {
    stageEl.append(buildStageEmpty('▷', preview.title || '暂无成片可预览', '成片合成完成后即可在这里直接预览字幕与转场片段。'));
    return;
  }
  const wrap = document.createElement('div');
  wrap.className = 'stage-visual-wrap';
  const vid = document.createElement('video');
  vid.controls = true;
  vid.preload = 'metadata';
  vid.src = assetMediaSrc(currentMasterItem.asset);

  const startSec = Math.max(0, Number(preview.startSec) || 0);
  let endSec = Number(preview.endSec) || 0;
  let loopOn = preview.loop !== false;

  const seekToStart = () => {
    const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : (timelineModel.totalSec || 0);
    if (preview.fromEnd && dur > 0) {
      const span = Math.max(2.5, Number(preview.clipSpan) || 3.5);
      const s = Math.max(0, dur - span);
      endSec = dur;
      vid.currentTime = s;
    } else {
      if (!endSec && dur > 0) endSec = Math.min(dur, startSec + 5);
      vid.currentTime = Math.min(dur || startSec, startSec);
    }
    vid.play().catch(() => {});
  };
  vid.addEventListener('loadedmetadata', seekToStart, { once: true });

  const onTimeUpdate = () => {
    if (endSec > 0 && vid.currentTime >= endSec - 0.08) {
      if (loopOn) seekToStart();
      else vid.pause();
    }
  };
  vid.addEventListener('timeupdate', onTimeUpdate);

  const hud = document.createElement('div');
  hud.className = 'stage-bottom-hud';
  const lbl = document.createElement('span');
  lbl.className = 'stage-hud-label';
  lbl.textContent = preview.title + (preview.subtitle ? ' · ' + preview.subtitle : '');
  const replayBtn = document.createElement('button');
  replayBtn.type = 'button';
  replayBtn.className = 'stage-hud-btn is-icon';
  replayBtn.innerHTML = iconSvg('replay');
  replayBtn.setAttribute('aria-label', '重播');
  replayBtn.title = '重播';
  replayBtn.addEventListener('click', seekToStart);
  const loopBtn = document.createElement('button');
  loopBtn.type = 'button';
  loopBtn.className = 'stage-hud-btn is-icon';
  loopBtn.innerHTML = iconSvg('loop');
  loopBtn.setAttribute('aria-label', '循环播放');
  loopBtn.title = '循环播放';
  loopBtn.setAttribute('aria-pressed', String(loopOn));
  loopBtn.addEventListener('click', () => {
    loopOn = !loopOn;
    preview.loop = loopOn;
    loopBtn.setAttribute('aria-pressed', String(loopOn));
  });
  hud.append(lbl, replayBtn, loopBtn);
  wrap.append(vid, hud);
  stageEl.append(wrap);

  activeStageCleanup = () => {
    vid.removeEventListener('timeupdate', onTimeUpdate);
    try { vid.pause(); } catch { /* ignore */ }
  };
}

function renderPostCompareMode(stageEl, preview) {
  const wrap = document.createElement('div');
  wrap.className = 'stage-compare-wrap';
  wrap.style.setProperty('--cmp-split', '50%');

  const buildMedia = asset => {
    const { type } = classifyAsset(asset);
    if (type === 'image') {
      const img = document.createElement('img');
      img.src = assetMediaSrc(asset);
      return { el: img, isVideo: false };
    }
    const v = document.createElement('video');
    v.src = assetMediaSrc(asset);
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    v.preload = 'metadata';
    return { el: v, isVideo: true };
  };

  const beforeLayer = document.createElement('div');
  beforeLayer.className = 'stage-compare-layer';
  const mBefore = buildMedia(preview.beforeAsset);
  beforeLayer.append(mBefore.el);

  const afterLayer = document.createElement('div');
  afterLayer.className = 'stage-compare-layer stage-compare-after';
  const mAfter = buildMedia(preview.afterAsset);
  afterLayer.append(mAfter.el);

  const divider = document.createElement('div');
  divider.className = 'stage-compare-divider';
  const handle = document.createElement('div');
  handle.className = 'stage-compare-handle';
  handle.innerHTML = iconSvg('compare', 14);
  divider.append(handle);

  const slider = document.createElement('input');
  slider.type = 'range';
  slider.className = 'stage-compare-range';
  slider.min = '5';
  slider.max = '95';
  slider.value = '50';
  slider.setAttribute('aria-label', '拖动对比画质前后差异');
  slider.addEventListener('input', () => {
    wrap.style.setProperty('--cmp-split', slider.value + '%');
  });

  const leftPill = document.createElement('span');
  leftPill.className = 'stage-compare-pill is-left';
  leftPill.textContent = preview.beforeLabel || '处理前';
  const rightPill = document.createElement('span');
  rightPill.className = 'stage-compare-pill is-right';
  rightPill.textContent = preview.afterLabel || '画质增强后';

  wrap.append(beforeLayer, afterLayer, divider, slider, leftPill, rightPill);

  if (mBefore.isVideo && mAfter.isVideo) {
    const hud = document.createElement('div');
    hud.className = 'stage-bottom-hud';
    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'stage-hud-btn is-icon';
    playBtn.innerHTML = iconSvg('play');
    playBtn.setAttribute('aria-label', '同步播放对比');
    playBtn.title = '同步播放 / 暂停';
    playBtn.addEventListener('click', () => {
      if (mBefore.el.paused) {
        mAfter.el.currentTime = mBefore.el.currentTime;
        mBefore.el.play().catch(() => {});
        mAfter.el.play().catch(() => {});
        playBtn.innerHTML = iconSvg('pause');
      } else {
        mBefore.el.pause();
        mAfter.el.pause();
        playBtn.innerHTML = iconSvg('play');
      }
    });
    hud.append(playBtn);
    wrap.append(hud);
    activeStageCleanup = () => {
      try { mBefore.el.pause(); mAfter.el.pause(); } catch { /* ignore */ }
    };
  }
  stageEl.append(wrap);
}

function renderStage(force = false) {
  arrangeReview();
  const stageEl = $('viewerStage');
  const backBtn = $('stageBackToFilm');
  const modeBadge = $('stageModeBadge');
  if (!stageEl) return;

  if (stageOverrideAsset) {
    const mode = stageOverrideAsset.mode || (stageOverrideAsset.kind === 'audio' ? 'audio' : stageOverrideAsset.kind === 'image' ? 'visual' : stageOverrideAsset.kind || 'video');
    if (backBtn) {
      const label = selectedFilmId === '__master__' ? '返回成片 (Esc)' : '返回镜头 (Esc)';
      backBtn.innerHTML = iconSvg('back');
      backBtn.setAttribute('aria-label', label);
      backBtn.title = label;
      backBtn.hidden = false;
    }
    if (modeBadge) {
      const defaultBadges = { visual: '视觉预览', audio: '音色试听', post_clip: '后期预览', post_compare: '画质对比', video: '素材预览', file: '文件预览' };
      modeBadge.textContent = stageOverrideAsset.badge || defaultBadges[mode] || '临时预览';
      modeBadge.hidden = false;
    }
    updateSafeAreaOverlayUI();
    requestAnimationFrame(() => refreshLiquidGlass());

    const key = 'temp:' + mode + ':' + (stageOverrideAsset.previewKey || stageOverrideAsset.asset?.id || stageOverrideAsset.title || '') + ':' + (stageOverrideAsset.activeIndex ?? 0) + ':' + (stageOverrideAsset.compareMode ? 1 : 0);
    if (!force && renderedStageMediaKey === key) return;
    renderedStageMediaKey = key;
    cleanupStagePreview();
    stageEl.replaceChildren();

    if (mode === 'visual') {
      renderVisualStageMode(stageEl, stageOverrideAsset);
    } else if (mode === 'audio') {
      renderAudioStudioMode(stageEl, stageOverrideAsset);
    } else if (mode === 'post_clip') {
      renderPostClipMode(stageEl, stageOverrideAsset);
    } else if (mode === 'post_compare') {
      renderPostCompareMode(stageEl, stageOverrideAsset);
    } else if (mode === 'file') {
      stageEl.append(buildStageEmpty('▤', stageOverrideAsset.title || stageOverrideAsset.asset?.id || '文件', '字幕/数据文件：' + assetBaseName(stageOverrideAsset.asset?.localPath)));
    } else if (stageOverrideAsset.asset) {
      const vid = document.createElement('video');
      vid.controls = true;
      vid.preload = 'metadata';
      vid.src = assetMediaSrc(stageOverrideAsset.asset);
      stageEl.append(vid);
    }
    return;
  }

  if (backBtn) backBtn.hidden = true;
  if (modeBadge) modeBadge.hidden = true;
  updateSafeAreaOverlayUI();

  if (selectedFilmId === '__master__') {
    if (currentMasterItem?.asset) {
      const asset = currentMasterItem.asset;
      const key = 'master:' + asset.id;
      if (!force && renderedStageMediaKey === key) return;
      renderedStageMediaKey = key;
      cleanupStagePreview();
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
      cleanupStagePreview();
      stageEl.replaceChildren(buildStageEmpty('★', '完整成片尚未渲染', '可先点击下方任意分镜预览，或复制话术让 Agent 继续推进。', '继续下一步制作，帮我推进到总剪辑合成成片。', '复制：继续推进'));
    }
    return;
  }

  const shot = unifiedShots.find(s => s.id === selectedFilmId);
  if (!shot) {
    const key = 'shot:none';
    if (!force && renderedStageMediaKey === key) return;
    renderedStageMediaKey = key;
    cleanupStagePreview();
    stageEl.replaceChildren(buildStageEmpty('▶', '还没有可播放的画面', '在对话里让 Agent 推进制作后，镜头视频会自动出现在下方胶片带。'));
    return;
  }

  if (shot.asset) {
    const key = 'shot:' + shot.asset.id + ':' + (projectTracksSig || '0');
    if (!force && renderedStageMediaKey === key) return;
    renderedStageMediaKey = key;
    cleanupStagePreview();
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
    cleanupStagePreview();
    stageEl.replaceChildren(buildStageEmpty('🎬', '镜头 ' + shot.id + ' 暂未渲染画面', '当前状态：' + (statusLabels[shot.status] ?? shot.status) + '。右侧可以先阅读这一镜的剧本与台词。', '帮我继续生成镜头 ' + shot.id + '。', '复制：生成这一镜'));
  }
}

function buildStageEmpty(icon, title, desc, copyText = '', btnLabel = '') {
  const iconNameMap = { '★': 'star', '▶': 'play', '🎬': 'film', '◈': 'dual', '▤': 'file', '▷': 'play-outline' };
  const box = document.createElement('div');
  box.className = 'stage-empty';
  const ic = document.createElement('div');
  ic.className = 'stage-empty-icon';
  const mapped = iconNameMap[icon] || (typeof icon === 'string' && /^[a-z0-9-]+$/.test(icon) ? icon : '');
  if (mapped) ic.innerHTML = iconSvg(mapped);
  else ic.textContent = icon;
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
  if (decoupled.summary) list.push({ key: 'summary', label: '概览' });
  if (unifiedShots.length) list.push({ key: 'full_script', label: '剧本' });
  if (decoupled.visual) list.push({ key: 'visual', label: '视觉' });
  if (decoupled.audio) list.push({ key: 'audio', label: '音频' });
  list.push({ key: 'post', label: '后期' });
  list.push({ key: 'storage', label: '归档' });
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
  if (root) {
    for (const el of root.querySelectorAll('.script-sentence')) {
      const active = Boolean(shotId && el.dataset.scriptSeekShot === shotId);
      el.classList.toggle('is-active', active);
      if (active && scroll) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }
  revision?.syncActive?.(shotId);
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

  return wrap;
}

// ======================== Editorial Right Inspector Renderers (概览 / 视觉 / 音频 / 后期) ========================

function parseMarkdownTable(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/);
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const sep = (lines[i + 1] ?? '').trim();
    if (line.startsWith('|') && /^\|?[\s:|-]+\|[\s:|-]*$/.test(sep)) {
      const headers = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(h => stripMdInline(h));
      i += 2;
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const cells = lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => stripMdInline(c));
        const obj = { _cells: cells };
        headers.forEach((h, idx) => { obj[h] = cells[idx] ?? ''; });
        rows.push(obj);
        i++;
      }
      i--;
    }
  }
  return rows;
}

function collectAllProjectAssets() {
  const list = [];
  const seen = new Set();
  for (const stage of assetsView?.stages ?? []) {
    for (const g of stage.groups ?? []) {
      for (const item of g.items ?? []) {
        if (item.asset && !seen.has(item.asset.id)) {
          seen.add(item.asset.id);
          list.push(item.asset);
        }
      }
    }
    for (const item of stage.history?.items ?? []) {
      if (item.asset && !seen.has(item.asset.id)) {
        seen.add(item.asset.id);
        list.push(item.asset);
      }
    }
  }
  return list;
}

function findAnchorImages(anchorId, name = '') {
  const { references, historyItems } = collectDockAssets();
  const pool = [...references, ...historyItems.filter(i => classifyAsset(i.asset).type === 'image')];
  const tokens = [anchorId, name]
    .map(s => String(s ?? '').trim().toLowerCase())
    .filter(Boolean);
  const matched = [];
  const seenPaths = new Set();
  for (const item of pool) {
    const asset = item.asset;
    if (!asset || classifyAsset(asset).type !== 'image') continue;
    const hay = (asset.id + ' ' + asset.localPath).toLowerCase();
    if (tokens.some(t => hay.includes(t))) {
      const key = String(asset.localPath || asset.id).toLowerCase();
      if (!seenPaths.has(key)) {
        seenPaths.add(key);
        matched.push({ asset, label: assetBaseName(asset.localPath).replace(/\.[a-z0-9]+$/i, ''), kind: 'image' });
      }
    }
  }
  return matched;
}

function findSpeakerAvatar(voiceAnchorId, speakerName) {
  const charId = String(voiceAnchorId ?? '').replace(/^voice_/i, 'char_');
  const imgs = findAnchorImages(charId, speakerName);
  if (imgs.length) return imgs[0].asset;
  const fallback = findAnchorImages(String(voiceAnchorId ?? '').replace(/^voice_/i, ''), speakerName);
  return fallback[0]?.asset ?? null;
}

function findVoiceTracksForSpeaker(voiceAnchorId, speakerName) {
  const { audioVoices, historyItems } = collectDockAssets();
  const audioPool = [
    ...audioVoices.map(i => i.asset),
    ...historyItems.filter(i => classifyAsset(i.asset).type === 'audio').map(i => i.asset),
    ...collectAllProjectAssets().filter(a => classifyAsset(a).type === 'audio'),
  ].filter(Boolean);
  // Deduplicate by asset id
  const uniqueAudio = [];
  const seenIds = new Set();
  for (const a of audioPool) {
    if (!seenIds.has(a.id)) {
      seenIds.add(a.id);
      uniqueAudio.push(a);
    }
  }

  const speakerNorm = String(speakerName ?? '').toLowerCase();
  const anchorNorm = String(voiceAnchorId ?? '').toLowerCase();
  const shortAnchor = anchorNorm.replace(/^voice_/, '');

  // 1. Look for dedicated pre-production Voice Reference sample (assets/anchors/voice_* or voice_ref / ref-voice)
  const isVoiceRefAsset = asset => {
    const hay = (asset.id + ' ' + asset.localPath).toLowerCase();
    if (/bgm|music|sfx|mix/i.test(hay)) return false;
    return /(?:anchors\/|voice[-_]?ref|ref[-_]?voice|anchor[-_]?voice|sample[-_]?voice)/i.test(hay);
  };
  let refAsset = uniqueAudio.find(a => {
    if (!isVoiceRefAsset(a)) return false;
    const hay = (a.id + ' ' + a.localPath).toLowerCase();
    return (anchorNorm && hay.includes(anchorNorm))
      || (shortAnchor && hay.includes(shortAnchor))
      || (speakerNorm && hay.includes(speakerNorm));
  }) || null;

  // 2. Match final audition clip from speaker's shots (preferring final RVC/aligned/dialogue over raw tts)
  const speakerShots = [];
  for (const shot of unifiedShots) {
    const parsed = parseSpeakerLine(shot.dialogue);
    const matchesName = speakerName && (parsed.speaker === speakerName || String(shot.scriptShot?.review || '').includes('**' + speakerName + '**'));
    const matchesAnchor = voiceAnchorId && String(shot.scriptShot?.details || '').includes(voiceAnchorId);
    if (matchesName || matchesAnchor) speakerShots.push(shot);
  }

  const finalCandidates = [];
  const fallbackCandidates = [];
  const scoreFinal = asset => {
    const hay = (asset.id + ' ' + asset.localPath).toLowerCase();
    if (/bgm|music|sfx|mix/i.test(hay) || isVoiceRefAsset(asset)) return -1;
    if (/rvc|converted|aligned|final|dialogue-s\d+/i.test(hay)) return 2;
    if (/tts-|dialogue/i.test(hay)) return 1;
    return 0;
  };

  const shotIds = speakerShots.map(s => s.id.toLowerCase());
  const isSecondarySpeaker = speakerShots.length > 0 && speakerShots.length < unifiedShots.length * 0.5;
  for (const sid of shotIds) {
    const matches = uniqueAudio.filter(a => {
      const hay = (a.id + ' ' + a.localPath).toLowerCase();
      return scoreFinal(a) > 0 && new RegExp('(?:^|[-_/])' + sid + '(?:[-_.]|$)', 'i').test(hay);
    });
    matches.sort((a, b) => {
      const scDiff = scoreFinal(b) - scoreFinal(a);
      if (scDiff !== 0) return scDiff;
      const aSec = /-2(?:[-.]|$)/.test(a.id + a.localPath) ? 1 : 0;
      const bSec = /-2(?:[-.]|$)/.test(b.id + b.localPath) ? 1 : 0;
      return isSecondarySpeaker ? (bSec - aSec) : (aSec - bSec);
    });
    if (matches[0]) {
      if (scoreFinal(matches[0]) >= 2) finalCandidates.push(matches[0]);
      else fallbackCandidates.push(matches[0]);
    }
    if (finalCandidates.length) break;
  }

  const clipAsset = finalCandidates[0] || fallbackCandidates[0]
    || audioVoices.find(i => !/bgm|music/i.test(i.asset.id))?.asset
    || null;

  const tracks = [];
  if (refAsset) tracks.push({ key: 'ref', label: '音色参考', asset: refAsset });
  if (clipAsset && clipAsset.id !== refAsset?.id) {
    tracks.push({ key: 'final', label: refAsset ? '成片配音' : '配音试听', asset: clipAsset });
  }
  return { tracks, hasVoiceRef: Boolean(refAsset) };
}

function extractColorSwatches(text) {
  const s = String(text ?? '');
  const found = [];
  const seenHex = new Set();

  // 1. Prefer explicit hex color codes declared directly in the script (#RRGGBB / #RGB)
  for (const m of s.matchAll(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
    const raw = m[0].toLowerCase();
    const hex = raw.length === 4 ? '#' + raw[1] + raw[1] + raw[2] + raw[2] + raw[3] + raw[3] : raw;
    if (!seenHex.has(hex) && found.length < 5) {
      seenHex.add(hex);
      found.push({ hex, name: hex });
    }
  }
  if (found.length) return found;

  // 2. Otherwise match generic CSS/Chinese color words strictly present in the script text (never fabricate colors!)
  const genericColors = [
    [/深蓝黑|藏青|深蓝/, '#121c33'],
    [/暖黄|金黄|琥珀|明黄|黄色/, '#f5b841'],
    [/青色|青蓝|青绿/, '#22d3ee'],
    [/珊瑚|洋红|粉红|红粉|红色/, '#ff2e5b'],
    [/橙色|暖橘|橘色/, '#ff7b4a'],
    [/浅蓝|天蓝|蓝色/, '#60a5fa'],
    [/翠绿|草绿|绿色/, '#22c55e'],
    [/紫色|紫罗兰/, '#8b5cf6'],
    [/白色|暖白|米白/, '#f8fafc'],
    [/纯黑|黑色|炭黑/, '#111827'],
  ];
  for (const [re, hex] of genericColors) {
    const hit = re.exec(s);
    if (hit && !seenHex.has(hex) && found.length < 5) {
      seenHex.add(hex);
      found.push({ hex, name: hit[0] });
    }
  }
  return found;
}

function findAvatarForAudioAsset(asset) {
  if (!asset) return null;
  const hay = (asset.id + ' ' + asset.localPath).toLowerCase();
  if (/bgm|music|sfx|mix/i.test(hay)) return null;

  const anchorBlocks = splitH3Blocks(directorScript?.chapters?.anchors ?? '');
  const charRows = parseMarkdownTable(anchorBlocks.find(b => /角色/.test(b.title))?.body ?? '');
  const voiceRows = parseMarkdownTable(anchorBlocks.find(b => /音色|声线|配音/.test(b.title))?.body ?? '');

  // 1. Direct match against anchor IDs or character names
  for (const r of [...voiceRows, ...charRows]) {
    const id = String(r._cells[0] ?? '').toLowerCase();
    const shortId = id.replace(/^(?:voice|char)_/, '');
    const name = String(r._cells[1] ?? '');
    if ((id && hay.includes(id)) || (shortId && hay.includes(shortId)) || (name && hay.includes(name.toLowerCase()))) {
      const av = findSpeakerAvatar(id, name);
      if (av) return av;
    }
  }

  // 2. Match via shot ID embedded in audio filename (e.g. tts-s01-1 -> shot s01 -> speaker in shot dialogue)
  const shotMatch = /(?:^|[-_/])(s\d+|shot[_-]?\d+)(?:[-_.]|$)/i.exec(hay);
  if (shotMatch) {
    const shot = unifiedShots.find(s => s.id.toLowerCase() === shotMatch[1].toLowerCase());
    if (shot?.dialogue) {
      const { speaker } = parseSpeakerLine(shot.dialogue);
      if (speaker) {
        const matchedVoice = voiceRows.find(r => r._cells[1] === speaker);
        const av = findSpeakerAvatar(matchedVoice?._cells[0] || '', speaker);
        if (av) return av;
      }
    }
  }

  // 3. Default to primary narrator anchor (first voice row) if project has one
  if (voiceRows[0]) {
    return findSpeakerAvatar(voiceRows[0]._cells[0] || '', voiceRows[0]._cells[1] || '');
  }
  return null;
}

function makeEdFold(label, markdownContent) {
  const det = document.createElement('details');
  det.className = 'ed-fold';
  const sum = document.createElement('summary');
  sum.textContent = label;
  const body = document.createElement('div');
  body.className = 'ed-fold-body';
  if (typeof markdownContent === 'string') body.innerHTML = renderMarkdown(markdownContent);
  else if (markdownContent) body.append(markdownContent);
  det.append(sum, body);
  return det;
}

function renderOverviewTab(doc, decoupled) {
  const panel = document.createElement('div');
  panel.className = 'ed-panel';

  const summaryRows = parseMarkdownTable(decoupled.summary);
  const kvMap = new Map(summaryRows.map(r => [r._cells[0], r._cells[1]]));
  const titleText = kvMap.get('标题') || settingsCache?.project?.title || $('projectState')?.textContent || '当前项目';

  // Section 1: Concise Project Summary
  const secIntro = document.createElement('section');
  secIntro.className = 'ed-section';
  const h1 = document.createElement('div');
  h1.className = 'ed-head';
  h1.innerHTML = '<h3 class="ed-title">视频简介</h3>';
  const p = document.createElement('p');
  p.className = 'ed-summary';
  const bibleLine = String(directorScript?.chapters?.visual ?? '')
    .split(/\r?\n/)
    .map(l => stripMdInline(l))
    .find(l => l && !l.startsWith('#') && !l.startsWith('-') && l.length > 14);
  p.textContent = bibleLine ? (bibleLine.length > 96 ? bibleLine.slice(0, 96) + '…' : bibleLine) : titleText;
  secIntro.append(h1, p);
  panel.append(secIntro);

  // Section 2: Key Metrics (Borderless 2x2)
  const secMetrics = document.createElement('section');
  secMetrics.className = 'ed-section';
  const h2 = document.createElement('div');
  h2.className = 'ed-head';
  h2.innerHTML = '<h3 class="ed-title">关键指标</h3>';
  const grid = document.createElement('div');
  grid.className = 'ed-kv-grid';
  const aiCount = unifiedShots.filter(s => s.engine === 'ai').length;
  const codeCount = unifiedShots.filter(s => s.engine === 'code').length;
  const meta = currentMasterItem?.asset?.metadata || {};
  const versionLabel = versionsData?.available && versionsData.currentRevision != null
    ? 'V' + versionsData.currentRevision + (versionsData.current?.dirty ? ' *' : '')
    : (kvMap.get('当前版本号') || '—');
  const metrics = [
    ['总时长', formatClock(timelineModel.totalSec) || (kvMap.get('目标总时长 vs 当前汇总时长') || '—')],
    ['画幅与规格', meta.width && meta.height ? (meta.width + '×' + meta.height) : (kvMap.get('画幅 / 分辨率') || '16:9')],
    ['分镜构成', unifiedShots.length + ' 镜 · AI ' + aiCount + ' / 代码 ' + codeCount],
    ['当前版本', versionLabel],
  ];
  for (const [k, v] of metrics) {
    const box = document.createElement('div');
    box.className = 'ed-kv';
    box.innerHTML = '<span class="ed-kv-label"></span><span class="ed-kv-val"></span>';
    box.children[0].textContent = k;
    box.children[1].textContent = v;
    grid.append(box);
  }
  secMetrics.append(h2, grid);
  panel.append(secMetrics);

  // Section 3: Script Revision Entry (nested inside Overview instead of cluttering the top tab bar)
  if (versionsData?.available && versionsData.currentRevision != null) {
    const secRev = document.createElement('section');
    secRev.className = 'ed-section';
    const hRev = document.createElement('div');
    hRev.className = 'ed-head';
    hRev.innerHTML = '<h3 class="ed-title">剧本修订</h3>';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ed-row';
    btn.dataset.openRevision = 'true';
    btn.setAttribute('aria-controls', 'revisionPane');
    btn.setAttribute('aria-pressed', String(historyMode || (typeof revision !== 'undefined' && revision.active)));

    const left = document.createElement('div');
    left.className = 'ed-row-left';
    const icon = document.createElement('span');
    icon.className = 'ed-row-icon';
    icon.innerHTML = iconSvg('compare');
    const txt = document.createElement('div');
    txt.className = 'ed-row-text';
    const nameEl = document.createElement('span');
    nameEl.className = 'ed-row-name';
    nameEl.textContent = '修订 · V' + versionsData.currentRevision + (versionsData.current?.dirty ? ' *' : '');
    const subEl = document.createElement('span');
    subEl.className = 'ed-row-sub';
    const latest = versionsData.entries?.[0];
    const total = versionsData.total || versionsData.entries?.length || 0;
    const parts = [];
    if (latest?.changeSummary) parts.push(latest.changeSummary);
    if (total) parts.push('共 ' + total + ' 个版本');
    subEl.textContent = parts.join(' · ') || '查看历史版本改动';
    txt.append(nameEl, subEl);
    left.append(icon, txt);

    const right = document.createElement('span');
    right.className = 'ed-row-right';
    right.innerHTML = '查看改动 ' + iconSvg('chevron-right');
    btn.append(left, right);

    secRev.append(hRev, btn);
    panel.append(secRev);
  }

  // Section 4: Collapsible full overview table
  if (decoupled.summary) {
    const secFold = document.createElement('section');
    secFold.className = 'ed-section';
    secFold.append(makeEdFold('完整项目元信息', decoupled.summary));
    panel.append(secFold);
  }

  doc.replaceChildren(panel);
}

const COMPACT_TIER_SPECS = [
  {
    level: 'l1',
    name: 'L1 · 无损去重',
    badge: '',
    desc: '删除归一化前的临时裸片，对代码镜头重复字体与相同拷贝做硬链接去重。',
    keep: '保留：全部历史成片、历史分镜、音频与剧本 Git（零信息丢失，制作中也可随时执行）。',
    prompt: '请先使用 project-compact（dryRun: true, level: l1）预演「L1 无损去重」方案，列出可释放空间与去重文件，待我确认后再执行。',
  },
  {
    level: 'l2',
    name: 'L2 · 归档精简',
    badge: '推荐',
    desc: '在 L1 基础上，清理未发布过程成片、未选用历史分镜、旧轮次音频与合成暂存副本。',
    keep: '保留：终版成片、已发布记录、当前全部高清分镜与音频、定妆图、代码源码与剧本 Git（仍可随时返工改任意一镜）。',
    prompt: '请先使用 project-compact（dryRun: true, level: l2）预演「L2 归档精简」方案，列出可释放空间与保留清单，待我确认后再执行。',
  },
  {
    level: 'l3',
    name: 'L3 · 冷归档封存',
    badge: '',
    desc: '在 L2 基础上，进一步清理单镜渲染 MP4，腾出最大磁盘空间用于长期封存。',
    keep: '保留：终版成片、封面与发布物料、定妆图、字幕与终稿混音、代码源码与剧本 Git（可随时看片读本，返工需重渲对应镜头）。',
    prompt: '请先使用 project-compact（dryRun: true, level: l3）预演「L3 冷归档封存」方案，列出清理清单与释放空间，待我确认后再执行。',
  },
];

function renderStorageTab(doc) {
  const panel = document.createElement('div');
  panel.className = 'ed-panel';

  if (!storageInfo) {
    const loading = document.createElement('section');
    loading.className = 'ed-section';
    loading.innerHTML = '<div class="ed-head"><h3 class="ed-title">存储与归档</h3></div><p class="ed-summary">正在统计项目体积与可释放空间…</p>';
    panel.append(loading);
    doc.replaceChildren(panel);
    void loadStorageInfo(true);
    return;
  }

  const totalBytes = storageInfo.totalBytes || 0;
  const activeTier = storageInfo.levels?.[selectedCompactLevel] ?? {
    level: selectedCompactLevel,
    files: storageInfo.deletedFiles || 0,
    deduped: storageInfo.dedupedFiles || 0,
    reclaimableBytes: storageInfo.reclaimableBytes || 0,
    afterBytes: storageInfo.afterBytes ?? totalBytes,
    categories: storageInfo.categories || [],
  };
  const tierSpec = COMPACT_TIER_SPECS.find(t => t.level === selectedCompactLevel) ?? COMPACT_TIER_SPECS[1];
  const released = (storageInfo.stage || lastStatus?.stage) === 'released';
  const keepPct = totalBytes > 0 ? Math.max(0, Math.min(100, Math.round((activeTier.afterBytes / totalBytes) * 100))) : 100;
  const freePct = Math.max(0, 100 - keepPct);

  // Section 1: Storage Overview & Ratio Bar
  const secStat = document.createElement('section');
  secStat.className = 'ed-section';
  secStat.innerHTML = '<div class="ed-head"><h3 class="ed-title">空间概览</h3></div>';
  const grid = document.createElement('div');
  grid.className = 'ed-kv-grid';
  const metrics = [
    ['当前总占用', formatBytes(totalBytes)],
    ['本档可释放', activeTier.reclaimableBytes > 0 ? ('-' + formatBytes(activeTier.reclaimableBytes)) : '0 B'],
    ['精简后体积', formatBytes(activeTier.afterBytes)],
    ['项目状态', released ? '已交付 · 可选任意档' : '制作中 · 推荐先 L1'],
  ];
  for (const [k, v] of metrics) {
    const box = document.createElement('div');
    box.className = 'ed-kv';
    box.innerHTML = '<span class="ed-kv-label"></span><span class="ed-kv-val"></span>';
    box.children[0].textContent = k;
    box.children[1].textContent = v;
    grid.append(box);
  }
  const bar = document.createElement('div');
  bar.className = 'archive-bar';
  const barKeep = document.createElement('span');
  barKeep.className = 'archive-bar-keep';
  barKeep.style.width = keepPct + '%';
  const barFree = document.createElement('span');
  barFree.className = 'archive-bar-free';
  barFree.style.width = freePct + '%';
  bar.append(barKeep, barFree);
  const legend = document.createElement('div');
  legend.className = 'archive-bar-legend';
  legend.innerHTML = '<span>保留 ' + keepPct + '%（' + formatBytes(activeTier.afterBytes) + '）</span><span>可释放 ' + freePct + '%（' + formatBytes(activeTier.reclaimableBytes) + '）</span>';
  secStat.append(grid, bar, legend);
  panel.append(secStat);

  // Section 2: Tier Picker (L1 / L2 / L3 with clear explanations)
  const secTiers = document.createElement('section');
  secTiers.className = 'ed-section';
  secTiers.innerHTML = '<div class="ed-head"><h3 class="ed-title">选择精简档位</h3></div>';
  const tiersWrap = document.createElement('div');
  tiersWrap.className = 'archive-tiers';
  tiersWrap.setAttribute('role', 'radiogroup');
  tiersWrap.setAttribute('aria-label', '选择精简档位');

  for (const spec of COMPACT_TIER_SPECS) {
    const est = storageInfo.levels?.[spec.level];
    const selected = spec.level === selectedCompactLevel;
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'archive-tier' + (selected ? ' is-selected' : '');
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', String(selected));
    card.dataset.compactLevel = spec.level;

    const top = document.createElement('div');
    top.className = 'archive-tier-top';
    const title = document.createElement('span');
    title.className = 'archive-tier-title';
    title.textContent = spec.name;
    if (spec.badge) {
      const rec = document.createElement('span');
      rec.className = 'archive-tier-rec';
      rec.textContent = spec.badge;
      title.append(rec);
    }
    const save = document.createElement('span');
    save.className = 'archive-tier-save';
    save.textContent = est && est.reclaimableBytes > 0
      ? ('省 ' + formatBytes(est.reclaimableBytes) + ' → ' + formatBytes(est.afterBytes))
      : '已精简';
    top.append(title, save);

    const desc = document.createElement('p');
    desc.className = 'archive-tier-desc';
    desc.textContent = spec.desc;

    const keep = document.createElement('p');
    keep.className = 'archive-tier-keep';
    keep.textContent = spec.keep;

    card.append(top, desc, keep);
    card.addEventListener('click', () => {
      selectedCompactLevel = spec.level;
      renderScriptPanel();
    });
    tiersWrap.append(card);
  }
  secTiers.append(tiersWrap);
  panel.append(secTiers);

  // Section 3: Breakdown of items affected by the selected tier
  const cats = activeTier.categories ?? [];
  const secCats = document.createElement('section');
  secCats.className = 'ed-section';
  secCats.innerHTML = '<div class="ed-head"><h3 class="ed-title">' + tierSpec.name + ' · 释放明细</h3></div>';
  if (cats.length) {
    const list = document.createElement('div');
    list.className = 'archive-cat-list';
    for (const c of cats) {
      const row = document.createElement('div');
      row.className = 'archive-cat-row';
      const lbl = document.createElement('span');
      lbl.textContent = c.label;
      const meta = document.createElement('span');
      meta.className = 'archive-cat-meta';
      meta.textContent = c.files + ' 项 · ' + formatBytes(c.bytes);
      row.append(lbl, meta);
      list.append(row);
    }
    secCats.append(list);
  } else {
    const empty = document.createElement('p');
    empty.className = 'ed-summary';
    empty.textContent = '当前档位下没有需要释放的冗余文件。';
    secCats.append(empty);
  }
  panel.append(secCats);

  // Section 4: Copy prompt for Agent execution (read-only boundary)
  const secAct = document.createElement('section');
  secAct.className = 'ed-section';
  const cta = document.createElement('button');
  cta.type = 'button';
  cta.className = 'archive-cta';
  cta.dataset.copyPrompt = tierSpec.prompt;
  cta.textContent = '复制：让 Agent 预演并执行 ' + tierSpec.name;
  const note = document.createElement('p');
  note.className = 'archive-note';
  note.textContent = (!released && selectedCompactLevel !== 'l1')
    ? '提示：项目尚未交付，L2/L3 建议交付确认后再执行；页面只读不直接删除任何文件，复制指令发给 Agent 后会先预演确认。'
    : '页面只读不直接删文件；Agent 执行前会先展示预演清单并等你确认，已释放素材在清单保留溯源记录。';
  secAct.append(cta, note);
  panel.append(secAct);

  doc.replaceChildren(panel);
}

function renderVisualTab(doc, decoupled) {
  const panel = document.createElement('div');
  panel.className = 'ed-panel';
  const rawVisual = directorScript?.chapters?.visual ?? '';
  const rawAnchors = directorScript?.chapters?.anchors ?? '';
  const visualBlocks = splitH3Blocks(rawVisual);
  const anchorBlocks = splitH3Blocks(rawAnchors);

  const bibleBlock = visualBlocks.find(b => /画风|视觉|风格/.test(b.title)) ?? visualBlocks[0];
  const constraintBlock = visualBlocks.find(b => /约束|红线|合规/.test(b.title));
  const bibleLines = String(bibleBlock?.body ?? '').split(/\r?\n/).filter(Boolean);
  const styleProse = stripMdInline(bibleLines.find(l => !l.trim().startsWith('-')) || '');
  const motionBullet = bibleLines.filter(l => /节奏|动效|类型/.test(l)).join('\n');

  // Purely data-driven extraction from script.md (ZERO hardcoded style phrases!):
  // 1) Explicit ### 代码视频风格 section or `- **代码视频风格**：...` bullet if provided
  // 2) Otherwise split `画风圣经` sentences: sentences mentioning code/HyperFrames -> 代码视频风格, remaining -> 视觉风格
  const codeBlock = visualBlocks.find(b => /代码(?:视频|画面|动效)?风格/.test(b.title));
  const codeBulletLine = bibleLines.find(l => /^\s*[-*]\s+\*{0,2}代码(?:视频|画面|动效)?风格\*{0,2}[：:]/.test(l));
  const proseSentences = styleProse
    .split(/(?<=[。！？])/)
    .map(s => s.trim())
    .filter(Boolean);

  const isCodeSentence = s => /hyperframes|代码视频|代码镜头|代码动效|motion\s*graphics/i.test(s);
  const codeSentences = proseSentences.filter(isCodeSentence);
  const mainSentences = proseSentences.filter(s => !isCodeSentence(s));

  const styleShort = (mainSentences.length ? mainSentences.join('') : styleProse) || '未在导演稿中填写画风说明';
  const codeShots = unifiedShots.filter(s => s.engine === 'code');
  let codeStyleShort = '';
  if (codeBlock?.body) {
    codeStyleShort = stripMdInline(codeBlock.body.split(/\r?\n/).find(l => l.trim()) || '');
  } else if (codeBulletLine) {
    codeStyleShort = stripMdInline(codeBulletLine.replace(/^\s*[-*]\s+\*{0,2}代码(?:视频|画面|动效)?风格\*{0,2}[：:]\s*/, ''));
  } else if (codeSentences.length) {
    codeStyleShort = codeSentences.join('');
  } else if (codeShots.length) {
    // Derive dynamically from actual code shot headers if script didn't describe code style in 画风圣经
    const modes = [...new Set(codeShots.map(s => {
      const m = /模式[：:]\s*代码视频\s*[·・]\s*([^·\n]+)/.exec(String(s.scriptShot?.details || s.scriptShot?.review || ''));
      return m ? m[1].trim() : '';
    }).filter(Boolean))];
    codeStyleShort = modes.length
      ? ('当前代码镜头类型：' + modes.slice(0, 5).join(' · '))
      : '导演稿未单独声明代码视频风格';
  }
  const hasCodeStyle = Boolean(codeStyleShort);

  // Section 1: 视觉风格 (+ 代码视频风格) + Swatches + 查看代表画面
  const secStyle = document.createElement('section');
  secStyle.className = 'ed-section';
  secStyle.innerHTML = '<div class="ed-head"><h3 class="ed-title">视觉风格</h3></div>';
  const styleP = document.createElement('p');
  styleP.className = 'ed-summary';
  styleP.textContent = styleShort;
  secStyle.append(styleP);

  if (hasCodeStyle) {
    const codeSubHead = document.createElement('div');
    codeSubHead.className = 'ed-head';
    codeSubHead.style.marginTop = '6px';
    codeSubHead.innerHTML = '<h4 class="ed-title" style="font-size:11.5px;opacity:0.9;">代码视频风格</h4>';
    const codeP = document.createElement('p');
    codeP.className = 'ed-summary';
    codeP.textContent = codeStyleShort;
    secStyle.append(codeSubHead, codeP);
  }

  const swatches = extractColorSwatches(styleProse + ' ' + codeStyleShort);
  const repShots = [
    unifiedShots.find(s => s.engine === 'ai' && s.asset),
    unifiedShots.find(s => s.engine === 'code' && s.asset),
  ].filter(Boolean);
  if (swatches.length || repShots.length) {
    const swatchBar = document.createElement('div');
    swatchBar.className = 'ed-swatch-bar';
    const swatchWrap = document.createElement('div');
    swatchWrap.className = 'ed-swatches';
    for (const sw of swatches) {
      const dot = document.createElement('span');
      dot.className = 'ed-swatch';
      dot.style.background = sw.hex;
      dot.title = sw.name;
      swatchWrap.append(dot);
    }
    swatchBar.append(swatchWrap);
    if (repShots.length) {
      const repBtn = document.createElement('button');
      repBtn.type = 'button';
      repBtn.className = 'ed-action-link';
      repBtn.dataset.previewKey = 'visual:rep';
      repBtn.textContent = '查看代表画面';
      repBtn.addEventListener('click', () => {
        const items = repShots.map(s => ({
          asset: s.asset,
          label: (s.engine === 'code' ? '代码画面 · ' : 'AI 画面 · ') + s.id,
          kind: 'video',
        }));
        enterTempPreview({
          mode: 'visual',
          badge: '代表画面',
          previewKey: 'visual:rep',
          title: '代表画面预览',
          subtitle: hasCodeStyle ? codeStyleShort.slice(0, 48) : styleShort.slice(0, 48),
          items,
          activeIndex: 0,
        });
      });
      swatchBar.append(repBtn);
    }
    secStyle.append(swatchBar);
  }
  panel.append(secStyle);

  // Section 2: 角色设定
  const charBlock = anchorBlocks.find(b => /角色/.test(b.title));
  const charRows = parseMarkdownTable(charBlock?.body ?? '');
  if (charRows.length) {
    const secChars = document.createElement('section');
    secChars.className = 'ed-section';
    secChars.innerHTML = '<div class="ed-head"><h3 class="ed-title">角色设定</h3></div>';
    const list = document.createElement('div');
    list.className = 'ed-list';
    for (const row of charRows) {
      const id = row._cells[0] || '';
      const name = row._cells[1] || id;
      const desc = row._cells[2] || '';
      const imgs = findAnchorImages(id, name);
      const shortDesc = desc.replace(/。.*$/, '').slice(0, 28) || '角色定妆参考';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ed-row';
      btn.dataset.previewKey = 'visual:char:' + (id || name);

      const left = document.createElement('div');
      left.className = 'ed-row-left';
      const icon = document.createElement('span');
      icon.className = 'ed-row-icon';
      if (imgs[0]?.asset) {
        const av = document.createElement('img');
        av.src = assetMediaSrc(imgs[0].asset);
        av.alt = name;
        icon.append(av);
      } else {
        icon.innerHTML = iconSvg('character');
      }
      const txt = document.createElement('div');
      txt.className = 'ed-row-text';
      const nm = document.createElement('span');
      nm.className = 'ed-row-name';
      nm.textContent = name;
      const sb = document.createElement('span');
      sb.className = 'ed-row-sub';
      sb.textContent = shortDesc;
      txt.append(nm, sb);
      left.append(icon, txt);

      btn.append(left);
      if (imgs.length > 1) {
        const right = document.createElement('span');
        right.className = 'ed-row-right';
        right.textContent = imgs.length + ' 图';
        btn.append(right);
      }
      btn.addEventListener('click', () => {
        const charShots = unifiedShots
          .filter(s => s.asset && (String(s.scriptShot?.details || '').includes(id) || String(s.scriptShot?.review || '').includes(name)))
          .slice(0, 2)
          .map(s => ({ asset: s.asset, label: '出镜 · ' + s.id, kind: 'video' }));
        const items = imgs.length ? [...imgs, ...charShots] : charShots;
        enterTempPreview({
          mode: 'visual',
          badge: '视觉定妆',
          previewKey: 'visual:char:' + (id || name),
          title: name,
          subtitle: shortDesc,
          items,
          activeIndex: 0,
        });
      });
      list.append(btn);
    }
    secChars.append(list);
    panel.append(secChars);
  }

  // Section 3: 场景设定 (Strictly from ### 场景 table or actual scene_* anchor images — ZERO guessing!)
  const sceneBlock = anchorBlocks.find(b => /场景/.test(b.title));
  const sceneTableRows = parseMarkdownTable(sceneBlock?.body ?? '');
  const scenes = [];
  if (sceneTableRows.length) {
    for (const r of sceneTableRows) {
      const id = r._cells[0] || '';
      const name = r._cells[1] || id;
      const desc = r._cells[2] || '';
      const refImgs = findAnchorImages(id, name);
      scenes.push({
        id,
        name,
        refImgs,
        sub: refImgs.length ? (desc.slice(0, 28) || '场景定妆参考图') : '暂未定妆参考图',
      });
    }
  } else {
    // Auto-discover any scene_* / loc_* / env_* anchor images directly from project assets
    const sceneRefImgs = findAnchorImages('scene_', '').concat(findAnchorImages('loc_', ''), findAnchorImages('env_', ''));
    const seen = new Set();
    for (const item of sceneRefImgs) {
      if (seen.has(item.asset.id)) continue;
      seen.add(item.asset.id);
      scenes.push({
        id: item.asset.id,
        name: item.label,
        refImgs: [item],
        sub: '场景定妆参考图',
      });
    }
  }

  const secScenes = document.createElement('section');
  secScenes.className = 'ed-section';
  secScenes.innerHTML = '<div class="ed-head"><h3 class="ed-title">场景设定</h3></div>';
  if (scenes.length) {
    const list = document.createElement('div');
    list.className = 'ed-list';
    for (const sc of scenes) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ed-row';
      btn.dataset.previewKey = 'visual:scene:' + sc.id;
      const left = document.createElement('div');
      left.className = 'ed-row-left';
      const icon = document.createElement('span');
      icon.className = 'ed-row-icon';
      if (sc.refImgs?.[0]?.asset) {
        const img = document.createElement('img');
        img.src = assetMediaSrc(sc.refImgs[0].asset);
        img.alt = sc.name;
        icon.append(img);
      } else {
        icon.innerHTML = iconSvg('scene');
      }
      const txt = document.createElement('div');
      txt.className = 'ed-row-text';
      const nm = document.createElement('span');
      nm.className = 'ed-row-name';
      nm.textContent = sc.name;
      const sb = document.createElement('span');
      sb.className = 'ed-row-sub';
      sb.textContent = sc.sub;
      txt.append(nm, sb);
      left.append(icon, txt);

      const right = document.createElement('span');
      right.className = 'ed-row-right';
      right.textContent = sc.refImgs?.length ? '参考图' : '待定妆';

      btn.append(left, right);
      btn.addEventListener('click', () => {
        if (!sc.refImgs?.length) {
          notice('场景「' + sc.name + '」暂未生成定妆参考图');
          return;
        }
        enterTempPreview({
          mode: 'visual',
          badge: '场景参考图',
          previewKey: 'visual:scene:' + sc.id,
          title: sc.name,
          subtitle: sc.sub,
          items: sc.refImgs,
          activeIndex: 0,
        });
      });
      list.append(btn);
    }
    secScenes.append(list);
  } else {
    const emptyP = document.createElement('p');
    emptyP.className = 'ed-summary muted';
    emptyP.textContent = '当前项目暂未单独定妆场景参考图。';
    secScenes.append(emptyP);
  }
  panel.append(secScenes);

  // Section 4: 道具设定 (if present)
  const propBlock = anchorBlocks.find(b => /道具/.test(b.title));
  const propRows = parseMarkdownTable(propBlock?.body ?? '');
  if (propRows.length) {
    const secProps = document.createElement('section');
    secProps.className = 'ed-section';
    secProps.innerHTML = '<div class="ed-head"><h3 class="ed-title">道具设定</h3></div>';
    const list = document.createElement('div');
    list.className = 'ed-list';
    for (const r of propRows) {
      const id = r._cells[0] || '';
      const name = r._cells[1] || id;
      const imgs = findAnchorImages(id, name);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ed-row';
      btn.dataset.previewKey = 'visual:prop:' + id;
      btn.innerHTML = '<div class="ed-row-left"><span class="ed-row-icon">' + iconSvg('prop') + '</span><div class="ed-row-text"><span class="ed-row-name"></span></div></div>';
      btn.querySelector('.ed-row-name').textContent = name;
      btn.addEventListener('click', () => {
        enterTempPreview({ mode: 'visual', badge: '道具参考', previewKey: 'visual:prop:' + id, title: name, items: imgs, activeIndex: 0 });
      });
      list.append(btn);
    }
    secProps.append(list);
    panel.append(secProps);
  }

  // Section 5: Collapsible Technical Specs (动效规范 / 画面约束 / 完整视觉说明)
  const secFolds = document.createElement('section');
  secFolds.className = 'ed-section';
  if (motionBullet) secFolds.append(makeEdFold('动效与节奏规范', motionBullet));
  if (constraintBlock?.body) secFolds.append(makeEdFold('画面约束与红线', constraintBlock.body));
  const exclBlock = anchorBlocks.find(b => /排除/.test(b.title));
  if (exclBlock?.body) secFolds.append(makeEdFold('显式排除项', exclBlock.body));
  if (decoupled.visual) secFolds.append(makeEdFold('完整视觉说明', decoupled.visual));
  panel.append(secFolds);

  doc.replaceChildren(panel);
  syncRightPreviewHighlights();
}

function renderAudioTab(doc, decoupled) {
  const panel = document.createElement('div');
  panel.className = 'ed-panel';
  const { audioVoices, audioMusic } = collectDockAssets();
  const anchorBlocks = splitH3Blocks(directorScript?.chapters?.anchors ?? '');
  const voiceBlock = anchorBlocks.find(b => /音色|声线|配音/.test(b.title));
  const voiceRows = parseMarkdownTable(voiceBlock?.body ?? '');

  // Section 1: 角色配音
  const secVoices = document.createElement('section');
  secVoices.className = 'ed-section';
  secVoices.innerHTML = '<div class="ed-head"><h3 class="ed-title">角色配音</h3></div>';

  if (voiceRows.length) {
    const moodMap = { calm: '平静', curious: '好奇', happy: '明快', excited: '热情', serious: '沉稳', gentle: '温柔' };
    for (const row of voiceRows) {
      const id = row._cells[0] || '';
      const name = row._cells[1] || id;
      const desc = row._cells[2] || '';
      const role = /旁白/.test(desc) ? '旁白' : /对白/.test(desc) ? '对白' : '配音';
      const cleanMain = desc.replace(/[（(]音色[：:].*$/, '').trim();
      const shortTrait = cleanMain
        .replace(/^全片旁白声线[：:]\s*/, '')
        .replace(/^.*?专属对白声线[：:]\s*/, '')
        .replace(/[（(][^）)]*RVC[^）)]*[）)]/gi, '')
        .replace(/社区[^，。]*模型\s*[A-Za-z0-9_]+\s*[，,]?\s*/g, '')
        .replace(/。.*$/, '')
        .trim()
        .slice(0, 34) || '角色定制声线';

      const speedMatch = /语速\s*([0-9.]+)/.exec(desc);
      const moodMatch = /\/\s*(calm|curious|happy|excited|serious|gentle)\s*\//i.exec(desc);
      const speedText = speedMatch ? (Number(speedMatch[1]).toFixed(1) + 'x') : '1.0x';
      const moodText = moodMatch ? (moodMap[moodMatch[1].toLowerCase()] || moodMatch[1]) : (/轻松/.test(desc) ? '轻松' : '自然');
      const { tracks, hasVoiceRef } = findVoiceTracksForSpeaker(id, name);
      const avatarAsset = findSpeakerAvatar(id, name);

      const block = document.createElement('div');
      block.className = 'ed-voice-block';

      const openAudioStudio = preferredKey => {
        if (!tracks.length) {
          notice('暂未找到 ' + name + ' 的音色参考或试听音频');
          return;
        }
        const chosenKey = preferredKey || (hasVoiceRef ? 'ref' : tracks[0].key);
        enterTempPreview({
          mode: 'audio',
          badge: chosenKey === 'ref' ? '音色参考' : '音色试听',
          previewKey: 'audio:voice:' + (id || name),
          title: name,
          subtitle: shortTrait + ' · ' + role,
          avatarAsset,
          tracks,
          activeTrackKey: chosenKey,
          autoplay: true,
        });
      };

      const mainRow = document.createElement('div');
      mainRow.className = 'ed-voice-main';
      const playTrigger = document.createElement('button');
      playTrigger.type = 'button';
      playTrigger.className = 'ed-voice-play';
      playTrigger.dataset.previewKey = 'audio:voice:' + (id || name);
      playTrigger.innerHTML = '<span class="ed-row-icon">' + iconSvg('play') + '</span><div class="ed-row-text"><span class="ed-row-name"></span><span class="ed-voice-meta"></span><span class="ed-voice-meta"></span></div>';
      playTrigger.querySelector('.ed-row-name').textContent = name;
      playTrigger.querySelectorAll('.ed-voice-meta')[0].textContent = shortTrait;
      playTrigger.querySelectorAll('.ed-voice-meta')[1].textContent = speedText + ' · ' + moodText + (hasVoiceRef ? ' · 已配音色参考' : ' · 暂无音色参考');
      playTrigger.addEventListener('click', () => openAudioStudio());

      const roleTag = document.createElement('span');
      roleTag.className = 'ed-status';
      roleTag.textContent = role;
      mainRow.append(playTrigger, roleTag);
      block.append(mainRow);

      // Clean inline actions: NO 「原始配音」; show 「音色参考」 when reference clip exists + 「详情」
      const actions = document.createElement('div');
      actions.className = 'ed-inline-actions';
      if (hasVoiceRef) {
        const refBtn = document.createElement('button');
        refBtn.type = 'button';
        refBtn.className = 'ed-mini-btn';
        refBtn.textContent = '音色参考';
        refBtn.addEventListener('click', () => openAudioStudio('ref'));
        actions.append(refBtn);
      }

      const detailEl = document.createElement('div');
      detailEl.className = 'ed-voice-detail';
      detailEl.hidden = true;
      detailEl.textContent = desc;

      const detBtn = document.createElement('button');
      detBtn.type = 'button';
      detBtn.className = 'ed-mini-btn';
      detBtn.textContent = '详情';
      detBtn.addEventListener('click', () => {
        detailEl.hidden = !detailEl.hidden;
        detBtn.classList.toggle('is-active', !detailEl.hidden);
      });
      actions.append(detBtn);
      block.append(actions, detailEl);
      secVoices.append(block);
    }
  } else if (audioVoices.length) {
    const list = document.createElement('div');
    list.className = 'ed-list';
    for (const item of audioVoices.slice(0, 6)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ed-row';
      btn.dataset.previewKey = 'audio:asset:' + item.asset.id;
      btn.innerHTML = '<div class="ed-row-left"><span class="ed-row-icon">' + iconSvg('play') + '</span><div class="ed-row-text"><span class="ed-row-name"></span></div></div><span class="ed-row-right">试听</span>';
      btn.querySelector('.ed-row-name').textContent = assetBaseName(item.asset.localPath);
      btn.addEventListener('click', () => {
        enterTempPreview({
          mode: 'audio',
          badge: '配音试听',
          previewKey: 'audio:asset:' + item.asset.id,
          title: item.asset.id,
          subtitle: assetBaseName(item.asset.localPath),
          tracks: [{ key: 'single', label: '配音', asset: item.asset }],
          autoplay: true,
        });
      });
      list.append(btn);
    }
    secVoices.append(list);
  } else {
    const empty = document.createElement('p');
    empty.className = 'ed-summary muted';
    empty.textContent = '当前剧本未声明独立配音轨。';
    secVoices.append(empty);
  }
  panel.append(secVoices);

  // Section 2: 背景音乐
  const postAudioBlocks = splitH3Blocks(directorScript?.chapters?.post ?? '').filter(b => /配音|配乐|音效|bgm/i.test(b.title));
  const postAudioText = postAudioBlocks.map(b => b.body).join('\n');
  const bgmLine = postAudioText.split(/\r?\n/).find(l => /配乐|bgm/i.test(l));
  const bgmName = (/配乐[）)】：:\s]*([^·\n]+)/.exec(stripMdInline(bgmLine || ''))?.[1]?.slice(0, 22)) || '全片背景配乐';
  const bgmAsset = audioMusic[0]?.asset ?? null;

  if (bgmAsset || bgmLine) {
    const secBgm = document.createElement('section');
    secBgm.className = 'ed-section';
    secBgm.innerHTML = '<div class="ed-head"><h3 class="ed-title">背景音乐</h3></div>';
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'ed-row';
    row.dataset.previewKey = 'audio:bgm';
    const durText = formatClock(bgmAsset?.metadata?.duration || timelineModel.totalSec) || '—';
    row.innerHTML = '<div class="ed-row-left"><span class="ed-row-icon">' + iconSvg('music') + '</span><div class="ed-row-text"><span class="ed-row-name"></span><span class="ed-row-sub"></span></div></div><span class="ed-row-right"></span>';
    row.querySelector('.ed-row-name').textContent = bgmName;
    row.querySelector('.ed-row-sub').textContent = bgmAsset ? assetBaseName(bgmAsset.localPath) : '待生成配乐';
    row.querySelector('.ed-row-right').textContent = durText;
    row.addEventListener('click', () => {
      if (!bgmAsset) { notice('背景音乐尚未生成'); return; }
      enterTempPreview({
        mode: 'audio',
        badge: '配乐试听',
        previewKey: 'audio:bgm',
        title: bgmName,
        subtitle: '全片背景音乐 · ' + durText,
        isMusic: true,
        tracks: [{ key: 'single', label: '背景音乐', asset: bgmAsset }],
        autoplay: true,
      });
    });
    secBgm.append(row);
    if (postAudioText) secBgm.append(makeEdFold('配乐编曲与起伏说明', postAudioText));
    panel.append(secBgm);
  }

  // Section 3: 音效 (when SFX assets exist)
  const sfxItems = collectAllProjectAssets().filter(a => classifyAsset(a).type === 'audio' && /sfx|sound|effect|click|beep|whoosh/i.test(a.id + ' ' + a.localPath));
  if (sfxItems.length) {
    const secSfx = document.createElement('section');
    secSfx.className = 'ed-section';
    secSfx.innerHTML = '<div class="ed-head"><h3 class="ed-title">音效</h3></div>';
    const list = document.createElement('div');
    list.className = 'ed-list';
    for (const sfx of sfxItems.slice(0, 8)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ed-row';
      btn.dataset.previewKey = 'audio:sfx:' + sfx.id;
      btn.innerHTML = '<div class="ed-row-left"><span class="ed-row-icon">' + iconSvg('play') + '</span><div class="ed-row-text"><span class="ed-row-name"></span></div></div><span class="ed-row-right"></span>';
      btn.querySelector('.ed-row-name').textContent = assetBaseName(sfx.localPath).replace(/\.[a-z0-9]+$/i, '');
      btn.querySelector('.ed-row-right').textContent = formatClock(sfx.metadata?.duration) || '试听';
      btn.addEventListener('click', () => {
        enterTempPreview({
          mode: 'audio',
          badge: '音效试听',
          previewKey: 'audio:sfx:' + sfx.id,
          title: assetBaseName(sfx.localPath),
          subtitle: '环境与界面音效',
          tracks: [{ key: 'single', label: '音效', asset: sfx }],
          autoplay: true,
        });
      });
      list.append(btn);
    }
    secSfx.append(list);
    panel.append(secSfx);
  }

  doc.replaceChildren(panel);
  syncRightPreviewHighlights();
}

function renderPostTab(doc, decoupled) {
  const panel = document.createElement('div');
  panel.className = 'ed-panel';
  const postBlocks = splitH3Blocks(directorScript?.chapters?.post ?? '');
  const subBlock = postBlocks.find(b => /字幕/.test(b.title));
  const transBlock = postBlocks.find(b => /转场|母版/.test(b.title));
  const subText = stripMdInline(subBlock?.body ?? '');
  const subEnabled = Boolean(subText && !/禁用|关闭|未启用|无/.test(subText.slice(0, 12)));

  // Parse safe-area percentages if declared (default 8% bottom / 6% side)
  const bottomPct = Number(/底边\s*(\d+)%/.exec(subText)?.[1]) || 8;
  const sidePct = Number(/左右[^\d]*(\d+)%/.exec(subText)?.[1]) || 6;

  // Section 1: 字幕
  const secSub = document.createElement('section');
  secSub.className = 'ed-section';
  secSub.innerHTML = '<div class="ed-head"><h3 class="ed-title">字幕</h3><span class="ed-status ' + (subEnabled ? 'is-on' : '') + '">' + (subEnabled ? '已启用' : '未启用') + '</span></div>';

  // Parse actual subtitle style directly from script text (zero hardcoded style tags!)
  const styleField = /样式[：:]\s*([^·\n]+)/.exec(subText)?.[1]?.trim() || '';
  const subSummary = document.createElement('p');
  subSummary.className = 'ed-summary';
  subSummary.textContent = styleField || (subText.replace(/^\s*[-*]\s*/, '').slice(0, 72) || '未配置字幕样式');
  secSub.append(subSummary);

  const subActions = document.createElement('div');
  subActions.className = 'ed-list';

  // Preview subtitle effect on a real spoken segment
  const previewSubBtn = document.createElement('button');
  previewSubBtn.type = 'button';
  previewSubBtn.className = 'ed-row';
  previewSubBtn.dataset.previewKey = 'post:subtitles';
  previewSubBtn.innerHTML = '<div class="ed-row-left"><span class="ed-row-icon">' + iconSvg('play-outline') + '</span><div class="ed-row-text"><span class="ed-row-name">预览字幕效果</span></div></div><span class="ed-row-right">定位片段</span>';
  previewSubBtn.addEventListener('click', () => {
    const spokenSeg = timelineModel.segments.find(seg => {
      const sh = unifiedShots.find(s => s.id === seg.shotId);
      return sh?.dialogue;
    }) || timelineModel.segments[0];
    const startSec = spokenSeg ? Math.max(0.8, spokenSeg.startSec + 0.6) : 1.0;
    const endSec = spokenSeg ? Math.min(timelineModel.totalSec || (startSec + 6), spokenSeg.endSec) : (startSec + 6);
    enterTempPreview({
      mode: 'post_clip',
      badge: '字幕预览',
      previewKey: 'post:subtitles',
      title: '字幕效果预览',
      subtitle: spokenSeg ? (spokenSeg.shotId + ' · ' + formatClock(startSec)) : '有对白片段',
      startSec,
      endSec,
      loop: true,
    });
  });
  subActions.append(previewSubBtn);

  // Toggle safe-area overlay directly on left video stage
  const safeBtn = document.createElement('button');
  safeBtn.type = 'button';
  safeBtn.className = 'ed-row';
  safeBtn.dataset.toggleSafeArea = 'true';
  safeBtn.setAttribute('aria-pressed', String(stageSafeAreaOn));
  safeAreaDefaults.bottom = bottomPct;
  safeAreaDefaults.subBottom = bottomPct;
  safeAreaDefaults.left = sidePct;
  safeAreaDefaults.right = sidePct;
  safeBtn.innerHTML = '<div class="ed-row-left"><span class="ed-row-icon">' + iconSvg('safe-area') + '</span><div class="ed-row-text"><span class="ed-row-name">查看安全区域</span></div></div><span class="ed-row-right">' + formatSafeAreaShort(currentSafeArea()) + '</span>';
  safeBtn.addEventListener('click', () => {
    stageSafeAreaOn = !stageSafeAreaOn;
    updateSafeAreaOverlayUI(bottomPct, sidePct);
  });
  subActions.append(safeBtn);
  secSub.append(subActions);

  if (subBlock?.body) secSub.append(makeEdFold('字幕详细参数', subBlock.body));
  panel.append(secSub);

  // Section 2: 转场
  const transLines = String(transBlock?.body ?? '').split(/\r?\n/).map(l => stripMdInline(l.replace(/^\s*[-*]\s*/, ''))).filter(Boolean);
  const transitions = [];
  for (const line of transLines) {
    const durMatch = /([0-9.]+)\s*s/i.exec(line);
    const durVal = durMatch ? Number(durMatch[1]) : 0.5;
    if (/片头/.test(line)) {
      transitions.push({ key: 'intro', label: '片头淡入', durText: durVal.toFixed(1) + 's', fromEnd: false, span: Math.max(3.0, durVal + 2.5) });
    } else if (/片尾/.test(line)) {
      transitions.push({ key: 'outro', label: '片尾淡出', durText: durVal.toFixed(1) + 's', fromEnd: true, span: Math.max(3.5, durVal + 2.5) });
    } else {
      transitions.push({ key: 'tr_' + transitions.length, label: line.slice(0, 18), durText: durMatch ? (durVal.toFixed(1) + 's') : '预览', fromEnd: false, span: 3.5 });
    }
  }
  if (transitions.length) {
    const secTrans = document.createElement('section');
    secTrans.className = 'ed-section';
    secTrans.innerHTML = '<div class="ed-head"><h3 class="ed-title">转场</h3></div>';
    const list = document.createElement('div');
    list.className = 'ed-list';
    for (const tr of transitions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ed-row';
      btn.dataset.previewKey = 'post:trans:' + tr.key;
      btn.innerHTML = '<div class="ed-row-left"><span class="ed-row-icon">' + iconSvg('play-outline') + '</span><div class="ed-row-text"><span class="ed-row-name"></span></div></div><span class="ed-row-right"></span>';
      btn.querySelector('.ed-row-name').textContent = tr.label;
      btn.querySelector('.ed-row-right').textContent = tr.durText;
      btn.addEventListener('click', () => {
        enterTempPreview({
          mode: 'post_clip',
          badge: tr.label,
          previewKey: 'post:trans:' + tr.key,
          title: tr.label,
          subtitle: tr.durText,
          startSec: 0,
          endSec: tr.fromEnd ? 0 : tr.span,
          fromEnd: tr.fromEnd,
          clipSpan: tr.span,
          loop: true,
        });
      });
      list.append(btn);
    }
    secTrans.append(list);
    panel.append(secTrans);
  }

  // Section 3: 画质增强 (2K 超分 & 帧率插帧 + Split-Screen Compare if assets exist)
  const allAssets = collectAllProjectAssets();
  const upscaledAssets = allAssets.filter(a => String(a.kind ?? '').toLowerCase() === 'upscaled');
  const interpAssets = allAssets.filter(a => String(a.kind ?? '').toLowerCase() === 'interpolated');
  const steps = lastStatus?.stepsSnapshot ?? [];
  const upscaleSteps = steps.filter(s => ['upscale', 'upscale_shot'].includes(s.stage));
  const interpSteps = steps.filter(s => ['interpolate', 'interpolate_master'].includes(s.stage));
  const statusOf = (assets, stList) => {
    if (stList.some(s => s.status === 'in_progress')) return { text: '进行中', on: true };
    if (assets.length) return { text: '已生成 ' + assets.length + ' 项', on: true };
    if (stList.some(s => s.status === 'done')) return { text: '已完成', on: true };
    return { text: '未启用', on: false };
  };
  const upState = statusOf(upscaledAssets, upscaleSteps);
  const inState = statusOf(interpAssets, interpSteps);

  const secEnh = document.createElement('section');
  secEnh.className = 'ed-section';
  secEnh.innerHTML = '<div class="ed-head"><h3 class="ed-title">画质增强</h3></div>';
  const rowU = document.createElement('div');
  rowU.className = 'ed-kv-row';
  rowU.innerHTML = '<span>2K 超分</span><span class="ed-status ' + (upState.on ? 'is-on' : '') + '">' + upState.text + '</span>';
  const rowI = document.createElement('div');
  rowI.className = 'ed-kv-row';
  rowI.innerHTML = '<span>帧率插帧</span><span class="ed-status ' + (inState.on ? 'is-on' : '') + '">' + inState.text + '</span>';
  secEnh.append(rowU, rowI);

  // If before/after comparison pair exists, offer interactive left/right split-screen curtain comparison
  const afterAsset = upscaledAssets[0] || interpAssets[0] || null;
  const beforeAsset = afterAsset
    ? (unifiedShots.find(s => s.asset && afterAsset.id.includes(s.id))?.asset || currentMasterItem?.asset || null)
    : null;
  if (afterAsset && beforeAsset && afterAsset.id !== beforeAsset.id) {
    const cmpBtn = document.createElement('button');
    cmpBtn.type = 'button';
    cmpBtn.className = 'ed-row';
    cmpBtn.dataset.previewKey = 'post:compare';
    cmpBtn.innerHTML = '<div class="ed-row-left"><span class="ed-row-icon">' + iconSvg('compare') + '</span><div class="ed-row-text"><span class="ed-row-name">画质前后滑动对比</span></div></div><span class="ed-row-right">分屏对比</span>';
    cmpBtn.addEventListener('click', () => {
      enterTempPreview({
        mode: 'post_compare',
        badge: '画质对比',
        previewKey: 'post:compare',
        title: '画质增强前后对比',
        beforeAsset,
        afterAsset,
        beforeLabel: '原画',
        afterLabel: upscaledAssets[0] ? '2K 超分' : '插帧后',
      });
    });
    secEnh.append(cmpBtn);
  }

  // Output spec fold
  const meta = currentMasterItem?.asset?.metadata || {};
  const specLines = [
    '- **分辨率**：' + (meta.width && meta.height ? meta.width + '×' + meta.height : '16:9（按生成设置）'),
    '- **全片时长**：' + (formatClock(meta.duration || timelineModel.totalSec) || '—'),
    currentMasterItem?.asset ? '- **成片文件**：`' + assetBaseName(currentMasterItem.asset.localPath) + '`' : '',
  ].filter(Boolean).join('\n');
  secEnh.append(makeEdFold('输出规格', specLines));
  panel.append(secEnh);

  doc.replaceChildren(panel);
  syncRightPreviewHighlights();
}

function renderScriptPanel({ resetScroll = false } = {}) {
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
      scriptChapter = available[0]?.key ?? 'full';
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
    if (resetScroll && $('scriptReaderBox')) $('scriptReaderBox').scrollTop = 0;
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
    reviseBtn.hidden = !!$('viewerStage').querySelector('.transport') && !stageOverrideAsset;
    reviseBtn.dataset.copyPrompt = '帮我修改镜头 ' + shot.id + '（' + shot.title + '）：';
    return;
  }

  // Non-shot chapters (概览 / 视觉 / 音频 / 后期 / 意见): Clean editorial index & preview controls!
  pager.hidden = true;
  const decoupled = buildDecoupledChapters(directorScript.chapters ?? {});
  const readerBox = $('scriptReaderBox');
  const prevScrollTop = readerBox ? readerBox.scrollTop : 0;

  if (scriptChapter === 'summary') {
    renderOverviewTab(doc, decoupled);
  } else if (scriptChapter === 'visual') {
    renderVisualTab(doc, decoupled);
  } else if (scriptChapter === 'audio') {
    renderAudioTab(doc, decoupled);
  } else if (scriptChapter === 'post') {
    renderPostTab(doc, decoupled);
  } else if (scriptChapter === 'storage') {
    renderStorageTab(doc);
  } else {
    const content = scriptChapter === 'notes' ? decoupled.notes : (directorScript.full || '');
    doc.innerHTML = content ? renderMarkdown(content) : '';
  }

  if (readerBox) {
    readerBox.scrollTop = resetScroll ? 0 : prevScrollTop;
  }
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
      if (shot.dialogue) {
        excerpt.innerHTML = iconSvg('mic', 12) + ' <span></span>';
        excerpt.querySelector('span').textContent = shot.dialogue + ' — ' + shot.excerpt;
      } else {
        excerpt.textContent = shot.excerpt;
      }

      const foot = document.createElement('div');
      foot.className = 'cork-foot';
      foot.innerHTML = '<span>' + (statusLabels[shot.status] ?? shot.status) + '</span><span>点此看片精读 →</span>';

      card.append(top, title, excerpt, foot);
      grid.append(card);
    }
  }
  $('corkboardPageInfo').textContent = (corkPage + 1) + ' / ' + totalPages;
  $('corkboardPrev').disabled = corkPage <= 0;
  $('corkboardNext').disabled = corkPage >= totalPages - 1;
}

// ======================== Selection & Navigation Helpers ========================

function selectFilmItem(filmId, options = {}) {
  // The stage renderer disposes its controls only when the media key changes.
  stageOverrideAsset = null;
  savedMasterPlayback = null;
  pendingMasterRestore = null;
  selectedFilmId = filmId;
  chapterPage = 0;
  if (filmId === '__master__') {
    if (!masterActiveShotId && unifiedShots.length) masterActiveShotId = unifiedShots[0].id;
    scriptChapter = directorScript?.chapters?.summary ? 'summary' : (unifiedShots.length ? 'full_script' : 'full');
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
  const [assetsResult, scriptResult, tracksResult] = await Promise.all([
    api('/api/assets').catch(() => null),
    fetch('/api/script', { headers: { [WORKSPACE_HEADER]: workspaceHeader() } })
      .then(async res => ({ ok: res.ok, text: res.ok ? await res.text() : '' }))
      .catch(() => ({ ok: false, text: '' })),
    api('/api/tracks').catch(() => null),
    loadVersions().catch(() => null),
  ]);
  if (epoch !== pageEpoch || projectDir !== dir) return;
  void loadStorageInfo().catch(() => null);

  if (assetsResult) assetsView = organizeAssets(assetsResult.assets ?? [], assetsResult.context || {});
  if (tracksResult?.ok) {
    projectTracks = tracksResult;
    projectTracksSig = JSON.stringify([
      tracksResult.revision ?? '',
      tracksResult.audio?.dialogueAssetId ?? '',
      tracksResult.audio?.bgmAssetId ?? '',
      tracksResult.audio?.mixAssetId ?? '',
      Object.keys(tracksResult.audio?.byShot ?? {}).length,
      tracksResult.hasSubtitles ? Object.keys(tracksResult.subtitlesByShot ?? {}).length : 0,
    ]);
  } else {
    projectTracks = null;
    projectTracksSig = '';
  }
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
  if (chip) {
    chip.hidden = true;
    chip.textContent = '';
    chip.setAttribute('aria-pressed', 'false');
  }
  if (!historyMode && !(typeof revision !== 'undefined' && revision.active) && selectedFilmId === '__master__' && scriptChapter === 'summary' && directorScript) {
    renderScriptPanel();
  }
}
function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(n >= 100 * 1024 ** 2 ? 0 : 1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}
async function loadStorageInfo(force = false) {
  if (!projectDir) return null;
  if (!force && storageInfo && storageProject === projectDir) return storageInfo;
  const dir = projectDir; const epoch = pageEpoch;
  try {
    const body = await api('/api/storage');
    if (epoch !== pageEpoch || projectDir !== dir) return null;
    storageProject = dir;
    storageInfo = body.result ?? null;
    if (!historyMode && !(typeof revision !== 'undefined' && revision.active) && selectedFilmId === '__master__' && scriptChapter === 'storage' && directorScript) {
      renderScriptPanel();
    }
    return storageInfo;
  } catch {
    return null;
  }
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
  if ($('envOverall')) { $('envOverall').textContent = overall; $('envOverall').className = pillClass; }
  if ($('envSummaryPill')) { $('envSummaryPill').textContent = overall; $('envSummaryPill').className = pillClass; }
  if ($('envHeadline')) { $('envHeadline').textContent = ''; $('envHeadline').hidden = true; }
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
    if (epoch === pageEpoch && $('envHeadline')) {
      $('envHeadline').hidden = false;
      $('envHeadline').textContent = '环境检测失败：' + error.message;
    }
  }
}

// ======================== Floating Overlays (环境 / 帮助), Back Stack & Mouse Side-Button ========================

const tabs = [...document.querySelectorAll('[role=tab]')];
let lastBackHandledAt = 0;

function hasSecondaryView() {
  return Boolean(pickerForced || historyMode || revision.active || corkboardOpen || selectedView !== 'overview' || stageOverrideAsset);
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

function closeFloatingPanels() {
  selectedView = 'overview';
  for (const tab of tabs) {
    tab.setAttribute('aria-selected', 'false');
    tab.tabIndex = tab === tabs[0] ? 0 : -1;
    const panel = $(tab.getAttribute('aria-controls'));
    if (panel) panel.hidden = true;
  }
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
  } else if (selectedView !== 'overview') {
    closeFloatingPanels();
  } else if (historyMode) {
    exitHistory();
  } else if (revision.active) {
    revision.close();
  } else if (corkboardOpen) {
    corkboardOpen = false;
    syncOverlayVisibility();
  } else if (stageOverrideAsset) {
    exitTempPreview({ restoreMaster: true });
  }
  if (!fromPopstate) clearSecondaryHistoryFlag();
  return true;
}

async function selectTab(target, { skipPush = false } = {}) {
  const targetView = target.getAttribute('aria-controls');
  // Clicking an already-open floating card (环境 / 帮助) toggles it closed!
  if (selectedView === targetView) {
    closeFloatingPanels();
    clearSecondaryHistoryFlag();
    return;
  }
  selectedView = targetView;
  for (const tab of tabs) {
    const selected = tab === target;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    const panel = $(tab.getAttribute('aria-controls'));
    if (panel) panel.hidden = !selected;
  }
  if (!skipPush) pushSecondaryState('float:' + selectedView);
  requestAnimationFrame(() => refreshLiquidGlass());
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
  tip.hidden = false;
  const inset = tip.offsetWidth / 2;
  tip.style.left = Math.max(inset, Math.min(rect.width - inset, ratio * rect.width)) + 'px';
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
  if (selectedView !== 'overview' || !projectDir || historyMode || revision.active) return;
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
  // Click dimmed backdrop outside floating 环境 / 帮助 card to dismiss immediately
  if (event.target?.dataset?.backdropClose === 'true') {
    closeFloatingPanels();
    clearSecondaryHistoryFlag();
    return;
  }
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
    if (tabs.includes(target)) { await selectTab(target); return; }
    if (target.dataset.openTab) {
      const tab = tabs.find(t => t.getAttribute('aria-controls') === target.dataset.openTab);
      if (tab) await selectTab(tab);
      return;
    }
    if (target.dataset.backToViewer) {
      closeFloatingPanels();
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
    if (target.id === 'switchProject') {
      closeFloatingPanels();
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
      exitTempPreview({ restoreMaster: true });
      return;
    }

    // Preview Dock Asset (Anchor Image / Audio / History Render) in Unified Temporary Preview Mode
    if (target.dataset.previewAssetId) {
      const asset = findAssetById(target.dataset.previewAssetId);
      if (asset) {
        const kind = target.dataset.previewKind || classifyAsset(asset).type;
        const title = target.dataset.previewTitle || asset.id;
        if (kind === 'image') {
          enterTempPreview({
            mode: 'visual',
            badge: '素材预览',
            previewKey: 'dock:' + asset.id,
            asset,
            kind: 'image',
            title,
            subtitle: assetBaseName(asset.localPath),
            items: [{ asset, label: title, kind: 'image' }],
            activeIndex: 0,
          });
        } else if (kind === 'audio') {
          const isMusic = /bgm|music/i.test(asset.id + ' ' + asset.localPath);
          const avatarAsset = isMusic ? null : findAvatarForAudioAsset(asset);
          enterTempPreview({
            mode: 'audio',
            badge: isMusic ? '配乐试听' : '音色试听',
            previewKey: 'dock:' + asset.id,
            asset,
            kind: 'audio',
            title,
            subtitle: assetBaseName(asset.localPath),
            isMusic,
            avatarAsset,
            tracks: [{ key: 'single', label: isMusic ? '配乐' : '配音', asset }],
            autoplay: true,
          });
        } else {
          enterTempPreview({
            mode: kind,
            badge: kind === 'video' ? '历史渲染' : '文件预览',
            previewKey: 'dock:' + asset.id,
            asset,
            kind,
            title,
            meta: assetBaseName(asset.localPath),
          });
        }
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

    // Script Chapters & Pager (Switching right tabs NEVER interrupts left Master playback!)
    if (target.dataset.scriptChapter) {
      scriptChapter = target.dataset.scriptChapter;
      chapterPage = 0;
      renderScriptPanel({ resetScroll: true });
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
    if (target.id === 'versionChip' || target.dataset.openRevision === 'true') {
      if (historyMode) { exitHistory(); clearSecondaryHistoryFlag(); }
      else { pushSecondaryState('revision'); await revision.open(); }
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


// Layout follows the master, never a temporary image or individual shot.
let layoutKey, prefs = {}, measuredMaster = null;
const grid = $('reviewGrid');
function saveLayout() {
  try { localStorage.setItem(layoutKey,JSON.stringify(prefs)); } catch { /* session only */ }
}
function arrangeReview() {
  const key = 'actria.layout.' + projectDir;
  if (key !== layoutKey) {
    $('currentStage').setAttribute('aria-expanded','false');
    layoutKey = key;
    measuredMaster = null;
    try { prefs = JSON.parse(localStorage.getItem(key) || localStorage.getItem('minireel.layout.' + projectDir)) || {}; } catch { prefs = {}; }
    updateSafeAreaOverlayUI();
  }
  const asset = currentMasterItem?.asset;
  const meta = asset?.metadata;
  const match = directorScript?.chapters?.summary?.match(/画幅[^\n]*?(\d+)\s*[:：/]\s*(\d+)/);
  const ratio = (measuredMaster?.id === asset?.id && measuredMaster?.ratio)
    || (meta?.height && meta.width / meta.height) || (match && Number(match[2]) && Number(match[1])/Number(match[2])) || 16/9;
  const visible = !$('viewerMain').hidden;
  const vertical = ratio < 1;
  const columns = visible && vertical && grid.clientWidth >= 875;
  grid.classList.toggle('columns',columns);
  grid.classList.toggle('vertical',vertical);
  const timeline = $('filmTimelineWrap');
  if (timeline && timeline.parentNode !== $('filmstripCard')) $('filmstripCard').prepend(timeline);
  const width = grid.clientWidth;
  if (!width) return;
  const clamp = (n,min,max) => Math.max(min,Math.min(max,n));
  const portraitRatio = ratio < 1 ? ratio : 9/16;
  const idealStage = grid.clientHeight * portraitRatio;
  const stageCol = clamp(prefs.verticalStage ? prefs.verticalStage * width : idealStage, 260, Math.min(width - 440, width * 0.52));
  const naturalWidth = $('viewerStageCard').clientHeight * ratio;
  const defaultReader = clamp(width-12-naturalWidth,320,width*.46);
  const reader = clamp(prefs.horizontal * width || defaultReader,290,width-340);
  grid.style.setProperty('--stage-col',Math.round(stageCol)+'px');
  grid.style.setProperty('--reader',Math.round(reader)+'px');
  grid.style.setProperty('--frame',vertical ? portraitRatio : ratio);
}
const layoutObserver = new ResizeObserver(arrangeReview);
layoutObserver.observe(grid);
layoutObserver.observe($('viewerStageCard'));
for (const grip of [$('leftGrip'), $('rightGrip')]) {
  if (!grip) continue;
  grip.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    grip.setPointerCapture?.(event.pointerId);
    const rect = grid.getBoundingClientRect();
    const isPortraitGrip = grip.id === 'leftGrip';
    const onMove = e => {
      if (!rect.width) return;
      if (isPortraitGrip) {
        prefs.verticalStage = (e.clientX - rect.left) / rect.width;
      } else {
        prefs.horizontal = (rect.right - e.clientX) / rect.width;
      }
      arrangeReview();
    };
    const onUp = () => {
      grip.removeEventListener('pointermove', onMove);
      grip.removeEventListener('pointerup', onUp);
      grip.removeEventListener('pointercancel', onUp);
      saveLayout();
    };
    grip.addEventListener('pointermove', onMove);
    grip.addEventListener('pointerup', onUp);
    grip.addEventListener('pointercancel', onUp);
  });
}
function alignSafeArea() {
  const stage = $('viewerStage');
  const media = stage.querySelector(':scope > video, :scope > img');
  const w = stage.clientWidth, h = stage.clientHeight;
  if (!w || !h) return;
  const mw = media?.videoWidth || media?.naturalWidth || 0;
  const mh = media?.videoHeight || media?.naturalHeight || 0;
  const ratio = mw && mh ? mw / mh : 0;
  const fw = ratio ? Math.min(w, h * ratio) : w;
  const fh = ratio ? Math.min(h, w / ratio) : h;
  const x = ratio ? Math.max(0, (w - fw) / 2) : 0;
  const y = ratio ? Math.max(0, (h - fh) / 2) : 0;
  if (media && ratio) {
    media.style.width = fw + 'px';
    media.style.height = fh + 'px';
  } else if (media) {
    media.style.width = '';
    media.style.height = '';
  }
  $('viewerStageCard').style.setProperty('--stage-x', x + 'px');
  $('viewerStageCard').style.setProperty('--stage-y', y + 'px');
  $('stageSafeAreaOverlay').style.inset = y + 'px ' + x + 'px';
}
new ResizeObserver(alignSafeArea).observe($('viewerStage'));
$('viewerStage').addEventListener('loadedmetadata',alignSafeArea,true);
$('viewerStage').addEventListener('load',alignSafeArea,true);
new MutationObserver(alignSafeArea).observe($('viewerStage'),{childList:true});

// Interactive drag-to-adjust safe area edges, corners, whole box, and subtitle band.
(() => {
  const overlay = $('stageSafeAreaOverlay');
  if (!overlay) return;
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
  const round = n => Math.round(n);

  $('safeAreaCopy')?.addEventListener('click', event => {
    event.stopPropagation();
    const a = currentSafeArea();
    const text = '请按以下安全区调整画面与字幕排版：上边距 ' + a.top + '%、下边距 ' + a.bottom + '%、左边距 ' + a.left + '%、右边距 ' + a.right + '%，字幕安全区位于底边 ' + a.subBottom + '%–' + (a.subBottom + a.subHeight) + '%。';
    void copyPrompt(text);
  });

  $('safeAreaReset')?.addEventListener('click', event => {
    event.stopPropagation();
    delete prefs.safeArea;
    saveLayout();
    updateSafeAreaOverlayUI();
  });

  overlay.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('button')) return;
    const handle = event.target.closest('[data-safe-drag]');
    if (!handle) return;
    const mode = handle.dataset.safeDrag;
    const rect = overlay.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    event.preventDefault();
    event.stopPropagation();
    handle.setPointerCapture?.(event.pointerId);
    overlay.classList.add('is-dragging');

    const startX = event.clientX;
    const startY = event.clientY;
    const start = currentSafeArea();
    const wasDocked = Math.abs(start.subBottom - start.bottom) <= 0.5;
    const MIN_W = 12, MIN_H = 12;

    const onMove = e => {
      const dxPct = ((e.clientX - startX) / rect.width) * 100;
      const dyPct = ((e.clientY - startY) / rect.height) * 100;
      const next = { ...start };
      if (mode === 'move') {
        const boxW = Math.max(MIN_W, 100 - start.left - start.right);
        const boxH = Math.max(MIN_H, 100 - start.top - start.bottom);
        next.left = clamp(round(start.left + dxPct), 0, 100 - boxW);
        next.right = 100 - boxW - next.left;
        next.top = clamp(round(start.top + dyPct), 0, 100 - boxH);
        next.bottom = 100 - boxH - next.top;
        if (wasDocked) next.subBottom = clamp(next.bottom, 0, 100 - next.subHeight);
      } else if (mode === 'sub-move') {
        next.subBottom = clamp(round(start.subBottom - dyPct), 0, 100 - start.subHeight);
      } else if (mode === 'sub-top') {
        next.subHeight = clamp(round(start.subHeight - dyPct), 6, Math.min(40, 100 - start.subBottom));
      } else {
        if (mode.includes('n')) next.top = clamp(round(start.top + dyPct), 0, 100 - start.bottom - MIN_H);
        if (mode.includes('s')) {
          next.bottom = clamp(round(start.bottom - dyPct), 0, 100 - start.top - MIN_H);
          if (wasDocked) next.subBottom = clamp(next.bottom, 0, 100 - next.subHeight);
        }
        if (mode.includes('w')) next.left = clamp(round(start.left + dxPct), 0, 100 - start.right - MIN_W);
        if (mode.includes('e')) next.right = clamp(round(start.right - dxPct), 0, 100 - start.left - MIN_W);
      }
      prefs.safeArea = next;
      updateSafeAreaOverlayUI();
    };

    const onUp = () => {
      overlay.classList.remove('is-dragging');
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      saveLayout();
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  });
})();
function positionBoard() {
  const board = $('productionBoard');
  if (board.hidden) return;
  const anchor = $('currentStage').getBoundingClientRect();
  board.style.left = Math.max(10,Math.min(anchor.left,innerWidth-board.offsetWidth-10))+'px';
  board.style.top = anchor.bottom + 10 + 'px';
  board.style.maxHeight = Math.max(80,innerHeight-anchor.bottom-22)+'px';
}

function updateBoardMetrics() {
  const asset = currentMasterItem?.asset;
  const seconds = (asset && measuredMaster?.id === asset.id && measuredMaster.duration) || asset?.metadata?.duration;
  $('boardDuration').textContent = Number.isFinite(Number(seconds)) && seconds > 0
    ? formatClock(Math.round(seconds)).padStart(5,'0') : '—';
  $('boardShots').textContent = unifiedShots.length || '—';
  const usage = formatUsageDisplay(lastStatus);
  const estLabel = $('boardEstimateLabel');
  if (estLabel) estLabel.textContent = usage.metricLabel;
  $('boardEstimate').textContent = usage.metricValue;
  $('boardEstimate').title = usage.title;
}

function syncProgress() {
  const stage = $('currentStage'), board = $('productionBoard');
  const ready = Boolean(projectDir && settingsCache?.engineReady && lastStatus);
  const released = lastStatus?.stage === 'released' && !lastStatus.blocker;
  const open = ready && stage.getAttribute('aria-expanded') === 'true';
  $('progressRibbon').hidden = !ready || released;
  stage.disabled = !ready;
  stage.title = ready ? '查看制作看板' : '';
  stage.setAttribute('aria-expanded',String(open));
  board.hidden = !open;
  if (!open) {
    board.dataset.stage = '';
    for (const d of board.querySelectorAll('.step-group[open]')) d.open = false;
    return;
  }
  const details = $('boardDetails');
  if (board.dataset.stage !== lastStatus.stage) {
    board.dataset.stage = lastStatus.stage;
    details.open = !released;
    board.scrollTop = 0;
  }
  $('boardTitle').textContent = released ? '制作完成' : (lastStatus.blocker || $('steps').querySelector('li.blocked')) ? '制作待处理' : '制作进度';
  $('boardProgress').hidden = released;
  $('boardPhases').hidden = !released;
  $('boardMetrics').hidden = !released;
  $('boardCost').hidden = released;
  const usage = formatUsageDisplay(lastStatus);
  $('boardCost').textContent = usage.boardLine || $('budget').textContent;
  $('boardCost').title = usage.title;
  $('boardDetailLabel').textContent = details.open ? '收起制作明细' : '查看制作明细';
  updateBoardMetrics();
  positionBoard();
}
$('boardDetails').ontoggle = () => {
  $('boardDetailLabel').textContent = $('boardDetails').open ? '收起制作明细' : '查看制作明细';
};
window.addEventListener('resize',positionBoard);
$('currentStage').onclick = () => {
  $('currentStage').setAttribute('aria-expanded',String($('productionBoard').hidden));
  syncProgress();
};
function dismissProgress() {
  $('currentStage').setAttribute('aria-expanded','false');
  syncProgress();
}
document.addEventListener('pointerdown',e => {
  if (!e.target.closest('#productionBoard,#currentStage') && $('currentStage').getAttribute('aria-expanded') === 'true') {
    $('currentStage').setAttribute('aria-expanded','false');
    syncProgress();
  }
});
document.addEventListener('keydown',e => {
  if (e.key === 'Escape' && $('currentStage').getAttribute('aria-expanded') === 'true') {
    e.stopImmediatePropagation(); e.preventDefault(); dismissProgress(); $('currentStage').focus();
  }
},true);
function copyRevision(video) {
  video.pause();
  const master = selectedFilmId === '__master__';
  const seg = master ? findShotSegmentAt(video.currentTime) : timelineModel.segments.find(s=>s.shotId === selectedFilmId);
  const shot = unifiedShots.find(s=>s.id === seg?.shotId);
  const local = master && seg ? video.currentTime - seg.startSec : video.currentTime;
  const absolute = master ? video.currentTime : (seg?.startSec || 0) + local;
  const name = shot ? '镜头 '+shot.id+'（'+shot.title+'）' : '当前画面';
  return copyPrompt('帮我修改'+name+'，全片时间 '+formatClock(absolute)+(seg ? '，镜头内 '+formatClock(local) : '')+'。修改要求：');
}

// Read-only inspector revision comparison. No media selection or playback is changed on entry.
const revision = (() => {
  const pane = $('revisionPane'), body = $('revBody'), from = $('revFrom'), to = $('revTo');
  let generation = 0, result = null, entries = [], cursor = null;
  const changed = f => f.change !== 'unchanged';
  const node = (tag,cls='',text='') => {
    const el = document.createElement(tag);
    el.className = cls;
    el.textContent = text;
    return el;
  };
  const say = text => {
    $('revNotice').textContent = text;
    $('revNotice').hidden = !text;
  };
  // Equal spans in the two server token streams can have different boundaries.
  // Consume deleted and inserted runs before the next common text.
  function write(parent,field) {
    const a = String(field.before ?? ''), b = String(field.after ?? '');
    if (a === b) {
      parent.append(b);
      return;
    }
    const old = text => { if (text) parent.append(node('del','',text)); };
    const add = text => { if (text) parent.append(node('ins','',text)); };
    if (field.inline) {
      const left = field.inline.before, right = field.inline.after;
      let i=0, j=0, x=0, y=0;
      while (i<left.length || j<right.length) {
        while (left[i]?.changed) old(left[i++].text);
        while (right[j]?.changed) add(right[j++].text);
        if (!left[i] || !right[j]) break;
        const n = Math.min(left[i].text.length-x,right[j].text.length-y);
        parent.append(left[i].text.slice(x,x+n));
        x+=n; y+=n;
        if (x===left[i].text.length) { i++; x=0; }
        if (y===right[j].text.length) { j++; y=0; }
      }
      return;
    }
    // Bound work on long or multiline text without inline tokens.
    const l=Array.from(a), r=Array.from(b);
    let start=0,end=0;
    while (start<l.length && l[start]===r[start]) start++;
    while (end<Math.min(l.length,r.length)-start && l[l.length-end-1]===r[r.length-end-1]) end++;
    parent.append(l.slice(0,start).join(''));
    old(l.slice(start,l.length-end).join(''));
    add(r.slice(start,r.length-end).join(''));
    parent.append(l.slice(l.length-end).join(''));
  }

  function readableFields(f) {
    if (!f.key.endsWith('data_payload')) return [f];
    try {
      const a=JSON.parse(f.before || '{}'), b=JSON.parse(f.after || '{}');
      const labels={title:'画面标题',note:'画面备注',visual_note:'画面说明',subtitle:'画面副标题'};
      const format = v => typeof v==='string' ? v : JSON.stringify(v) ?? '';
      const parts = [...new Set([...Object.keys(a),...Object.keys(b)])]
        .filter(k=>format(a[k])!==format(b[k]))
        .map(k=>({label:Object.hasOwn(labels,k) ? labels[k] : '画面参数 · '+k,before:format(a[k]),after:format(b[k])}));
      return parts.length ? parts : [f];
    } catch { return [f]; }
  }

  function extra(parent,title,fields,open=false) {
    const rows=fields.filter(changed).flatMap(readableFields);
    if (!rows.length) return false;
    const detail=node('details','rev-extra');
    detail.open=open;
    detail.append(node('summary','',title+' · '+rows.length+' 项'));
    for (const f of rows) {
      const row=node('p');
      row.append(node('small','',f.label || f.key));
      write(row,f);
      detail.append(row);
    }
    parent.append(detail);
    return true;
  }

  function syncActive(shotId) {
    if (pane.hidden) return;
    for (const el of body.querySelectorAll('.rev-shot[data-shot-id]')) {
      el.classList.toggle('is-active', Boolean(shotId && el.dataset.shotId === shotId));
    }
  }

  function render() {
    if (!result) return;
    body.replaceChildren(); body.scrollTop=0;
    const notes=[];
    if (versionsData?.current?.dirty) notes.push('工作稿有未同步修改，此处只比较 Git 已提交版本。');
    const shots=(result.shots?.items || []).slice();
    if (!result.comparable || !shots.length) {
      say('无法按镜头对齐，已切换为原文。');
      body.append(renderDiffLines(result.textDiff));
      return;
    }
    // Place deleted shots next to surviving neighbours, not at the end of the book.
    const sorted=shots.filter(s=>s.indexAfter!=null).sort((a,b)=>a.indexAfter-b.indexAfter);
    const removed=shots.filter(s=>s.indexAfter==null).sort((a,b)=>a.indexBefore-b.indexBefore);
    for (const s of removed) {
      const next=sorted.findIndex(n=>n.indexBefore!=null && n.indexBefore>s.indexBefore);
      sorted.splice(next<0?sorted.length:next,0,s);
    }
    const activeShot=selectedFilmId && selectedFilmId!=='__master__' ? selectedFilmId : masterActiveShotId;
    let scene=null, count=0, voices=0, groupsChanged=0;
    for (const s of sorted) {
      const fields=s.fields || [], dirty=s.change!=='unchanged';
      if (!dirty) continue;
      const byKey=new Map(fields.map(f=>[f.key,f]));
      const sceneField=byKey.get('scene_group');
      const name=sceneField?.after || sceneField?.before || '';
      if (scene!==name && name) body.append(node('h4','screenplay-scene-title',name));
      scene=name;
      const block=node('section','rev-shot');
      block.dataset.key=s.shotId;
      const seekable=timelineModel.segments.some(t=>t.shotId===s.shotId);
      if (seekable) {
        block.classList.add('rev-seekable');
        block.dataset.shotId=s.shotId;
        block.title='点击跳转到该镜头';
        if (activeShot===s.shotId) block.classList.add('is-active');
      }
      const tag=node('div','rev-caption');
      const label={added:'新增镜头',removed:'删除镜头',modified:'修改','moved-modified':'移动并修改',moved:'移动'};
      const movement=s.moved?' · 第 '+(s.indexBefore+1)+' → '+(s.indexAfter+1)+' 镜':'';
      tag.append(node('span','',s.shotId+(dirty?' · '+(label[s.change] || '修改')+movement:'')));
      block.append(tag);
      const lines=fields.filter(f=>/^beats\.\d+\.dialogue\.\d+\.text$/.test(f.key));
      const spoken=lines.some(f=>changed(f) || changedSpeaker(f));
      function changedSpeaker(f) {
        const speaker=byKey.get(f.key.replace(/text$/,'speaker'));
        return speaker && changed(speaker);
      }
      if (spoken) voices++;
      let visible=0;
      for (const f of lines) {
        const speaker=byKey.get(f.key.replace(/text$/,'speaker'));
        if (speaker) {
          const b=node('b');
          write(b,speaker); block.append(b);
        }
        const p=node('p'); write(p,f); block.append(p); visible++;
      }
      const title=s.titleAfter || s.titleBefore;
      if (!visible) block.append(node('p','',title || '无台词'));
      const others=fields.filter(f=>changed(f) && !/^beats\.\d+\.dialogue\.\d+\.(text|speaker)$/.test(f.key));
      const visual=others.some(f=>f.key.includes('data_payload') || f.key.endsWith('.action'));
      extra(block,visual?'画面与镜头变更':'镜头变更',others,!spoken && others.length<=3);
      if (dirty) count++;
      body.append(block);
    }
    const groups=[['项目概览',result.overview?.fields],
      ...(result.anchors?.items || []).map(a=>['设定 · '+(a.name || a.id),a.fields]),
      ...(result.anchors?.exclusions || []).map(a=>['约束 · '+a.id,a.fields]),
      ...(result.post || []).map(a=>['后期 · '+a.label,a.fields]),
      ['制作记录',result.metadata?.fields?.filter(f=>f.key!=='revision')]];
    for (const [title,fields] of groups) {
      const section=node('section','rev-shot');
      section.dataset.key='global-'+title;
      if (extra(section,title,fields || [])) {body.append(section);groupsChanged++;}
    }
    if (count && !voices) notes.push('台词未变，请查看镜头标记。');
    if (!count && !groupsChanged) notes.push('未发现可显示的改动。');
    say(notes.join(' '));
  }

  function clear(text) {
    body.replaceChildren(); result=null;
    say(text);
  }
  async function compare() {
    const ticket=++generation;
    clear('正在读取 Git 版本…');
    if (!from.value || !to.value || from.value===to.value) {
      say(entries.length<2?'只有一个已提交版本，暂无可对比的旧稿。':'请选择两个不同版本。');
      return;
    }
    try {
      const pair=new URLSearchParams({from:from.value,to:to.value});
      const response=await api('/api/script/diff?'+pair);
      if (ticket!==generation) return;
      result=response.result;
      render();
    } catch (error) {
      if (ticket===generation) clear('版本读取失败：'+error.message);
    }
  }
  function options() {
    for (const select of [from,to]) {
      const value=select.value;
      select.replaceChildren(...entries.map(e=>{
        const name=e.revision==null?e.shortCommit:'V'+e.revision;
        const option=new Option(name+(e.commit===currentVersionCommit()?' · 当前':'')+
          (entries.some(other=>other!==e && other.revision===e.revision)?' · '+e.shortCommit:''),e.commit);
        option.title=e.changeSummary || e.summary || e.shortCommit;
        return option;
      }));
      if (value) select.value=value;
    }
    $('revMore').hidden=!cursor;
  }
  async function open() {
    pane.hidden=false;
    $('versionChip').setAttribute('aria-pressed','true');
    $('inspectorCard').classList.add('revising');
    $('revClose').focus();
    from.replaceChildren(); to.replaceChildren();
    $('revMore').hidden=true;
    clear('正在读取版本…');
    const ticket=++generation;
    const versions=await loadVersions(true);
    if (ticket!==generation) return;
    if (!versions?.available) {say(versions?.message || '暂时无法读取 Git 历史。');return;}
    entries=versions.entries || [];
    cursor=versions.nextCursor;
    options();
    const now=currentVersionCommit();
    to.value=entries.find(e=>e.commit===now)?.commit || entries[0]?.commit || '';
    from.value=entries.find(e=>e.commit!==to.value)?.commit || to.value;
    await compare();
  }
  function close() {
    generation++;
    pane.hidden=true;
    $('versionChip').setAttribute('aria-pressed','false');
    $('inspectorCard').classList.remove('revising');
    entries=[]; cursor=null;
    clear('');
    (document.querySelector('[data-open-revision="true"]') || $('scriptChapterBar')?.querySelector('button[aria-pressed="true"]'))?.focus({preventScroll:true});
  }
  from.onchange=to.onchange=compare;
  $('revClose').onclick=()=>{close();clearSecondaryHistoryFlag();};
  body.addEventListener('click',event=>{
    if (event.target.closest('details,button,a')) return;
    if (window.getSelection?.().toString()) return;
    const block=event.target.closest('.rev-shot.rev-seekable');
    if (!block) return;
    const shotId=block.dataset.shotId;
    const seg=timelineModel.segments.find(t=>t.shotId===shotId);
    if (!seg) return;
    masterActiveShotId=shotId;
    syncActive(shotId);
    if (currentMasterItem?.asset) {
      if (selectedFilmId!=='__master__' || stageOverrideAsset) selectFilmItem('__master__');
      scrubTimelineTo(seg.startSec,{commit:true});
    } else {
      selectFilmItem(shotId,{scrollIntoView:true});
    }
  });
  $('revMore').onclick=async()=>{
    const ticket=generation;
    $('revMore').disabled=true;
    try {
      const response=await api('/api/script/versions?limit=30&cursor='+encodeURIComponent(cursor));
      if (ticket!==generation) return;
      entries.push(...response.result.entries);
      cursor=response.result.nextCursor;
      options();
    } catch(error) { if(ticket===generation) say(error.message); }
    finally { $('revMore').disabled=false; }
  };
  $('revAdvanced').onclick=async()=>{
    const selected=from.value || to.value;
    await enterHistory(selected || undefined);
    if (historyMode) $('historyExit').focus({preventScroll:true});
  };
  pane.addEventListener('keydown',e=>{
    if (!e.altKey && ['ArrowRight','ArrowLeft'].includes(e.key)) e.stopPropagation();
    if (e.key==='Escape' && !historyMode && selectedView==='overview') {
      e.stopPropagation(); $('revClose').click();
    }
  });
  return {open,close,syncActive,get active(){return !pane.hidden;}};
})();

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

// ======================== Pinned Filmstrip Scroll State ========================

const filmstripEl = $('filmstrip');
if (filmstripEl) {
  filmstripEl.addEventListener('scroll', () => {
    $('filmstripDock')?.classList.toggle('is-scrolled', filmstripEl.scrollLeft > 4);
  }, { passive: true });
}

function getShotTrackPrefs() {
  const saved = (typeof prefs !== 'undefined' && prefs?.shotTracks) ? prefs.shotTracks : {};
  return {
    dialogue: saved.dialogue !== false,
    bgm: saved.bgm !== false,
    subtitles: saved.subtitles !== false,
    nativeAudio: saved.nativeAudio !== false,
  };
}

// Keep the same video node for timeline sync, seeking and fullscreen.
function mountTransport(video, opts = {}) {
  const stage = video.parentElement;
  if (!stage || !window.ResizeObserver) return;
  const isShotMode = opts.mode === 'shot' && Boolean(opts.shotId);
  const shotId = isShotMode ? opts.shotId : null;

  const bar = document.createElement('div');
  bar.className = 'transport glass-pill';
  bar.setAttribute('role','group');
  bar.setAttribute('aria-label','播放控制');
  Object.assign(bar.dataset, {refract:'1.35',refractBezel:'11',refractBlur:'1.6'});
  bar.innerHTML = `
    <button type="button" class="play"></button>
    <span class="clock"></span>
    <input class="seek" type="range" aria-label="播放进度" min="0" step="0.1" value="0">
    <span class="total"></span>
    <button type="button" class="sound"></button>
    <input class="volume" type="range" aria-label="音量" min="0" max="1" step="0.01">
    <select aria-label="播放速度" title="播放速度">
      <option value=".5">0.5×</option><option value=".75">0.75×</option>
      <option value="1" selected>1×</option><option value="1.25">1.25×</option>
      <option value="1.5">1.5×</option><option value="2">2×</option>
    </select>
    <button type="button" class="tracks-btn" aria-expanded="false" title="单镜多轨叠加（配音 / 配乐 / 字幕）" hidden><span class="tracks-dot" aria-hidden="true"></span><span>轨道</span></button>
    <button type="button" class="revise" title="暂停并复制当前镜头修改话术" aria-label="改这镜">✎<span>改这镜</span></button>
    <button type="button" class="full"></button>
    <button type="button" class="more" aria-expanded="false"></button>
    <div class="tracks-popover" role="group" aria-label="单镜轨道开关"></div>
    <div class="more-tools"><button type="button" class="native">原生控件</button></div>`;
  const find = s => bar.querySelector(s);
  const seek = find('.seek'), volume = find('.volume');
  const tracksBtn = find('.tracks-btn'), tracksPop = find('.tracks-popover');
  const icon = (selector,label,path) => {
    const btn = find(selector);
    btn.title = label;
    btn.setAttribute('aria-label',label);
    btn.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"><path d="'+path+'"/></svg>';
  };

  // Unified volume/mute state so disabling native video audio never mutes synced voiceover/BGM.
  let uiMuted = Boolean(video.muted);
  let uiVolume = Number.isFinite(video.volume) ? video.volume : 1;
  let trackPrefs = getShotTrackPrefs();
  let auxAudios = []; // { el: HTMLAudioElement, offsetSec: number, gain: number }
  let subOverlay = null;
  let subPill = null;
  let subCues = [];
  let lastSubText = '';
  let syncRaf = 0;

  const seg = shotId
    ? ((projectTracks?.timeline ?? []).find(s => s.shotId === shotId) ?? timelineModel.segments.find(s => s.shotId === shotId) ?? null)
    : null;
  const shotDialogueId = shotId ? (projectTracks?.audio?.byShot?.[shotId]?.dialogueAssetId ?? null) : null;
  const fullDialogueId = projectTracks?.audio?.dialogueAssetId ?? null;
  const bgmId = projectTracks?.audio?.bgmAssetId ?? null;
  const mixId = projectTracks?.audio?.mixAssetId ?? null;
  const hasDialogueTrack = Boolean(shotId && (shotDialogueId || (fullDialogueId && seg)));
  const hasBgmTrack = Boolean(shotId && bgmId && seg);
  const shotCues = shotId ? (projectTracks?.subtitlesByShot?.[shotId] ?? []) : [];
  const hasSubTrack = Boolean(shotId && shotCues.length);
  const hasAnyAuxTrack = hasDialogueTrack || hasBgmTrack || hasSubTrack;

  function applyAudioGains() {
    const muteNative = isShotMode && hasAnyAuxTrack && !trackPrefs.nativeAudio;
    video.muted = uiMuted || muteNative;
    video.volume = uiVolume;
    for (const item of auxAudios) {
      item.el.muted = uiMuted;
      item.el.volume = Math.max(0, Math.min(1, uiVolume * item.gain));
    }
  }

  function clearAuxAudios() {
    for (const item of auxAudios) {
      try { item.el.pause(); item.el.removeAttribute('src'); item.el.load(); } catch { /* ignore */ }
    }
    auxAudios = [];
  }

  function syncAuxPositions({ force = false, play = false } = {}) {
    const t = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    for (const item of auxAudios) {
      const target = Math.max(0, item.offsetSec + t);
      const dur = Number.isFinite(item.el.duration) && item.el.duration > 0 ? item.el.duration : null;
      const clamped = dur !== null ? Math.min(dur, target) : target;
      item.el.playbackRate = video.playbackRate || 1;
      if (force || Math.abs((item.el.currentTime || 0) - clamped) > 0.14) {
        try {
          if (item.el.readyState >= 1) item.el.currentTime = clamped;
        } catch { /* ignore */ }
      }
      if (play && !video.paused && !video.ended && (dur === null || clamped < dur - 0.05)) {
        if (item.el.paused) item.el.play().catch(() => {});
      }
    }
  }

  function updateSubtitleAt(timeSec) {
    if (!subOverlay || !subPill) return;
    if (!trackPrefs.subtitles || !subCues.length) {
      if (!subOverlay.hidden) subOverlay.hidden = true;
      lastSubText = '';
      return;
    }
    const t = Number.isFinite(timeSec) ? timeSec : 0;
    let active = '';
    for (let i = 0; i < subCues.length; i++) {
      const cue = subCues[i];
      if (t >= cue.startSec - 0.04 && t <= cue.endSec + 0.08) {
        active = cue.text;
        break;
      }
    }
    if (active !== lastSubText) {
      lastSubText = active;
      subPill.textContent = active;
    }
    subOverlay.hidden = !active;
  }

  function rebuildShotTracks() {
    clearAuxAudios();
    if (!isShotMode || !hasAnyAuxTrack) {
      if (subOverlay) subOverlay.hidden = true;
      return;
    }
    subCues = shotCues;
    if (hasSubTrack && !subOverlay) {
      subOverlay = document.createElement('div');
      subOverlay.className = 'stage-subtitle-overlay';
      subOverlay.id = 'stageSubtitleOverlay';
      subOverlay.setAttribute('aria-live', 'off');
      subOverlay.hidden = true;
      subPill = document.createElement('span');
      subPill.className = 'stage-subtitle-pill';
      subOverlay.append(subPill);
      stage.append(subOverlay);
    }

    const wantDialogue = hasDialogueTrack && trackPrefs.dialogue;
    const wantBgm = hasBgmTrack && trackPrefs.bgm;
    const attachAudio = (assetId, offsetSec, gain) => {
      const el = document.createElement('audio');
      el.preload = 'auto';
      el.src = assetMediaSrc({ id: assetId });
      el.playbackRate = video.playbackRate || 1;
      const item = { el, offsetSec, gain };
      el.addEventListener('loadedmetadata', () => {
        const target = Math.max(0, item.offsetSec + (video.currentTime || 0));
        const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null;
        const clamped = dur !== null ? Math.min(dur, target) : target;
        try { el.currentTime = clamped; } catch { /* ignore */ }
        if (!video.paused && !video.ended && (dur === null || clamped < dur - 0.05)) {
          el.play().catch(() => {});
        }
      }, { once: true });
      auxAudios.push(item);
    };

    if (wantDialogue && wantBgm && mixId && seg) {
      // Exact studio-ducked mix slice for this shot's timeline segment
      attachAudio(mixId, seg.startSec, 1);
    } else {
      if (wantDialogue) {
        if (shotDialogueId) attachAudio(shotDialogueId, 0, 1);
        else if (fullDialogueId && seg) attachAudio(fullDialogueId, seg.startSec, 1);
      }
      if (wantBgm && bgmId && seg) {
        attachAudio(bgmId, seg.startSec, wantDialogue ? 0.28 : 0.85);
      }
    }

    applyAudioGains();
    syncAuxPositions({ force: true, play: !video.paused && !video.ended });
    updateSubtitleAt(video.currentTime);
    renderTracksPopover();
  }

  function renderTracksPopover() {
    if (!tracksBtn || !tracksPop) return;
    if (!isShotMode || !hasAnyAuxTrack) {
      tracksBtn.hidden = true;
      return;
    }
    tracksBtn.hidden = false;
    const activeCount = (hasDialogueTrack && trackPrefs.dialogue ? 1 : 0) +
      (hasBgmTrack && trackPrefs.bgm ? 1 : 0) +
      (hasSubTrack && trackPrefs.subtitles ? 1 : 0);
    const dot = tracksBtn.querySelector('.tracks-dot');
    if (dot) dot.hidden = activeCount === 0;
    tracksPop.replaceChildren();
    const title = document.createElement('div');
    title.className = 'tracks-pop-title';
    title.textContent = '单镜多轨叠加（不改原片）';
    tracksPop.append(title);

    const rows = [
      { key: 'dialogue', label: '配音轨', available: hasDialogueTrack },
      { key: 'bgm', label: '配乐轨', available: hasBgmTrack },
      { key: 'subtitles', label: '字幕轨', available: hasSubTrack },
      { key: 'nativeAudio', label: '视频原声', available: true },
    ];
    for (const row of rows) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tracks-pop-item';
      btn.dataset.shotTrackToggle = row.key;
      btn.disabled = !row.available;
      const on = row.available && Boolean(trackPrefs[row.key]);
      btn.setAttribute('aria-pressed', String(on));
      const left = document.createElement('span');
      left.textContent = row.label;
      const pill = document.createElement('span');
      pill.className = 'tracks-pop-pill';
      pill.textContent = !row.available ? '暂无' : (on ? '开启' : '关闭');
      btn.append(left, pill);
      btn.onclick = () => {
        if (!row.available) return;
        trackPrefs[row.key] = !trackPrefs[row.key];
        prefs.shotTracks = { ...trackPrefs };
        saveLayout();
        rebuildShotTracks();
      };
      tracksPop.append(btn);
    }
  }

  function startSyncLoop() {
    if (syncRaf || !isShotMode || !hasAnyAuxTrack) return;
    const tick = () => {
      syncRaf = 0;
      if (video.paused || video.ended) return;
      updateSubtitleAt(video.currentTime);
      syncAuxPositions({ force: false, play: false });
      syncRaf = requestAnimationFrame(tick);
    };
    syncRaf = requestAnimationFrame(tick);
  }
  function stopSyncLoop() {
    if (syncRaf) { cancelAnimationFrame(syncRaf); syncRaf = 0; }
  }

  let timer;
  function wake() {
    clearTimeout(timer);
    bar.classList.remove('idle');
    if (!video.paused) timer = setTimeout(() => bar.classList.add('idle'),2400);
  }
  function playback() {
    if (video.paused) icon('.play','播放','M6 4L20 12L6 20Z');
    else icon('.play','暂停','M8 5V19M16 5V19');
    wake();
  }
  function audio() {
    const muted = uiMuted || !uiVolume;
    icon('.sound',muted?'取消静音':'静音','M3 9H7L12 5V19L7 15H3Z '+(muted?'M16 9L22 15M16 15L22 9':'M16 9Q19 12 16 15M19 5Q26 12 19 19'));
    volume.value = muted ? 0 : uiVolume;
    volume.style.setProperty('--fill',volume.value * 100 + '%');
  }
  function progress() {
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    seek.disabled = !duration;
    seek.max = duration;
    seek.value = video.currentTime;
    seek.style.setProperty('--fill',(duration ? video.currentTime / duration * 100 : 0) + '%');
    seek.setAttribute('aria-valuetext',formatClock(video.currentTime));
    find('.clock').textContent = formatClock(video.currentTime);
    find('.total').textContent = duration ? formatClock(duration) : '–:––';
    if (isShotMode && hasAnyAuxTrack) updateSubtitleAt(video.currentTime);
  }
  const toggle = () => {
    if (!video.paused) video.pause();
    else video.play().catch(() => notice('无法播放，请检查媒体文件'));
  };
  function fullscreen() {
    if (document.fullscreenElement === stage) icon('.full','退出全屏','M3 8H8V3M16 3V8H21M21 16H16V21M8 21V16H3');
    else icon('.full','全屏','M3 8V3H8M16 3H21V8M21 16V21H16M8 21H3V16');
  }
  const events = new AbortController();
  const on = (node,name,fn) => node.addEventListener(name,fn,{signal:events.signal});
  on(stage,'fullscreenchange',fullscreen);
  on(stage,'pointermove',wake);
  on(stage,'pointerdown',wake);
  on(video,'click',toggle);
  on(video,'play', () => {
    playback();
    if (isShotMode && hasAnyAuxTrack) {
      syncAuxPositions({ force: true, play: true });
      startSyncLoop();
    }
  });
  on(video,'pause', () => {
    playback();
    stopSyncLoop();
    for (const item of auxAudios) { try { item.el.pause(); } catch { /* ignore */ } }
  });
  on(video,'ended', () => {
    playback();
    stopSyncLoop();
    for (const item of auxAudios) { try { item.el.pause(); } catch { /* ignore */ } }
  });
  on(video,'seeking', () => {
    if (isShotMode && hasAnyAuxTrack) {
      syncAuxPositions({ force: true, play: false });
      updateSubtitleAt(video.currentTime);
    }
  });
  on(video,'seeked', () => {
    if (isShotMode && hasAnyAuxTrack) {
      syncAuxPositions({ force: true, play: !video.paused && !video.ended });
      updateSubtitleAt(video.currentTime);
    }
  });
  on(video,'ratechange', () => {
    for (const item of auxAudios) item.el.playbackRate = video.playbackRate || 1;
  });
  for (const event of ['timeupdate','durationchange','loadedmetadata']) on(video,event,progress);
  find('.play').onclick = toggle;
  find('.sound').onclick = () => {
    if (!uiVolume) { uiVolume = 0.5; uiMuted = false; }
    else uiMuted = !uiMuted;
    applyAudioGains();
    audio();
  };
  volume.oninput = () => {
    uiVolume = Number(volume.value);
    uiMuted = !uiVolume;
    applyAudioGains();
    audio();
  };
  seek.oninput = () => { video.currentTime = Number(seek.value); };
  find('select').onchange = e => { video.playbackRate = Number(e.target.value); };
  find('.full').onclick = async () => {
    try {
      if (document.fullscreenElement === stage) await document.exitFullscreen();
      else await stage.requestFullscreen();
    } catch { notice('当前窗口不支持全屏'); }
  };
  icon('.more','更多播放选项','M5 12h.1M12 12h.1M19 12h.1');
  const more = find('.more'), tools = find('.more-tools'), speed = find('select');
  function expand(open) {
    bar.classList.toggle('expanded',open);
    more.setAttribute('aria-expanded',String(open));
    if (open) expandTracks(false);
    wake();
  }
  function expandTracks(open) {
    bar.classList.toggle('tracks-open', open);
    tracksBtn.setAttribute('aria-expanded', String(open));
    if (open) expand(false);
    wake();
  }
  more.onclick = () => expand(!bar.classList.contains('expanded'));
  tracksBtn.onclick = () => expandTracks(!bar.classList.contains('tracks-open'));
  find('.revise').onclick = () => copyRevision(video);
  on(document,'pointerdown',e=>{
    if (!bar.contains(e.target) && bar.classList.contains('expanded')) expand(false);
    if (!bar.contains(e.target) && bar.classList.contains('tracks-open')) expandTracks(false);
  });
  const compact = new ResizeObserver(([entry])=>{
    const narrow = entry.contentRect.width <= 490;
    if (narrow && speed.parentNode !== tools) tools.prepend(volume,speed);
    if (!narrow && speed.parentNode === tools) tracksBtn.before(volume,speed);
  });
  compact.observe(bar);
  function dispose() {
    stopSyncLoop();
    clearAuxAudios();
    subOverlay?.remove();
    subOverlay = null;
    subPill = null;
    compact.disconnect();
    clearTimeout(timer);
    events.abort();
    bar.remove();
    requestAnimationFrame(refreshLiquidGlass);
  }
  find('.native').onclick = () => {
    dispose();
    video.muted = uiMuted;
    video.volume = uiVolume;
    video.controls = true;
    if (selectedFilmId !== '__master__') $('copyReviseShot').hidden = false;
    video.focus();
  };
  on(video,'error',find('.native').onclick);
  bar.onkeydown = e => { if (e.key === 'Escape') { expand(false); expandTracks(false); } e.stopPropagation(); };
  playback(); audio(); progress(); fullscreen();
  stage.append(bar);
  video.controls = false;
  rebuildShotTracks();
  requestAnimationFrame(refreshLiquidGlass);
  activeStageCleanup = dispose;
}

// Track the active tab across rebuilds, font changes and count updates.
function watchSegmentLens(group) {
  if (!group || !window.ResizeObserver) return;
  let previous, motion, shimmer;
  const overlay = document.createElement('span');
  overlay.className = 'lens-transit';
  overlay.setAttribute('aria-hidden','true');
  const position = () => {
    const active = group.querySelector('button[aria-pressed="true"]');
    if (!active || !active.offsetWidth) { previous = null; return; }
    const x = active.offsetLeft, w = active.offsetWidth;
    const key = active.dataset.scriptChapter || active.dataset.dockTab || active.dataset.filmFilter;
    if (previous && previous.key !== key && group.animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      motion?.cancel();
      const delta = previous.x + previous.w / 2 - x - w / 2;
      const frame = (offset, dx, sx, sy) => ({
        offset, transform:'translateX('+(x + dx)+'px) scale('+sx+','+sy+')'
      });
      // Transform a single lens; changing button widths never reflows the row mid-flight.
      const frames = [
        frame(0, delta, previous.w / w, 1),
        frame(.4, delta * .4, 1.15, .94),
        frame(.76, -Math.sign(delta) * 1.5, .98, 1.035),
        frame(1, 0, 1, 1)
      ];
      const timing = {duration:320,easing:'ease-out'};
      motion = group.animate(frames, {...timing,pseudoElement:'::after'});
      // Only refract foreground glyphs during travel. One reusable filter per row.
      shimmer?.cancel();
      overlay.remove();
      if (isLiquidGlassRefractionSupported()) {
        const id = 'transit-' + group.id;
        const height = group.clientHeight - 6;
        if (height > 0 && installLensFilter(id,w,height,height / 2,6,5)) {
          overlay.style.backdropFilter = 'url(#' + id + ')';
          group.append(overlay);
          shimmer = overlay.animate(frames.map((f,i) => ({...f,opacity:[0,.85,.45,0][i]})),timing);
          shimmer.onfinish = () => overlay.remove();
        }
      }
    }
    previous = {key,x,w};
    group.style.setProperty('--lens-x',active.offsetLeft+'px');
    group.style.setProperty('--lens-w',active.offsetWidth+'px');
    if (active.offsetLeft < group.scrollLeft) group.scrollLeft = active.offsetLeft;
    else if (active.offsetLeft + active.offsetWidth > group.scrollLeft + group.clientWidth)
      group.scrollLeft = active.offsetLeft + active.offsetWidth - group.clientWidth;
  };
  new ResizeObserver(position).observe(group);
  new MutationObserver(position).observe(group,{
    childList:true,subtree:true,attributes:true,attributeFilter:['aria-pressed','hidden']
  });
  position();
}
watchSegmentLens($('scriptChapterBar'));
watchSegmentLens($('dockTabs'));
watchSegmentLens($('filmFilterTabs'));

// ======================== Route A: Apple Optical Liquid Glass Refraction Engine ========================
// Uses Chromium/Electron native `backdrop-filter: url(#svg-filter)` with per-element 2D SDF
// rounded-rectangle displacement maps + pointer specular glint.
// Automatically skipped on non-Chromium browsers or when `prefers-reduced-transparency: reduce` is on.

const LG_SVG_NS = 'http://www.w3.org/2000/svg';
let lgFilterCount = 0;
let lgDefsEl = null;
const lgObserved = new WeakMap();
const lgTrackedEls = new Set();

function isLiquidGlassRefractionSupported() {
  try {
    const brands = navigator.userAgentData?.brands;
    const chromium = brands
      ? brands.some(b => /Chromium|Chrome|Edge|Electron/i.test(b.brand))
      : (/Chrome\/\d+/.test(navigator.userAgent) && !/Firefox|FxiOS|EdgiOS|CriOS/.test(navigator.userAgent));
    if (!chromium) return false;
    if (!window.CSS || !CSS.supports('backdrop-filter', 'url(#a)')) return false;
    if (window.matchMedia?.('(prefers-reduced-transparency: reduce)')?.matches) return false;
    return true;
  } catch {
    return false;
  }
}

function ensureLiquidGlassDefs() {
  if (lgDefsEl) return lgDefsEl;
  const svg = document.createElementNS(LG_SVG_NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
  lgDefsEl = document.createElementNS(LG_SVG_NS, 'defs');
  svg.appendChild(lgDefsEl);
  document.body.appendChild(svg);
  return lgDefsEl;
}

function lgRoundedRectField(x, y, hw, hh, r) {
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  const qx = ax - (hw - r);
  const qy = ay - (hh - r);
  const sx = x < 0 ? -1 : 1;
  const sy = y < 0 ? -1 : 1;
  if (qx > 0 && qy > 0) {
    const len = Math.sqrt(qx * qx + qy * qy) || 1;
    return { d: len - r, nx: (qx / len) * sx, ny: (qy / len) * sy };
  }
  if (qx > qy) return { d: qx - r, nx: sx, ny: 0 };
  return { d: qy - r, nx: 0, ny: sy };
}

function lgBuildDisplacementMap(w, h, radius, bezel) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  // Pre-fill neutral (128, 128, 128, 255) so only the curved rim band needs SDF evaluation
  ctx.fillStyle = 'rgb(128,128,128)';
  ctx.fillRect(0, 0, w, h);
  const img = ctx.getImageData(0, 0, w, h);
  const data = img.data;
  const hw = w / 2;
  const hh = h / 2;
  const band = Math.ceil(Math.max(bezel, radius)) + 2;
  const innerLeft = Math.min(w, band);
  const innerRight = Math.max(0, w - band);
  const innerTop = Math.min(h, band);
  const innerBottom = Math.max(0, h - band);

  for (let py = 0; py < h; py++) {
    const inMidRow = py >= innerTop && py < innerBottom;
    for (let px = 0; px < w; px++) {
      if (inMidRow && px === innerLeft && innerRight > innerLeft) {
        px = innerRight - 1;
        continue;
      }
      const x = px + 0.5 - hw;
      const y = py + 0.5 - hh;
      const f = lgRoundedRectField(x, y, hw, hh, radius);
      const inside = -f.d;
      if (inside < bezel && inside > -1) {
        const t = 1 - Math.max(0, inside) / bezel;
        const smooth = t * t * (3 - 2 * t);
        const m = Math.pow(smooth, 1.55);
        const vx = -f.nx * m;
        const vy = -f.ny * m;
        const idx = (py * w + px) * 4;
        data[idx] = Math.round(128 + Math.max(-1, Math.min(1, vx)) * 127);
        data[idx + 1] = Math.round(128 + Math.max(-1, Math.min(1, vy)) * 127);
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

function lgReadNum(el, attr, fallback) {
  const n = parseFloat(el.getAttribute(attr));
  return Number.isFinite(n) ? n : fallback;
}

function removeLiquidGlassFrom(el) {
  const state = lgObserved.get(el);
  if (state) {
    const old = document.getElementById(state.id);
    if (old) old.remove();
    lgObserved.delete(el);
  }
  lgTrackedEls.delete(el);
  el.style?.removeProperty?.('backdrop-filter');
  el.style?.removeProperty?.('-webkit-backdrop-filter');
  el.classList?.remove?.('is-refracting');
}

function installLensFilter(id, w, h, radius, bezel, scale) {
  const old = document.getElementById(id);
  if (old) old.remove();

  const mapUrl = lgBuildDisplacementMap(w, h, radius, bezel);
  if (!mapUrl) return;

  const filter = document.createElementNS(LG_SVG_NS, 'filter');
  filter.setAttribute('id', id);
  filter.setAttribute('x', '0');
  filter.setAttribute('y', '0');
  filter.setAttribute('width', String(w));
  filter.setAttribute('height', String(h));
  filter.setAttribute('filterUnits', 'userSpaceOnUse');
  filter.setAttribute('color-interpolation-filters', 'sRGB');

  const addNode = (tag, attrs) => {
    const n = document.createElementNS(LG_SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    filter.appendChild(n);
    return n;
  };

  addNode('feImage', { href: mapUrl, x: 0, y: 0, width: w, height: h, preserveAspectRatio: 'none', result: 'raw' });
  addNode('feGaussianBlur', { in: 'raw', stdDeviation: Math.max(1.5, bezel * 0.22).toFixed(1), result: 'map' });
  // Single-pass true-color displacement prevents 3x alpha darkening on semi-transparent nested backdrops
  addNode('feDisplacementMap', {
    in: 'SourceGraphic',
    in2: 'map',
    scale,
    xChannelSelector: 'R',
    yChannelSelector: 'G',
  });

  ensureLiquidGlassDefs().appendChild(filter);
  return true;
}

function applyLiquidGlassTo(el) {
  if (!el || !el.isConnected) return;
  // The playhead scales on drag. Its filter stays in local, unscaled pixels.
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  if (w < 12 || h < 12) return;

  const cs = getComputedStyle(el);
  const radius = Math.min(parseFloat(cs.borderTopLeftRadius) || 0, w / 2, h / 2);
  const strength = Math.max(0, Math.min(2, lgReadNum(el, 'data-refract', 1)));
  const bezel = Math.min(
    lgReadNum(el, 'data-refract-bezel', Math.max(10, Math.min(22, radius * 0.65 || 14))),
    Math.min(w, h) * 0.34,
  );
  const blur = lgReadNum(el, 'data-refract-blur', el.classList.contains('glass-clear') ? 2 : 9);
  const scale = Math.round(bezel * 1.45 * strength);

  const key = [w, h, Math.round(radius), Math.round(bezel), scale, blur].join('|');
  const prev = lgObserved.get(el);
  if (prev && prev.key === key) return;

  const id = prev ? prev.id : 'lg-refract-' + (++lgFilterCount);
  if (!installLensFilter(id, w, h, radius, bezel, scale)) return;
  const filterVal = 'blur(' + blur + 'px) saturate(125%) url(#' + id + ')';
  el.style.setProperty('backdrop-filter', filterVal);
  el.style.setProperty('-webkit-backdrop-filter', filterVal);
  el.classList.add('is-refracting');
  lgObserved.set(el, { key, id });
  lgTrackedEls.add(el);
}

const lgResizeObserver = typeof ResizeObserver === 'function'
  ? new ResizeObserver(entries => {
    if (!isLiquidGlassRefractionSupported()) return;
    for (const entry of entries) applyLiquidGlassTo(entry.target);
  })
  : null;

function refreshLiquidGlass() {
  // Garbage-collect SVG filters belonging to detached DOM nodes (e.g. re-rendered filmstrip cards)
  for (const prevEl of [...lgTrackedEls]) {
    if (!prevEl.isConnected) {
      lgResizeObserver?.unobserve(prevEl);
      removeLiquidGlassFrom(prevEl);
    }
  }
  const supported = isLiquidGlassRefractionSupported();
  const els = document.querySelectorAll('[data-refract]');
  for (const el of els) {
    if (supported) {
      applyLiquidGlassTo(el);
      lgResizeObserver?.observe(el);
    } else {
      removeLiquidGlassFrom(el);
      lgResizeObserver?.unobserve(el);
    }
  }
  document.documentElement.classList.toggle('refraction-on', supported && els.length > 0);
}

// Subtle pointer-tracking specular glint on glass panes (RAF-throttled, zero layout thrash)
let lgPointerRaf = 0;
let lgLastPointer = null;
document.addEventListener('pointermove', event => {
  lgLastPointer = { x: event.clientX, y: event.clientY };
  if (lgPointerRaf) return;
  lgPointerRaf = requestAnimationFrame(() => {
    lgPointerRaf = 0;
    const pt = lgLastPointer;
    if (!pt) return;
    for (const el of document.querySelectorAll('[data-refract]')) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (pt.x < r.left - 80 || pt.x > r.right + 80 || pt.y < r.top - 80 || pt.y > r.bottom + 80) continue;
      el.style.setProperty('--lg-mx', Math.round(pt.x - r.left) + 'px');
      el.style.setProperty('--lg-my', Math.round(pt.y - r.top) + 'px');
    }
  });
}, { passive: true });

if (window.matchMedia) {
  window.matchMedia('(prefers-reduced-transparency: reduce)').addEventListener?.('change', refreshLiquidGlass);
}
if (document.fonts?.ready) document.fonts.ready.then(refreshLiquidGlass);
requestAnimationFrame(refreshLiquidGlass);
