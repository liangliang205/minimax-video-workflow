import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, relative, sep } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { zodJson } from '../schemas/json-schema.js';
import { projectSchema } from '../schemas/project.js';
import { H3_MODEL_MATRIX, imageRequestSchema, validateVideoSpec, type Script, type Shot } from '../schemas/script.js';
import type { Providers } from '../schemas/providers.js';
import { renderHtml, renderMarkdown } from '../init-stage/doc-renderer.js';
import { gitCommit } from '../storage/git.js';
import { registerAsset, readManifest } from '../storage/asset-manifest.js';
import { appendLesson, findLessons } from '../storage/knowledge-base.js';
import { atomicWrite, sha256, WorkflowError } from '../storage/fs-store.js';
import { SpendGuard, readJobs, totalSpent } from '../guards/spend-guard.js';
import { requireExplicit } from '../guards/explicit-gate.js';
import { requiresScriptSync } from '../guards/feedback-sync.js';
import { checkedSpeechLines } from '../guards/narration.js';
import { validatePrompt } from '../guards/prompt-gate.js';
import { HybridProvider } from '../minimax/hybrid-provider.js';
import { MediaTools } from './media.js';
import { ProjectStore } from './project-store.js';
import {
  decisionSchema, humanStages, submitSchemas, workerSet,
  type Decision, type Stage, type TicketStage, type WorkerStage, type WorkflowState, type ShotRuntime,
} from './workflow-state.js';
import {
  generateImage, pollVideo, prepareReview, regenerateVideo, renderCode, renderResolution, shotAssetId, shotResolution, shotVideoModel, shotVideoRatio, submitVideo, videoPromptFrames, type WorkerContext,
} from './video-workers.js';
import { alignSubtitles, buildDialogue, buildMusic } from './audio-workers.js';
import { hostWork, importHostWork } from './host-work.js';

const aims: Record<TicketStage, string> = {
  host_media: '使用 MiniMax Code 已授权的宿主工具，或提交本地现成素材。完成后将文件登记到当前工单。',
  script_author: '按创意简报编写可通过五维核对的唯一剧本。全片旁白使用同一个 TTS 音色，角色对白单独标记。',
  script_sync: '将导演意见回写剧本并递增版本。',
  script_sync_from_md: '同步导演稿修改及批注，递增剧本版本。',
  references_author: '登记或生成定妆图，并绑定音色。全片旁白必须绑定同一 voice_id。',
  video_prompt: '按照分镜验收条件编写 H3 提示词；项目或剧本未指定分辨率时，同时选择该镜头的生成分辨率（见 context.allowedResolutions）。',
  code_video_author: '在指定目录编写独立 HyperFrames 镜头。',
  shot_review: '观看完整视频与关键帧，逐项核对验收条件。',
  master_composition: '按核准的剪辑区间、音轨和字幕编写总剪辑。',
};

const startShot = (shot: Shot): Stage => shot.engine === 'h3_video' ? 'video_prompt' : 'code_video_author';

function runtimeFor(state: WorkflowState, id: string): ShotRuntime {
  if (!Object.hasOwn(state.shots, id)) Object.defineProperty(state.shots, id, {
    value: { attempt: 1 }, enumerable: true, writable: true, configurable: true,
  });
  return state.shots[id];
}

function snapshot(state: WorkflowState, script?: Script, blocked = false) {
  const pre = /^(script|references|images)/.test(state.stage);
  const audio = ['vsr', 'interpolate', 'tts', 'bgm', 'asr'].includes(state.stage);
  const master = ['master_composition', 'master_render', 'upscale', 'interpolate_master'].includes(state.stage);
  const step = (title: string, stage: string, active: boolean, done: boolean, shotId?: string) => ({
    title, stage, status: active ? blocked ? 'blocked' : 'in_progress' : done ? 'done' : 'pending',
    ...(shotId ? { shotId } : {}),
  });
  return [
    step('剧本', 'script', state.stage.startsWith('script'), !state.stage.startsWith('script')),
    step('定妆与音色', 'references', /^(references|images)/.test(state.stage), !pre),
    ...(script?.shots ?? []).map((shot, index) => step('镜头 ' + shot.shot_id, 'shot', !pre && index === state.index, index < state.index, shot.shot_id)),
    step('音频与字幕', 'audio', audio, master || ['release_checkpoint', 'released'].includes(state.stage)),
    step('总剪辑', 'master', master, ['release_checkpoint', 'released'].includes(state.stage)),
    step('交付', 'release', state.stage === 'release_checkpoint', state.stage === 'released'),
  ];
}

function checkpointReviewFiles(state: WorkflowState, shotId?: string) {
  const directorScript = { label: '导演稿', localPath: 'script.md' };
  switch (state.stage) {
    case 'script_checkpoint':
      return [directorScript];
    case 'references_checkpoint':
      return [directorScript, ...Object.entries(state.anchors).map(([id, localPath]) => ({ label: '定妆参考 ' + id, localPath }))];
    case 'human_checkpoint': {
      const shot = shotId ? state.shots[shotId] : undefined;
      return [
        ...(shot?.file ? [{ label: '待审镜头 ' + shotId, localPath: shot.file }] : []),
        ...(shot?.frames ?? []).map((localPath, index) => ({ label: '质检帧 ' + (index + 1), localPath })),
      ];
    }
    case 'release_checkpoint': {
      const localPath = state.output ?? state.master;
      return localPath ? [{ label: '待发布成片', localPath }] : [];
    }
    default:
      return [];
  }
}

function ticketId(state: WorkflowState, stage: string, edit?: string) {
  const hash = sha256([state.serial, state.revision, state.index, stage, edit].join(':'));
  return hash.slice(0, 8) + '-' + hash.slice(8, 12) + '-4' + hash.slice(13, 16) + '-8' + hash.slice(17, 20) + '-' + hash.slice(20, 32);
}

function unknownJobs(store: ProjectStore) {
  return readJobs(store.root).filter(job => job.status === 'unknown' || job.status === 'submitting');
}

