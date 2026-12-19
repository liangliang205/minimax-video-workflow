import { createServer } from 'node:http';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { DEFAULT_ENGINE_DIR, PAGE_COMMANDS, clearEngineCache, errorPayload, loadEngine, runOperation } from './engine.mjs';
import { agentFindings } from './agent-findings.mjs';
import { createMcpHandler } from './mcp.mjs';
import { createApprovals } from './approvals.mjs';
import { PathError, mediaType, resolveInside, sendFile } from './paths.mjs';
import { detectEnvironment, sanitizeReport } from './env-doctor.mjs';
import {
  appendEnvironmentLog, cancelApproval, createApproval, generateInstallPlan, getApproval, installPlan,
  readApprovals, readEnvironmentLogs, validateApproval, verifyEnvironment,
} from './env-install.mjs';

const MANIFEST = 'assets/manifest.json';
const SCRIPT_DOC = 'script.md';
const PROJECT_FILE = 'project.yaml';
const STATE_FILE = join('ledger', 'state.json');
const SOURCE_SCRIPT = join('source', 'script.yaml');
/** Decisions the page may record as an explicit human request (never reachable through the page operation whitelist). */
const EXPLICIT_DECISIONS = ['request_interpolate'];
/** Every page request names the workspace it belongs to; bindings are stored per workspace. */
const WORKSPACE_HEADER = 'x-mvw-workspace';
/** Bindings of an unidentified workspace live in memory only and are never written to disk. */
const EPHEMERAL_PREFIX = 'ephemeral:';
const DEFAULT_WORKSPACE = 'default';
const DISCOVERY_SKIP = new Set(['node_modules', '.git', 'assets', 'shots', 'ledger', 'exports', 'source']);

const ASSET_STATE_FILE = 'ledger/state.json';
const LIVE_AUDIO_PREFIX = 'live-';

/** Accept only clean project-relative POSIX paths from project state; anything else is ignored. */
function safeProjectRelative(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (isAbsolute(value) || /^[a-zA-Z]:/.test(value) || value.includes('\\') || value.includes('\0')) return null;
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return null;
  return value;
}

async function readManifestAssets(projectDir) {
  const file = await resolveInside(projectDir, MANIFEST).catch(() => null);
  if (!file) return [];
  const manifest = JSON.parse(await readFile(file.path, 'utf8'));
  return Object.entries(manifest.assets ?? {}).map(([key, asset]) => ({
    id: asset?.id ?? key,
    kind: asset?.kind,
    localPath: asset?.localPath,
    derivedFrom: asset?.derivedFrom,
    bytes: asset?.bytes,
    createdAt: asset?.createdAt,
    prunedAt: asset?.prunedAt,
    prunedLevel: asset?.prunedLevel,
    metadata: asset?.metadata,
  }));
}

/**
 * Read the shot layout the delivered film actually uses. The composition HTML lists every shot clip with its
 * absolute start/duration in film order, which is the ground truth for the timeline (script/state key order can
 * differ after reordering). Returns [] when the composition cannot be read.
 */
async function readCompositionTimeline(projectDir, state) {
  const entry = safeProjectRelative(state?.composition?.entryHtml);
  if (!entry) return [];
  const file = await resolveInside(projectDir, entry).catch(() => null);
  if (!file) return [];
  try {
    const html = await readFile(file.path, 'utf8');
    const entries = [];
    const pattern = /<video\b[^>]*>/g;
    let match;
    while ((match = pattern.exec(html))) {
      const tag = match[0];
      const id = /\bid="m-([^"]+)"/.exec(tag)?.[1];
      const start = Number(/\bdata-start="([0-9.]+)"/.exec(tag)?.[1]);
      const duration = Number(/\bdata-duration="([0-9.]+)"/.exec(tag)?.[1]);
      if (!id || !Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0) continue;
      entries.push({ shotId: id, startSec: start, durationSec: duration });
    }
    if (!entries.length) return [];
    return entries;
  } catch {
    return [];
  }
}

async function readAssetContext(projectDir) {
  const file = await resolveInside(projectDir, ASSET_STATE_FILE).catch(() => null);
  if (!file) return null;
  try {
    const state = JSON.parse(await readFile(file.path, 'utf8'));
    if (!state || typeof state !== 'object') return null;
    const shots = {};
    for (const [id, shot] of Object.entries(state.shots ?? {})) {
      const path = safeProjectRelative(shot?.file);
      if (path) shots[id] = path;
    }
    const anchors = {};
    for (const [id, path] of Object.entries(state.anchors ?? {})) {
      const safe = safeProjectRelative(path);
      if (safe) anchors[id] = safe;
    }
    const audio = {};
    for (const key of ['dialogue', 'bgm', 'mix', 'subtitles']) {
      const path = safeProjectRelative(state.audio?.[key]);
      if (path) audio[key] = path;
    }
    if (Array.isArray(state.audio?.ttsSubtitles)) {
      const list = state.audio.ttsSubtitles.map(safeProjectRelative).filter(Boolean);
      if (list.length) audio.ttsSubtitles = list;
    }
    const shotRanges = {};
    for (const [id, shot] of Object.entries(state.shots ?? {})) {
      const rIn = Number(shot?.range?.in);
      const rOut = Number(shot?.range?.out);
      if (Number.isFinite(rIn) && Number.isFinite(rOut) && rOut > rIn) {
        shotRanges[id] = { in: rIn, out: rOut };
      }
    }
    const audioRef = audio.dialogue ?? audio.mix ?? audio.subtitles ?? audio.ttsSubtitles?.[0] ?? null;
    const audioDir = audioRef && audioRef.includes('/') ? audioRef.slice(0, audioRef.lastIndexOf('/')) : null;
    const shotDialogue = {};
    if (audioDir) {
      for (const id of Object.keys(state.shots ?? {})) {
        const candidate = safeProjectRelative(audioDir + '/dialogue-' + id + '.wav');
        if (!candidate) continue;
        const resolved = await resolveInside(projectDir, candidate).catch(() => null);
        if (resolved) shotDialogue[id] = candidate;
      }
    }
    const master = safeProjectRelative(state.master) ?? safeProjectRelative(state.output);
    const timeline = await readCompositionTimeline(projectDir, state);
    return {
      revision: typeof state.revision === 'number' ? state.revision : null,
      stage: typeof state.stage === 'string' ? state.stage : null,
      shots,
      shotRanges,
      anchors,
      audio,
      audioDir,
      shotDialogue,
      master: master ?? null,
      masterAssetId: typeof state.masterAssetId === 'string' ? state.masterAssetId : null,
      timeline,
    };
  } catch {
    return null;
  }
}

/** Synthesize read-only media entries for the audio files the project state currently points at. */
function liveAudioCandidates(context) {
  if (!context || !context.audio) return [];
  const list = [];
  const push = (id, kind, localPath, role) => {
    const safe = safeProjectRelative(localPath);
    if (!safe) return;
    list.push({ id: LIVE_AUDIO_PREFIX + id, kind, localPath: safe, metadata: { current: true, role } });
  };
  for (const subtitlePath of context.audio.ttsSubtitles ?? []) {
    const name = subtitlePath.slice(subtitlePath.lastIndexOf('/') + 1);
    const prefix = name.replace(/\.subtitles\.json$/i, '');
    const wavPath = subtitlePath.replace(/\.subtitles\.json$/i, '.wav');
    if (wavPath !== subtitlePath) push(prefix, 'voiceover', wavPath, 'tts');
    push(prefix + '-subtitles', 'subtitle', subtitlePath, 'tts-subtitles');
  }
  push('dialogue', 'voiceover', context.audio.dialogue, 'dialogue');
  push('bgm', 'music', context.audio.bgm, 'music');
  push('mix', 'other', context.audio.mix, 'mix');
  push('subtitles', 'subtitle', context.audio.subtitles, 'subtitles');
  return list;
}

function resolveLiveAudioAsset(context, assetId) {
  const direct = liveAudioCandidates(context).find(item => item.id === assetId) ?? null;
  if (direct) return direct;
  if (context?.shotDialogue && assetId.startsWith(LIVE_AUDIO_PREFIX + 'dialogue-')) {
    const shotId = assetId.slice((LIVE_AUDIO_PREFIX + 'dialogue-').length);
    const localPath = safeProjectRelative(context.shotDialogue[shotId]);
    if (localPath) return { id: assetId, kind: 'voiceover', localPath, metadata: { current: true, role: 'shot-dialogue', shotId } };
  }
  return null;
}

