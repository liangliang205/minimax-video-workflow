import type { Script, VoiceSpec } from '../schemas/script.js';
import { WorkflowError } from '../storage/fs-store.js';

type SpeechLine = {
  id: string;
  text: string;
  narration: boolean;
  voiceId?: string;
  spec?: VoiceSpec;
};

type VoiceIssue = { code: string; message: string; path: string };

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
      lines.push({ id: `tts-${shot.shot_id}-${++sequence}`, text: line.text, narration, voiceId, spec });
    }));
  });
  return { lines, issues };
}

export function checkedSpeechLines(script: Script, bindings: Record<string, string>) {
  const { lines, issues } = speechPlan(script, bindings);
  if (issues.length) throw new WorkflowError(issues[0].code, issues[0].message);
  return lines.map(({ id, text, narration, voiceId, spec }) => ({
    id, narration, text, voice_setting: { voice_id: voiceId!, speed: spec?.speed ?? 1, emotion: spec?.emotion },
  }));
}