function expectStage(state: WorkflowState, stage: Stage) {
  if (state.stage !== stage) throw new WorkflowError('STAGE_MISMATCH', 'Expected ' + stage + ', current stage is ' + state.stage);
}

function existingFile(store: ProjectStore, path: string, prefix?: string) {
  const absolute = store.path(path);
  const file = relative(store.root, absolute).split(sep).join('/');
  if ((prefix && !file.startsWith(prefix)) || !existsSync(absolute) || !statSync(absolute).isFile()) {
    throw new WorkflowError('INVALID_INPUT_FILE', path);
  }
  return file;
}

/** Stage after every shot is approved: pending explicit post-processors first, then audio. */
function postShotStage(state: WorkflowState): Stage {
  if (state.explicitRequests.vsrShots.some(id => !state.shots[id]?.vsr)) return 'vsr';
  if (state.explicitRequests.interpolateShots.some(id => !state.shots[id]?.interpolated)) return 'interpolate';
  return 'tts';
}

function advance(state: WorkflowState, script: Script) {
  const next = script.shots[++state.index];
  state.stage = next ? startShot(next) : postShotStage(state);
}

function approveShot(state: WorkflowState, script: Script, range: { in: number; out: number }) {
  const shot = script.shots[state.index];
  const runtime = runtimeFor(state, shot.shot_id);
  if (!runtime.review?.videoReviewed || !runtime.review.framesReviewed || !runtime.probe) {
    throw new WorkflowError('REVIEW_INCOMPLETE', 'Both video and frames need review');
  }
  if (!(range.in >= 0 && range.in < range.out && range.out <= runtime.probe.duration)) {
    throw new WorkflowError('INVALID_TRIM', 'Require 0 <= in < out <= measured duration');
  }
  runtime.range = { in: range.in, out: range.out };
  if (script.shots.slice(state.index + 1).some(next => next.continuity.mode === 'tail_frame' &&
      next.continuity.from_shot_id === shot.shot_id)) state.stage = 'tail';
  else advance(state, script);
}

function autoAdvance(state: WorkflowState, script?: Script) {
  if (!state.autoApprove || !script) return;
  if (state.stage === 'script_checkpoint') state.stage = 'references_author';
  else if (state.stage === 'references_checkpoint') state.stage = startShot(script.shots[0]);
  else if (state.stage === 'human_checkpoint') {
    const candidate = runtimeFor(state, script.shots[state.index].shot_id);
    if (candidate.review?.videoReviewed && candidate.review.framesReviewed && !candidate.review.issues.length) {
      approveShot(state, script, { in: 0, out: candidate.probe!.duration });
    }
  }
}

export class Orchestrator {
  readonly provider: HybridProvider;
  readonly media: MediaTools;

  constructor(readonly config: Providers, dependencies: ConstructorParameters<typeof HybridProvider>[1] = {}) {
    this.provider = new HybridProvider(config.minimax, dependencies);
    this.media = new MediaTools(config.tools, dependencies.exec);
  }

  async projectInit(root: string, rawProject: unknown, sourceBrief?: string, script?: unknown, mode?: WorkflowState['initMode']) {
    const project = projectSchema.parse({
      initMode: script === undefined ? 'm4_default' : 'external_script', ...(rawProject as object),
      ...(mode === undefined ? {} : { initMode: mode }),
    });
    if (script !== undefined && project.initMode !== 'external_script') {
      throw new WorkflowError('SCRIPT_INIT_MODE_MISMATCH', 'Use external_script for an initial imported script');
    }
    const brief = sourceBrief ?? project.brief;
    const state: WorkflowState = {
      stage: script !== undefined ? 'script_checkpoint' : 'script_author',
      initMode: project.initMode, index: 0, revision: 0, serial: 0, autoApprove: project.autoApprove,
      ...(brief === undefined ? {} : { briefSha256: sha256(brief) }),
      shots: {}, anchors: {}, voices: {}, imageQueue: [], audio: {},
      explicitRequests: { vsrShots: [], upscale2k: false, interpolateShots: [], interpolateMaster: false, interpolateMultiplier: 2 },
    };
    const store = new ProjectStore(root, this.config);
    store.init(project, state, brief, script);
    if (script !== undefined && state.autoApprove) {
      autoAdvance(state, store.script(state));
      store.save(state, 'Record initial script checkpoint');
    }
    return this.status(root);
  }

  status(root: string) {
    const store = new ProjectStore(root, this.config);
    return store.lock(() => this.describe(store, store.state()));
  }

  private describe(store: ProjectStore, state: WorkflowState) {
    const script = store.script(state);
    const unknown = unknownJobs(store);
    const blocker = store.dirty(state).dirty ? 'HUMAN_DOC_EDIT_DETECTED' : unknown.length ? 'UNKNOWN_JOB_LOCKED' :
      humanStages.has(state.stage) ? 'BLOCKED_BY_HUMAN_CHECKPOINT' : undefined;
    const shotId = script?.shots[state.index]?.shot_id;
    return {
      stage: state.stage, revision: state.revision, serial: state.serial, active_shot_id: shotId,
      reviewFiles: checkpointReviewFiles(state, shotId),
      stepsSnapshot: snapshot(state, script, Boolean(blocker)), blocker,
      unknownJobs: unknown.map(({ jobId, targetId, kind }) => ({ jobId, targetId, kind })),
      estimatedCost: totalSpent(store.root) + (state.hostEstimatedSpend ?? 0), budgetCap: store.project().budgetCap ?? null,
      generationMode: this.config.generationMode,
      assetCount: Object.keys(readManifest(store.root).assets).length,
      autoApprove: state.autoApprove, master: state.master, output: state.output, explicitRequests: state.explicitRequests,
    };
  }