function parsePerLineSubtitleCues(raw) {
  const items = Array.isArray(raw) ? raw : Array.isArray(raw?.subtitles) ? raw.subtitles : Array.isArray(raw?.segments) ? raw.segments : [];
  const cues = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const text = String(item.text ?? '').trim();
    if (!text) continue;
    let startSec = null;
    let endSec = null;
    if (Number.isFinite(Number(item.time_begin)) && Number.isFinite(Number(item.time_end))) {
      startSec = Number(item.time_begin) / 1000;
      endSec = Number(item.time_end) / 1000;
    } else if (Number.isFinite(Number(item.start_ms)) && Number.isFinite(Number(item.end_ms))) {
      startSec = Number(item.start_ms) / 1000;
      endSec = Number(item.end_ms) / 1000;
    } else if (Number.isFinite(Number(item.start_sec)) && Number.isFinite(Number(item.end_sec))) {
      startSec = Number(item.start_sec);
      endSec = Number(item.end_sec);
    }
    if (startSec !== null && endSec !== null && endSec > startSec) {
      cues.push({ startSec, endSec, text });
    }
  }
  return cues;
}

/** Merge word-level cues into readable phrase lines (<=16 chars or <=3.5s) while keeping sentence cues untouched. */
function coalesceSubtitleCues(cues) {
  if (cues.length <= 1) return cues;
  const avgLen = cues.reduce((sum, c) => sum + c.text.length, 0) / cues.length;
  if (avgLen >= 5) return cues;
  const merged = [];
  let buf = null;
  const flush = () => { if (buf) { merged.push(buf); buf = null; } };
  for (const c of cues) {
    const gap = buf ? c.startSec - buf.endSec : 0;
    const nextText = buf ? buf.text + c.text : c.text;
    const span = buf ? c.endSec - buf.startSec : c.endSec - c.startSec;
    if (!buf) {
      buf = { startSec: c.startSec, endSec: c.endSec, text: c.text };
    } else if (gap > 0.45 || nextText.length > 16 || span > 3.6) {
      flush();
      buf = { startSec: c.startSec, endSec: c.endSec, text: c.text };
    } else {
      buf.endSec = c.endSec;
      buf.text = nextText;
    }
    if (buf && /[。！？!?；;，,]$/.test(buf.text) && buf.text.length >= 6) flush();
  }
  flush();
  return merged;
}

async function readProjectTracks(projectDir) {
  const context = await readAssetContext(projectDir);
  if (!context) return { revision: null, timeline: [], audio: { dialogueAssetId: null, bgmAssetId: null, mixAssetId: null, byShot: {} }, subtitlesByShot: {}, hasSubtitles: false };

  let timeline = context.timeline ?? [];
  if (!timeline.length && Object.keys(context.shotRanges ?? {}).length) {
    let cursor = 0;
    timeline = Object.entries(context.shotRanges).map(([shotId, r]) => {
      const durationSec = Math.max(0, r.out - r.in);
      const entry = { shotId, startSec: cursor, durationSec };
      cursor += durationSec;
      return entry;
    });
  }

  const audio = {
    dialogueAssetId: context.audio?.dialogue ? LIVE_AUDIO_PREFIX + 'dialogue' : null,
    bgmAssetId: context.audio?.bgm ? LIVE_AUDIO_PREFIX + 'bgm' : null,
    mixAssetId: context.audio?.mix ? LIVE_AUDIO_PREFIX + 'mix' : null,
    byShot: {},
  };
  for (const [shotId, localPath] of Object.entries(context.shotDialogue ?? {})) {
    if (localPath) audio.byShot[shotId] = { dialogueAssetId: LIVE_AUDIO_PREFIX + 'dialogue-' + shotId };
  }

  const subtitlesByShot = {};
  const pushCue = (shotId, startSec, endSec, text) => {
    const clean = String(text ?? '').trim();
    if (!shotId || !clean || !Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return;
    (subtitlesByShot[shotId] ??= []).push({
      startSec: Number(Math.max(0, startSec).toFixed(3)),
      endSec: Number(Math.max(0, endSec).toFixed(3)),
      text: clean,
    });
  };

  const readJsonRel = async rel => {
    const safe = safeProjectRelative(rel);
    if (!safe) return null;
    const resolved = await resolveInside(projectDir, safe).catch(() => null);
    if (!resolved) return null;
    try { return JSON.parse(await readFile(resolved.path, 'utf8')); } catch { return null; }
  };

  const mainSubData = context.audio?.subtitles
    ? await readJsonRel(context.audio.subtitles)
    : (context.audioDir ? await readJsonRel(context.audioDir + '/tts-timeline.json') : null);

  const trackEntries = Array.isArray(mainSubData)
    ? mainSubData
    : (mainSubData?.format === 'tts_timestamps' && Array.isArray(mainSubData.tracks) ? mainSubData.tracks : null);

  if (trackEntries) {
    for (const tr of trackEntries) {
      if (!tr || typeof tr !== 'object' || !tr.shotId) continue;
      const shotId = String(tr.shotId);
      const shotStart = Number.isFinite(Number(tr.start)) ? Number(tr.start) : 0;
      const lineOffset = Number.isFinite(Number(tr.offset)) ? Number(tr.offset) : shotStart;
      const localLineOffset = Math.max(0, lineOffset - shotStart);
      const perLine = tr.localPath ? await readJsonRel(tr.localPath) : null;
      const parsed = coalesceSubtitleCues(parsePerLineSubtitleCues(perLine));
      if (parsed.length) {
        for (const cue of parsed) {
          pushCue(shotId, localLineOffset + cue.startSec, localLineOffset + cue.endSec, cue.text);
        }
      } else if (tr.text) {
        const shotEnd = Number.isFinite(Number(tr.end)) ? Number(tr.end) : lineOffset + 3;
        pushCue(shotId, localLineOffset, Math.max(localLineOffset + 0.5, shotEnd - shotStart), tr.text);
      }
    }
  } else if (Array.isArray(mainSubData?.segments)) {
    const segs = coalesceSubtitleCues(parsePerLineSubtitleCues(mainSubData));
    for (const seg of segs) {
      const mid = (seg.startSec + seg.endSec) / 2;
      const hit = timeline.find(t => mid >= t.startSec && mid < t.startSec + t.durationSec)
        ?? timeline.find(t => seg.startSec < t.startSec + t.durationSec && seg.endSec > t.startSec);
      if (!hit) continue;
      pushCue(
        hit.shotId,
        Math.max(0, seg.startSec - hit.startSec),
        Math.min(hit.durationSec, seg.endSec - hit.startSec),
        seg.text,
      );
    }
  } else if (Array.isArray(context.audio?.ttsSubtitles) && context.audio.ttsSubtitles.length) {
    for (const subPath of context.audio.ttsSubtitles) {
      const m = /tts-([a-zA-Z0-9_-]+)-\d+\.subtitles\.json$/i.exec(subPath);
      if (!m?.[1]) continue;
      const parsed = coalesceSubtitleCues(parsePerLineSubtitleCues(await readJsonRel(subPath)));
      for (const cue of parsed) pushCue(m[1], cue.startSec, cue.endSec, cue.text);
    }
  }

  let totalCues = 0;
  for (const list of Object.values(subtitlesByShot)) {
    list.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
    totalCues += list.length;
  }

  return {
    revision: context.revision,
    timeline,
    audio,
    subtitlesByShot,
    hasSubtitles: totalCues > 0,
  };
}


/** Minimal top-level scalar parser for project.yaml / script.yaml (the standalone plugin carries no YAML dependency). */
export function parseProjectYaml(text) {
  const result = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line || /^\s/.test(line) || line.trimStart().startsWith('#')) continue;
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].replace(/\s+#.*$/, '').trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (value) result[match[1]] = value;
  }
  return result;
}

function projectInfo(info, mtime = 0) {
  return {
    dir: info.dir, projectId: info.projectId, title: info.title ?? info.projectId,
    name: info.title || info.projectId || basename(info.dir), mtime,
  };
}

/**
 * Inspect one directory as a video project. A valid project has a parseable project.yaml with project_id and a
 * parseable ledger/state.json; a corrupt project is reported as a diagnostic instead of being treated as absent.
 */
