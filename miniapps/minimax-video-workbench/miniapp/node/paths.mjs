import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';

export class PathError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Resolve `relativePath` strictly inside `root`; rejects absolute paths, traversal and symlink escapes. */
export async function resolveInside(root, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) throw new PathError('INVALID_PATH', 'Path is required');
  if (isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath) || relativePath.includes('\\')) {
    throw new PathError('PATH_OUTSIDE_PROJECT', 'Absolute or backslash paths are refused');
  }
  const realRoot = await realpath(resolve(root));
  const candidate = resolve(realRoot, relativePath);
  if (candidate !== realRoot && !candidate.startsWith(realRoot + sep)) {
    throw new PathError('PATH_OUTSIDE_PROJECT', 'Path escapes the project directory');
  }
  const actual = await realpath(candidate);
  if (actual !== realRoot && !actual.startsWith(realRoot + sep)) {
    throw new PathError('PATH_OUTSIDE_PROJECT', 'Resolved path escapes the project directory');
  }
  const info = await stat(actual);
  if (!info.isFile()) throw new PathError('NOT_A_FILE', 'Not a file');
  return { path: actual, size: info.size };
}

/** Parse a single `bytes=` range; returns null for a full read. */
export function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (match[1] === '' && match[2] === '')) throw new PathError('RANGE_NOT_SATISFIABLE', 'Malformed range');
  let start;
  let end;
  if (match[1] === '') {
    const length = Number(match[2]);
    if (!Number.isInteger(length) || length <= 0) throw new PathError('RANGE_NOT_SATISFIABLE', 'Malformed range');
    start = Math.max(0, size - length);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Number(match[2]);
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= size) {
    throw new PathError('RANGE_NOT_SATISFIABLE', 'Range is outside the file');
  }
  return { start, end: Math.min(end, size - 1) };
}

export const MEDIA_TYPES = {
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.srt': 'text/plain; charset=utf-8', '.vtt': 'text/vtt; charset=utf-8', '.json': 'application/json; charset=utf-8',
};

export function mediaType(path) {
  const dot = path.lastIndexOf('.');
  return MEDIA_TYPES[path.slice(dot).toLowerCase()] ?? null;
}

/** Send a file honouring a single HTTP Range request. */
export async function sendFile(request, response, path, size, type) {
  let range = null;
  try {
    range = parseRange(request.headers.range, size);
  } catch (error) {
    response.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: error.code }));
    return;
  }
  const head = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (range) {
    response.writeHead(206, { ...head, 'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Content-Length': String(range.end - range.start + 1) });
    await pipeline(createReadStream(path, { start: range.start, end: range.end }), response);
    return;
  }
  response.writeHead(200, { ...head, 'Content-Length': String(size) });
  await pipeline(createReadStream(path), response);
}

export function joinUrl(base, path) { return join(base, path); }