  private ticket(store: ProjectStore, state: WorkflowState, stage: TicketStage, script?: Script,
    edit?: ReturnType<ProjectStore['dirty']>) {
    const shot = script?.shots[state.index];
    const runtime = shot && state.shots[shot.shot_id];
    const project = store.project();
    const context: Record<string, unknown> = { scriptRevision: state.revision };
    if (stage.startsWith('script')) Object.assign(context, { project, brief: store.brief(state), script, feedback: state.feedback });
    if (edit) Object.assign(context, { diff: edit.diff, markdown: edit.markdown, currentSha256: edit.sha256 });
    if (stage === 'references_author') Object.assign(context, { anchors: script?.anchors, styleBible: script?.global.style_bible });
    if (shot && ['video_prompt', 'code_video_author', 'shot_review'].includes(stage)) {
      const model = shotVideoModel(shot, project, this.config);
      const chosen = shot.engine === 'h3_video' ? shotResolution(shot, runtime, project) : undefined;
      const resolution = shot.engine === 'h3_video' ? chosen : project.resolution ?? this.config.minimax.video.defaultResolution;
      Object.assign(context, { shot, styleBible: script?.global.style_bible, aspectRatio: project.aspectRatio,
        resolution, anchors: shot.anchor_refs.map(id => ({ id, localPath: state.anchors[id] })),
        tailFrame: shot.continuity.mode === 'tail_frame' ? state.shots[shot.continuity.from_shot_id!]?.tail : undefined,
        lessons: findLessons(store.root, { shotId: shot.shot_id }),
      });
      if (shot.engine === 'h3_video') {
        Object.assign(context, { model });
        if (stage === 'video_prompt') Object.assign(context, {
          allowedResolutions: H3_MODEL_MATRIX[model].resolutions,
          resolutionRequired: chosen === undefined,
        });
      }
      if (stage === 'code_video_author') context.directory = 'shots/' + shot.shot_id + '/code/';
      if (stage === 'shot_review') Object.assign(context, {
        video: runtime?.videoRef, localVideo: runtime?.file, frames: runtime?.frames, probe: runtime?.probe,
      });
      if (stage === 'shot_review' && runtime?.file) Object.assign(context, {
        reviewSource: runtime.videoRef ? 'minimax_file' : 'local',
        localVideoPath: store.path(runtime.file),
        localFramePaths: (runtime.frames ?? []).map(path => store.path(path)),
      });
    }
    if (stage === 'master_composition' && script) Object.assign(context, {
      entryHtml: 'composition/master.html', timeline: this.timeline(state, script), audio: state.audio, postProduction: script.post_production,
      aspectRatio: project.aspectRatio, resolution: project.resolution ?? this.config.minimax.video.defaultResolution,
    });
    return {
      ticketId: ticketId(state, stage, edit?.sha256), role: stage, aim: aims[stage],
      stepsSnapshot: snapshot(state, script, Boolean(edit)), scriptRevision: state.revision || undefined,
      shotId: shot?.shot_id, context, outputSchema: zodJson(submitSchemas[stage]),
    };
  }

  private nextResult(store: ProjectStore, state: WorkflowState) {
    const script = store.script(state);
    const dirty = store.dirty(state);
    if (dirty.dirty) {
      const ticket = this.ticket(store, state, 'script_sync_from_md', script, dirty);
      return { code: 'HUMAN_DOC_EDIT_DETECTED', ticket, diff: dirty.diff, stepsSnapshot: ticket.stepsSnapshot };
    }
    const status = this.describe(store, state);
    if (status.unknownJobs.length) return { code: 'UNKNOWN_JOB_LOCKED', ...status };
    if (state.stage === 'script_author' && state.initMode === 'external_script') return { code: 'EXTERNAL_SCRIPT_REQUIRED', ...status };
    if (humanStages.has(state.stage)) return {
      code: 'BLOCKED_BY_HUMAN_CHECKPOINT', ...status,
      review: script ? state.shots[script.shots[state.index]?.shot_id]?.review : undefined,
    };
    const work = script && hostWork(this.context(store, state, script));
    if (work) {
      const ticket = this.ticket(store, state, 'host_media', script);
      Object.assign(ticket.context, {
        ...work, projectDir: store.root, claimed: state.hostClaim?.ticketId === ticket.ticketId,
        claimedTool: state.hostClaim?.ticketId === ticket.ticketId ? state.hostClaim.tool : undefined,
        providerPolicy: 'minimax_only',
        estimatedCost: status.estimatedCost, budgetCap: status.budgetCap,
      });
      return { code: 'TICKET_READY', ticket, stepsSnapshot: ticket.stepsSnapshot };
    }
    if (workerSet.has(state.stage)) return { code: 'WORKER_REQUIRED', operation: state.stage, ...status };
    if (state.stage === 'released') return { code: 'RELEASED', ...status };
    const ticket = this.ticket(store, state, state.stage as TicketStage, script);
    return { code: 'TICKET_READY', ticket, stepsSnapshot: ticket.stepsSnapshot };
  }

  next(root: string) {
    const store = new ProjectStore(root, this.config);
    return store.lock(() => this.nextResult(store, store.state()));
  }

  importScript(root: string, raw?: unknown, inputPath?: string) {
    const store = new ProjectStore(root, this.config);
    return store.lock(() => {
      const state = store.state();
      if (!['script_author', 'script_checkpoint'].includes(state.stage)) throw new WorkflowError('INIT_STAGE_CLOSED', 'Import is limited to the initial stage');
      const dirty = store.dirty(state);
      if (dirty.dirty) return this.nextResult(store, state);
      const project = { ...store.project(), initMode: 'external_script' as const };
      state.initMode = 'external_script';
      const candidate = inputPath ? parse(readFileSync(inputPath, 'utf8')) : raw;
      const validated = store.validate(candidate, project, state, store.brief(state));
      state.stage = 'script_checkpoint';
      state.serial++;
      autoAdvance(state, validated.script);
      store.writeScript(project, state, validated, dirty.exists ? dirty.sha256 : undefined);
      return this.nextResult(store, state);
    });
  }