export async function inspectProjectDir(dir) {
  const abs = resolve(dir);
  let info;
  try { info = await stat(abs); }
  catch { return { dir: abs, valid: false, corrupted: false, reason: 'MISSING_DIR', message: '项目目录不存在' }; }
  if (!info.isDirectory()) return { dir: abs, valid: false, corrupted: false, reason: 'NOT_DIRECTORY', message: '路径不是目录' };
  let yamlText;
  try { yamlText = await readFile(join(abs, PROJECT_FILE), 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { dir: abs, valid: false, corrupted: false, reason: 'NO_PROJECT_FILE', message: '目录缺少 project.yaml' };
    return { dir: abs, valid: false, corrupted: true, reason: 'PROJECT_FILE_UNREADABLE', message: 'project.yaml 无法读取' };
  }
  const parsed = parseProjectYaml(yamlText);
  if (!parsed.project_id) {
    return { dir: abs, valid: false, corrupted: true, reason: 'PROJECT_FILE_CORRUPT', message: 'project.yaml 缺少可解析的 project_id' };
  }
  let stateText;
  try { stateText = await readFile(join(abs, STATE_FILE), 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { dir: abs, valid: false, corrupted: true, reason: 'STATE_MISSING', message: '缺少 ledger/state.json，项目可能未完成初始化' };
    return { dir: abs, valid: false, corrupted: true, reason: 'STATE_UNREADABLE', message: 'ledger/state.json 无法读取' };
  }
  let state;
  try { state = JSON.parse(stateText); }
  catch { return { dir: abs, valid: false, corrupted: true, reason: 'STATE_CORRUPT', message: 'ledger/state.json 不是有效 JSON' }; }
  if (!state || typeof state !== 'object' || Array.isArray(state) || typeof state.stage !== 'string'
    || typeof state.index !== 'number' || !state.shots || typeof state.shots !== 'object') {
    return { dir: abs, valid: false, corrupted: true, reason: 'STATE_INVALID', message: 'ledger/state.json 缺少必要字段' };
  }
  try {
    const scriptText = await readFile(join(abs, SOURCE_SCRIPT), 'utf8');
    const scriptId = parseProjectYaml(scriptText).project_id;
    if (scriptId && scriptId !== parsed.project_id) {
      return { dir: abs, valid: false, corrupted: true, reason: 'PROJECT_ID_MISMATCH', message: 'project.yaml 与 source/script.yaml 的 project_id 不一致' };
    }
  } catch (error) {
    if (error.code !== 'ENOENT') return { dir: abs, valid: false, corrupted: true, reason: 'SCRIPT_UNREADABLE', message: 'source/script.yaml 无法读取' };
  }
  let real = abs;
  try { real = await realpath(abs); } catch { /* keep the resolved path */ }
  return { dir: real, valid: true, corrupted: false, projectId: parsed.project_id, title: parsed.title || parsed.project_id };
}

/** Find every valid video project inside a workspace (bounded depth) plus diagnostics for corrupt candidates. */
export async function discoverWorkspaceProjects(rootDir) {
  const projects = [];
  const diagnostics = [];
  async function visit(dir, depth) {
    let info;
    try { info = await stat(dir); } catch { return; }
    if (!info.isDirectory()) return;
    let projectMtime = null;
    try { const projectFile = await stat(join(dir, PROJECT_FILE)); if (projectFile.isFile()) projectMtime = projectFile.mtimeMs; }
    catch { /* no project.yaml here */ }
    if (projectMtime !== null) {
      const inspected = await inspectProjectDir(dir);
      if (inspected.valid) projects.push(projectInfo(inspected, projectMtime));
      else if (inspected.corrupted) diagnostics.push({ path: inspected.dir, code: inspected.reason, message: inspected.message });
    }
    if (depth >= 2) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || DISCOVERY_SKIP.has(entry.name) || entry.name.startsWith('.')) continue;
      if (entry.name.endsWith('-frames')) continue;
      await visit(join(dir, entry.name), depth + 1);
    }
  }
  await visit(rootDir, 0);
  projects.sort((left, right) => right.mtime - left.mtime || left.dir.localeCompare(right.dir));
  return { projects, diagnostics };
}

/** Backwards-compatible helper: the most recently modified valid project inside a workspace, or null. */
export async function discoverWorkspaceProject(rootDir) {
  const { projects } = await discoverWorkspaceProjects(rootDir);
  return projects[0]?.dir ?? null;
}

async function readJsonBody(request, limit = 4 * 1024 * 1024) {
  let bytes = 0;
  const parts = [];
  for await (const part of request) {
    bytes += part.length;
    if (bytes > limit) { const error = new Error('请求体过大'); error.code = 'PAYLOAD_TOO_LARGE'; throw error; }
    parts.push(Buffer.from(part));
  }
  try { return JSON.parse(Buffer.concat(parts).toString()); }
  catch { const error = new Error('无效的 JSON 请求'); error.code = 'INVALID_INPUT'; throw error; }
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

function httpError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Normalize a workspace directory into a stable key; returns null when the value cannot be used. */
export function workspaceKey(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.startsWith(EPHEMERAL_PREFIX)) return value;
  return value.replace(/[\\/]+$/, '').toLowerCase() || DEFAULT_WORKSPACE;
}

/** Header values are ISO-8859-1 only; the page percent-encodes workspace directories that may hold other characters. */
function decodeWorkspaceHeader(raw) {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || !value.startsWith('v1:')) return value;
  try { return decodeURIComponent(value.slice(3)); } catch { return value; }
}

function isPathWorkspace(key) {
  return Boolean(key) && key !== DEFAULT_WORKSPACE && !key.startsWith(EPHEMERAL_PREFIX);
}

