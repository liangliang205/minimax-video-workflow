import type { Project } from '../schemas/project.js';
import {
  continuesFromShot,
  shotGenerateAudio,
  totalDurationSec,
  type Script,
  type Shot,
} from '../schemas/script.js';

/**
 * Deterministic twin-view renderer. `renderMarkdown` is the human-readable,
 * director-facing `script.md` (5 sections, docs/init-stage-spec.md §2.1);
 * `renderHtml` is the browser reader view `script.preview.html`.
 *
 * Rules:
 * - Pure functions of (script, project): identical input ⇒ byte-identical output.
 * - No timestamps, no absolute paths, no runtime state.
 * - Human inline comments (`<!-- 修改意见：... -->`) are carried into the
 *   "修改意见" section so a sync ticket never silently drops them.
 */

export const MARKDOWN_NOTICE = '<!-- 由 script.yaml 确定性生成 · 请勿手工修改本文件以外的副本；如需修改台词/时长，请直接编辑本文件后运行 script_sync_from_md -->';

const escapeCell = (value: string) => value.replace(/\|/gu, '\\|').replace(/\r?\n/gu, '<br>');
const oneLine = (value: string) => value.replace(/\s+/gu, ' ').trim();

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function inlineMarkdown(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]|]/gu, char => `\\${char}`);
}

function inlineHtml(value: string): string {
  return escapeHtml(value).replace(/`([^`]+)`/gu, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/gu, '<strong>$1</strong>');
}

const ENGINE_LABEL: Record<Shot['engine'], string> = {
  h3_video: 'H3视频',
  hyperframes_code: 'HyperFrames代码',
};

const VISUAL_TYPE_LABEL: Record<string, string> = {
  chart: '数据图表',
  ui_demo: 'UI演示',
  kinetic_type: '动态文字',
  title_card: '片头/标题卡',
  diagram: '示意图',
  custom: '自定义',
};

const AUDIO_MODE_LABEL: Record<Shot['audio']['mode'], string> = {
  tts_voiceover: 'TTS旁白',
  native_speech: '原生对白',
  ambient_only: '仅环境音',
  silent: '静音',
};

const AUDIO_STRATEGY_LABEL: Record<Script['global']['audio_strategy'], string> = {
  tts_voiceover: '全程 TTS 旁白',
  native_video_audio: 'H3 原生音画',
  hybrid: '混合（原生对白 + TTS 旁白）',
  music_only: '纯音乐/无旁白',
};

const INIT_MODE_LABEL: Record<Script['source']['init_mode'], string> = {
  external_script: '外部剧本导入',
  m4_default: 'M4 默认生成',
};

const CONTINUITY_LABEL: Record<Shot['continuity']['mode'], string> = {
  chain_start: '链路起点',
  tail_frame: '尾帧承接 H3',
  video_extend: '视频续写',
  hard_cut: '硬切',
};

function routeLabel(shot: Shot): string {
  const route = shot.video_route;
  if (shot.engine === 'hyperframes_code') return `代码视频 · ${VISUAL_TYPE_LABEL[shot.code_video_spec?.visual_type ?? 'custom'] ?? '自定义'}`;
  if (!route) return 'H3';
  const modeLabel: Record<string, string> = { t2va: 't2va 文生', i2va_first: 'i2va 首帧', i2va_last: 'i2va 尾帧', i2va_first_last: 'i2va 首尾帧', r2va: 'r2va 参考' };
  return `${modeLabel[route.mode] ?? route.mode}${route.model_override ? ` · ${route.model_override}` : ''}${route.resolution_override ? ` · ${route.resolution_override}` : ''}`;
}

function continuityLabel(shot: Shot): string {
  const continuity = shot.continuity;
  if (continuesFromShot(continuity) && continuity.from_shot_id) return `${CONTINUITY_LABEL[continuity.mode]}（${continuity.from_shot_id}）`;
  return CONTINUITY_LABEL[continuity.mode];
}

function formatSeconds(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function dialogueTimingText(timing: unknown): string {
  if (timing === undefined) return '';
  if (typeof timing === 'string') return timing;
  if (timing && typeof timing === 'object' && 'start_sec' in timing && 'end_sec' in timing) {
    const { start_sec: start, end_sec: end } = timing as { start_sec: number; end_sec: number };
    return `${formatSeconds(start)}–${formatSeconds(end)}s`;
  }
  return '';
}

function coerceScript(input: Script | [Script]): Script {
  return Array.isArray(input) ? input[0]! : input;
}

function overviewLines(script: Script, project: Project): string[] {
  const total = totalDurationSec(script);
  const target = script.global.target_duration_sec;
  const delta = target === undefined ? undefined : total - target;
  const deltaText = delta === undefined ? '' : delta === 0 ? '（与目标一致）' : `（${delta > 0 ? '超出' : '不足'} ${formatSeconds(Math.abs(delta))}s）`;
  return [
    `| 项目 | 内容 |`,
    `|---|---|`,
    `| 标题 | ${escapeCell(oneLine(script.global.title))} |`,
    `| 项目 ID | \`${script.project_id}\` |`,
    `| 画幅 / 分辨率 | ${project.aspectRatio} · ${project.resolution ?? '生成时选择'} |`,
    `| 目标总时长 vs 当前汇总时长 | ${target === undefined ? '未设定' : `${formatSeconds(target)}s`} vs ${formatSeconds(total)}s${deltaText} |`,
    `| 来源模式 | ${INIT_MODE_LABEL[script.source.init_mode]}${script.source.author_model ? `（${script.source.author_model}）` : ''} |`,
    `| 当前版本号 | revision ${script.revision} |`,
    `| 分镜数量 | ${script.shots.length} 镜（H3视频 ${script.shots.filter(shot => shot.engine === 'h3_video').length} · HyperFrames代码 ${script.shots.filter(shot => shot.engine === 'hyperframes_code').length}） |`,
    `| 预算帽 | ${project.budgetCap ?? '未设置'} |`,
  ];
}

