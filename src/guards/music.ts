import { createHash } from 'node:crypto';

/** Official /v1/music_generation limits (platform.minimax.cn/docs/api-reference/music-generation.md). */
export const MUSIC_PROMPT_MAX_CHARS = 2000;
export const MUSIC_LYRICS_MAX_CHARS = 3500;
export const MUSIC_COVER_PROMPT_MIN_CHARS = 10;
export const MUSIC_COVER_PROMPT_MAX_CHARS = 300;
export const MUSIC_SAMPLE_RATES = [16000, 24000, 32000, 44100] as const;

/** music-caption-rewriter structure referenced by the Music Skills research report. */
export const MUSIC_CAPTION_SECTIONS = ['Global Metadata', 'Vocal Details', 'Arrangement'] as const;

/** Official lyrics structural tags listed in the music-generation reference. */
export const MUSIC_LYRICS_SECTION_TAGS = [
  'Intro', 'Verse', 'Pre Chorus', 'Chorus', 'Interlude', 'Bridge', 'Outro',
  'Post Chorus', 'Transition', 'Break', 'Hook', 'Build Up', 'Inst', 'Solo',
] as const;

/** Non-empty placeholder sent to local adapters when no sung lyrics are provided. */
export const MUSIC_INSTRUMENTAL_PLACEHOLDER = '[Instrumental]';

const SPEECH_PAUSE_PATTERN = /<#[^<>]*#>/u;
const SPEECH_TONE_PATTERN = /\((?:laughs|chuckle|coughs|clear-throat|groans|breath|pant|inhale|exhale|gasps|sniffs|sighs|snorts|burps|lip-smacking|humming|hissing|emm|sneezes)\)/u;

function sectionPattern(label: string) {
  return new RegExp('(?:^|\\r?\\n)\\s*(?:#{1,6}\\s*)?' + label.replace(/\s+/gu, '\\s+') + '\\b', 'u');
}

function captionSectionCount(text: string): number {
  return MUSIC_CAPTION_SECTIONS.filter(label => sectionPattern(label).test(text)).length;
}

/** True when a caption already uses the three Music 3 sections (so adapters must not wrap it again). */
export function hasMusicCaptionSections(text: string): boolean {
  return captionSectionCount(text) === MUSIC_CAPTION_SECTIONS.length;
}

/** Speech 2.8 pause/tone tags and delivery notes do not belong in music lyrics. */
export function musicLyricsIssues(lyrics: string): string[] {
  const issues: string[] = [];
  if (SPEECH_PAUSE_PATTERN.test(lyrics)) {
    issues.push('lyrics must not contain Speech 2.8 <#seconds#> pause markers; put pauses and delivery notes in the music caption');
  }
  if (SPEECH_TONE_PATTERN.test(lyrics)) {
    issues.push('lyrics must not contain Speech 2.8 tone tags such as (laughs) or (breath); keep only sung words and section tags');
  }
  return issues;
}

export interface MusicCaptionTrack {
  description: string;
  style?: string;
  cues?: readonly { action: string; shot_id?: string; note?: string }[];
}

export interface MusicCaptionInput {
  title: string;
  styleBible?: string;
  tracks: readonly MusicCaptionTrack[];
  durationSec?: number;
  hasDialogue: boolean;
  instrumental: boolean;
  /** Explicit three-section caption from a bgm track; returned verbatim when present. */
  caption?: string;
}

/**
 * Build the three-section Music 3 caption (Global Metadata / Vocal Details / Arrangement).
 * An explicit caption wins; otherwise descriptions, duration, narration room and cue notes
 * are arranged deterministically into English scaffolding.
 */
