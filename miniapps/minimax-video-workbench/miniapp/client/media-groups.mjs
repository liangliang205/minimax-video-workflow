export const assetStages = [
  { id: 'references', label: '定妆与参考' },
  { id: 'shots', label: '镜头制作' },
  { id: 'audio', label: '音频与字幕' },
  { id: 'masters', label: '成片交付' },
  { id: 'other', label: '其他' },
];
export const assetMediaTypes = [
  { id: 'video', label: '视频' },
  { id: 'image', label: '图片' },
  { id: 'audio', label: '音频' },
  { id: 'other', label: '其他' },
];
const IMAGE_KINDS = ['anchor', 'reference', 'keyframe', 'tail'];
const AUDIO_KINDS = ['voiceover', 'music', 'subtitle'];
const VIDEO_KINDS = ['candidate', 'shot', 'postprocessed', 'interpolated', 'master', 'upscaled', 'video_review'];

/** Group an asset by production stage first, then into a media type inside that stage. */
export function classifyAsset(asset) {
  const kind = String(asset.kind ?? '').toLowerCase();
  const path = String(asset.localPath ?? '').toLowerCase();
  const id = String(asset.id ?? '').toLowerCase();
  const derived = String(asset.derivedFrom ?? '').toLowerCase();
  const ext = path.slice(path.lastIndexOf('.'));
  let type = 'other';
  if (IMAGE_KINDS.includes(kind)) type = 'image';
  else if (AUDIO_KINDS.includes(kind)) type = 'audio';
  else if (VIDEO_KINDS.includes(kind)) type = 'video';
  else if (['.mp4', '.mov', '.webm', '.mkv'].includes(ext)) type = 'video';
  else if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp'].includes(ext)) type = 'image';
  else if (['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg'].includes(ext)) type = 'audio';
  let stage = 'other';
  if (kind === 'anchor' || kind === 'reference') stage = 'references';
  else if (kind === 'master' || kind === 'upscaled' || derived.startsWith('master') || id.startsWith('master')) stage = 'masters';
  else if (['candidate', 'shot', 'keyframe', 'tail', 'postprocessed', 'interpolated', 'video_review'].includes(kind)) stage = 'shots';
  else if (AUDIO_KINDS.includes(kind)) stage = 'audio';
  return { stage, type };
}

/** Build the ordered stage buckets for a list of manifest assets. Empty stages are kept so callers can hide them. */
export function groupAssets(assets) {
  const stages = new Map(assetStages.map(stage => [stage.id, { id: stage.id, label: stage.label, count: 0, types: new Map(assetMediaTypes.map(type => [type.id, []])) }]));
  for (const asset of assets) {
    const { stage, type } = classifyAsset(asset);
    const entry = stages.get(stage) ?? stages.get('other');
    entry.count++;
    (entry.types.get(type) ?? entry.types.get('other')).push(asset);
  }
  return [...stages.values()];
}