function visualLines(script: Script): string[] {
  const { global: spec } = script;
  const lines = [
    `### 画风圣经`,
    '',
    spec.style_bible,
    '',
  ];
  if (spec.genre) lines.push(`- **类型**：${spec.genre}`);
  lines.push(`- **音频策略**：${AUDIO_STRATEGY_LABEL[spec.audio_strategy]}${spec.pacing_note ? `\n- **节奏说明**：${spec.pacing_note}` : ''}`);
  lines.push('', '### 全局约束 / 合规红线', '');
  if (!spec.constraints.length) lines.push('（无）');
  for (const constraint of spec.constraints) {
    const kindLabel: Record<string, string> = { forbidden_term: '禁词', required_fact: '必含事实', compliance: '合规红线', content_rule: '内容规则' };
    const terms = constraint.terms?.length ? ` — 词表：${constraint.terms.map(term => `\`${term}\``).join('、')}` : '';
    lines.push(`- **${kindLabel[constraint.kind] ?? constraint.kind}**（${constraint.id}）${constraint.description}${terms}`);
  }
  const shotConstraints = script.shots.flatMap(shot => shot.constraints.map(constraint => ({ shot, constraint })));
  if (shotConstraints.length) {
    lines.push('', '### 分镜级约束', '');
    for (const { shot, constraint } of shotConstraints) {
      const terms = constraint.terms?.length ? ` — 词表：${constraint.terms.map(term => `\`${term}\``).join('、')}` : '';
      lines.push(`- [${shot.shot_id}] **${constraint.kind}**（${constraint.id}）${constraint.description}${terms}`);
    }
  }
  return lines;
}

function anchorLines(script: Script): string[] {
  const groups: { title: string; kinds: string[] }[] = [
    { title: '角色', kinds: ['character'] },
    { title: '场景', kinds: ['scene'] },
    { title: '道具', kinds: ['prop', 'layout'] },
    { title: '音色', kinds: ['voice'] },
  ];
  const lines: string[] = [];
  for (const group of groups) {
    const entities = script.anchors.entities.filter(entity => group.kinds.includes(entity.kind));
    if (!entities.length) continue;
    lines.push(`### ${group.title}`, '', '| 锚点 ID | 名称 | 外貌 / 音色描述 | 变体 | 需定妆 |', '|---|---|---|---|---|');
    for (const entity of entities) {
      const voice = entity.voice_spec
        ? `（音色：${[entity.voice_spec.voice_id && `ID ${entity.voice_spec.voice_id}`, entity.voice_spec.emotion, entity.voice_spec.speed !== undefined && `语速 ${entity.voice_spec.speed}`, entity.voice_spec.clone_sample_note].filter(Boolean).join(' / ')}）`
        : '';
      lines.push(`| \`${entity.anchor_id}\` | ${escapeCell(entity.name)} | ${escapeCell(entity.description + voice)} | ${escapeCell(entity.variant_label ?? entity.parent_anchor_id ?? '—')} | ${entity.required_for_generation ? '是' : '否'} |`);
    }
    lines.push('');
  }
  if (!lines.length) lines.push('（无锚点）', '');
  if (script.anchors.exclusions.length) {
    lines.push('### 显式排除', '');
    for (const exclusion of script.anchors.exclusions) {
      lines.push(`- ${exclusion.subject}：${exclusion.reason}（处理方式：${exclusion.handled_by}${exclusion.merged_into_anchor_id ? ` → ${exclusion.merged_into_anchor_id}` : ''}）`);
    }
    lines.push('');
  }
  return lines;
}

