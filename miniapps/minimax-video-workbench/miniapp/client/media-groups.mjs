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
const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp'];
const AUDIO_EXT = ['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg'];
const VIDEO_EXT = ['.mp4', '.mov', '.webm', '.mkv'];
const SHOT_STAGE_KINDS = ['candidate', 'shot', 'keyframe', 'tail', 'postprocessed', 'interpolated', 'video_review'];

function fileExtension(value) {
  const dot = String(value ?? '').lastIndexOf('.');
  return dot < 0 ? '' : String(value).slice(dot).toLowerCase();
}

function baseName(localPath) {
  const value = String(localPath ?? '').replace(/\\/g, '/');
  const slash = value.lastIndexOf('/');
  return slash < 0 ? value : value.slice(slash + 1);
}

function baseNoExt(localPath) {
  const name = baseName(localPath);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? name : name.slice(0, dot);
}

function subtitleBase(localPath) {
  const name = baseName(localPath);
  if (/\.subtitles\.json$/i.test(name)) return name.replace(/\.subtitles\.json$/i, '');
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? name : name.slice(0, dot);
}

function naturalKey(value) {
  return String(value ?? '').replace(/\d+/g, match => match.padStart(8, '0'));
}

function naturalCompare(a, b) {
  const left = naturalKey(a);
  const right = naturalKey(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Group an asset by production stage first, then into a media type inside that stage. */
export function classifyAsset(asset) {
  const kind = String(asset.kind ?? '').toLowerCase();
  const path = String(asset.localPath ?? '').toLowerCase();
  const id = String(asset.id ?? '').toLowerCase();
  const derived = String(asset.derivedFrom ?? '').toLowerCase();
  const ext = fileExtension(path);
  let type = 'other';
  if (IMAGE_KINDS.includes(kind)) type = 'image';
  else if (AUDIO_KINDS.includes(kind)) type = 'audio';
  else if (VIDEO_KINDS.includes(kind)) type = 'video';
  else if (VIDEO_EXT.includes(ext)) type = 'video';
  else if (IMAGE_EXT.includes(ext)) type = 'image';
  else if (AUDIO_EXT.includes(ext)) type = 'audio';
  let stage = 'other';
  if (kind === 'anchor' || kind === 'reference') stage = 'references';
  else if (kind === 'upscaled' && id.startsWith('shot-2k-')) stage = 'shots';
  else if (kind === 'master' || kind === 'upscaled' || derived.startsWith('master') || id.startsWith('master')) stage = 'masters';
  else if (SHOT_STAGE_KINDS.includes(kind)) stage = 'shots';
  else if (AUDIO_KINDS.includes(kind)) stage = 'audio';
  else if (type === 'audio' && (path.startsWith('assets/audio/') || path.includes('/audio/'))) stage = 'audio';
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

function parseShotRender(asset) {
  const id = String(asset.id ?? '');
  let match = /^shot-(.+)-(\d+)$/.exec(id);
  if (!match) match = /^shot-(.+)-(\d+)$/.exec(baseNoExt(asset.localPath));
  if (!match) return null;
  return { renderId: /^shot-.+-\d+$/.test(id) ? id : match[0], shotId: match[1], attempt: Number(match[2]) };
}

function parseFrameParent(asset) {
  const derived = String(asset.derivedFrom ?? '').trim();
  if (derived) return derived;
  const id = String(asset.id ?? '');
  const idMatch = /^(.+)-frame-(\d+)$/.exec(id);
  if (idMatch) return idMatch[1];
  const path = String(asset.localPath ?? '').replace(/\\/g, '/');
  const pathMatch = /^assets\/review\/([^/]+)\//.exec(path);
  return pathMatch ? pathMatch[1] : null;
}

function compareMasterNewest(a, b) {
  const left = Date.parse(a.createdAt ?? '') || 0;
  const right = Date.parse(b.createdAt ?? '') || 0;
  if (left !== right) return right - left;
  return naturalCompare(b.id, a.id);
}

function buildAudioBucket(list) {
  const voices = [];
  const musicMix = [];
  const subtitles = [];
  const other = [];
  for (const asset of list) {
    const kind = String(asset.kind ?? '').toLowerCase();
    const { type } = classifyAsset(asset);
    if (kind === 'subtitle') subtitles.push(asset);
    else if (kind === 'voiceover') voices.push(asset);
    else if (kind === 'music' || type === 'audio') musicMix.push(asset);
    else other.push(asset);
  }
  const byPath = (a, b) => naturalCompare(a.localPath || a.id, b.localPath || b.id);
  voices.sort(byPath);
  musicMix.sort(byPath);
  subtitles.sort(byPath);
  const voiceByBase = new Map(voices.map(asset => [baseNoExt(asset.localPath), asset]));
  const attached = new Map();
  const standalone = [];
  const usedVoices = new Set();
  for (const subtitle of subtitles) {
    const base = subtitleBase(subtitle.localPath);
    const voice = voiceByBase.get(base);
    if (voice && !usedVoices.has(voice.id)) {
      attached.set(voice.id, subtitle);
      usedVoices.add(voice.id);
    } else {
      standalone.push(subtitle);
    }
  }
  return {
    voices: voices.map(asset => ({ kind: 'audio', asset, subtitle: attached.get(asset.id) || null })),
    attachedCount: attached.size,
    musicMix: musicMix.map(asset => ({ kind: 'audio', asset })),
    standalone: standalone.map(asset => ({ kind: 'file', asset, note: baseNoExt(asset.localPath) === 'subtitles' ? '全片字幕' : '字幕' })),
    other: other.map(asset => ({ kind: 'asset', asset })),
    count: voices.length + musicMix.length + standalone.length + other.length,
  };
}

/**
 * Build a presentation model that summarises what the project is actually using:
 * duplicate registrations are merged by path, review frames and historical renders are folded,
 * subtitle sidecars are attached to their voiceover, and historical audio/master entries are kept
 * behind collapsible history blocks. No manifest entry is discarded from the underlying files.
 */
export function organizeAssets(assets, context = {}) {
  const all = Array.isArray(assets) ? assets : [];
  // Review keyframes are agent-only shot-review intermediates; they never appear as project material.
  const list = all.filter(asset => String(asset?.kind ?? '').toLowerCase() !== 'keyframe');
  const ctx = context && typeof context === 'object' ? context : {};
  const shotFiles = {};
  for (const [id, file] of Object.entries(ctx.shots && typeof ctx.shots === 'object' ? ctx.shots : {})) {
    if (typeof file === 'string' && file) shotFiles[id] = file;
  }
  const hasContextShots = Object.keys(shotFiles).length > 0;
  const currentShotPaths = new Set(Object.values(shotFiles));
  const anchorPaths = new Set(Object.values(ctx.anchors && typeof ctx.anchors === 'object' ? ctx.anchors : {}).filter(value => typeof value === 'string'));

  // ---- references: dedupe by path -----------------------------------------------------------------
  const referenceMap = new Map();
  let referenceDuplicates = 0;
  for (const asset of list) {
    if (classifyAsset(asset).stage !== 'references') continue;
    const key = String(asset.localPath || asset.id);
    const existing = referenceMap.get(key);
    if (!existing) {
      referenceMap.set(key, { kind: 'asset', asset });
      continue;
    }
    referenceDuplicates++;
    const preferCurrent = anchorPaths.has(asset.localPath) && !anchorPaths.has(existing.asset.localPath);
    const preferNewer = naturalCompare(asset.id, existing.asset.id) > 0;
    if (preferCurrent || preferNewer) existing.asset = asset;
  }
  const referenceItems = [...referenceMap.values()];
  const referenceStage = {
    id: 'references',
    label: '定妆与参考',
    count: referenceItems.length,
    countLabel: referenceItems.length + ' 件',
    note: referenceDuplicates ? '已合并 ' + referenceDuplicates + ' 条重复登记' : '',
    groups: referenceItems.length ? [{ id: 'references', label: '参考图片（' + referenceItems.length + '）', type: 'media', items: referenceItems }] : [],
    history: null,
  };

  // ---- shots: current renders vs historical renders -------------------------------------------------
  const renders = [];
  const extraShots = [];
  for (const asset of list) {
    if (classifyAsset(asset).stage !== 'shots') continue;
    const kind = String(asset.kind ?? '').toLowerCase();
    if (kind === 'shot') {
      const parsed = parseShotRender(asset);
      if (parsed) renders.push({ parsed, asset });
      else extraShots.push(asset);
    } else {
      extraShots.push(asset);
    }
  }

  let currentShots = [];
  let historyRenders = [];
  if (hasContextShots) {
    const used = new Set();
    for (const [shotId, file] of Object.entries(shotFiles)) {
      const item = renders.find(candidate => !used.has(candidate) && candidate.asset.localPath === file);
      if (item) {
        used.add(item);
        currentShots.push({ shotId, item });
      }
    }
    historyRenders = renders.filter(item => !used.has(item));
  } else {
    const latestByShot = new Map();
    for (const item of renders) {
      const existing = latestByShot.get(item.parsed.shotId);
      if (!existing || item.parsed.attempt > existing.parsed.attempt) latestByShot.set(item.parsed.shotId, item);
    }
    const currentSet = new Set(latestByShot.values());
    currentShots = [...latestByShot.values()]
      .sort((a, b) => naturalCompare(a.parsed.shotId, b.parsed.shotId))
      .map(item => ({ shotId: item.parsed.shotId, item }));
    historyRenders = renders.filter(item => !currentSet.has(item));
  }
  historyRenders.sort((a, b) => naturalCompare(a.parsed.shotId, b.parsed.shotId) || b.parsed.attempt - a.parsed.attempt);

  const shotItem = ({ shotId, item }, history) => ({
    kind: 'shot', shotId, history: Boolean(history),
    renderId: item.parsed.renderId, attempt: item.parsed.attempt, asset: item.asset,
  });
  // The delivered film's composition lists every clip with its absolute start/duration in film order; that is
  // the order a timeline must show. Without it, keep the state/script order of the current shots.
  const filmTimeline = Array.isArray(ctx.timeline) ? ctx.timeline : [];
  const filmOrder = new Map();
  for (const entry of filmTimeline) {
    if (entry && typeof entry.shotId === 'string' && !filmOrder.has(entry.shotId)) filmOrder.set(entry.shotId, entry);
  }
  if (filmOrder.size) {
    const rank = id => (filmOrder.has(id) ? filmOrder.get(id).startSec ?? 0 : Number.MAX_SAFE_INTEGER);
    currentShots = [...currentShots].sort((a, b) => {
      const left = filmOrder.has(a.shotId) ? 0 : 1;
      const right = filmOrder.has(b.shotId) ? 0 : 1;
      if (left !== right) return left - right;
      return left === 0 ? rank(a.shotId) - rank(b.shotId) : naturalCompare(a.shotId, b.shotId);
    });
  }
  const shotDuration = entry => {
    const asset = entry.item.asset;
    const meta = asset.metadata || {};
    const film = filmOrder.get(entry.shotId);
    const duration = Number(film?.durationSec ?? meta.duration ?? 0);
    return Number.isFinite(duration) && duration > 0 ? duration : 0;
  };
  const currentShotItems = currentShots.map(entry => shotItem(entry, false));
  const historyShotItems = historyRenders.map(item => shotItem({ shotId: item.parsed.shotId, item }, true));
  const timelineSegments = [];
  let cursor = 0;
  for (const entry of currentShots) {
    const duration = shotDuration(entry);
    const film = filmOrder.get(entry.shotId);
    const startSec = Number.isFinite(film?.startSec) ? Number(film.startSec) : cursor;
    const endSec = startSec + duration;
    timelineSegments.push({ shotId: entry.shotId, startSec, endSec, durationSec: duration, filmOrdered: Boolean(film) });
    cursor = endSec;
  }
  // The timeline covers the whole film: use the composition's declared length when available so gaps or tail
  // fades still read correctly, otherwise the accumulated end of the last segment.
  const filmTotal = filmTimeline.reduce((max, entry) => {
    const start = Number(entry?.startSec);
    const duration = Number(entry?.durationSec);
    if (!Number.isFinite(start) || !Number.isFinite(duration)) return max;
    return Math.max(max, start + duration);
  }, 0);
  const timelineTotalSec = Math.max(filmTotal, timelineSegments.reduce((max, segment) => Math.max(max, segment.endSec), 0));
  const shotCountParts = [];
  if (currentShotItems.length) shotCountParts.push(currentShotItems.length + ' 个当前镜头');
  if (extraShots.length) shotCountParts.push(extraShots.length + ' 项镜头素材');
  const shotGroups = [];
  if (currentShotItems.length) shotGroups.push({
    id: 'current', label: '当前镜头（' + currentShotItems.length + '）', type: 'shot', items: currentShotItems,
    timeline: timelineSegments.length ? { segments: timelineSegments, totalSec: timelineTotalSec } : null,
  });
  if (extraShots.length) shotGroups.push({ id: 'extras', label: '其他镜头素材（' + extraShots.length + '）', type: 'media', items: extraShots.map(asset => ({ kind: 'asset', asset })) });
  const shotStage = {
    id: 'shots',
    label: '镜头制作',
    count: currentShotItems.length + extraShots.length,
    countLabel: shotCountParts.length ? shotCountParts.join('、') : '0 件',
    note: historyRenders.length ? '已折叠历史渲染 ' + historyRenders.length + ' 个' : '',
    groups: shotGroups,
    history: historyShotItems.length ? {
      label: '历史渲染（' + historyShotItems.length + ' 个），展开可查看',
      count: historyShotItems.length,
      items: historyShotItems,
    } : null,
  };

  // ---- audio: current audio + paired subtitles, old manifest registrations folded ------------------
  const audioAssets = list.filter(asset => classifyAsset(asset).stage === 'audio');
  const flaggedAudio = audioAssets.filter(asset => asset.metadata && asset.metadata.current === true);
  const splitAudio = flaggedAudio.length > 0;
  const currentAudioRaw = splitAudio ? flaggedAudio : audioAssets;
  const currentAudioPaths = new Set(currentAudioRaw.map(asset => asset.localPath));
  const historyAudio = splitAudio
    ? audioAssets.filter(asset => !currentAudioPaths.has(asset.localPath) && !(asset.metadata && asset.metadata.current === true))
    : [];
  const seenAudioPaths = new Set();
  const currentAudio = [];
  for (const asset of currentAudioRaw) {
    const key = String(asset.localPath || asset.id);
    if (seenAudioPaths.has(key)) continue;
    seenAudioPaths.add(key);
    currentAudio.push(asset);
  }
  const audioBucket = buildAudioBucket(currentAudio);
  const audioGroups = [];
  if (audioBucket.voices.length) audioGroups.push({ id: 'voices', label: '配音与对白（' + audioBucket.voices.length + '）', type: 'audio', items: audioBucket.voices });
  if (audioBucket.musicMix.length) audioGroups.push({ id: 'music', label: '配乐与混音（' + audioBucket.musicMix.length + '）', type: 'audio', items: audioBucket.musicMix });
  if (audioBucket.standalone.length) audioGroups.push({ id: 'subtitles', label: '字幕（' + audioBucket.standalone.length + '）', type: 'subtitle', items: audioBucket.standalone });
  if (audioBucket.other.length) audioGroups.push({ id: 'other-audio', label: '其他音频（' + audioBucket.other.length + '）', type: 'media', items: audioBucket.other });
  const audioNoteParts = [];
  if (audioBucket.attachedCount) audioNoteParts.push('字幕已合并到对应配音 ' + audioBucket.attachedCount + ' 份');
  if (historyAudio.length) audioNoteParts.push('历史音频登记 ' + historyAudio.length + ' 条已折叠');
  const audioStage = {
    id: 'audio',
    label: '音频与字幕',
    count: audioBucket.count,
    countLabel: audioBucket.count + ' 件',
    note: audioNoteParts.join('；'),
    groups: audioGroups,
    history: historyAudio.length ? {
      label: '历史音频登记（' + historyAudio.length + ' 条），展开可查看',
      count: historyAudio.length,
      items: historyAudio.slice().sort((a, b) => naturalCompare(a.localPath || a.id, b.localPath || b.id)).map(asset => ({ kind: 'asset', asset })),
    } : null,
  };

  // ---- masters: current delivery vs historical versions -------------------------------------------
  const masterAssets = list.filter(asset => classifyAsset(asset).stage === 'masters');
  let currentMaster = null;
  if (ctx.masterAssetId) currentMaster = masterAssets.find(asset => asset.id === ctx.masterAssetId) ?? null;
  if (!currentMaster && ctx.master) currentMaster = masterAssets.find(asset => asset.localPath === ctx.master) ?? null;
  if (!currentMaster && masterAssets.length) currentMaster = masterAssets.slice().sort(compareMasterNewest)[0];
  const historyMasters = masterAssets.filter(asset => asset !== currentMaster).sort(compareMasterNewest);
  const masterItems = currentMaster ? [{
    kind: 'master', current: true, asset: currentMaster,
    publishPath: ctx.master && ctx.master !== currentMaster.localPath ? ctx.master : null,
  }] : [];
  const masterHistoryItems = historyMasters.map(asset => ({ kind: 'master', current: false, asset }));
  const masterStage = {
    id: 'masters',
    label: '成片交付',
    count: masterItems.length,
    countLabel: masterItems.length ? '1 个当前成片' : '0 件',
    note: historyMasters.length ? '另有 ' + historyMasters.length + ' 个历史版本已折叠' : '',
    groups: masterItems.length ? [{ id: 'current-master', label: '当前成片（1）', type: 'master', items: masterItems }] : [],
    history: historyMasters.length ? {
      label: '历史成片（' + historyMasters.length + ' 个版本），展开可查看',
      count: historyMasters.length,
      items: masterHistoryItems,
    } : null,
  };

  // ---- other ---------------------------------------------------------------------------------------
  const otherAssets = list.filter(asset => classifyAsset(asset).stage === 'other');
  const otherStage = {
    id: 'other',
    label: '其他',
    count: otherAssets.length,
    countLabel: otherAssets.length + ' 件',
    note: '',
    groups: otherAssets.length ? [{ id: 'other', label: '其他文件（' + otherAssets.length + '）', type: 'media', items: otherAssets.map(asset => ({ kind: 'asset', asset })) }] : [],
    history: null,
  };

  return { totalRegistered: all.length, stages: [referenceStage, shotStage, audioStage, masterStage, otherStage] };
}