  submit(root: string, id: string, result: unknown) {
    const store = new ProjectStore(root, this.config);
    return store.lock(async () => {
      const state = store.state();
      const script = store.script(state);
      const dirty = store.dirty(state);
      const work = !dirty.dirty && script ? hostWork(this.context(store, state, script)) : undefined;
      const stage = dirty.dirty ? 'script_sync_from_md' : work ? 'host_media' : state.stage;
      if (!Object.hasOwn(submitSchemas, stage)) throw new WorkflowError('NO_ACTIVE_TICKET', 'Current stage does not accept a submission');
      if (id !== ticketId(state, stage, dirty.dirty ? dirty.sha256 : undefined)) {
        throw new WorkflowError('STALE_TICKET', 'Request the current work ticket');
      }
      if (unknownJobs(store).length) throw new WorkflowError('UNKNOWN_JOB_LOCKED', 'Resolve the pending paid submission first');
      const shot = script?.shots[state.index];
      const runtime = shot && runtimeFor(state, shot.shot_id);
      switch (stage) {
        case 'host_media': {
          const submission = submitSchemas.host_media.parse(result);
          const task = work!;
          if ('claim' in submission) {
            if (task.kind === 'recover_video') throw new WorkflowError('HOST_RECOVERY_ONLY', 'Recover the existing task without submitting a new one');
            if (state.hostClaim?.ticketId === id) throw new WorkflowError('HOST_WORK_ALREADY_CLAIMED', 'Resume the existing host work without generating again');
            const estimated = (state.hostEstimatedSpend ?? 0) + task.estimate;
            const cap = store.project().budgetCap;
            if (cap !== undefined && totalSpent(store.root) + estimated > cap) {
              throw new WorkflowError('BUDGET_EXCEEDED', 'This host work would exceed the project budget estimate');
            }
            state.hostClaim = { ticketId: id, tool: submission.tool };
            state.hostEstimatedSpend = estimated;
            store.save(state, 'Claim host media work');
            return this.nextResult(store, state);
          }
          await importHostWork(this.context(store, state, script!), task, submission.assets);
          state.hostClaim = undefined;
          break;
        }
        case 'script_author':
        case 'script_sync':
        case 'script_sync_from_md': {
          const { script: revised } = submitSchemas[stage].parse(result);
          const project = store.project();
          const validated = store.validate(revised, project, state, store.brief(state));
          this.revise(state, script, validated.script, stage);
          state.serial++;
          autoAdvance(state, validated.script);
          store.writeScript(project, state, validated, dirty.exists ? dirty.sha256 : undefined);
          return this.nextResult(store, state);
        }
        case 'references_author':
          this.submitReferences(this.context(store, state, script!), submitSchemas.references_author.parse(result));
          break;
        case 'video_prompt': {
          const prompt = submitSchemas.video_prompt.parse(result);
          validatePrompt(prompt.prompt, script!, { shotId: shot!.shot_id });
          videoPromptFrames({ state, store }, shot!, prompt);
          const project = store.project();
          const route = shot!.video_route!;
          const model = shotVideoModel(shot!, project, this.config);
          const resolution = route.resolution_override ?? prompt.resolution ?? project.resolution;
          if (!resolution) {
            throw new WorkflowError('RESOLUTION_REQUIRED', `镜头 ${shot!.shot_id} 需要在视频提示词阶段选择分辨率：模型 ${model} 支持 ${H3_MODEL_MATRIX[model].resolutions.join(' / ')}`);
          }
          validateVideoSpec({ model, resolution, ratio: shotVideoRatio(shot!, project, model), duration: shot!.timing.duration_sec, mode: route.mode });
          runtime!.revision = state.revision;
          runtime!.prompt = prompt;
          state.stage = 'video_submit';
          break;
        }
        case 'code_video_author': {
          const code = submitSchemas.code_video_author.parse(result);
          code.entryHtml = existingFile(store, code.entryHtml, 'shots/' + shot!.shot_id + '/code/');
          if (extname(code.entryHtml) !== '.html') throw new WorkflowError('INVALID_INPUT_FILE', code.entryHtml);
          runtime!.code = code;
          state.stage = 'code_render';
          break;
        }
        case 'shot_review': {
          const review = submitSchemas.shot_review.parse(result);
          if (!review.videoReviewed || !review.framesReviewed) throw new WorkflowError('REVIEW_INCOMPLETE', 'Review video and screenshots first');
          runtime!.review = review;
          state.stage = 'human_checkpoint';
          break;
        }
        case 'master_composition': {
          const composition = submitSchemas.master_composition.parse(result);
          composition.entryHtml = existingFile(store, composition.entryHtml, 'composition/');
          if (composition.entryHtml !== 'composition/master.html') throw new WorkflowError('INVALID_INPUT_FILE', 'Use composition/master.html');
          composition.materials = composition.materials.map(path => existingFile(store, path));
          state.composition = composition;
          state.stage = 'master_render';
          break;
        }
      }
      state.serial++;
      autoAdvance(state, script);
      store.save(state, 'Accept ' + stage + ' ticket');
      return this.nextResult(store, state);
    });
  }

  private submitReferences(ctx: WorkerContext, submission: z.infer<typeof submitSchemas.references_author>) {
    const entities = new Map(ctx.script.anchors.entities.map(entity => [entity.anchor_id, entity]));
    const seen = new Set<string>();
    const validate = (id: string, voice: boolean) => {
      if (!entities.has(id) || (entities.get(id)!.kind === 'voice') !== voice || seen.has(id)) {
        throw new WorkflowError('INVALID_ANCHOR_BINDING', id);
      }
      seen.add(id);
    };
    const assets = submission.assets.map(item => {
      validate(item.anchorId, false);
      return { ...item, localPath: existingFile(ctx.store, item.localPath) };
    });
    const voices = submission.voices.map(item => {
      validate(item.anchorId, true);
      return item;
    });
    const images = submission.images.map(item => {
      validate(item.anchorId, false);
      imageRequestSchema.parse({ model: ctx.config.minimax.image.defaultModel, ...item.request });
      return item;
    });
    for (const entity of entities.values()) {
      if (seen.has(entity.anchor_id)) continue;
      if (entity.kind === 'voice' && entity.voice_spec?.voice_id) {
        voices.push({ anchorId: entity.anchor_id, voiceId: entity.voice_spec.voice_id });
        continue;
      }
      if (entity.required_for_generation) throw new WorkflowError('ANCHOR_REQUIRED', entity.anchor_id);
    }
    checkedSpeechLines(ctx.script, Object.fromEntries(voices.map(item => [item.anchorId, item.voiceId])));
    for (const item of assets) {
      const id = 'anchor-' + item.anchorId + '-r' + ctx.state.revision;
      const asset = registerAsset(ctx.store.root, { id, localPath: item.localPath, kind: 'anchor' });
      Object.defineProperty(ctx.state.anchors, item.anchorId, { value: asset.localPath, enumerable: true, configurable: true, writable: true });
    }
    for (const item of voices) Object.defineProperty(ctx.state.voices, item.anchorId, { value: item.voiceId, enumerable: true, configurable: true, writable: true });
    ctx.state.imageQueue = images;
    ctx.state.stage = images.length ? 'images' : 'references_checkpoint';
  }