function shotLines(shot: Shot, index: number, script: Script): string[] {
  const beats = `| 时间段 | 景别/运镜 | 画面动作 | 台词/旁白 |`;
  const lines: string[] = [
    `### 镜 ${index + 1} · ${shot.shot_id}${shot.title ? ` · ${shot.title}` : ''}`,
    '',
    `**头部标签**：[${shot.shot_id}] · 引擎：${ENGINE_LABEL[shot.engine]} · 模式：${routeLabel(shot)} · 时长：${formatSeconds(shot.timing.duration_sec)}s`
      + ` · 承接：${continuityLabel(shot)} · 引用锚点：${shot.anchor_refs.length ? shot.anchor_refs.map(id => `\`${id}\``).join('、') : '—'}`,
  ];
  if (shot.scene_group) lines.push('', `**场次**：${shot.scene_group}`);
  if (shot.engine === 'h3_video' && shot.video_route) {
    const route = shot.video_route;
    const parts = [`音轨：${shotGenerateAudio(shot) ? '开（原生）' : '关'}`];
    if (route.first_frame) parts.push(`首帧：${route.first_frame}`);
    if (route.last_frame) parts.push(`尾帧：${route.last_frame}`);
    const refs = route.r2va_refs;
    if (refs) {
      const count = refs.reference_image.length + refs.reference_video.length + refs.reference_audio.length;
      if (count) parts.push(`r2va 参考：图 ${refs.reference_image.length} / 视频 ${refs.reference_video.length} / 音频 ${refs.reference_audio.length}`);
    }
    if (route.use_context_ir) parts.push('H3-Context-IR：开');
    lines.push('', `**生成参数**：${parts.join(' · ')}`);
  }
  if (shot.engine === 'hyperframes_code' && shot.code_video_spec) {
    const payload = JSON.stringify(shot.code_video_spec.data_payload) ?? '';
    lines.push('', `**代码视频**：${VISUAL_TYPE_LABEL[shot.code_video_spec.visual_type] ?? shot.code_video_spec.visual_type} · 数据载荷：\`${payload.length > 120 ? `${payload.slice(0, 117)}...` : payload}\``);
  }
  if (shot.source_excerpt) lines.push('', `> 原稿：${shot.source_excerpt}`);
  if (shot.dramatic_intent) lines.push('', `> 戏剧意图：${shot.dramatic_intent}`);
  lines.push('', '#### 镜内节拍', '', beats, '|---|---|---|---|');
  for (const beat of shot.beats) {
    const start = beat.start_sec ?? 0;
    const end = beat.end_sec ?? shot.timing.duration_sec;
    const dialogue = beat.dialogue.length
      ? beat.dialogue.map(line => {
        const timing = dialogueTimingText(line.timing);
        const speaker = line.speaker_anchor_id && line.speaker_anchor_id !== line.speaker ? `${line.speaker}（${line.speaker_anchor_id}）` : line.speaker;
        const reading = line.speech_text && line.speech_text !== line.text ? `（读法：${line.speech_text}）` : '';
        return `${escapeCell(`**${speaker}**${line.delivery ? `（${line.delivery}）` : ''}：${line.text}${reading}${timing ? ` [${timing}]` : ''}`)}`;
      }).join('<br>')
      : '—';
    const camera = [beat.camera, beat.start_state && `起：${beat.start_state}`, beat.end_state && `止：${beat.end_state}`].filter(Boolean).join('；');
    lines.push(`| ${formatSeconds(start)}–${formatSeconds(end)}s | ${escapeCell(camera || '—')} | ${escapeCell(beat.action)} | ${dialogue} |`);
  }
  lines.push('', '#### 音频', '', `- 模式：${AUDIO_MODE_LABEL[shot.audio.mode]}${shot.audio.speaker_voice_anchor_id ? ` · 音色锚点：\`${shot.audio.speaker_voice_anchor_id}\`` : ''}`);
  lines.push(`- BGM：${shot.audio.forbid_bgm_in_generation ? '生成时禁用（统一留到后期）' : '允许混入生成音轨'}`);
  if (shot.timing.speech_sec !== undefined || shot.timing.rationale) {
    lines.push(`- 计时：${shot.timing.speech_sec !== undefined ? `台词 ${formatSeconds(shot.timing.speech_sec)}s` : '台词 —'}${shot.timing.action_pause_sec !== undefined ? ` · 动作停顿 ${formatSeconds(shot.timing.action_pause_sec)}s` : ''}${shot.timing.rationale ? ` · ${shot.timing.rationale}` : ''}`);
  }
  lines.push('', '#### 验收清单', '');
  if (!shot.acceptance.length) lines.push('- [ ] （未提供验收项）');
  for (const item of shot.acceptance) lines.push(`- [ ] ${item}`);
  lines.push('');
  return lines;
}

function postLines(script: Script): string[] {
  const post = script.post_production;
  const lines: string[] = ['### 配音轨', ''];
  const tracks = post.audio_tracks;
  if (!tracks.length) lines.push('（无）');
  for (const track of tracks) {
    const kindLabel: Record<string, string> = { voiceover: '旁白', bgm: '配乐', sfx: '音效' };
    lines.push(`- **${kindLabel[track.kind] ?? track.kind}**（\`${track.track_id}\`）${track.description}${track.style ? ` · ${track.style}` : ''}`);
    if (track.kind === 'bgm') {
      if (track.is_instrumental !== undefined) lines.push(`  - 配乐形式：${track.is_instrumental ? '纯音乐' : '人声演唱'}`);
      const sectionText = (value: string) => value.split(/\r?\n/gu).map(item => item.trim()).filter(Boolean).join(' / ');
      if (track.caption) lines.push(`  - 配乐描述：${sectionText(track.caption)}`);
      if (track.lyrics) lines.push(`  - 歌词：${sectionText(track.lyrics)}`);
    }
    for (const cue of track.cues) lines.push(`  - ${cue.action} @ ${cue.shot_id}${cue.beat_id ? `/${cue.beat_id}` : ''}${cue.offset_sec !== undefined ? ` +${formatSeconds(cue.offset_sec)}s` : ''}${cue.duration_sec !== undefined ? ` 持续 ${formatSeconds(cue.duration_sec)}s` : ''}${cue.note ? ` — ${cue.note}` : ''}`);
  }
  lines.push('', '### 字幕', '');
  const subtitles = post.subtitles;
  lines.push(subtitles.enabled
    ? `- 启用 · 引擎：${subtitles.engine === 'minimax_asr' ? 'MiniMax ASR 对齐' : subtitles.engine === 'tts_timestamps' ? 'TTS 词级时间戳' : '无'}${subtitles.style_theme ? ` · 样式：${subtitles.style_theme}` : ''}${subtitles.safe_area ? ` · 安全区：${subtitles.safe_area}` : ''}`
    : '- 不启用字幕');
  lines.push('', '### 后期叠字 / 浮层（严禁写入 H3 生成 Prompt）', '');
  if (!post.overlays.length) lines.push('（无）');
  for (const overlay of post.overlays) lines.push(`- [${overlay.kind}] ${overlay.shot_id}${overlay.beat_id ? `/${overlay.beat_id}` : ''}：${overlay.content}${overlay.style_note ? `（${overlay.style_note}）` : ''}`);
  lines.push('', '### 转场与母版', '');
  if (!post.transitions.length) lines.push('- 转场：默认硬切');
  for (const transition of post.transitions) {
    const between = Array.isArray(transition.between) ? transition.between.join(' → ') : transition.between === 'opening' ? '片头' : '片尾';
    lines.push(`- 转场 ${between}：${transition.kind}${transition.duration_sec !== undefined ? ` ${formatSeconds(transition.duration_sec)}s` : ''}${transition.note ? ` — ${transition.note}` : ''}`);
  }
  return lines;
}

