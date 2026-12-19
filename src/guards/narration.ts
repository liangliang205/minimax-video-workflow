import { createHash } from 'node:crypto';
import type { DialogueLine, Script, VoiceSpec } from '../schemas/script.js';
import { WorkflowError } from '../storage/fs-store.js';

type SpeechLine = {
  id: string;
  /** Display text: captions, on-screen copy and the director script. */
  text: string;
  /** Reading text sent to TTS: display text or the explicit speech_text override. */
  speechText: string;
  narration: boolean;
  voiceId?: string;
  spec?: VoiceSpec;
};

type VoiceIssue = { code: string; message: string; path: string };

/** Official speech-2.8 tone/paralinguistic tags (speech-t2a-http.md); stripped for timing estimates. */
export const SPEECH_TONE_TAGS = [
  'laughs', 'chuckle', 'coughs', 'clear-throat', 'groans', 'breath', 'pant', 'inhale', 'exhale',
  'gasps', 'sniffs', 'sighs', 'snorts', 'burps', 'lip-smacking', 'humming', 'hissing', 'emm', 'sneezes',
] as const;
const PAUSE_MARKER = /<#([^<>]*)#>/gu;
const TONE_TAG = /\((?:laughs|chuckle|coughs|clear-throat|groans|breath|pant|inhale|exhale|gasps|sniffs|sighs|snorts|burps|lip-smacking|humming|hissing|emm|sneezes)\)/gu;
const CJK_CHAR = /[\u3400-\u9fff\uf900-\ufaff]/u;

/** Text actually sent to TTS: speech_text when present, otherwise the display text. */
export function speechReadingText(line: Pick<DialogueLine, 'text' | 'speech_text'>): string {
  return line.speech_text ?? line.text;
}

/**
 * Validate official pause-marker rules (speech-t2a-http.md): <#x#> sits only between two
 * speakable segments, measures 0.01–99.99 seconds with at most two decimals, and never stacks.
 */
export function speechPauseIssues(text: string): string[] {
  const issues: string[] = [];
  const remainder = text.replace(PAUSE_MARKER, '');
  if (/<#|#>/u.test(remainder)) {
    issues.push('Unclosed pause marker; use <#seconds#> between two speakable segments');
  }
  const segments: string[] = [];
  let cursor = 0;
  PAUSE_MARKER.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PAUSE_MARKER.exec(text)) !== null) {
    const raw = match[1]!.trim();
    const value = Number(raw);
    if (!/^\d+(?:\.\d{1,2})?$/u.test(raw) || !Number.isFinite(value) || value < 0.01 || value > 99.99) {
      issues.push(`Invalid pause duration <#${match[1]}#>; use 0.01–99.99 seconds with at most two decimals`);
    }
    segments.push(text.slice(cursor, match.index));
    cursor = match.index + match[0].length;
  }
  segments.push(text.slice(cursor));
  if (segments.length > 1 && segments.some(segment => !/[\p{L}\p{N}]/u.test(segment))) {
    issues.push('Pause markers must sit between two speakable text segments and must not be stacked');
  }
  return issues;
}

/** Total pause seconds requested by <#x#> markers in a reading text. */
export function speechPauseSeconds(text: string): number {
  let seconds = 0;
  PAUSE_MARKER.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PAUSE_MARKER.exec(text)) !== null) {
    const raw = match[1]!.trim();
    if (/^\d+(?:\.\d{1,2})?$/u.test(raw)) {
      const value = Number(raw);
      if (Number.isFinite(value)) seconds += value;
    }
  }
  return seconds;
}

/** Reading text with pause markers and official tone tags removed, for speech-rate estimates. */
export function stripSpeechMarkers(text: string): string {
  return text.replace(PAUSE_MARKER, '').replace(TONE_TAG, '');
}

/** Effective spoken units (1 per CJK character + 1.5 per Latin/numeric word, ignoring punctuation). */
export function speechUnits(text: string): number {
  const clean = stripSpeechMarkers(text);
  const cjk = (clean.match(/[\u3400-\u9fff\uf900-\ufaff]/gu) ?? []).length;
  const words = (clean.replace(/[\u3400-\u9fff\uf900-\ufaff]/gu, ' ').match(/[A-Za-z0-9]+/gu) ?? []).length;
  return cjk + words * 1.5;
}