  private revise(state: WorkflowState, old: Script | undefined, revised: Script, stage: Stage) {
    if (!old || ['script_author', 'script_checkpoint'].includes(state.stage)) {
      state.stage = 'script_checkpoint';
      return;
    }
    const oldPending = state.drainingVideo ??
      (state.stage === 'video_poll' && old.shots[state.index] ? {
        shot: old.shots[state.index], runtime: structuredClone(runtimeFor(state, old.shots[state.index].shot_id)),
      } : undefined);
    const globalChanged = JSON.stringify(old.global) !== JSON.stringify(revised.global);
    const anchorsChanged = JSON.stringify(old.anchors) !== JSON.stringify(revised.anchors);
    let earliest = 0;
    if (!globalChanged && !anchorsChanged) {
      while (earliest < revised.shots.length && JSON.stringify(old.shots[earliest]) === JSON.stringify(revised.shots[earliest])) earliest++;
    }
    if (stage === 'script_sync' && earliest >= revised.shots.length && old.shots.length === revised.shots.length) {
      throw new WorkflowError('SCRIPT_SYNC_REQUIRED', 'Update the affected shot or creative constraints before regeneration');
    }
    if (anchorsChanged || ['references_author', 'references_checkpoint', 'images'].includes(state.stage)) {
      state.anchors = {};
      state.voices = {};
      state.imageQueue = [];
      state.stage = 'references_author';
      state.index = 0;
    } else {
      state.index = Math.min(earliest, state.index);
      state.stage = state.index < revised.shots.length ? startShot(revised.shots[state.index]) : postShotStage(state);
    }
    for (const shot of revised.shots.slice(state.index)) {
      const previous = runtimeFor(state, shot.shot_id);
      state.shots[shot.shot_id] = { attempt: previous.attempt + 1 };
    }
    if (oldPending?.runtime.taskId) {
      state.drainingVideo = { ...oldPending, resumeStage: state.stage };
      state.stage = 'video_poll';
    }
    state.explicitRequests.vsrShots = state.explicitRequests.vsrShots.filter(id => revised.shots.some(shot => shot.shot_id === id));
    state.explicitRequests.interpolateShots = state.explicitRequests.interpolateShots.filter(id => revised.shots.some(shot => shot.shot_id === id));
    state.feedback = undefined;
    state.audio = {};
    state.composition = undefined;
    state.master = undefined;
    state.output = undefined;
  }

  private context(store: ProjectStore, state: WorkflowState, script: Script): WorkerContext {
    return { store, state, script, project: store.project(), provider: this.provider, media: this.media, config: this.config };
  }

  runWorkers(root: string, operation?: WorkerStage) {
    const store = new ProjectStore(root, this.config);
    return store.lock(async () => {
      const state = store.state();
      if (store.dirty(state).dirty || unknownJobs(store).length) return this.nextResult(store, state);
      if (operation === 'vsr') requireExplicit(state.explicitRequests.vsrShots.length > 0);
      if (operation === 'upscale') requireExplicit(state.explicitRequests.upscale2k);
      if (operation === 'interpolate') requireExplicit(state.explicitRequests.interpolateShots.length > 0);
      if (operation === 'interpolate_master') requireExplicit(state.explicitRequests.interpolateMaster);
      if (!workerSet.has(state.stage)) return this.nextResult(store, state);
      if (operation && operation !== state.stage) throw new WorkflowError('WORKER_NOT_READY', 'Current worker is ' + state.stage);
      const script = store.script(state)!;
      const ctx = this.context(store, state, script);
      const work = hostWork(ctx);
      if (work && (work.localWorker !== operation || !operation || state.hostClaim?.ticketId === ticketId(state, 'host_media'))) {
        return this.nextResult(store, state);
      }
      const shot = script.shots[state.index];
      const runtime = shot && runtimeFor(state, shot.shot_id);
      const stage = state.stage;
      switch (stage) {
        case 'images': await generateImage(ctx); break;
        case 'video_submit': await submitVideo(ctx, shot, runtime); break;
        case 'video_poll': {
          const draining = state.drainingVideo;
          if (!draining) {
            await pollVideo(ctx, shot, runtime);
            break;
          }
          const id = shotAssetId(draining.shot, draining.runtime) + '-superseded';
          const output = 'assets/shots/history/' + id + '.mp4';
          await pollVideo(ctx, draining.shot, draining.runtime, output);
          if (state.stage !== 'video_poll') {
            if (state.stage === 'media_qa') registerAsset(store.root, { id, localPath: output, kind: 'candidate' });
            state.stage = draining.resumeStage;
            state.drainingVideo = undefined;
          }
          break;
        }
        case 'code_render': await renderCode(ctx, shot, runtime); break;
        case 'media_qa': await prepareReview(ctx, shot, runtime); break;
        case 'video_regeneration': await regenerateVideo(ctx, shot, runtime); break;
        case 'tail': {
          const id = shotAssetId(shot, runtime);
          const output = store.path('assets/tails/' + id + '.png');
          await this.media.extractTail(store.path(runtime.file!), output, runtime.range!.out, runtime.range!.in);
          runtime.tail = registerAsset(store.root, { id: id + '-tail', kind: 'tail', localPath: output, derivedFrom: id }).localPath;
          advance(state, script);
          break;
        }
        case 'vsr': await this.vsr(ctx); break;
        case 'interpolate': await this.interpolate(ctx); break;
        case 'tts': await buildDialogue(ctx); break;
        case 'bgm': await buildMusic(ctx); break;
        case 'asr': await alignSubtitles(ctx); break;
        case 'master_render': await this.renderMaster(ctx); break;
        case 'upscale': await this.upscale(ctx); break;
        case 'interpolate_master': await this.interpolateMaster(ctx); break;
      }
      state.serial++;
      if (!store.dirty(state).dirty && !unknownJobs(store).length) autoAdvance(state, script);
      store.save(state, 'Complete worker ' + stage);
      return this.nextResult(store, state);
    });
  }