function annotationLines(script: Script): string[] {
  const blocks: string[] = [];
  for (const shot of script.shots) {
    for (const beat of shot.beats) {
      for (const line of beat.dialogue) for (const match of line.text.match(/<!--([\s\S]*?)-->/gu) ?? []) blocks.push(`[${shot.shot_id}] ${oneLine(match.slice(4, -3))}`);
    }
    for (const match of shot.title?.match(/<!--([\s\S]*?)-->/gu) ?? []) blocks.push(`[${shot.shot_id}] ${oneLine(match.slice(4, -3))}`);
  }
  return blocks;
}

/** Human-friendly Chinese director script (`script.md`). */
export function renderMarkdown(input: Script | [Script], project: Project): string {
  const script = coerceScript(input);
  const annotations = annotationLines(script);
  const lines: string[] = [
    MARKDOWN_NOTICE,
    '',
    `# ${inlineMarkdown(script.global.title)}`,
    '',
    `> 导演分镜稿 · revision ${script.revision} · 机器权威真相源为 \`script.yaml\``,
    '',
    '## 一、项目概览',
    '',
    ...overviewLines(script, project),
    '',
    '## 二、视觉与音频总纲',
    '',
    ...visualLines(script),
    '',
    '## 三、实体锚点一览',
    '',
    ...anchorLines(script),
    '## 四、分镜脚本',
    '',
    ...script.shots.flatMap((shot, index) => shotLines(shot, index, script)),
    '## 五、后期音画',
    '',
    ...postLines(script),
    '',
  ];
  if (annotations.length) {
    lines.push('## 修改意见', '', ...annotations.map(note => `- ${note}`), '');
  }
  return lines.join('\n');
}

