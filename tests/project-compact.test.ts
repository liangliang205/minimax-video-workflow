import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compactProject, pruneRollingDraftMasters } from '../src/engine/project-compact.js';
import { ProjectStore } from '../src/engine/project-store.js';
import { RELEASE_LOG, serializeReleaseRecords } from '../src/engine/script-history.js';
import type { WorkflowState } from '../src/engine/workflow-state.js';
import { readManifest, registerAsset, resolveAsset } from '../src/storage/asset-manifest.js';

const tempDirs: string[] = [];

function makeTempProject(): { root: string; store: ProjectStore; state: WorkflowState } {
  const root = mkdtempSync(join(tmpdir(), 'mvw-compact-'));
  tempDirs.push(root);
  for (const dir of [
    'exports/history',
    'assets/shots/history',
    'assets/audio/r5',
    'assets/anchors',
    'assets/interpolate/history',
    'composition/assets/shots',
    'composition/assets/fonts',
    'shots/s01/code/assets/fonts',
    'shots/s02/code/assets/fonts',
    'ledger',
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }

  const big = (fill: string, kb: number) => Buffer.alloc(kb * 1024, fill);

  // Master & history
  const masterBuf = big('M', 512);
  writeFileSync(join(root, 'exports/master.mp4'), masterBuf);
  writeFileSync(join(root, 'exports/master.rendered.mp4'), big('R', 400));
  writeFileSync(join(root, 'exports/history/master-r15.mp4'), masterBuf); // exact duplicate of master.mp4
  writeFileSync(join(root, 'exports/history/master-r10.mp4'), big('P', 300)); // published release (must stay!)
  writeFileSync(join(root, 'exports/history/master-r11.mp4'), big('D', 300)); // unpublished draft
  writeFileSync(join(root, 'exports/history/master-r12.mp4'), big('E', 300)); // unpublished draft
  writeFileSync(join(root, 'exports/cover_16x9.jpg'), big('C', 20));

  // Shots & history
  const s01Buf = big('1', 256);
  writeFileSync(join(root, 'assets/shots/s01.mp4'), s01Buf);
  writeFileSync(join(root, 'assets/shots/history/shot-s01-1.mp4'), big('H', 200));
  writeFileSync(join(root, 'assets/shots/history/shot-s01-2.mp4'), big('I', 200));
  writeFileSync(join(root, 'composition/assets/shots/s01.mp4'), s01Buf);

  // Fonts duplicated across shots + composition
  const fontBuf = big('F', 300);
  writeFileSync(join(root, 'shots/s01/code/assets/fonts/NotoSans.otf'), fontBuf);
  writeFileSync(join(root, 'shots/s02/code/assets/fonts/NotoSans.otf'), fontBuf);
  writeFileSync(join(root, 'composition/assets/fonts/NotoSans.otf'), fontBuf);
  writeFileSync(join(root, 'shots/s01/code/index.html'), '<html></html>');

  // Audio active + old round
  writeFileSync(join(root, 'assets/audio/mix.wav'), big('A', 120));
  writeFileSync(join(root, 'assets/audio/subtitles.srt'), '1\n00:00:00,000 --> 00:00:01,000\nhello\n');
  writeFileSync(join(root, 'assets/audio/r5/old-dialogue.wav'), big('O', 350));

  // Anchors
  writeFileSync(join(root, 'assets/anchors/hero.png'), big('K', 40));

  // Register manifest entries
  registerAsset(root, { id: 'master-r15', localPath: 'exports/history/master-r15.mp4', kind: 'master' });
  registerAsset(root, { id: 'master-r11', localPath: 'exports/history/master-r11.mp4', kind: 'master' });
  registerAsset(root, { id: 'shot-s01-1', localPath: 'assets/shots/history/shot-s01-1.mp4', kind: 'shot' });
  registerAsset(root, { id: 'shot-s01-2', localPath: 'assets/shots/history/shot-s01-2.mp4', kind: 'shot' });
  registerAsset(root, { id: 'hero-anchor', localPath: 'assets/anchors/hero.png', kind: 'anchor' });

  // Published release record for r10
  writeFileSync(
    join(root, RELEASE_LOG),
    serializeReleaseRecords([
      {
        schema_version: 1,
        release_id: 'rel-10',
        revision: 10,
        script_commit: 'aaaaaaa',
        script_sha256: '0'.repeat(64),
        output_path: 'exports/master.mp4',
        archive_path: 'exports/history/master-r10.mp4',
        sha256: '1'.repeat(64),
        bytes: 300 * 1024,
        published_at: '2026-12-16T00:00:00.000Z',
        recorded_at: '2026-12-16T00:00:00.000Z',
        source: 'release',
      },
    ]),
  );

  const state: WorkflowState = {
    stage: 'released',
    initMode: 'm4_default',
    index: 0,
    revision: 15,
    serial: 1,
    autoApprove: false,
    shots: { s01: { attempt: 3, file: 'assets/shots/s01.mp4' } },
    anchors: { hero: 'assets/anchors/hero.png' },
    voices: {},
    imageQueue: [],
    audio: { mix: 'assets/audio/mix.wav', subtitles: 'assets/audio/subtitles.srt' },
    explicitRequests: {
      vsrShots: [],
      upscale2k: false,
      interpolateShots: [],
      interpolateMaster: false,
      interpolateMultiplier: 2,
    },
    master: 'exports/master.mp4',
    masterAssetId: 'master-r15',
    output: 'exports/master.mp4',
  };

  return { root, store: new ProjectStore(root, {} as never), state };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('project-compact', () => {
  it('L1 dry-run previews without modifying disk, then lossless L1 deletes rendered temp and hard-links duplicates', () => {
    const { root, store, state } = makeTempProject();
    const preview = compactProject(store, state, { level: 'l1', dryRun: true });
    expect(preview.dryRun).toBe(true);
    expect(preview.deletedFiles).toBe(1); // master.rendered.mp4
    expect(preview.dedupedFiles).toBeGreaterThanOrEqual(2); // dup font + dup comp s01 (never links mutable master.mp4 to history)
    expect(existsSync(join(root, 'exports/master.rendered.mp4'))).toBe(true);

    const applied = compactProject(store, state, { level: 'l1', dryRun: false });
    expect(applied.dryRun).toBe(false);
    expect(applied.reclaimedBytes).toBeGreaterThan(700 * 1024);
    expect(existsSync(join(root, 'exports/master.rendered.mp4'))).toBe(false);
    // All deduplicated paths remain readable, AND history master stays isolated from mutable master.mp4!
    expect(existsSync(join(root, 'exports/master.mp4'))).toBe(true);
    expect(existsSync(join(root, 'exports/history/master-r15.mp4'))).toBe(true);
    expect(statSync(join(root, 'exports/master.mp4')).ino)
      .not.toBe(statSync(join(root, 'exports/history/master-r15.mp4')).ino);
    expect(existsSync(join(root, 'shots/s02/code/assets/fonts/NotoSans.otf'))).toBe(true);
    expect(statSync(join(root, 'shots/s01/code/assets/fonts/NotoSans.otf')).ino)
      .toBe(statSync(join(root, 'shots/s02/code/assets/fonts/NotoSans.otf')).ino);
  });

  it('L2 keepShotHistory groups hyphenated shot IDs accurately from the right without cross-shot misgrouping', () => {
    const { root, store, state } = makeTempProject();
    // Add 2 unselected history takes for each of 3 hyphenated shot IDs
    const addTake = (name: string, mtimeOffsetSec: number) => {
      const p = join(root, 'assets/shots/history', name);
      writeFileSync(p, Buffer.alloc(64 * 1024, name.charCodeAt(name.length - 5)));
      const t = new Date(Date.now() + mtimeOffsetSec * 1000);
      utimesSync(p, t, t);
    };
    addTake('shot-scene-01-1.mp4', -20);
    addTake('shot-scene-01-2.mp4', -10);
    addTake('shot-scene-02-1.mp4', -18);
    addTake('shot-scene-02-2.mp4', -8);
    addTake('shot-hero-close-1.mp4', -15);
    addTake('shot-hero-close-2.mp4', -5);

    compactProject(store, state, { level: 'l2', dryRun: false, keepShotHistory: 1 });
    // Oldest take of each hyphenated shot is deleted; newest take of each shot is preserved!
    expect(existsSync(join(root, 'assets/shots/history/shot-scene-01-1.mp4'))).toBe(false);
    expect(existsSync(join(root, 'assets/shots/history/shot-scene-01-2.mp4'))).toBe(true);
    expect(existsSync(join(root, 'assets/shots/history/shot-scene-02-1.mp4'))).toBe(false);
    expect(existsSync(join(root, 'assets/shots/history/shot-scene-02-2.mp4'))).toBe(true);
    expect(existsSync(join(root, 'assets/shots/history/shot-hero-close-1.mp4'))).toBe(false);
    expect(existsSync(join(root, 'assets/shots/history/shot-hero-close-2.mp4'))).toBe(true);
  });

  it('L2 blocks unreleased projects unless allowUnreleased is set, protects published & active files, and soft-prunes manifest', () => {
    const { root, store, state } = makeTempProject();
    state.stage = 'shots';
    expect(() => compactProject(store, state, { level: 'l2', dryRun: false })).toThrow(/COMPACT_NOT_RELEASED/);

    state.stage = 'released';
    const res = compactProject(store, state, { level: 'l2', dryRun: false });
    expect(res.reclaimedBytes).toBeGreaterThan(1500 * 1024);

    // Protected files MUST survive
    expect(existsSync(join(root, 'exports/master.mp4'))).toBe(true);
    expect(existsSync(join(root, 'exports/history/master-r15.mp4'))).toBe(true); // masterAssetId
    expect(existsSync(join(root, 'exports/history/master-r10.mp4'))).toBe(true); // published release
    expect(existsSync(join(root, 'exports/cover_16x9.jpg'))).toBe(true);
    expect(existsSync(join(root, 'assets/shots/s01.mp4'))).toBe(true);
    expect(existsSync(join(root, 'assets/audio/mix.wav'))).toBe(true);
    expect(existsSync(join(root, 'assets/audio/subtitles.srt'))).toBe(true);
    expect(existsSync(join(root, 'assets/anchors/hero.png'))).toBe(true);

    // Unpublished drafts, old shot history, old audio round, composition staging are removed
    expect(existsSync(join(root, 'exports/history/master-r11.mp4'))).toBe(false);
    expect(existsSync(join(root, 'exports/history/master-r12.mp4'))).toBe(false);
    expect(existsSync(join(root, 'assets/shots/history/shot-s01-1.mp4'))).toBe(false);
    expect(existsSync(join(root, 'assets/shots/history/shot-s01-2.mp4'))).toBe(false);
    expect(existsSync(join(root, 'assets/audio/r5/old-dialogue.wav'))).toBe(false);
    expect(existsSync(join(root, 'composition/assets/shots/s01.mp4'))).toBe(false);

    // Manifest retains pruned entries with prunedAt & prunedLevel; resolveAsset raises ASSET_PRUNED
    const manifest = readManifest(root);
    expect(manifest.assets['master-r11']?.prunedLevel).toBe('l2');
    expect(manifest.assets['master-r11']?.prunedAt).toBeTruthy();
    expect(manifest.assets['shot-s01-1']?.prunedLevel).toBe('l2');
    expect(manifest.assets['hero-anchor']?.prunedAt).toBeUndefined();
    expect(() => resolveAsset(root, 'master-r11')).toThrow(/ASSET_PRUNED/);
  });

  it('L3 cold archive removes rendered shot MP4s while keeping final master, anchors, and code sources', () => {
    const { root, store, state } = makeTempProject();
    compactProject(store, state, { level: 'l3', dryRun: false });
    expect(existsSync(join(root, 'assets/shots/s01.mp4'))).toBe(false);
    expect(existsSync(join(root, 'exports/master.mp4'))).toBe(true);
    expect(existsSync(join(root, 'exports/history/master-r10.mp4'))).toBe(true);
    expect(existsSync(join(root, 'shots/s01/code/index.html'))).toBe(true);
    expect(readFileSync(join(root, 'shots/s01/code/index.html'), 'utf8')).toBe('<html></html>');
  });

  it('pruneRollingDraftMasters keeps latest N unpublished drafts plus all published releases', () => {
    const { root, store, state } = makeTempProject();
    writeFileSync(join(root, 'exports/history/master-r13.mp4'), Buffer.alloc(64 * 1024, 'X'));
    const pruned = pruneRollingDraftMasters(store, state, 1);
    expect(pruned.files).toBe(2); // r11, r12, r13 are 3 unpublished -> keep 1, prune 2
    expect(existsSync(join(root, 'exports/history/master-r10.mp4'))).toBe(true); // published
    expect(existsSync(join(root, 'exports/history/master-r15.mp4'))).toBe(true); // masterAssetId
  });
});