  humanDecide(root: string, raw: unknown, expectedSerial?: number) {
    const store = new ProjectStore(root, this.config);
    const decision = decisionSchema.parse(raw);
    return store.lock(() => {
      const state = store.state();
      if (expectedSerial !== undefined && state.serial !== expectedSerial) {
        throw new WorkflowError('APPROVAL_STALE', 'Project changed after the approval request');
      }
      const script = store.script(state);
      if (decision.type === 'resolve_unknown') this.resolveUnknown(store, state, decision);
      else {
        if (store.dirty(state).dirty || unknownJobs(store).length) {
          if (expectedSerial !== undefined) throw new WorkflowError('APPROVAL_STALE', 'Project is blocked and needs review again');
          return this.nextResult(store, state);
        }
        this.applyDecision(store, state, decision, script);
      }
      state.serial++;
      if (!store.dirty(state).dirty && !unknownJobs(store).length) autoAdvance(state, script);
      store.save(state, 'Record human decision ' + decision.type);
      return this.nextResult(store, state);
    });
  }

  private applyDecision(store: ProjectStore, state: WorkflowState, decision: Exclude<Decision, { type: 'resolve_unknown' }>, script?: Script) {
    const shot = script?.shots[state.index];
    switch (decision.type) {
      case 'approve_script': expectStage(state, 'script_checkpoint'); state.stage = 'references_author'; break;
      case 'approve_anchors':
      case 'approve_references': expectStage(state, 'references_checkpoint'); state.stage = startShot(script!.shots[0]); break;
      case 'approve_shot':
        expectStage(state, 'human_checkpoint');
        if (decision.shotId && decision.shotId !== shot?.shot_id) throw new WorkflowError('SHOT_MISMATCH', decision.shotId);
        approveShot(state, script!, decision);
        if (decision.enableAutoApprove !== undefined) state.autoApprove = decision.enableAutoApprove;
        break;
      case 'reject_shot': {
        expectStage(state, 'human_checkpoint');
        if (decision.shotId && decision.shotId !== shot?.shot_id) throw new WorkflowError('SHOT_MISMATCH', decision.shotId);
        state.feedback = decision.feedback;
        appendLesson(store.root, { shotId: shot!.shot_id, feedback: { text: decision.feedback } });
        if (requiresScriptSync(decision.feedback)) state.stage = 'script_sync';
        else {
          const runtime = runtimeFor(state, shot!.shot_id);
          state.shots[shot!.shot_id] = { attempt: runtime.attempt + 1 };
          state.stage = startShot(shot!);
        }
        break;
      }
      case 'set_auto_approve': state.autoApprove = decision.enabled; break;
      case 'request_vsr':
        if (!script || decision.shotIds.some(id => !script.shots.some(item => item.shot_id === id))) throw new WorkflowError('SHOT_MISMATCH', 'VSR requires known shots');
        if (['bgm', 'asr', 'master_composition', 'master_render', 'upscale', 'release_checkpoint', 'released'].includes(state.stage)) {
          throw new WorkflowError('STAGE_MISMATCH', 'Request VSR before audio post-production');
        }
        if (state.stage === 'tts') state.stage = 'vsr';
        state.explicitRequests.vsrShots = [...new Set([...state.explicitRequests.vsrShots, ...decision.shotIds])];
        break;
      case 'request_upscale':
        if (state.stage === 'released') throw new WorkflowError('STAGE_MISMATCH', 'The master was already released');
        state.explicitRequests.upscale2k = true;
        state.explicitRequests.upscaleModel = decision.model ?? 'seedvr2';
        if (state.stage === 'release_checkpoint') state.stage = 'upscale';
        break;
      case 'request_interpolate': {
        if (state.stage === 'released') throw new WorkflowError('STAGE_MISMATCH', 'The project was already released');
        if (!decision.shotIds.length && !decision.master) {
          throw new WorkflowError('INVALID_INPUT', 'Request interpolation for shots, the master, or both');
        }
        if (decision.shotIds.length) {
          if (!script || decision.shotIds.some(id => !script.shots.some(item => item.shot_id === id))) {
            throw new WorkflowError('SHOT_MISMATCH', 'Interpolation requires known shots');
          }
          if (['bgm', 'asr', 'master_composition', 'master_render', 'upscale', 'interpolate_master', 'release_checkpoint', 'released'].includes(state.stage)) {
            throw new WorkflowError('STAGE_MISMATCH', 'Request shot interpolation before audio post-production');
          }
        }
        state.explicitRequests.interpolateShots = [...new Set([...state.explicitRequests.interpolateShots, ...decision.shotIds])];
        if (decision.master) state.explicitRequests.interpolateMaster = true;
        state.explicitRequests.interpolateMultiplier = decision.multiplier;
        if (state.stage === 'tts') state.stage = postShotStage(state);
        if (decision.master && state.stage === 'release_checkpoint') state.stage = 'interpolate_master';
        break;
      }
      case 'request_regeneration': {
        expectStage(state, 'human_checkpoint');
        const runtime = shot && runtimeFor(state, shot.shot_id);
        const planned = shot ? shotResolution(shot, runtime, store.project()) : store.project().resolution;
        if (!shot || decision.shotId !== shot.shot_id || shot.engine !== 'h3_video' || !runtime || runtime.regenerated || planned !== '768P' ||
            !runtime.file || !runtime.probe || Math.min(runtime.probe.width, runtime.probe.height) !== 768) {
          throw new WorkflowError('INVALID_REGENERATION_SOURCE', 'Select a current H3 768P shot');
        }
        state.stage = 'video_regeneration';
        break;
      }
      case 'release':
        expectStage(state, 'release_checkpoint');
        state.output = state.output ?? state.master;
        if (!state.output) throw new WorkflowError('MASTER_REQUIRED', 'No rendered master is available');
        this.media.assertOutput(store.path(state.output));
        state.stage = 'released';
        break;
    }
  }