/** Browser reader view (`script.preview.html`) — self-contained, zero external assets. */
export function renderHtml(input: Script | [Script], project: Project): string {
  const script = coerceScript(input);
  const total = totalDurationSec(script);
  const shotCards = script.shots.map((shot, index) => {
    const beats = shot.beats.map(beat => {
      const dialogue = beat.dialogue.map(line => {
        const reading = line.speech_text && line.speech_text !== line.text
          ? ` <span class="read">（读法：${inlineHtml(line.speech_text)}）</span>` : '';
        return `<div class="line"><b>${escapeHtml(line.speaker)}</b>${line.delivery ? ` <i>(${escapeHtml(line.delivery)})</i>` : ''}：${inlineHtml(line.text)}${reading}${line.timing ? ` <span class="t">[${escapeHtml(dialogueTimingText(line.timing))}]</span>` : ''}</div>`;
      }).join('');
      return `<tr><td class="t">${formatSeconds(beat.start_sec ?? 0)}–${formatSeconds(beat.end_sec ?? shot.timing.duration_sec)}s</td><td>${inlineHtml(beat.camera ?? '—')}</td><td>${inlineHtml(beat.action)}</td><td>${dialogue || '—'}</td></tr>`;
    }).join('');
    const acceptance = shot.acceptance.map(item => `<li>${inlineHtml(item)}</li>`).join('');
    return `<section class="shot" id="${escapeHtml(shot.shot_id)}">
  <h3>镜 ${index + 1} · ${escapeHtml(shot.shot_id)}${shot.title ? ` · ${escapeHtml(shot.title)}` : ''}</h3>
  <p class="tags"><span class="badge ${shot.engine}">${ENGINE_LABEL[shot.engine]}</span><span class="badge">${escapeHtml(routeLabel(shot))}</span><span class="badge">${formatSeconds(shot.timing.duration_sec)}s</span><span class="badge">${escapeHtml(continuityLabel(shot))}</span>${shot.anchor_refs.map(id => `<span class="badge anchor">${escapeHtml(id)}</span>`).join('')}</p>
  ${shot.dramatic_intent ? `<p class="intent">戏剧意图：${inlineHtml(shot.dramatic_intent)}</p>` : ''}
  <table><thead><tr><th>时间段</th><th>景别/运镜</th><th>画面动作</th><th>台词/旁白</th></tr></thead><tbody>${beats}</tbody></table>
  <p class="audio">音频：${AUDIO_MODE_LABEL[shot.audio.mode]}</p>
  <details><summary>验收清单</summary><ul>${acceptance || '<li>（未提供）</li>'}</ul></details>
</section>`;
  }).join('\n');
  const anchors = script.anchors.entities.map(entity => `<tr><td><code>${escapeHtml(entity.anchor_id)}</code></td><td>${escapeHtml(entity.kind)}</td><td>${escapeHtml(entity.name)}</td><td>${inlineHtml(entity.description)}</td><td>${entity.required_for_generation ? '是' : '否'}</td></tr>`).join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(script.global.title)} · 审稿预览</title>