export function buildMusicCaption(input: MusicCaptionInput): string {
  const explicit = input.caption?.trim();
  if (explicit) return explicit;
  const descriptors = input.tracks
    .map(track => [track.style?.trim(), track.description.trim()].filter(Boolean).join(': '))
    .filter(Boolean);
  if (!descriptors.length && input.styleBible?.trim()) descriptors.push(input.styleBible.trim());
  const seconds = input.durationSec && input.durationSec > 0 ? Number(input.durationSec.toFixed(1)) : undefined;
  const globalLines = [
    'Background music for a ' + (seconds !== undefined ? seconds + 's ' : '') + input.title + ' video.',
    descriptors.length ? 'Mood and style: ' + descriptors.join('; ') + '.' : 'Mood and style follow the production style guide.',
  ];
  if (input.styleBible?.trim() && descriptors.length) globalLines.push('Production style: ' + input.styleBible.trim() + '.');
  const vocal = input.instrumental
    ? 'Entirely instrumental. No vocals, spoken words, humming, or vocal samples.'
    : 'Sung lead vocal following the provided lyrics; section tags mark the song structure.';
  const arrangement: string[] = [];
  if (seconds !== undefined) arrangement.push('Total length about ' + seconds + ' seconds.');
  if (input.hasDialogue) {
    arrangement.push('Leave room for narration: sparse midrange, an unobtrusive lead, and smooth space under spoken phrases.');
  } else {
    arrangement.push('Clear opening and a complete, natural ending; build energy across the clip without an abrupt cut.');
  }
  const cueNotes = input.tracks.flatMap(track => (track.cues ?? [])
    .filter(cue => cue.note?.trim())
    .map(cue => cue.action + (cue.shot_id ? ' @ ' + cue.shot_id : '') + ': ' + cue.note!.trim()));
  if (cueNotes.length) arrangement.push('Section cues: ' + cueNotes.join('; ') + '.');
  return [
    '### Global Metadata',
    ...globalLines,
    '',
    '### Vocal Details',
    vocal,
    '',
    '### Arrangement',
    arrangement.join(' '),
  ].join('\n');
}

export interface MusicRequestInput {
  model?: string;
  prompt?: string;
  lyrics?: string;
  /** Effective request mode: official API defaults to false; callers must pass the effective value. */
  instrumental: boolean;
}

/** Official prompt/lyrics length and requirement checks before a /v1/music_generation call. */
export function musicRequestIssues(input: MusicRequestInput): string[] {
  const issues: string[] = [];
  const prompt = input.prompt ?? '';
  const lyrics = input.lyrics ?? '';
  if ((input.model ?? '').toLowerCase().startsWith('music-cover')) {
    if (prompt.length < MUSIC_COVER_PROMPT_MIN_CHARS || prompt.length > MUSIC_COVER_PROMPT_MAX_CHARS) {
      issues.push('prompt must be ' + MUSIC_COVER_PROMPT_MIN_CHARS + '-' + MUSIC_COVER_PROMPT_MAX_CHARS + ' characters for music-cover models');
    }
    return issues;
  }
  if (prompt.length > MUSIC_PROMPT_MAX_CHARS) {
    issues.push('prompt exceeds ' + MUSIC_PROMPT_MAX_CHARS + ' characters (got ' + prompt.length + ')');
  }
  const sections = captionSectionCount(prompt);
  if (sections > 0 && sections < MUSIC_CAPTION_SECTIONS.length) {
    issues.push('caption section headings must include all three of ' + MUSIC_CAPTION_SECTIONS.join(', '));
  }
  if (input.instrumental && !prompt.trim()) {
    issues.push('prompt is required for instrumental music (1-' + MUSIC_PROMPT_MAX_CHARS + ' characters)');
  }
  if (lyrics.length > MUSIC_LYRICS_MAX_CHARS) {
    issues.push('lyrics exceed ' + MUSIC_LYRICS_MAX_CHARS + ' characters (got ' + lyrics.length + ')');
  }
  if (!input.instrumental && !lyrics.trim()) {
    issues.push('lyrics is required for vocal music (1-' + MUSIC_LYRICS_MAX_CHARS + ' characters); set is_instrumental true for instrumental scores');
  }
  if (lyrics.trim()) issues.push(...musicLyricsIssues(lyrics));
  return issues;
}

/** Stable fingerprint of one music request; a changed fingerprint invalidates cached BGM output. */
export function musicRequestFingerprint(input: Record<string, unknown>): string {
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