  private resolveUnknown(store: ProjectStore, state: WorkflowState, decision: Extract<Decision, { type: 'resolve_unknown' }>) {
    const job = unknownJobs(store).find(item => item.jobId === decision.jobId);
    if (!job) throw new WorkflowError('UNKNOWN_JOB_NOT_FOUND', decision.jobId);
    const guard = new SpendGuard(store.root);
    if (job.kind === 'image' && !decision.confirmedAbsent) {
      if (!decision.resultPaths?.length || !decision.taskId) {
        throw new WorkflowError('IMAGE_RECOVERY_REQUIRED', 'Supply the verified task ID and local resultPaths, or confirm the task was absent');
      }
      const paths = decision.resultPaths.map(path => existingFile(store, path));
      const current = state.imageQueue[0];
      if (state.stage !== 'images' || current?.anchorId !== job.targetId) throw new WorkflowError('STAGE_MISMATCH', 'Image is not the current target');
      for (const [index, path] of paths.entries()) {
        const asset = registerAsset(store.root, { id: 'recovered-' + current.anchorId + '-r' + state.revision + '-' + (index + 1), localPath: path, kind: 'anchor' });
        if (!index) state.anchors[current.anchorId] = asset.localPath;
      }
      guard.resolve(decision);
      state.imageQueue.shift();
      if (!state.imageQueue.length) state.stage = 'references_checkpoint';
      return;
    }
    guard.resolve(decision);
    if (job.kind === 'video' && decision.taskId && !decision.confirmedAbsent) {
      const shot = store.script(state)!.shots[state.index];
      const runtime = runtimeFor(state, shot.shot_id);
      if (state.stage === 'video_regeneration') {
        runtime.regenerated = true;
        runtime.attempt++;
        runtime.review = undefined;
        runtime.range = undefined;
      }
      runtime.pendingJobId = decision.jobId;
      runtime.taskId = decision.taskId;
      runtime.transport = 'http';
      state.stage = 'video_poll';
    }
  }

  private async vsr(ctx: WorkerContext) {
    requireExplicit(ctx.state.explicitRequests.vsrShots.length > 0);
    const shot = ctx.script.shots.find(item => ctx.state.explicitRequests.vsrShots.includes(item.shot_id) && !ctx.state.shots[item.shot_id]?.vsr);
    if (!shot) { ctx.state.stage = 'tts'; return; }
    const runtime = ctx.state.shots[shot.shot_id];
    const id = shotAssetId(shot, runtime);
    const output = ctx.store.path('assets/vsr/' + id + '.mp4');
    await this.media.adapter('vsr', { input: ctx.store.path(runtime.file!), output }, ctx.store.root);
    const spec = await this.media.probe(output);
    if (!spec.width || Math.abs(spec.duration - runtime.probe!.duration) > Math.max(0.1, 2 / runtime.probe!.fps)) {
      throw new WorkflowError('INVALID_MEDIA', 'VSR changed the approved shot duration');
    }
    runtime.vsr = registerAsset(ctx.store.root, { id: id + '-vsr', localPath: output, kind: 'postprocessed', derivedFrom: id, metadata: spec }).localPath;
    ctx.state.stage = postShotStage(ctx.state);
  }

  private async interpolate(ctx: WorkerContext) {
    requireExplicit(ctx.state.explicitRequests.interpolateShots.length > 0);
    const { store, state, script } = ctx;
    const multiplier = state.explicitRequests.interpolateMultiplier;
    const shot = script.shots.find(item => state.explicitRequests.interpolateShots.includes(item.shot_id) && !state.shots[item.shot_id]?.interpolated);
    if (!shot) { state.stage = postShotStage(state); return; }
    const runtime = state.shots[shot.shot_id];
    const source = runtime.vsr ?? runtime.file;
    if (!source) throw new WorkflowError('INVALID_MEDIA', 'Shot ' + shot.shot_id + ' has no rendered file to interpolate');
    const id = shotAssetId(shot, runtime);
    const output = store.path('assets/interpolate/' + id + '-x' + multiplier + '.mp4');
    await this.media.adapter('interpolate', { input: store.path(source), output, multiplier: String(multiplier) }, store.root);
    const [before, after] = [await this.media.probe(store.path(source)), await this.media.probe(output)];
    if (!after.width || after.width !== before.width || after.height !== before.height ||
        Math.abs(after.duration - before.duration) > Math.max(0.1, 2 / after.fps) ||
        Math.abs(after.fps - before.fps * multiplier) > 0.5) {
      throw new WorkflowError('INVALID_MEDIA', 'Interpolation must keep size and duration and multiply the frame rate');
    }
    runtime.interpolated = registerAsset(store.root, { id: id + '-x' + multiplier, localPath: output, kind: 'interpolated', derivedFrom: id, metadata: after }).localPath;
    state.stage = postShotStage(state);
  }

  private timeline(state: WorkflowState, script: Script, store?: ProjectStore) {
    let offset = 0;
    return script.shots.map(shot => {
      const runtime = state.shots[shot.shot_id];
      const range = runtime.range!;
      const local = runtime.interpolated ?? runtime.vsr ?? runtime.file!;
      const entry = { shotId: shot.shot_id, localPath: store ? store.path(local) : local, ...range, offset };
      offset += range.out - range.in;
      return entry;
    });
  }