<style>
:root{color-scheme:light dark;--bg:#faf8f4;--fg:#1f2328;--muted:#6b7280;--card:#fff;--line:#e5e0d8;--accent:#b45309}
@media (prefers-color-scheme:dark){:root{--bg:#14161a;--fg:#e6e6e6;--muted:#9aa0a6;--card:#1c1f24;--line:#2c3138;--accent:#f0a65a}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif}
main{max-width:1080px;margin:0 auto;padding:32px 20px 80px}
h1{margin:0 0 4px;font-size:28px}h2{border-bottom:2px solid var(--line);padding-bottom:6px;margin-top:40px}
.sub{color:var(--muted)}.overview{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin:16px 0}
.overview div{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px}
.overview b{display:block;color:var(--muted);font-size:12px;font-weight:500}
.shot{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin:18px 0}
.tags{display:flex;flex-wrap:wrap;gap:6px}.badge{font-size:12px;border:1px solid var(--line);border-radius:999px;padding:1px 9px;color:var(--muted)}
.badge.h3_video{border-color:var(--accent);color:var(--accent)}.badge.anchor{color:var(--fg)}
table{width:100%;border-collapse:collapse;margin:10px 0;font-size:14px}th,td{border:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
th{background:rgba(127,127,127,.08)}td.t{white-space:nowrap;color:var(--muted)}.line{margin:2px 0}.read{color:var(--muted);font-size:13px}.intent{color:var(--muted);font-size:13px;margin:8px 0 0}.audio{color:var(--muted);font-size:13px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(script.global.title)}</h1>
<p class="sub">导演审稿预览 · revision ${script.revision} · 机器权威真相源为 script.yaml（本页为只读渲染）</p>
<section class="overview">
<div><b>画幅 / 分辨率</b>${escapeHtml(project.aspectRatio)} · ${escapeHtml(project.resolution ?? '生成时选择')}</div>
<div><b>目标 / 汇总时长</b>${script.global.target_duration_sec === undefined ? '未设定' : `${formatSeconds(script.global.target_duration_sec)}s`} / ${formatSeconds(total)}s</div>
<div><b>来源模式</b>${INIT_MODE_LABEL[script.source.init_mode]}</div>
<div><b>分镜数量</b>${script.shots.length} 镜</div>
</section>
<h2>视觉与音频总纲</h2>
<p>${inlineHtml(script.global.style_bible)}</p>
<p class="sub">音频策略：${AUDIO_STRATEGY_LABEL[script.global.audio_strategy]}${script.global.constraints.length ? ` · 约束 ${script.global.constraints.length} 项` : ''}</p>
<h2>实体锚点</h2>
<table><thead><tr><th>ID</th><th>类型</th><th>名称</th><th>描述</th><th>需定妆</th></tr></thead><tbody>${anchors || '<tr><td colspan="5">（无）</td></tr>'}</tbody></table>
<h2>分镜脚本</h2>
${shotCards}
<h2>后期音画</h2>
<ul>${postLines(script).filter(line => line.startsWith('- ')).map(line => `<li>${inlineHtml(line.slice(2))}</li>`).join('') || '<li>（无）</li>'}</ul>
</main>
</body>
</html>
`;
}