function isInside(root, candidate) {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Build the HTTP handler. `deps.loadEngine` lets tests inject a mock engine. */
export function createRequestHandler(context, deps = {}) {
  const load = deps.loadEngine ?? loadEngine;
  const settingsFile = join(context.dataDir, 'settings.json');
  let settings = { engineDir: DEFAULT_ENGINE_DIR, projects: {} };
  let version = '0.0.0';
  /** projectDir -> background job; one job per project, never shared between projects. */
  const jobs = new Map();
  /** Workspace bindings that must not outlive this process. */
  const memoryProjects = new Map();
  /** Workspaces that have opened the workbench in this process; used to bind projects created through MCP. */
  const knownWorkspaces = new Set();
  /** Per-workspace runtime state: switch epoch so late responses and stale writes can be rejected. */
  const workspaceStates = new Map();
  const workspaceState = key => {
    if (!workspaceStates.has(key)) workspaceStates.set(key, { epoch: 0 });
    return workspaceStates.get(key);
  };

  async function init() {
    await mkdir(context.dataDir, { recursive: true });
    let stored = null;
    try { stored = JSON.parse(await readFile(settingsFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stored && typeof stored === 'object') {
      if (typeof stored.engineDir === 'string' && stored.engineDir.trim()) settings.engineDir = stored.engineDir.trim();
      const projects = stored.projects;
      if (projects && typeof projects === 'object' && !Array.isArray(projects)) {
        for (const [key, value] of Object.entries(projects)) {
          const normalized = workspaceKey(key);
          if (isPathWorkspace(normalized) && typeof value === 'string' && value.trim()) {
            settings.projects[normalized] = value.trim();
          }
        }
      }
      if (stored.legacyHint && typeof stored.legacyHint === 'object' && typeof stored.legacyHint.path === 'string') {
        settings.legacyHint = { path: stored.legacyHint.path, message: typeof stored.legacyHint.message === 'string'
          ? stored.legacyHint.message : '旧版全局项目路径已停用，请在新工作区中重新选择项目。' };
      }
      // The former single global projectDir was shared by every conversation: never activate it, keep only a hint.
      if (stored.projectDir !== undefined) {
        if (typeof stored.projectDir === 'string' && stored.projectDir.trim()) {
          settings.legacyHint = { path: stored.projectDir.trim(), message: '旧版全局项目路径已停用，请在新工作区中重新选择项目。' };
        }
        await persist();
      }
    }
    try {
      const manifest = JSON.parse(await readFile(join(context.pluginRoot, '.minimax-plugin/plugin.json'), 'utf8'));
      if (typeof manifest.version === 'string') version = manifest.version;
    } catch { /* the manifest is optional for tests */ }
  }

  async function persist() {
    const temp = join(context.dataDir, randomUUID() + '.tmp');
    const payload = { engineDir: settings.engineDir, projects: settings.projects, ...(settings.legacyHint ? { legacyHint: settings.legacyHint } : {}) };
    try { await writeFile(temp, JSON.stringify(payload, null, 2), { mode: 0o600 }); await rename(temp, settingsFile); }
    finally { await rm(temp, { force: true }); }
  }

  const projectFor = key => key === DEFAULT_WORKSPACE ? null : memoryProjects.get(key) ?? settings.projects[key] ?? null;
  async function bindProject(key, projectDir) {
    if (key === DEFAULT_WORKSPACE) throw httpError('INVALID_INPUT', '请刷新页面以创建临时会话');
    if (key.startsWith(EPHEMERAL_PREFIX)) { memoryProjects.set(key, projectDir); return; }
    settings.projects[key] = projectDir;
    await persist();
  }
  async function unbindProject(key) {
    memoryProjects.delete(key);
    if (key in settings.projects) { delete settings.projects[key]; await persist(); }
  }

  const getEngine = () => load(settings.engineDir, deps.engineModule);
  const approvals = createApprovals({
    getEngine, getEngineDir: () => settings.engineDir,
    environment: {
      prepareInstall: input => environmentPrepareInstall(input),
      applyInstall: decision => applyEnvironmentInstall(decision),
    },
  });

  /** Change the workspace's bound project, invalidate the previous project's approvals and advance the workspace epoch. */
  async function switchBinding(workspace, nextDir) {
    const previous = projectFor(workspace);
    const normalized = nextDir === null ? null : resolve(nextDir);
    if (previous && previous !== normalized) approvals.invalidate(previous);
    if (normalized === null) await unbindProject(workspace);
    else await bindProject(workspace, normalized);
    workspaceState(workspace).epoch += 1;
    return workspaceState(workspace).epoch;
  }

  /**
   * Resolve the current project for one workspace in the documented order:
   * root project -> valid explicit binding -> bounded discovery (one / ambiguous / none).
   * Unidentified workspaces never fall back to another workspace or a legacy global path.
   */
  async function resolveWorkspace(workspace) {
    const epoch = workspaceState(workspace).epoch;
    const base = { epoch, diagnostics: [], candidates: [] };
    if (isPathWorkspace(workspace)) {
      const root = await inspectProjectDir(workspace);
      if (root.valid) {
        if (projectFor(workspace) !== root.dir) await switchBinding(workspace, root.dir);
        return { ...base, epoch: workspaceState(workspace).epoch, projectDir: root.dir, source: 'root', project: projectInfo(root) };
      }
      if (root.corrupted) {
        return { ...base, projectDir: null, source: 'diagnostics', project: null,
          diagnostics: [{ path: workspace, code: root.reason, message: root.message }] };
      }
      const bound = projectFor(workspace);
      if (bound) {
        const info = await inspectProjectDir(bound);
        if (info.valid) return { ...base, projectDir: info.dir, source: 'binding', project: projectInfo(info) };
        if (info.corrupted) {
          return { ...base, projectDir: null, source: 'diagnostics', project: null,
            diagnostics: [{ path: bound, code: info.reason, message: info.message }] };
        }
        await unbindProject(workspace);
        approvals.invalidate(bound);
      }
      const { projects, diagnostics } = await discoverWorkspaceProjects(workspace);
      if (projects.length === 1) {
        const nextEpoch = await switchBinding(workspace, projects[0].dir);
        return { ...base, epoch: nextEpoch, projectDir: projects[0].dir, source: 'discovered', project: projects[0], diagnostics };
      }
      if (projects.length > 1) return { ...base, projectDir: null, source: 'ambiguous', project: null, candidates: projects, diagnostics };
      return { ...base, projectDir: null, source: 'none', project: null, diagnostics };
    }
    const bound = projectFor(workspace);
    if (bound) {
      const info = await inspectProjectDir(bound);
      if (info.valid) return { ...base, projectDir: info.dir, source: 'binding', project: projectInfo(info) };
      if (info.corrupted) {
        return { ...base, projectDir: null, source: 'diagnostics', project: null,
          diagnostics: [{ path: bound, code: info.reason, message: info.message }] };
      }
      await unbindProject(workspace);
      approvals.invalidate(bound);
    }
    return { ...base, projectDir: null, source: 'unknown', project: null };
  }

  /** Explicitly select or clear the project for a workspace. Selection itself never creates a project. */
  async function selectProject(workspace, rawDir) {
    if (rawDir === null || rawDir === undefined) {
      await switchBinding(workspace, null);
      return { projectDir: null, epoch: workspaceState(workspace).epoch };
    }
    if (typeof rawDir !== 'string' || !rawDir.trim()) throw httpError('INVALID_INPUT', '项目目录不能为空');
    const target = resolve(rawDir.trim());
    if (isPathWorkspace(workspace) && !isInside(workspace, target)) {
      throw httpError('PROJECT_OUTSIDE_WORKSPACE', '所选项目不在当前工作区内');
    }
    const info = await inspectProjectDir(target);
    if (!info.valid) {
      if (info.corrupted) throw httpError('PROJECT_CORRUPT', info.message + '：' + info.dir);
      throw httpError('INVALID_PROJECT', info.message + '：' + info.dir);
    }
    const epoch = await switchBinding(workspace, info.dir);
    return { projectDir: info.dir, project: projectInfo(info), epoch };
  }

  async function requireCurrentProject(workspace) {
    const resolved = await resolveWorkspace(workspace);
    if (!resolved.projectDir) throw httpError('NO_PROJECT', '当前工作区尚未选择项目目录');
    return resolved;
  }

  /** Persist an engine directory picked by the Agent through MCP (the page exposes no form for it). */
  async function configureEngine(engineDir) {
    const next = typeof engineDir === 'string' ? engineDir.trim() : '';
    if (!next) throw httpError('INVALID_INPUT', '引擎目录不能为空');
    if (!deps.engineModule) await load(next);
    settings.engineDir = next;
    clearEngineCache();
    await persist();
    return { engineDir: next };
  }

  /** Bind a project created through MCP to a workspace that has the workbench open. */
  async function bindKnownWorkspaceFor(projectDir) {
    const target = resolve(projectDir);
    for (const key of knownWorkspaces) {
      if (key.startsWith(EPHEMERAL_PREFIX)) continue;
      if (isInside(key, target)) { await switchBinding(key, target); return; }
    }
  }

  /** Plans stay in server memory; approvals on disk bind plan id, hash, item fingerprints, location and scope. */
  const envPlans = new Map();
  const envJobs = new Map();
  const envRuntime = () => deps.env ?? process.env;
  const envOptions = () => ({
    env: envRuntime(),
    deps: deps.envDeps,
    repoRoot: deps.repoRoot ?? (settings.engineDir?.trim() || undefined),
    configPath: deps.configPath ?? envRuntime().MVW_PROVIDER_CONFIG,
    dataDir: context.dataDir,
    pluginRoot: context.pluginRoot,
    platform: deps.platform,
    hostVersion: deps.hostVersion,
    hostCapabilities: deps.hostCapabilities,
    gpu: deps.gpu,
    engineLoadable: deps.engineLoadable,
    nodeVersion: deps.nodeVersion,
    nodeExecutable: deps.nodeExecutable,
    requiredDiskBytes: deps.requiredDiskBytes,
    upscaleServer: deps.upscaleServer,
    upscaleModel: deps.upscaleModel,
    interpolateServer: deps.interpolateServer,
  });

  async function environmentReport(input = {}) {
    const feature = typeof input.feature === 'string' && input.feature ? input.feature : undefined;
    const report = await detectEnvironment({ ...envOptions(), feature });
    if (!input.exportLogs && !input.export) return report;
    const logs = await readEnvironmentLogs(context.dataDir, envRuntime());
    return sanitizeReport({ report, logs, exportedAt: new Date().toISOString() }, envRuntime());
  }

  function installLocation(options) {
    const root = options.repoRoot || options.env.MVW_ENGINE_DIR;
    return { repoRoot: root ? resolve(root) : null,
      configPath: options.configPath ? resolve(options.configPath) : root ? resolve(root, 'config/providers.yaml') : null };
  }

  const findings = agentFindings(context.dataDir, async workspace => {
    const active = await resolveWorkspace(workspace);
    return [workspace, active.projectDir, active.project?.projectId, installLocation(envOptions())];
  }, envRuntime);

  async function environmentPlan(workspace, body = {}) {
    const feature = typeof body.feature === 'string' && body.feature ? body.feature : undefined;
    let resolved = null;
    if (workspace) resolved = await resolveWorkspace(workspace).catch(() => null);
    let projectDir = body.projectDir ? resolve(body.projectDir) : (resolved?.projectDir ? resolve(resolved.projectDir) : null);
    if (body.projectDir && resolved?.projectDir && resolve(body.projectDir) !== resolve(resolved.projectDir)) {
      throw httpError('PROJECT_CONFLICT', '请求的项目与当前工作区项目不一致');
    }
    const scope = body.scope === 'project' ? 'project' : 'global';
    if (scope === 'project' && !projectDir) throw httpError('NO_PROJECT', '项目范围的环境计划需要当前工作区项目');
    const options = envOptions();
    const report = body.contextId ? await findings.read(workspace) : await detectEnvironment({ ...options, feature });
    if (body.contextId) {
      if (report.contextId !== body.contextId || !report.features.length) throw httpError('WORKSPACE_CHANGED', '请先让 Agent 核查当前项目');
      report.features = report.features.filter(group => !feature || group.id === feature);
    }
    const plan = await generateInstallPlan(report, {
      ...options, ...installLocation(options), feature, scope, projectDir: scope === 'project' ? projectDir : null,
      catalog: deps.envCatalog, now: new Date(),
    });
    envPlans.set(plan.planId, { plan, projectId: resolved?.project?.projectId, workspace: workspace ?? null, createdAt: Date.now() });
    return { plan, summary: report.summary };
  }

  async function environmentApprove(workspace, body = {}) {
    const stored = envPlans.get(body.planId);
    if (!stored) throw httpError('PLAN_NOT_FOUND', '计划不存在或已失效，请重新生成安装计划');
    const plan = stored.plan;
    if (body.planHash && body.planHash !== plan.planHash) throw httpError('PLAN_CHANGED', '计划内容已变化，请重新生成计划并重新确认');
    const scope = body.scope ?? plan.scope ?? 'global';
    if (scope !== plan.scope) throw httpError('APPROVAL_SCOPE_MISMATCH', '批准范围与计划范围不一致，请重新确认计划');
    let projectDir = null;
    if (scope === 'project') {
      const resolved = await resolveWorkspace(workspace);
      if (stored.workspace !== workspace || stored.projectId !== resolved.project?.projectId)
        throw httpError('APPROVAL_SCOPE_MISMATCH', '工作区或项目已切换，请重新生成计划');
      projectDir = resolved.projectDir;
      if (!projectDir) throw httpError('NO_PROJECT', '项目范围批准需要当前工作区项目');
      if (plan.projectDir && resolve(plan.projectDir) !== resolve(projectDir)) {
        throw httpError('APPROVAL_SCOPE_MISMATCH', '项目已切换，原计划需要重新确认');
      }
    }
    const approval = await createApproval(plan, {
      itemIds: body.itemIds, scope, projectDir, dataDir: context.dataDir, now: new Date(),
    });
    await appendEnvironmentLog(context.dataDir, { event: 'approval-created', approvalId: approval.approvalId,
      planId: plan.planId, planHash: plan.planHash, scope, itemIds: approval.itemIds }, envRuntime()).catch(() => undefined);
    return { approval, planId: plan.planId, planHash: plan.planHash };
  }

  const envKindLabels = { package: '包管理器安装', download: '下载安装', config_update: '修改配置', manual: '手动步骤' };

  function formatBytesEnv(value) {
    if (!Number.isFinite(value)) return '未知';
    if (value >= 1024 * 1024 * 1024) return (value / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (value >= 1024 * 1024) return (value / 1024 / 1024).toFixed(1) + ' MB';
    if (value >= 1024) return (value / 1024).toFixed(1) + ' KB';
    return value + ' B';
  }

  /** Validate a selected subset of a stored installation plan without writing anything. */
  function environmentPrepareInstall(input = {}) {
    const planId = typeof input?.planId === 'string' ? input.planId.trim() : '';
    if (!planId) throw httpError('INVALID_INPUT', '缺少 planId：请先调用 mvw_environment_plan 生成安装计划');
    const stored = envPlans.get(planId);
    if (!stored) throw httpError('PLAN_NOT_FOUND', '计划不存在或已失效，请重新生成安装计划');
    if (stored.createdAt + 15 * 60 * 1000 <= Date.now()) {
      envPlans.delete(planId);
      throw httpError('PLAN_EXPIRED', '安装计划已过期，请重新调用 mvw_environment_plan');
    }
    const plan = stored.plan;
    if (typeof input.planHash === 'string' && input.planHash.trim() && input.planHash.trim() !== plan.planHash) {
      throw httpError('PLAN_CHANGED', '计划内容已变化，请重新生成计划并重新确认');
    }
    const items = plan.items ?? [];
    const requested = Array.isArray(input.itemIds)
      ? [...new Set(input.itemIds.filter(id => typeof id === 'string' && id.trim()))] : [];
    if (!requested.length) throw httpError('INVALID_INPUT', 'itemIds 不能为空：请选择要安装的项');
    const byId = new Map(items.map(item => [item.id, item]));
    const unknown = requested.filter(id => !byId.has(id));
    if (unknown.length) throw httpError('INVALID_INPUT', '计划中不存在所选项：' + unknown.join(', '));
    const selected = items.filter(item => requested.includes(item.id));
    const autoItems = selected.filter(item => item.canAutoInstall !== false);
    if (!autoItems.length) throw httpError('INVALID_INPUT', '所选项都只有手动步骤，不会自动安装；请按清单手动处理后复检');
    const options = envOptions();
    const location = installLocation(options);
    if (location.repoRoot !== plan.location.repoRoot || location.configPath !== plan.location.configPath) {
      throw httpError('APPROVAL_LOCATION_MISMATCH', '引擎目录或配置位置已变化，请重新生成安装计划');
    }
    const feature = typeof input.feature === 'string' && input.feature ? input.feature : (autoItems[0]?.feature ?? null);
    const lines = [];
    lines.push('## 环境安装确认');
    lines.push('');
    lines.push('- 计划：' + plan.planId);
    lines.push('- 计划哈希：' + plan.planHash);
    lines.push('- 范围：' + (plan.scope === 'project' ? '当前项目 ' + (plan.projectDir ?? '') : '全局环境'));
    lines.push('- 将执行 ' + autoItems.length + ' 项（仅以下已选且可自动执行的项目；其余不会下载或修改）：');
    for (const item of selected) {
      const title = item.title + '（' + (envKindLabels[item.kind] ?? item.kind) + (item.version ? ' · v' + item.version : '') + '）';
      lines.push('');
      lines.push('### ' + (item.canAutoInstall ? '' : '【仅手动，不会自动执行】') + title);
      const meta = [];
      meta.push('状态：' + (item.canAutoInstall ? '确认后自动执行' : '仅手动步骤'));
      if (item.description) meta.push('说明：' + item.description);
      const source = item.source ?? {};
      meta.push('来源：' + [source.publisher, source.url, source.sha256 ? 'sha256:' + source.sha256 : '无校验值'].filter(Boolean).join(' · '));
      meta.push('下载：' + (item.size?.known ? formatBytesEnv(item.size.downloadBytes ?? 0) : '未知') + ' / 磁盘占用：' + (item.size?.known ? formatBytesEnv(item.size.installBytes ?? 0) : '未知'));
      const writes = [...(item.writes?.paths ?? []), ...(item.writes?.configFiles ?? [])];
      meta.push('写入：' + (writes.join('、') || '无') + (item.writes?.replacesExisting ? '（替换现有）' : '（不覆盖已有）') + (item.writes?.pullsDependencies ? '（会拉取其他依赖）' : ''));
      const permissions = item.permissions ?? {};
      meta.push('权限：' + [permissions.admin ? '需要管理员' : '无需管理员', permissions.modifiesPath ? '修改 PATH' : '不修改 PATH',
        permissions.restartsService ? '重启服务' : null, permissions.license ? '许可 ' + permissions.license : null,
        permissions.affectsOtherProjects ? '影响其他项目' : null].filter(Boolean).join(' · '));
      for (const entry of meta) lines.push('- ' + entry);
      if (item.manualSteps?.length) lines.push('- 手动步骤：' + item.manualSteps.join(' '));
    }
    lines.push('');
    lines.push('本次仅在你明确确认后执行已选项目；未选项目保持待处理。该操作可能联网下载、写入配置或修改 PATH，请先核对上面的来源与写入位置。');
    const preview = {
      planId: plan.planId, planHash: plan.planHash, scope: plan.scope, projectDir: plan.projectDir ?? null,
      feature, itemIds: autoItems.map(item => item.id),
      items: selected.map(item => ({
        id: item.id, title: item.title, kind: item.kind, feature: item.feature, checkId: item.checkId,
        version: item.version ?? null, description: item.description ?? null, canAutoInstall: item.canAutoInstall !== false,
        source: item.source ?? null, size: item.size ?? null, disk: item.disk ?? null,
        writes: item.writes ?? null, permissions: item.permissions ?? null, manualSteps: item.manualSteps ?? [],
      })),
      summary: plan.summary ?? null,
      note: '仅在你明确确认后执行已选项目；未选项目保持待处理。',
    };
    return { ...preview, reviewMarkdown: lines.join('\n'), preview };
  }

  function launchEnvironmentInstall({ plan, approval, workspace, projectDir, feature }) {
    const options = envOptions();
    const job = {
      id: randomUUID(), kind: 'env-install', status: 'running', workspace, projectDir, feature,
      planId: plan.planId, planHash: plan.planHash, approvalId: approval.approvalId, scope: approval.scope,
      started: Date.now(), finished: null, result: null, error: null,
    };
    envJobs.set(job.id, job);
    void (async () => {
      try {
        const result = await installPlan(plan, approval, {
          ...options, dataDir: context.dataDir, now: new Date(), download: deps.download,
        });
        const features = new Set(result.results
          .filter(entry => ['completed', 'reused'].includes(entry.status))
          .map(entry => plan.items.find(item => item.id === entry.itemId)?.feature).filter(Boolean));
        const verifications = [];
        for (const id of features) {
          verifications.push(await verifyEnvironment({ ...options, feature: id,
            projectDir: job.projectDir ?? undefined, dryRun: false }));
        }
        const verification = verifications.find(v => v.feature === feature) ?? verifications[0] ?? null;
        job.result = sanitizeReport({ ...result, verification, verifications }, envRuntime());
        job.status = 'finished';
      } catch (error) {
        job.status = 'error';
        job.error = errorPayload(error);
        await appendEnvironmentLog(context.dataDir, { event: 'install-job-error', planId: plan.planId,
          error: { code: error?.code ?? 'ENV_INSTALL_FAILED', message: error?.message ?? String(error) } }, envRuntime()).catch(() => undefined);
      }
      job.finished = Date.now();
    })();
    return job;
  }

  /** Create the explicit approval record only after the user confirms, then start the background install job. */
  async function applyEnvironmentInstall(decision = {}) {
    const stored = envPlans.get(decision.planId);
    if (!stored) throw httpError('PLAN_NOT_FOUND', '计划不存在或已失效，请重新生成安装计划');
    const plan = stored.plan;
    if (decision.planHash && decision.planHash !== plan.planHash) throw httpError('PLAN_CHANGED', '计划内容已变化，请重新生成计划并重新确认');
    const requested = Array.isArray(decision.itemIds) ? decision.itemIds : [];
    const itemIds = (plan.items ?? []).filter(item => requested.includes(item.id) && item.canAutoInstall !== false).map(item => item.id);
    if (!itemIds.length) throw httpError('INVALID_INPUT', '没有可自动安装的已选项');
    const options = envOptions();
    const location = installLocation(options);
    if (location.repoRoot !== plan.location.repoRoot || location.configPath !== plan.location.configPath) {
      throw httpError('APPROVAL_LOCATION_MISMATCH', '引擎目录或配置位置已变化，请重新生成安装计划');
    }
    const scope = plan.scope ?? 'global';
    const projectDir = scope === 'project' ? plan.projectDir ?? null : null;
    if (scope === 'project' && !projectDir) throw httpError('NO_PROJECT', '项目范围安装需要有效的项目目录');
    const approval = await createApproval(plan, { itemIds, scope, projectDir, dataDir: context.dataDir, now: new Date() });
    await appendEnvironmentLog(context.dataDir, { event: 'approval-created', approvalId: approval.approvalId,
      planId: plan.planId, planHash: plan.planHash, scope, itemIds: approval.itemIds, source: 'conversation' }, envRuntime()).catch(() => undefined);
    const feature = typeof decision.feature === 'string' && decision.feature ? decision.feature : null;
    const job = launchEnvironmentInstall({ plan, approval, workspace: null, projectDir: plan.projectDir ?? null, feature });
    await appendEnvironmentLog(context.dataDir, { event: 'install-started', approvalId: approval.approvalId,
      planId: plan.planId, jobId: job.id, itemIds: approval.itemIds }, envRuntime()).catch(() => undefined);
    return { approvalId: approval.approvalId, planId: plan.planId, planHash: plan.planHash, itemIds: approval.itemIds, jobId: job.id, job };
  }

  function getEnvironmentJob(input = {}) {
    const jobId = typeof input?.jobId === 'string' ? input.jobId.trim() : '';
    if (jobId) {
      const job = envJobs.get(jobId);
      if (!job) throw httpError('ENV_JOB_NOT_FOUND', '未找到该环境任务');
      return job;
    }
    return [...envJobs.values()].sort((left, right) => right.started - left.started)[0] ?? null;
  }

  async function startEnvironmentInstall(workspace, body = {}) {
    const stored = envPlans.get(body.planId);
    if (!stored) throw httpError('PLAN_NOT_FOUND', '计划不存在或已失效，请重新生成安装计划');
    const plan = stored.plan;
    const approval = await getApproval(context.dataDir, body.approvalId);
    if (!approval) throw httpError('APPROVAL_REQUIRED', '需要先获得对本次计划的明确批准');
    const validation = validateApproval(plan, approval, { now: new Date() });
    if (!validation.valid) throw httpError(validation.code, validation.reason);
    for (const job of envJobs.values()) {
      if (job.status === 'running' && job.approvalId === approval.approvalId && job.planId === plan.planId && job.workspace === workspace) {
        return { job, duplicate: true };
      }
    }
    const resolved = await resolveWorkspace(workspace).catch(() => null);
    const options = envOptions();
    const location = installLocation(options);
    if (location.repoRoot !== plan.location.repoRoot || location.configPath !== plan.location.configPath)
      throw httpError('APPROVAL_LOCATION_MISMATCH', '引擎目录或配置位置已变化，请重新生成安装计划');
    if (approval.scope === 'project' && (stored.workspace !== workspace || !resolved?.projectDir ||
        resolve(resolved.projectDir) !== plan.projectDir || stored.projectId !== resolved.project?.projectId))
      throw httpError('APPROVAL_SCOPE_MISMATCH', '请返回原工作区和获批项目后再执行安装');
    const projectDir = approval.scope === 'project' ? approval.projectDir : (resolved?.projectDir ?? null);
    const feature = typeof body.feature === 'string' && body.feature ? body.feature : null;
    const job = launchEnvironmentInstall({ plan, approval, workspace, projectDir: projectDir ?? plan.projectDir ?? null, feature });
    return { job };
  }

  async function environmentVerify(workspace, body = {}) {
    let resolved = null;
    if (workspace) resolved = await resolveWorkspace(workspace).catch(() => null);
    let projectDir = null;
    if (body.projectDir) {
      if (resolved?.projectDir && resolve(body.projectDir) !== resolve(resolved.projectDir)) {
        throw httpError('PROJECT_CONFLICT', '请求的项目与当前工作区项目不一致');
      }
      projectDir = resolve(body.projectDir);
    } else projectDir = resolved?.projectDir ? resolve(resolved.projectDir) : null;
    const mergedDeps = { ...(deps.envDeps ?? {}), ...(deps.dryRunAdapter ? { dryRunAdapter: deps.dryRunAdapter } : {}) };
    return await verifyEnvironment({
      ...envOptions(), deps: mergedDeps, feature: body.feature, projectDir: projectDir ?? undefined, dryRun: body.dryRun === true,
    });
  }

  const handleMcp = createMcpHandler({
    getEngine, approvals, recordEnvironment: findings.record, getVersion: () => version,
    configureEngine, onProjectCreated: bindKnownWorkspaceFor,
    environmentReport: input => environmentReport(input),
    environmentPlan: input => environmentPlan(null, input),
    environmentVerify: input => environmentVerify(null, input),
    environmentJob: input => getEnvironmentJob(input),
  });

  function pageWorkspace(request, url) {
    const header = request.headers[WORKSPACE_HEADER];
    const key = workspaceKey(decodeWorkspaceHeader(header) ?? url.searchParams.get('workspace'));
    if (!key) throw httpError('INVALID_INPUT', '缺少工作区标识');
    if (isPathWorkspace(key)) knownWorkspaces.add(key);
    return key;
  }

  async function handle(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    const url = new URL(request.url ?? '/', 'http://miniapp.local');
    const path = url.pathname;

    if (path === '/mcp/video-workbench') return handleMcp(request, response);
    if (request.method === 'GET' && (path === '/workbench' || path === '/')) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(await readFile(join(context.pluginRoot, 'miniapp/client/index.html')));
      return;
    }
    if (request.method === 'GET' && ['/app.js', '/markdown.mjs', '/director-review.mjs', '/media-groups.mjs', '/progress-timeline.mjs'].includes(path)) {
      response.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      response.end(await readFile(join(context.pluginRoot, 'miniapp/client', path.slice(1))));
      return;
    }
    if (request.method === 'GET' && ['/favicon.ico', '/icon.png', '/actria-icon.png', '/minireel-icon.png'].includes(path)) {
      response.writeHead(200, { 'Content-Type': 'image/png' });
      response.end(await readFile(join(context.pluginRoot, 'icon.png')));
      return;
    }

    if (!path.startsWith('/api/')) { json(response, 404, { error: 'not_found' }); return; }
    const workspace = pageWorkspace(request, url);

    if (request.method === 'GET' && path === '/api/settings') {
      let engineReady = false;
      let engineError = null;
      let engine = null;
      try { engine = await getEngine(); engineReady = true; } catch (error) { engineError = errorPayload(error); }
      const generationMode = engine?.generationMode ?? null;
      const configuredGenerationMode = engine?.configuredGenerationMode ?? null;
      const resolved = await resolveWorkspace(workspace);
      return json(response, 200, {
        engineDir: settings.engineDir, projectDir: resolved.projectDir,
        workspace: { key: workspace, persistent: isPathWorkspace(workspace),
          label: isPathWorkspace(workspace) ? workspace : '未识别工作区' },
        project: resolved.project ?? null,
        resolution: { state: resolved.source, epoch: resolved.epoch, candidates: resolved.candidates ?? [], diagnostics: resolved.diagnostics ?? [] },
        legacyHint: settings.legacyHint ?? null,
        engineReady, engineError, generationMode, configuredGenerationMode,
        generationModeOverridden: Boolean(engineReady && generationMode && configuredGenerationMode && configuredGenerationMode !== generationMode),
      });
    }
    if (request.method === 'POST' && (path === '/api/settings' || path === '/api/project')) {
      const body = await readJsonBody(request);
      if (path === '/api/settings' && typeof body.engineDir === 'string' && body.engineDir.trim()) {
        const engineDir = body.engineDir.trim();
        if (!deps.engineModule) {
          try { await load(engineDir); } catch (error) { return json(response, 400, { ok: false, error: errorPayload(error) }); }
        }
        settings.engineDir = engineDir;
        clearEngineCache();
        await persist();
      }
      let selection = null;
      if (body.projectDir === null) selection = await selectProject(workspace, null);
      else if (typeof body.projectDir === 'string') selection = await selectProject(workspace, body.projectDir);
      return json(response, 200, { ok: true, workspaceEpoch: workspaceState(workspace).epoch,
        settings: { engineDir: settings.engineDir, projectDir: projectFor(workspace) }, selection });
    }
    if (request.method === 'GET' && path === '/api/job') {
      const projectDir = await resolveWorkspace(workspace).then(item => item.projectDir);
      const job = projectDir ? jobs.get(projectDir) ?? null : null;
      return json(response, 200, job ? { ...job, projectDir } : null);
    }

    if (request.method === 'POST' && path === '/api/operation') {
      const body = await readJsonBody(request);
      const command = body?.command;
      const args = { ...(body?.args ?? {}) };
      const resolved = await resolveWorkspace(workspace);
      if (body?.expectedEpoch !== undefined && Number(body.expectedEpoch) !== resolved.epoch) {
        throw httpError('WORKSPACE_CHANGED', '工作区项目已切换，请刷新页面后重试');
      }
      if (command === 'project-init') {
        if (typeof args.projectDir !== 'string' || !args.projectDir.trim()) throw httpError('INVALID_INPUT', 'projectDir is required');
      } else {
        if (!resolved.projectDir) throw httpError('NO_PROJECT', '当前工作区尚未选择项目目录');
        if (typeof args.projectDir === 'string' && resolve(args.projectDir) !== resolve(resolved.projectDir)) {
          throw httpError('PROJECT_CONFLICT', '请求的项目与当前工作区项目不一致，请刷新页面后重试');
        }
        args.projectDir = resolved.projectDir;
      }
      let temporary = null;
      if (command === 'import-script' && typeof args.script === 'string') {
        temporary = join(context.dataDir, 'import-' + randomUUID() + '.yaml');
        await writeFile(temporary, args.script, { mode: 0o600 });
        delete args.script;
        args.scriptPath = temporary;
      }
      try {
        const engine = await getEngine();
        const result = await runOperation(engine, command, args, PAGE_COMMANDS);
        let epoch = workspaceState(workspace).epoch;
        if (command === 'project-init') {
          const info = await inspectProjectDir(args.projectDir);
          if (info.corrupted) throw httpError('PROJECT_CORRUPT', info.message + '：' + info.dir);
          if (info.valid) epoch = await switchBinding(workspace, info.dir);
          else if (!deps.engineModule) throw httpError('INVALID_PROJECT', info.message + '：' + info.dir);
          else epoch = await switchBinding(workspace, resolve(args.projectDir));
        }
        return json(response, 200, { ok: true, result, workspaceEpoch: epoch });
      } finally { if (temporary) await rm(temporary, { force: true }); }
    }

    if (request.method === 'POST' && path === '/api/explicit-request') {
      const body = await readJsonBody(request);
      const decision = body?.decision;
      if (!decision || typeof decision.type !== 'string' || !EXPLICIT_DECISIONS.includes(decision.type)) {
        throw httpError('INVALID_INPUT', '不支持的显式申请');
      }
      const resolved = await requireCurrentProject(workspace);
      if (body?.expectedEpoch !== undefined && Number(body.expectedEpoch) !== resolved.epoch) {
        throw httpError('WORKSPACE_CHANGED', '工作区项目已切换，请刷新页面后重试');
      }
      if (typeof body?.projectDir === 'string' && resolve(body.projectDir) !== resolve(resolved.projectDir)) {
        throw httpError('PROJECT_CONFLICT', '请求的项目与当前工作区项目不一致');
      }
      const args = { projectDir: resolved.projectDir, decision };
      if (Number.isSafeInteger(body?.expectedSerial)) args.expectedSerial = body.expectedSerial;
      const engine = await getEngine();
      const result = await runOperation(engine, 'human-decide', args, ['human-decide']);
      return json(response, 200, { ok: true, result, workspaceEpoch: resolved.epoch });
    }

    if (request.method === 'POST' && path === '/api/run-workers') {
      const resolved = await requireCurrentProject(workspace);
      const body = await readJsonBody(request);
      if (body?.expectedEpoch !== undefined && Number(body.expectedEpoch) !== resolved.epoch) {
        throw httpError('WORKSPACE_CHANGED', '工作区项目已切换，请刷新页面后重试');
      }
      if (typeof body?.projectDir === 'string' && resolve(body.projectDir) !== resolve(resolved.projectDir)) {
        throw httpError('PROJECT_CONFLICT', '请求的项目与当前工作区项目不一致');
      }
      const projectDir = resolved.projectDir;
      if (jobs.get(projectDir)?.status === 'running') return json(response, 409, { ok: false, error: { code: 'JOB_RUNNING', message: '该项目已有后台步骤在运行' } });
      const { operation } = body;
      if (operation !== undefined && operation !== 'bgm') {
        return json(response, 400, { ok: false, error: { code: 'INVALID_INPUT', message: '页面仅能显式选择本机配乐备选' } });
      }
      const current = { id: randomUUID(), status: 'running', started: Date.now(), finished: null, result: null, error: null, projectDir };
      jobs.set(projectDir, current);
      void (async () => {
        try {
          const engine = await getEngine();
          current.result = await runOperation(engine, 'run-workers', { projectDir, operation }, ['run-workers']);
          current.status = 'finished';
        } catch (error) { current.status = 'error'; current.error = errorPayload(error); }
        current.finished = Date.now();
      })();
      return json(response, 202, { ok: true, job: current });
    }

    if (request.method === 'GET' && path === '/api/assets') {
      const { projectDir } = await requireCurrentProject(workspace);
      const assets = await readManifestAssets(projectDir);
      const context = await readAssetContext(projectDir);
      const known = new Set(assets.map(asset => asset.id));
      for (const candidate of liveAudioCandidates(context)) {
        if (known.has(candidate.id)) continue;
        try {
          const file = await resolveInside(projectDir, candidate.localPath);
          assets.push({ ...candidate, derivedFrom: undefined, bytes: file.size, createdAt: null });
          known.add(candidate.id);
        } catch {
          // Skip state-referenced audio files that no longer exist on disk.
        }
      }
      return json(response, 200, { assets, context });
    }
    if (request.method === 'GET' && path === '/api/script') {
      const { projectDir } = await requireCurrentProject(workspace);
      const file = await resolveInside(projectDir, SCRIPT_DOC);
      response.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      response.end(await readFile(file.path, 'utf8'));
      return;
    }
    if (request.method === 'GET' && path === '/api/storage') {
      const resolved = await requireCurrentProject(workspace);
      const engine = await getEngine();
      const result = await runOperation(engine, 'project-compact', {
        projectDir: resolved.projectDir, level: 'l2', dryRun: true,
      }, ['project-compact']);
      return json(response, 200, { ok: true, result, workspaceEpoch: resolved.epoch });
    }
    if (request.method === 'GET' && path === '/api/script/versions') {
      const resolved = await requireCurrentProject(workspace);
      const args = { projectDir: resolved.projectDir };
      const query = url.searchParams.get('query');
      if (query !== null && query.trim()) args.query = query.trim().slice(0, 120);
      const cursor = url.searchParams.get('cursor');
      if (cursor !== null && cursor.trim()) args.cursor = cursor.trim().slice(0, 32);
      const limitRaw = url.searchParams.get('limit');
      if (limitRaw !== null && limitRaw.trim()) {
        const limit = Number(limitRaw);
        if (!Number.isInteger(limit) || limit < 1) throw httpError('INVALID_INPUT', 'limit 必须是正整数');
        args.limit = Math.min(limit, 100);
      }
      const engine = await getEngine();
      const result = await runOperation(engine, 'script-versions', args, ['script-versions']);
      return json(response, 200, { ok: true, result, workspaceEpoch: resolved.epoch });
    }
    if (request.method === 'GET' && path === '/api/script/version') {
      const resolved = await requireCurrentProject(workspace);
      const commit = (url.searchParams.get('commit') ?? '').trim();
      if (!/^[0-9a-fA-F]{7,64}$/.test(commit)) throw httpError('INVALID_INPUT', '请提供有效的版本提交哈希 commit');
      const engine = await getEngine();
      const result = await runOperation(engine, 'script-version', { projectDir: resolved.projectDir, commit }, ['script-version']);
      return json(response, 200, { ok: true, result, workspaceEpoch: resolved.epoch });
    }
    if (request.method === 'GET' && path === '/api/script/diff') {
      const resolved = await requireCurrentProject(workspace);
      const from = (url.searchParams.get('from') ?? '').trim();
      const to = (url.searchParams.get('to') ?? '').trim();
      if (!/^[0-9a-fA-F]{7,64}$/.test(from) || !/^[0-9a-fA-F]{7,64}$/.test(to)) {
        throw httpError('INVALID_INPUT', '请提供有效的对比版本 from 与 to');
      }
      const engine = await getEngine();
      const result = await runOperation(engine, 'script-diff', { projectDir: resolved.projectDir, from, to }, ['script-diff']);
      return json(response, 200, { ok: true, result, workspaceEpoch: resolved.epoch });
    }
    if (request.method === 'GET' && path === '/api/tracks') {
      const { projectDir } = await requireCurrentProject(workspace);
      const tracks = await readProjectTracks(projectDir);
      return json(response, 200, { ok: true, ...tracks });
    }
    if (request.method === 'GET' && path === '/api/media') {
      const { projectDir } = await requireCurrentProject(workspace);
      const assetId = url.searchParams.get('assetId');
      if (!assetId) throw new PathError('INVALID_INPUT', 'assetId is required');
      let asset = (await readManifestAssets(projectDir)).find(item => item.id === assetId) ?? null;
      if (!asset) {
        const context = await readAssetContext(projectDir);
        asset = resolveLiveAudioAsset(context, assetId);
      }
      if (!asset) throw new PathError('ASSET_NOT_FOUND', assetId);
      const file = await resolveInside(projectDir, asset.localPath);
      const contentType = mediaType(file.path);
      if (!contentType) return json(response, 415, { error: 'unsupported_media' });
      return sendFile(request, response, file.path, file.size, contentType);
    }

    if (request.method === 'GET' && path === '/api/projects') {
      const resolved = await resolveWorkspace(workspace);
      let candidates = resolved.candidates ?? [];
      let diagnostics = resolved.diagnostics ?? [];
      if (isPathWorkspace(workspace)) {
        const found = await discoverWorkspaceProjects(workspace);
        if (found.projects.length > candidates.length) candidates = found.projects;
        if (found.diagnostics.length) diagnostics = [...diagnostics, ...found.diagnostics];
      }
      return json(response, 200, { projectDir: resolved.projectDir, project: resolved.project ?? null, state: resolved.source,
        epoch: resolved.epoch, candidates, diagnostics, legacyHint: settings.legacyHint ?? null });
    }

    if (request.method === 'GET' && path === '/api/env/findings') {
      return json(response, 200, await findings.read(workspace));
    }
    if (request.method === 'GET' && path === '/api/env/report') {
      const feature = url.searchParams.get('feature') || undefined;
      const exportLogs = url.searchParams.get('export') === '1' || url.searchParams.get('export') === 'true';
      const report = await environmentReport({ feature, exportLogs });
      return json(response, 200, { ok: true, ...report });
    }
    if (request.method === 'POST' && path === '/api/env/plan') {
      const body = await readJsonBody(request);
      return json(response, 200, { ok: true, ...(await environmentPlan(workspace, body)) });
    }
    if (request.method === 'POST' && path === '/api/env/approve') {
      const body = await readJsonBody(request);
      return json(response, 200, { ok: true, ...(await environmentApprove(workspace, body)) });
    }
    if (request.method === 'POST' && path === '/api/env/cancel') {
      const body = await readJsonBody(request);
      if (typeof body.approvalId !== 'string' || !body.approvalId) throw httpError('INVALID_INPUT', 'approvalId is required');
      const record = await cancelApproval(context.dataDir, body.approvalId);
      await appendEnvironmentLog(context.dataDir, { event: 'approval-cancelled', approvalId: record.approvalId,
        planId: record.planId }, envRuntime()).catch(() => undefined);
      return json(response, 200, { ok: true, approval: sanitizeReport(record, envRuntime()) });
    }
    if (request.method === 'POST' && path === '/api/env/install') {
      const body = await readJsonBody(request);
      const started = await startEnvironmentInstall(workspace, body);
      return json(response, started.duplicate ? 200 : 202, { ok: true, ...started });
    }
    if (request.method === 'GET' && path === '/api/env/job') {
      const jobId = url.searchParams.get('jobId');
      if (jobId) {
        const job = envJobs.get(jobId);
        if (!job) return json(response, 404, { ok: false, error: { code: 'ENV_JOB_NOT_FOUND', message: '未找到该环境任务' } });
        if (job.workspace !== workspace) {
          return json(response, 409, { ok: false, error: { code: 'WORKSPACE_CHANGED', message: '该环境任务属于其他工作区，不会写入当前工作区' } });
        }
        return json(response, 200, job);
      }
      const latest = [...envJobs.values()].filter(job => job.workspace === workspace).sort((left, right) => right.started - left.started)[0] ?? null;
      return json(response, 200, latest);
    }
    if (request.method === 'POST' && path === '/api/env/verify') {
      const body = await readJsonBody(request);
      const verification = await environmentVerify(workspace, body);
      return json(response, 200, { ok: true, ...verification });
    }
    if (request.method === 'GET' && path === '/api/env/logs') {
      const logs = await readEnvironmentLogs(context.dataDir, envRuntime());
      return json(response, 200, { ok: true, logs });
    }
    if (request.method === 'GET' && path === '/api/env/approvals') {
      const records = await readApprovals(context.dataDir);
      return json(response, 200, { ok: true, approvals: sanitizeReport(records, envRuntime()) });
    }
    json(response, 404, { error: 'not_found' });
  }

  return { handle: async (request, response) => {
    try { await handle(request, response); }
    catch (error) {
      const code = error?.code;
      const status = error instanceof PathError ? (code === 'PATH_OUTSIDE_PROJECT' ? 403 : 404)
        : code === 'PROJECT_OUTSIDE_WORKSPACE' ? 403
        : ['PROJECT_CONFLICT', 'WORKSPACE_CHANGED', 'PROJECT_CORRUPT', 'APPROVAL_STALE'].includes(code) ? 409
        : code === 'NO_PROJECT' || code === 'ENGINE_NOT_FOUND' || code === 'COMMAND_NOT_ALLOWED' || code === 'INVALID_PROJECT' ? 400
        : code === 'INVALID_INPUT' || code === 'PAYLOAD_TOO_LARGE' ? 400 : 409;
      if (!response.headersSent) json(response, status, { ok: false, error: errorPayload(error) });
      else response.end();
    }
  }, init, getSettings: () => ({ engineDir: settings.engineDir, projects: { ...settings.projects } }) };
}

/** MiniMax Code Node entry. */
export async function start(context) {
  const app = createRequestHandler(context);
  await app.init();
  const server = createServer((request, response) => { void app.handle(request, response); });
  await new Promise((resolve, reject) => {
    const onError = error => reject(error);
    server.once('error', onError);
    server.listen(context.listen.port, context.listen.host, () => { server.off('error', onError); resolve(); });
  });
  context.logger?.info?.('miniapp.runtime.listening');

  let disposal;
  const dispose = () => {
    if (disposal) return disposal;
    context.signal?.removeEventListener?.('abort', onAbort);
    disposal = new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    return disposal;
  };
  const onAbort = () => { void dispose().catch(() => undefined); };
  context.signal?.addEventListener?.('abort', onAbort, { once: true });
  if (context.signal?.aborted) await dispose();
  return { dispose };
}