/** Billing characters (platform pricing): each CJK ideograph counts as 2, everything else as 1. */
export function speechBillingChars(text: string): number {
  let total = 0;
  for (const char of text) total += CJK_CHAR.test(char) ? 2 : 1;
  return total;
}

/** Stable fingerprint of one TTS request; a changed fingerprint invalidates cached audio and timestamps. */
export function speechRequestFingerprint(input: {
  model: string;
  text: string;
  voice_setting?: unknown;
  audio_setting?: unknown;
  subtitle_enable?: boolean;
  subtitle_type?: string;
}): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, inner]) => [key, stable(inner)]));
    }
    return value;
  };
  return createHash('sha256').update(JSON.stringify(stable(input))).digest('hex');
}

/** One pass over the full cut, before any synthesis. Without bindings this is a script audit. */
export function speechPlan(script: Script, bindings?: Record<string, string>) {
  const entities = new Map(script.anchors.entities.map(item => [item.anchor_id, item]));
  const voices = script.anchors.entities.filter(item => item.kind === 'voice');
  const lines: SpeechLine[] = [];
  const issues: VoiceIssue[] = [];
  let narrator: { voiceId: string; shot: string } | undefined;
  script.shots.forEach((shot, shotIndex) => {
    let sequence = 0;
    const tts = shot.audio.mode === 'tts_voiceover';
    const fallback = shot.audio.speaker_voice_anchor_id;
    shot.beats.forEach((beat, beatIndex) => beat.dialogue.forEach((line, lineIndex) => {
      const path = `shots.${shotIndex}.beats.${beatIndex}.dialogue.${lineIndex}`;
      const speaker = line.speaker_anchor_id ? entities.get(line.speaker_anchor_id) : undefined;
      const namedNarrator = /^(?:旁白|解说|画外音|narrator|narration|voice[ _-]?over)/iu.test(line.speaker);
      const narration = line.role === 'narration' || namedNarrator ||
        (tts && line.role !== 'dialogue' && speaker?.kind !== 'character');
      if (!tts) {
        if (narration) issues.push({ code: 'NARRATION_REQUIRES_TTS', path,
          message: `镜头 ${shot.shot_id} 的旁白请使用 tts_voiceover，避免逐镜生成的原声改变音色。` });
        return;
      }

      const reading = speechReadingText(line);
      for (const message of speechPauseIssues(reading)) {
        issues.push({ code: 'SPEECH_PAUSE_MARKER_INVALID', path, message });
      }

      // Explicit line bindings win. A display name must never override a shot's narrator.
      const named = voices.find(item => item.name === line.speaker);
      const anchorId = speaker?.kind === 'voice' ? speaker.anchor_id :
        (narration ? fallback ?? named?.anchor_id : named?.anchor_id ?? fallback) ?? line.speaker;
      const anchor = entities.get(anchorId);
      const spec = anchor?.kind === 'voice' ? anchor.voice_spec : undefined;
      const voiceId = bindings ? (Object.hasOwn(bindings, anchorId) ? bindings[anchorId] : undefined) : spec?.voice_id;
      if (anchor?.kind !== 'voice' || (bindings && !voiceId)) {
        issues.push({ code: 'VOICE_ANCHOR_REQUIRED', path, message: `镜头 ${shot.shot_id} 缺少音色绑定：${anchorId}` });
      } else if (narration && voiceId) {
        if (narrator && narrator.voiceId !== voiceId) {
          issues.push({ code: 'NARRATION_VOICE_MISMATCH', path,
            message: `镜头 ${shot.shot_id} 的旁白音色 ${voiceId} 与镜头 ${narrator.shot} 的 ${narrator.voiceId} 不一致。请全片使用同一旁白音色。` });
        }
        narrator ??= { voiceId, shot: shot.shot_id };
      }
      lines.push({ id: `tts-${shot.shot_id}-${++sequence}`, text: line.text, speechText: reading, narration, voiceId, spec });
    }));
  });
  return { lines, issues };
}

export function checkedSpeechLines(script: Script, bindings: Record<string, string>) {
  const { lines, issues } = speechPlan(script, bindings);
  if (issues.length) throw new WorkflowError(issues[0].code, issues[0].message);
  return lines.map(({ id, text, speechText, narration, voiceId, spec }) => ({
    id, narration, text: speechText, displayText: text,
    voice_setting: { voice_id: voiceId!, speed: spec?.speed ?? 1, emotion: spec?.emotion },
  }));
}