  private async renderMaster(ctx: WorkerContext) {
    const { store, state, script, project } = ctx;
    const entry = state.composition!;
    const timeline = this.timeline(state, script, store);
    const materials = [...entry.materials, state.audio.mix, state.audio.subtitles].filter((path): path is string => Boolean(path)).map(path => store.path(path));
    const duration = timeline.reduce((sum, item) => sum + item.out - item.in, 0);
    const rendered = store.path('exports/master.rendered.mp4');
    const revisionOutput = store.path('exports/history/master-r' + state.revision + '.mp4');
    await this.media.adapter('hyperframes', {
      role: 'master', input: store.path(entry.entryHtml), output: rendered, duration: String(duration), quality: 'delivery',
      timeline: JSON.stringify(timeline), materials: JSON.stringify(materials), resolution: renderResolution(ctx), aspectRatio: project.aspectRatio,
    }, store.root);
    await this.media.normalizeMaster(rendered, revisionOutput, script.post_production.master?.loudness_target_lufs ?? -14);
    const spec = await this.media.probe(revisionOutput);
    if (Math.abs(spec.duration - duration) > Math.max(0.2, 2 / spec.fps) || !spec.width || !spec.height) {
      throw new WorkflowError('INVALID_MEDIA', 'Master is missing video or does not match the approved timeline');
    }
    registerAsset(store.root, { id: 'master-r' + state.revision, localPath: revisionOutput, kind: 'master', metadata: spec });
    const { copyFileSync } = await import('node:fs');
    copyFileSync(revisionOutput, store.path('exports/master.mp4'));
    state.master = 'exports/master.mp4';
    state.stage = state.explicitRequests.upscale2k ? 'upscale' : state.explicitRequests.interpolateMaster ? 'interpolate_master' : 'release_checkpoint';
  }

  private async upscale(ctx: WorkerContext) {
    requireExplicit(ctx.state.explicitRequests.upscale2k);
    if (!ctx.state.master) throw new WorkflowError('MASTER_REQUIRED', 'Render the master before upscaling');
    const output = ctx.store.path('exports/history/master-2k-r' + ctx.state.revision + '.mp4');
    await this.media.adapter('upscale', { input: ctx.store.path(ctx.state.master), output,
      model: ctx.state.explicitRequests.upscaleModel ?? 'seedvr2' }, ctx.store.root);
    const spec = await this.media.probe(output);
    const source = await this.media.probe(ctx.store.path(ctx.state.master));
    if (Math.max(spec.width, spec.height) < 2048 || Math.abs(source.duration - spec.duration) > 0.15) {
      throw new WorkflowError('INVALID_MEDIA', 'Upscale must reach a 2K dimension and preserve master duration');
    }
    registerAsset(ctx.store.root, { id: 'master-2k-r' + ctx.state.revision, localPath: output,
      kind: 'upscaled', derivedFrom: 'master-r' + ctx.state.revision, metadata: spec });
    const { copyFileSync } = await import('node:fs');
    copyFileSync(output, ctx.store.path('exports/master.2k.mp4'));
    ctx.state.output = 'exports/master.2k.mp4';
    ctx.state.stage = ctx.state.explicitRequests.interpolateMaster ? 'interpolate_master' : 'release_checkpoint';
  }

  private async interpolateMaster(ctx: WorkerContext) {
    requireExplicit(ctx.state.explicitRequests.interpolateMaster);
    const { store, state } = ctx;
    const multiplier = state.explicitRequests.interpolateMultiplier;
    const source = state.output ?? state.master;
    if (!source) throw new WorkflowError('MASTER_REQUIRED', 'Render the master before interpolating');
    const output = store.path('exports/history/master-x' + multiplier + '-r' + state.revision + '.mp4');
    await this.media.adapter('interpolate', { input: store.path(source), output, multiplier: String(multiplier) }, store.root);
    const [before, after] = [await this.media.probe(store.path(source)), await this.media.probe(output)];
    if (!after.width || after.width !== before.width || after.height !== before.height ||
        Math.abs(after.duration - before.duration) > Math.max(0.15, 2 / after.fps) ||
        Math.abs(after.fps - before.fps * multiplier) > 0.5) {
      throw new WorkflowError('INVALID_MEDIA', 'Master interpolation must keep size and duration and multiply the frame rate');
    }
    const { copyFileSync } = await import('node:fs');
    const derivedFrom = source.includes('master.2k') ? 'master-2k-r' + state.revision : 'master-r' + state.revision;
    registerAsset(store.root, { id: 'master-x' + multiplier + '-r' + state.revision, localPath: output, kind: 'interpolated', derivedFrom, metadata: after });
    copyFileSync(output, store.path('exports/master.x' + multiplier + '.mp4'));
    state.output = 'exports/master.x' + multiplier + '.mp4';
    state.stage = 'release_checkpoint';
  }

  renderDoc(root: string, format: 'md' | 'html' = 'md') {
    const store = new ProjectStore(root, this.config);
    return store.lock(() => {
      const state = store.state();
      const script = store.script(state);
      if (!script) throw new WorkflowError('SCRIPT_REQUIRED', 'No canonical script is available');
      if (store.dirty(state).dirty) throw new WorkflowError('HUMAN_DOC_EDIT_DETECTED', 'Sync script.md before rendering');
      const project = store.project();
      const path = store.path(format === 'html' ? 'script.preview.html' : 'script.md');
      const rendered = format === 'html' ? renderHtml(script, project) : renderMarkdown(script, project);
      atomicWrite(path, rendered);
      if (format === 'md' && state.humanDocSha256 !== sha256(rendered)) {
        atomicWrite(store.path('script.baseline.md'), rendered);
        state.humanDocSha256 = sha256(rendered);
        store.save(state);
      }
      gitCommit(store.root, 'Render ' + format + ' director view');
      return { path, format, sha256: sha256(rendered) };
    });
  }
}

