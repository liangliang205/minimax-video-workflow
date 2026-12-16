/**
 * Build the shot segments of the compact film timeline from per-shot progress steps.
 * When the delivered composition timeline is available it decides order and screen time;
 * otherwise the shot steps keep their own order with equal 1s durations.
 */
export function buildProgressTimeline(shotSteps, media, statusLabels = {}) {
  const steps = Array.isArray(shotSteps) ? shotSteps.filter(step => step && step.shotId) : [];
  const mediaSegments = media && Array.isArray(media.segments) ? media.segments : [];
  if (mediaSegments.length) {
    const byShot = new Map(steps.map(step => [step.shotId, step]));
    const segments = mediaSegments.map(segment => {
      const step = byShot.get(segment.shotId);
      const status = step ? step.status : 'pending';
      return {
        shotId: segment.shotId,
        startSec: segment.startSec,
        endSec: segment.endSec,
        durationSec: segment.durationSec,
        status,
        statusLabel: statusLabels[status] ?? '',
        title: step?.title ? step.title : '镜头 ' + segment.shotId,
        label: segment.shotId,
      };
    });
    return { segments, totalSec: Number(media.totalSec) || segments.reduce((max, s) => Math.max(max, Number(s.endSec) || 0), 0) };
  }
  let cursor = 0;
  const segments = steps.map(step => {
    const startSec = cursor;
    cursor += 1;
    return {
      shotId: step.shotId, startSec, endSec: cursor, durationSec: 1,
      status: step.status, statusLabel: statusLabels[step.status] ?? '', title: step.title || ('镜头 ' + step.shotId), label: step.shotId,
    };
  });
  return { segments, totalSec: Math.max(1, cursor) };
}

/**
 * Segments for the director's shot order: the same delivery-order timeline, using each shot's label/name when known.
 */
export function buildShotOrderTimeline(shots, media) {
  const list = Array.isArray(shots) ? shots.filter(shot => shot && shot.id) : [];
  const mediaSegments = media && Array.isArray(media.segments) ? media.segments : [];
  if (mediaSegments.length) {
    const byId = new Map(list.map(shot => [shot.id, shot]));
    const segments = mediaSegments.map(segment => ({
      shotId: segment.shotId,
      startSec: segment.startSec,
      endSec: segment.endSec,
      durationSec: segment.durationSec,
      title: byId.get(segment.shotId)?.label ?? ('镜头 ' + segment.shotId),
    }));
    return { segments, totalSec: Number(media.totalSec) || segments.reduce((max, s) => Math.max(max, Number(s.endSec) || 0), 0) };
  }
  let cursor = 0;
  const segments = list.map(shot => {
    const duration = Number(shot.duration) || 1;
    const startSec = cursor;
    cursor += duration;
    return { shotId: shot.id, startSec, endSec: cursor, durationSec: duration, title: shot.label };
  });
  return { segments, totalSec: Math.max(1, cursor) };
}

/**
 * Text for one readable index row under the timeline: label, shot id and its start–end on the film.
 */
export function shotIndexRowText(shot, segment, clock) {
  const format = typeof clock === 'function' ? clock : value => String(value);
  return (shot?.label ?? ('镜头 ' + segment.shotId)) + ' · 镜头 ' + segment.shotId + ' · ' + format(segment.startSec) + '–' + format(segment.endSec);
}
