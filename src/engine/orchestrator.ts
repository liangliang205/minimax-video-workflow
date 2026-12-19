import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, copyFileSync } from 'node:fs';
import { dirname, extname, relative, resolve, sep } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { zodJson } from '../schemas/json-schema.js';
import { projectSchema } from '../schemas/project.js';
import {
  H3_MODEL_MATRIX, h3PromptSections, imageRequestSchema, IMAGE_MAX_AREA_PX, IMAGE_MAX_REFERENCE_IMAGES, IMAGE_RECOMMENDED_AREA_PX,
  R2VA_REF_LIMITS, validateVideoSpec, type Script, type Shot,
} from '../schemas/script.js';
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
import { fileSha256 } from '../minimax/http-client.js';
import {
  decisionSchema, humanStages, submitSchemas, workerSet,
  type CloudUsageState, type UpscaleRecord, type ArtifactRecord, type Decision, type InterpolationTarget, type Stage, type TicketStage, type WorkerStage, type WorkflowState, type ShotRuntime,
} from './workflow-state.js';
import {
  activeShot, activeShotIndex, adoptShot, advance, approveShot, autoAdvance, findNextLookaheadCodeShot,
  invalidateMasterDerived, invalidateShotDerived, pendingMasterInterpolation, pendingShotInterpolationIds,
  pendingUpscale, postShotStage, pushPrevious, resumeFromBackgroundVideo, resumeFromReferences, runtimeFor, shotInterpolationSatisfied,
  startShot, styleKey,
} from './stage-flow.js';
import {
  enterReferencesReview, generateImage, pollVideo, prepareReview, recordCodeFailure, regenerateVideo, renderCode, renderResolution, shotAssetId, shotResolution, shotVideoModel, shotVideoRatio, submitVideo, videoPromptFrames, type WorkerContext,
} from './video-workers.js';
import { alignSubtitles, buildDialogue, buildMusic } from './audio-workers.js';
import { hostWork, importBackgroundHostVideo, importHostWork, musicGuide } from './host-work.js';
import {
  analyzeScriptDiff, diffScriptVersions, ensurePublishedRelease, getScriptVersion, latestReleaseSummary, listScriptVersions,
  readStateSafe, RELEASE_LOG, serializeReleaseRecords,
} from './script-history.js';
import { applyScriptRestore, buildRestorePreview, type RestoreApplyInput, type RestoreInput } from './script-restore.js';
import { discardReviewFrames } from './review-frames.js';
import { compactProject, pruneRollingDraftMasters, type ProjectCompactOptions } from './project-compact.js';

/** Storyboard rules adapted from h3-storyboard (docs/h3-storyboard-guide.md); sized to this repo's 4–15s cloud H3 shots. */
const storyboardGuide = {
  goalFirst: '先确定这一镜要让观众感受到什么，再定机位、景别、人物位置、前景和视线方向，最后写表演、光、对白与道具。',
  beatBudget: '每个 H3 镜头聚焦 1 个主节拍，最多 3 个表情/动作节拍；更多节拍会被平均抹平，应拆镜、只留主节拍，或改用大肢体动作（武打等大动作可容纳更多拍）。',
  dialogue: '对白受语速约束（中文约每秒 4–5 字）。原生对白镜头不要在镜内追加「说完之后」的拍子，嘴型会占满整镜；把停顿和反应留给下一镜或剪接。',
  silentAction: '沉默角色用呼吸、眨眼、重心变化等可拍动作；不写「什么都不变 / 完全静止」，静止物件用正面状态描述。',
  framing: '表情节拍需要脸占画面约 1/3 以上；远景用画面左右位置、剪影、服装品类或可数特征识别，不承载身份和表情。',
  physics: 'H3 不擅长碰撞接触因果与液体体积：拍结果不拍碰撞瞬间；动作以执行部位为主语并写明接触或距离恒定；尺寸用裁切关系或画面内参照物，不写带单位距离。',
  continuity: '跨镜每镜独立生成：逐字重述 6–8 个具体外观特征；共用描述只写每镜都成立的可见内容，不写本镜不入镜的物件，避免幻影物件。',
  reference: '人数、站位与环境强度优先由参考图或场景板决定；多张人物图需写清人数和同一角色关系，空场景文字只改高度与氛围。',
  cinematography: '遵守 180° 轴线守恒与同场一致的主光方向；三人以上群戏先锁定空间站位标尺；景别、角度、焦段与景深彼此自洽，调序或微调时保持 shot_id 稳定。',
  verification: '完整视频才能判断动作，静帧只看构图与姿势；H3 成片末段约 1.2–1.7 秒易崩解，剪接时预留约 1.5 秒余量。',
};

/** Script craft rules from the screenwriting-skills research (docs/script-craft-guide.md); content only, never shot parameters. */
const scriptGuide = {
  premise: '一句话写清：谁、眼下要做什么、失败会失去什么；先说出他做了与没做两个版本的结局，再写场景。',
  shortFormHook: '短视频前 3 秒抛出明确冲突、反差结果或可回答的问题，跳过寒暄铺垫；中段每 5–10 秒给一次新证据或局势推进，结尾 2 秒内兑现开头承诺。',
  sceneChange: '每场用一个可表演、可被镜头和声音捕捉的变化开场和收场：谁改变了什么决定、关系或筹码。只靠解释心情或剧情的是大纲不是场景；拍不出来的信息留给字幕或删掉。',
  conflict: '冲突双方都要有理由，下一步行动互相妨碍（我要留下 / 他要走）；不必硬塞反派或反转。',
  dialogue: '写每句台词前先问「他希望通过这句话让对方做什么」；把直接解释心情、重复已交代信息的句子换成试探、回避、讨价还价或不说话的动作。遮住角色名，读者仍应能分辨谁在说话。',
  infoReveal: '决定观众何时知道哪件事：同一句台词可以开场给线索特写，也可以第三镜才揭晓；转折要提前埋可见线索，不靠巧合、突然降智或临时证据。',
  hookPromise: '开头抛出的问题或承诺必须在结尾兑现；结尾回到开头并回答它。',
  authorIntent: '保留作者意图与已确认事实：固定事实、关键台词、结局和逐字原稿（source.canonical_text 配合 verbatim_coverage，逐镜 source_excerpt）不改；需要改写时单列改动理由与可能失去的信息，作者版与建议版分开保留。',
  shotHandoff: '定稿后再转分镜：可区分对白、动作、画外音、音效与画面文字；人物和道具交给 anchors.entities；本镜要让观众看懂什么写进 shots[].dramatic_intent（只供导演与审稿，不直接写入 H3 Prompt）；H3 节拍的 start_state / action / end_state 必须写出可见变化。',
  soundAndTime: '决定声音与时长：原生对白保留对手反应，画外音用 speech_text 试读后回填 timing.speech_sec，动作与停顿各留时间；画面文字与字幕交给 HyperFrames 或 post_production，由后期叠加。',
  genres: '题材路由：有设定没戏→先补冲突（双方下一步互相妨碍且各有理由）；大纲完整但正文像简介→每场补一个可表演的关键变化；人物直说心情或解释剧情→改写台词；节奏拖、删一场不影响后文→删场并收窄进场已知信息；连载重复→先固定人物与规则；知识口播像读文章→开头可回答的问题、中段证据、结尾给可做的判断；产品片功能罗列→用户困境、真实操作、可验证结果（效果必须有依据）。',
  review: '审稿顺序：遮住角色名读台词→静音看动作→检查结尾是否兑现开头承诺；每条意见交出原句、问题、最小修改和可能损失的效果，审读意见与结构检查分别记录，未经确认不替作者大改。',
  boundaries: '本指南只管剧本与分镜内容，不添加镜头参数，也不提前生成视频；不预测播放量、完播率；平台与投放合规风险需另行核验。',
};

/** Prompt-writing rules for video_prompt tickets (same source; adapted to this repo's prompt sections and modes). */
const promptCraft = {
  cameraStatic: '固定机位只写一句 static, on a tripod, with no camera movement whatsoever；不要堆叠多条否定运镜句。',
  noNegation: '不写「什么都不变」「完全静止」；静止物件用正面状态描述。',
  dialogue: '对白用原语言原样写入提示词；避免 continuing、And 开头等续接暗示，避免「只讲一次」式的元说明，台词外不要写 say/sentence/word/line 之类的评论，也不要追加说完后的动作拍子。',
  actionSubject: '动作以执行部位当主语（如 hand reaches for the cup），写清接触或恒定距离；拍结果不拍碰撞瞬间与液体体积。',
  scale: '尺寸用裁切关系或画面内参照物表达，不写分数或带单位距离。',
  faceAndDistance: '表情节拍让脸占画面约 1/3 以上；远景用画面位置、剪影、服装品类与可数特征保持人物一致，不写远景表情。',
  continuity: '逐字重述 6–8 个具体外观特征；只写本镜可见的物件名称，避免幻影物件。',
  referenceGrounding: '人数、站位与环境强度服从参考图或场景板；多张同一角色图需声明为同一人，多张脸对应多人时写明人数；Ref2VA 的参考职责与 retention_analysis 对齐。',
  cinematography: '按 SCLCAM（主体→情境→景别焦段→运镜→环境质感→布光色调）写具体视听方向，不用空泛的 cinematic/beautiful；景别、角度、焦段与景深自洽，保持同场主光方向与 180° 轴线连戏。',
  modeTimeline: '严格匹配 4–15 秒真实动作体量，不写梗概总结；I2VA/FL2VA/L2VA 写清首尾帧如何衔接时间线，Ref2VA 跨分节保持 <Picture N>/<Video N>/<Audio N> 标签一致。',
  pacing: '镜内节拍不超过 3 个表情拍，大肢体动作可更多；对白镜头不追加说完后的拍子。',
};

const TAIL_MARGIN_SEC = 1.5;
const STYLE_SPEC_VERSION = 1;

/** HyperFrames authoring rules from the HyperFrames skills research (docs/hyperframes-authoring-guide.md). */
const hyperframesGuide = {
  deterministicSeek: 'HyperFrames 逐帧 seek：直接跳到 t 与从 0 播到 t 必须看到同一帧，动画只能是时间的函数；不能用 requestAnimationFrame 循环或定时器当时钟。',
  timeline: 'GSAP 用 paused 时间线，tween 写绝对秒，起始态用 fromTo；构建完成后再注册 window.__timelines["<data-composition-id>"] = tl（异步构建则在回调末尾注册）；布局只测一次，不放进 onUpdate；只做有限重复；场景时间线不能操作其他文件里的元素。',
  runtimes: 'CSS @keyframes 用有限循环 + animation-fill-mode: both + data-start；WAAPI 用 fill: "both" 后 pause() 并以 delay 定位；Lottie/dotLottie autoplay: false 且显式 loop 并推入 window.__hfLottie；anime.js v4 推入 window.__hfAnime；Canvas/p5/Three.js/WebGPU 监听 hf-seek，用 e.detail.time 计算当帧状态、e.detail.waitUntil(promise) 登记异步、根节点设 data-duration，随机数用固定种子 PRNG。',
  charts: '图表与地图由 GSAP tween 的 onUpdate 驱动，禁用图表库自带时钟；核对起点、中点与最终数值。',
  typography: '只有官方打包字体能按名解析；其余字体把文件放进 assets/fonts/ 并写 @font-face（src: url(assets/fonts/x.woff2)），否则 lint 报 font_family_without_font_face；只用 local() 会告警且云端渲染无字体。长标题、数字和中英文混排都要截帧检查换行与缺字。',
  safeArea: '内容留在 90% 动作安全区，字幕和关键文字留在 80% 标题安全区（横幅字幕距底 80–120px；9:16 字幕底边距底至少 672px）；不要画安全辅助线。',
  audio: '每个音频元素单独 id；字幕跟随最终配音/混音；素材用工程内相对路径，缺失会导致无声或渲染失败。',
  registry: '先用英文需求查 npx hyperframes catalog --query "<English>" --json（可加 --type block|component 或 --tag），再 npx hyperframes add <name> --json 取源码与挂载片段；Block 挂 data-composition-src + 匹配的 data-composition-id + data-start + data-duration，Component 复制进场景并保留原 id 前缀；变量用 data-variable-values 或 add --vars；节拍用 npx hyperframes beats --json；--on-device 需约 33MB 下载，须先征得用户同意。',
  motion: '画面拆成背景、可独立运动的前景和文字/数据层，避免整张海报只做推拉；节拍以实际音乐/配音为准，不硬套 120BPM 或 60fps；同一主体连接前后镜，不每镜更换转场。',
  selfCheck: '写完后跑 npx hyperframes lint，提交前跑 npx hyperframes check --json：browserSkipped: true 或 0 采样表示没有检查到，不能当作通过；修复全部 error，必要时 --snapshots 或 snapshot --at/--range 抽帧。3 秒以上无可见变化会报 sweep_static；文字对比度 4.5:1（大字 3:1）。本机没有 CLI 时说明未运行 check，并按本指南静态核对。',
  boundary: '数字、品牌字标、中文排版、UI 操作、图表和字幕留在代码镜头；人物、真实场景和实拍感素材交给 H3。不要套用 H3 视频提示词规则。',
};

/** Anti-PPT motion doctrine & procedural animation craft (docs/motion-design-guide.md). */
const motionGuide = {
  vectorLaw: '矢量连续律：前镜退场决定下镜入场——同轴同向（Z 轴缩放符号守恒，禁退场缩小接从小放大）、退场加速接镜入场减速、切点落在双方运动中途。',
  dominantCurrent: '全片选定一个主导运动方向流（默认向左推进），禁用相邻转场左右乒乓；改向须有可见因果（点击/撞击/章节切换）；用具体视觉载体交接而非纯叠化。',
  noIdleWobble: '禁止无意义待机抖动（breathe/float/glow pulse）；用分阶段揭示、有意图相机路径、UI 真实运转、元素演戏或光标引导保持任意一秒都有信息进展。',
  climaxStillness: '主要动作与结果揭示之间留 0.3–0.75s 静默逗号；单入场 ≤~800ms、总 stagger ≤500ms；禁用 bounce.out/elastic.out（可用克制 back.out(1.4–1.7)）；全片复用 2–3 种转场。',
  disneyPrinciples: '动作按 Setup→Anticipation→Launch→Overshoot→Settle 分阶段打点；次要动作晚启动晚停稳、利用非对称间距表现重量感，保持纯函数 state=f(time) 确定性。',
  textRelay: '屏幕核心文案具备 Entry（遮罩/扫描/接力）→Lock（停留静止）→Emphasis→Exit→Bridge 五步，禁止每镜都是居中文字纯 opacity+y 淡入。',
};

/** Video SFX & audiovisual sync principles (docs/sound-design-guide.md). */
const soundGuide = {
  principles: '有因才发声、全片统一材质色板、高密克制（每 10 秒约 5 个重点音效），效果音干声居中；商用交付只用核验授权的真实录音，避免廉价合成蜂鸣。',
  syncMap: '点击对按下帧（+85ms 释放）、卡片弹出对 50% 行程、开关/计数锁死对接触帧、甩镜对速度峰值帧、主揭晓对音乐 Drop 强拍；光标移动/滚动/普通硬切不配独立音效。',
  logoAndMix: '片尾 Logo 前由音乐在小节线收停并留 0.2–0.7s 近静音，再以单一柔和定调音淡出；打字/旁白段 BGM 下压 6–12dB；响度统一由渲染后 FFmpeg 归一化。',
};

/** Master-composition & editing craft layered on top of hyperframesGuide (docs/video-editing-guide.md). */
const masterGuide = {
  timelineRule: '按 context.timeline 的镜头顺序、offset 与各自的 [in, out] 摆放素材，总时长等于各段 out - in 之和；时间计算方式与单镜一致。',
  audioRule: '音频取 context.audio（混音轨、字幕等）；每个音频元素单独 id，字幕时间跟随最终音轨；不要自行改响度，母版渲染后由 FFmpeg 按 post_production.master.loudness_target_lufs（默认 -14 LUFS）归一化。',
  overlayRule: '标题、角标、免责声明等浮层和转场来自 context.postProduction；关键文字留在 80% 标题安全区，字幕不盖住人物主体；单行中文字幕建议 12–16 字、对比度 ≥4.5:1 且复杂画面加底条/阴影。',
  seamWhiteFlash: 'composition/master.html 的 #root 必须设不透明实底色（如 #000）防转场白闪；相叠转场 wrapper 按 0/1 交替排 data-track-index，入场 clip 的 data-start 对齐切点并设初始 autoAlpha: 0。',
  editingRhythm: '剪辑重压缩去冗余气口；用独立 <audio> 偏移 0.2–0.5s 做 J/L-cut；MV/动效按绝对时间 round(t*fps) 同步真实拍点；分层遵循 对白 > SFX > BGM 避让混音。',
};

const aims: Record<TicketStage, string> = {
  host_media: '使用 MiniMax Code 已授权的宿主工具，或提交本地现成素材。完成后将文件登记到当前工单。',
  script_author: '按创意简报编写可通过五维核对的唯一剧本。剧本内容遵守 context.scriptGuide：一句话前提、每场可表演的改变、双方有理由的冲突、遮名仍可分辨的台词、信息揭晓时机与结尾兑现；保留作者已确认事实与逐字原稿，本镜意图写入 shots[].dramatic_intent。全片旁白使用同一个 TTS 音色，角色对白单独标记。分镜遵守 context.storyboardGuide：先定观众感受再定机位，单镜聚焦 1 个主节拍（最多 3 个），原生对白镜头不追加说完后的拍子。配乐遵守 context.musicGuide：bgm 轨可用 caption/lyrics/is_instrumental，非纯音乐必须写 lyrics，演唱要求写进 caption，不要把 Speech 停顿/语气标签写进歌词。',
  script_sync: '将导演意见回写剧本并递增版本。内容修改遵守 context.scriptGuide，保留未涉及的原意与已完成事实，单列改动理由；分镜修改遵守 context.storyboardGuide。',
  script_sync_from_md: '同步导演稿修改及批注，递增剧本版本。内容修改遵守 context.scriptGuide；分镜修改遵守 context.storyboardGuide。',
  references_author: '登记或生成定妆图，并绑定音色。全片旁白必须绑定同一 voice_id。图像遵守 context.imageGuide（六步规划、任务先于风格、可见光影材质、引号逐字或显式禁字、行列网格、参考图按 <Picture N> 三段式编辑与连戏锁）。',
  references_review: '使用 M4 多模态能力前置复查全部定妆图与音色试音卡 MP4：核对角色/场景画风与禁物、性别/语种/失真/静音/截断等明显硬伤；提交逐项实看/实听证据 observations，发现严重硬伤标 severity: "severe" 直接退回修复，干净后再呈给人类导演终审。',
  video_prompt: '按照分镜验收条件编写 H3 提示词：按官方结构字段组织（英文描述，保留原语言对白、歌词和画内文字）；遵守 context.promptCraft（含 SCLCAM 视听方向与模式时间线衔接）；项目或剧本未指定分辨率时，同时选择该镜头的生成分辨率（见 context.allowedResolutions）。',
  code_video_author: '在指定目录编写独立 HyperFrames 镜头，遵守 context.hyperframesGuide、context.motionGuide 与 context.soundGuide（确定性 seek、中文字体与安全区、矢量连续与反 PPT 动效、声画卡点、组件库检索），并在提交前自检（check/snapshot，或在无 CLI 时说明并静态核对）。',
  shot_review: '使用 M4 原生视频理解能力完整观看本镜 MP4 与关键帧，提交 inspectionMethod 与至少 2 条不同时间点的 observedTimeline 实看证据（覆盖开场/中段/尾段）。代码镜头重点排查白屏、黑边、文字重叠、布局溢出、缺字与动效卡死；H3 镜头重点排查崩脸、闪烁、动作违稿及尾段约 1.5s 崩解。禁止未看视频直接填 true。',
  post_review: '使用 M4 原生视频理解能力对比原片与后处理增强片（VSR 去字幕 / 2K 超分 / 插帧）及关键帧，提交 inspectionMethod 与至少 2 条 observedTimeline 实看证据，拦截擦糊脸、超分崩脸、插帧果冻拖影等硬伤。',
  audio_review: '使用 M4 多模态视频理解能力播放试听 MP4（含混音轨）并核对字幕 JSON，提交 observedTimeline 实听证据，拦截多音字/专有名词念错、跨镜音色突变、花栗鼠暴速/电音、BGM 盖人声及字幕错别字。',
  master_composition: '按核准的剪辑区间、音轨和字幕编写总剪辑，遵守 context.hyperframesGuide、context.motionGuide、context.masterGuide、context.musicGuide 与 context.soundGuide（时间线对齐、#root 实底防白闪、J/L-cut 与节拍同步、音频独立 id、分层避让混音与 SFX 克制卡点，响度由渲染后 FFmpeg 处理）。',
  master_review: '使用 M4 原生视频理解能力从头到尾完整观看并试听最终成片 MP4 及关键帧，提交 inspectionMethod 与至少 2 条跨全片时间戳的 observedTimeline 实看实听证据，拦截转场闪白、单镜黑屏、字幕遮挡正文、声画错位、跨镜变声、BGM 盖人声与片尾截断，确认无硬伤后再交人类导演终审交付。',
};

function snapshot(state: WorkflowState, script?: Script, blocked = false) {
  const pre = /^(script|references|images)/.test(state.stage);
  const audio = ['upscale_shot', 'vsr', 'interpolate', 'post_review', 'tts', 'bgm', 'asr', 'audio_review'].includes(state.stage);
  const master = ['master_composition', 'master_render', 'upscale', 'interpolate_master', 'master_review'].includes(state.stage);
  const fgIndex = activeShotIndex(state, script);
  const bgShotId = state.backgroundVideo?.shotId;
  const step = (title: string, stage: string, active: boolean, done: boolean, shotId?: string, allowBlocked = true) => ({
    title, stage, status: active ? (allowBlocked && blocked ? 'blocked' : 'in_progress') : done ? 'done' : 'pending',
    ...(shotId ? { shotId } : {}),
  });
  return [
    step('剧本', 'script', state.stage.startsWith('script'), !state.stage.startsWith('script')),
    step('定妆与音色', 'references', /^(references|images)/.test(state.stage), !pre),
    ...(script?.shots ?? []).map((shot, index) => {
      const isFg = !pre && index === fgIndex;
      const isBg = !pre && bgShotId === shot.shot_id && !isFg;
      const isDone = !pre && (index < state.index || Boolean(state.shots[shot.shot_id]?.lookaheadCompleted));
      return step('镜头 ' + shot.shot_id, 'shot', isFg || isBg, isDone, shot.shot_id, isFg);
    }),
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
      return [
        directorScript,
        ...Object.entries(state.anchors).map(([id, localPath]) => ({ label: '定妆参考 ' + id, localPath })),
        ...Object.entries(state.voiceSamples ?? {}).map(([id, localPath]) => ({ label: '音色试听 ' + id, localPath })),
      ];
    case 'human_checkpoint':
    case 'style_checkpoint':
    case 'code_qa_failed': {
      const shot = shotId ? state.shots[shotId] : undefined;
      const label = state.stage === 'style_checkpoint' ? '风格确认镜头 ' : state.stage === 'code_qa_failed' ? '待检查镜头 ' : '待审镜头 ';
      return [
        ...(shot?.file ? [{ label: label + shotId, localPath: shot.file }] : []),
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
  const parts = [state.serial, state.revision, state.index, ...(state.lookaheadShotId ? [state.lookaheadShotId] : []), stage, edit];
  const hash = sha256(parts.join(':'));
  return hash.slice(0, 8) + '-' + hash.slice(8, 12) + '-4' + hash.slice(13, 16) + '-8' + hash.slice(17, 20) + '-' + hash.slice(20, 32);
}

function describeBackgroundVideo(state: WorkflowState) {
  const bg = state.backgroundVideo;
  if (!bg) return null;
  const runtime = state.shots[bg.shotId];
  return {
    shotId: bg.shotId,
    kind: bg.kind,
    status: bg.readyForQa ? 'ready_for_qa' : bg.failedStatus ? 'failed' : 'generating',
    taskId: bg.taskId ?? runtime?.taskId ?? null,
    tool: bg.tool ?? null,
    startedAt: bg.startedAt,
    lastPolledAt: bg.lastPolledAt ?? null,
    ...(bg.kind === 'host' && !bg.readyForQa && bg.hostTicketId ? { submitTicketId: bg.hostTicketId } : {}),
  };
}

function emptyCloudUsage(): CloudUsageState {
  return { videoCalls: 0, videoSec: 0, videoByRes: {}, imageCalls: 0, imageCount: 0, speechCalls: 0, speechChars: 0, musicCalls: 0, asrCalls: 0 };
}

function recordCloudUsage(
  state: WorkflowState,
  event:
    | { kind: 'video'; durationSec: number; resolution?: string }
    | { kind: 'image'; count: number }
    | { kind: 'speech'; chars: number }
    | { kind: 'music' | 'asr' },
) {
  const usage = state.cloudUsage ?? (state.cloudUsage = emptyCloudUsage());
  if (event.kind === 'video') {
    const sec = Math.max(0, Math.round(event.durationSec || 0));
    const res = event.resolution || 'unknown';
    usage.videoCalls++;
    usage.videoSec += sec;
    const bucket = usage.videoByRes[res] ?? (usage.videoByRes[res] = { calls: 0, sec: 0 });
    bucket.calls++;
    bucket.sec += sec;
  } else if (event.kind === 'image') {
    const count = Math.max(1, Math.round(event.count || 1));
    usage.imageCalls++;
    usage.imageCount += count;
  } else if (event.kind === 'speech') {
    usage.speechCalls++;
    usage.speechChars += Math.max(0, Math.round(event.chars || 0));
  } else if (event.kind === 'music') {
    usage.musicCalls++;
  } else if (event.kind === 'asr') {
    usage.asrCalls++;
  }
}

/** Keep a previously claimed host video ticket bound to the resumed foreground ticketId after lookahead returns. */
function syncResumedHostClaim(state: WorkflowState) {
  if (state.hostClaim && !state.backgroundVideo && !state.lookaheadShotId &&
      ['video_submit', 'video_regeneration'].includes(state.stage)) {
    state.hostClaim = { ...state.hostClaim, ticketId: ticketId(state, 'host_media') };
  }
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

/** Atomically replace a mutable pointer file (e.g. exports/master.mp4) via a fresh inode so hard-linked history is never mutated. */
function atomicCopyFile(srcAbs: string, dstAbs: string) {
  mkdirSync(dirname(dstAbs), { recursive: true });
  const suffix = process.pid + '-' + Date.now();
  const tmpAbs = dstAbs + '.ptr-' + suffix + '.tmp';
  const bakAbs = dstAbs + '.ptr-' + suffix + '.bak';
  try {
    copyFileSync(srcAbs, tmpAbs);
    try {
      renameSync(tmpAbs, dstAbs);
    } catch {
      const hadDst = existsSync(dstAbs);
      if (hadDst) renameSync(dstAbs, bakAbs);
      try {
        renameSync(tmpAbs, dstAbs);
        if (hadDst) rmSync(bakAbs, { force: true });
      } catch (err) {
        if (hadDst) { try { renameSync(bakAbs, dstAbs); } catch { /* best-effort rollback */ } }
        throw err;
      }
    }
  } finally {
    rmSync(tmpAbs, { force: true });
  }
}

/** Resolve a unique project-relative artifact path and manifest asset id without overwriting history. */
function uniqueArtifact(store: ProjectStore, baseRel: string, baseId: string) {
  let rel = baseRel;
  let id = baseId;
  let n = 1;
  const manifest = readManifest(store.root);
  while (existsSync(store.path(rel)) || manifest.assets[id]) {
    n++;
    const ext = extname(baseRel);
    rel = baseRel.slice(0, -ext.length) + '-' + n + ext;
    id = baseId + '-' + n;
  }
  return { rel, id };
}

export class Orchestrator {
  readonly provider: HybridProvider;
  readonly media: MediaTools;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(readonly config: Providers, dependencies: ConstructorParameters<typeof HybridProvider>[1] = {}) {
    this.provider = new HybridProvider(config.minimax, dependencies);
    this.media = new MediaTools(config.tools, dependencies.exec);
  }

  /** Serialize concurrent operations on the same project inside this process so duplicate requests reuse results. */
  private enqueue<T>(root: string, operation: () => Promise<T> | T): Promise<T> {
    const key = resolve(root);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const run = previous.then(operation, operation);
    const settled = run.then(() => undefined, () => undefined);
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return run;
  }

  async projectInit(root: string, rawProject: unknown, sourceBrief?: string, script?: unknown, mode?: WorkflowState['initMode']) {
    return this.enqueue(root, async () => {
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
        reviewPolicy: project.reviewPolicy ?? { codeVideo: 'style_once', aiVideo: 'per_shot' },
        styleGroups: {}, interpolation: { shots: {} },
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
      return store.lock(() => this.describe(store, store.state()));
    });
  }

  status(root: string) {
    return this.enqueue(root, () => {
      const store = new ProjectStore(root, this.config);
      return store.lock(() => this.describe(store, store.state()));
    });
  }

  private summarizeUsage(store: ProjectStore, state: WorkflowState, script?: Script) {
    const codeShots = script?.shots.filter(s => s.engine === 'hyperframes_code').length ?? 0;
    if (state.cloudUsage) {
      return { source: 'ledger' as const, ...state.cloudUsage, codeShots };
    }
    const derived = emptyCloudUsage();
    const project = store.project();
    for (const shot of script?.shots ?? []) {
      if (shot.engine !== 'h3_video') continue;
      const runtime = state.shots[shot.shot_id];
      if (!runtime?.file && !runtime?.taskId) continue;
      const sec = Math.max(0, Math.round(shot.timing.duration_sec));
      const res = shotResolution(shot, runtime, project) ?? '768P';
      derived.videoCalls++;
      derived.videoSec += sec;
      const bucket = derived.videoByRes[res] ?? (derived.videoByRes[res] = { calls: 0, sec: 0 });
      bucket.calls++;
      bucket.sec += sec;
    }
    const spent = totalSpent(store.root) + (state.hostEstimatedSpend ?? 0);
    const videoCost = derived.videoSec * (this.config.minimax.video.estimatedCostPerSec || 1);
    const imgUnit = this.config.minimax.image.estimatedCost || 1;
    const anchorCount = Object.keys(state.anchors ?? {}).length;
    if (spent > videoCost && anchorCount > 0 && imgUnit > 0) {
      const inferredImages = Math.min(anchorCount, Math.round((spent - videoCost) / imgUnit));
      if (inferredImages > 0) {
        derived.imageCalls = inferredImages;
        derived.imageCount = inferredImages;
      }
    }
    return { source: 'derived' as const, ...derived, codeShots };
  }

  private describe(store: ProjectStore, state: WorkflowState) {
    const script = store.script(state);
    const unknown = unknownJobs(store);
    const blocker = store.dirty(state).dirty ? 'HUMAN_DOC_EDIT_DETECTED' : unknown.length ? 'UNKNOWN_JOB_LOCKED' :
      humanStages.has(state.stage) ? 'BLOCKED_BY_HUMAN_CHECKPOINT' : undefined;
    const shotId = activeShot(state, script)?.shot_id;
    const budgetCap = store.project().budgetCap ?? null;
    const billingMode: 'quota' | 'budget' = this.config.generationMode === 'host' && budgetCap === null ? 'quota' : 'budget';
    return {
      stage: state.stage, revision: state.revision, serial: state.serial, active_shot_id: shotId,
      lookaheadShotId: state.lookaheadShotId ?? null,
      backgroundVideo: describeBackgroundVideo(state),
      reviewFiles: checkpointReviewFiles(state, shotId),
      stepsSnapshot: snapshot(state, script, Boolean(blocker)), blocker,
      unknownJobs: unknown.map(({ jobId, targetId, kind }) => ({ jobId, targetId, kind })),
      estimatedCost: totalSpent(store.root) + (state.hostEstimatedSpend ?? 0), budgetCap,
      billingMode,
      usageSummary: this.summarizeUsage(store, state, script),
      generationMode: this.config.generationMode,
      assetCount: Object.keys(readManifest(store.root).assets).length,
      autoApprove: state.autoApprove, master: state.master, output: state.output, explicitRequests: state.explicitRequests,
      reviewPolicy: state.reviewPolicy,
      styleGroups: state.styleGroups ?? {},
      interpolation: state.interpolation ?? { shots: {} },
      upscale: state.upscale ?? null,
      aiShotIds: script?.shots.filter(s => s.engine === 'h3_video').map(s => s.shot_id) ?? [],
      shotUpscales: state.shotUpscales ?? {},
      restoredFrom: state.restoredFrom ?? null,
      pendingRestoreConfirmation: state.pendingRestoreConfirmation ?? null,
      publishedRelease: latestReleaseSummary(store, state),
    };
  }

  private ticket(store: ProjectStore, state: WorkflowState, stage: TicketStage, script?: Script,
    edit?: ReturnType<ProjectStore['dirty']>) {
    const shot = activeShot(state, script);
    const runtime = shot && state.shots[shot.shot_id];
    const project = store.project();
    const context: Record<string, unknown> = { scriptRevision: state.revision };
    if (state.backgroundVideo) context.backgroundVideo = describeBackgroundVideo(state);
    if (stage.startsWith('script')) Object.assign(context, {
      project, brief: store.brief(state), script, feedback: state.feedback, storyboardGuide, musicGuide, scriptGuide,
      restore: state.pendingRestoreConfirmation ?? null,
      restoredFrom: state.restoredFrom ?? null,
      restoreRule: state.pendingRestoreConfirmation
        ? '当前剧本由历史版本恢复而来，必须由导演明确确认（approve_script）后才能继续制作；不得自动确认或跳过。'
        : undefined,
    });
    if (edit) Object.assign(context, { diff: edit.diff, markdown: edit.markdown, currentSha256: edit.sha256 });
    if (stage === 'references_author') Object.assign(context, {
      anchors: script?.anchors, styleBible: script?.global.style_bible,
      imageGuide: {
        planningOrder: '按「用途与交付物→整体版式与空间→画幅比例→主体与动作→可见视觉风格→画内文字/禁字」六步规划；任务先于风格、版式先于细节，用具体色彩/材质/布光替代 premium 等空洞词。',
        languageRule: '用英文描述最终整张画面；画中文字保留原语言。',
        textAndNoText: '画内文字逐字加引号并标明位置层级；无文字文生图显式写入 "The image contains no text, letters or numbers."，编辑不加新字写 "No other lettering is added"；网格按 "rows × columns" 书写。',
        characterLock: '单图默认单一共存状态，多视角设定板声明分栏且不含视图标签；同角色/场景/道具跨图原字保留连戏锁定特征。',
        referenceLabels: '参考图编辑按输入顺序使用 <Picture 1>、<Picture 2>…，最多 ' + IMAGE_MAX_REFERENCE_IMAGES + ' 张。',
        editRule: '编辑提示词采用「源图职责 → 变更目标与保留不变部分 → 最终完成画面」三段式，多轮编辑每轮只做一个清晰目标。',
        maxReferenceImages: IMAGE_MAX_REFERENCE_IMAGES,
        recommendedAreaPx: IMAGE_RECOMMENDED_AREA_PX,
        maxAreaPx: IMAGE_MAX_AREA_PX,
        aspectRatioRange: '1:3..3:1',
        promptEnhancement: '平台文生图默认关闭扩写（disable_prompt_enhanced: true），云端编辑恒开启扩写；记录返回的扩写文本并检查 failed_count/failures。',
      },
      voiceGuide: {
        priority: '1. 优先复用已有音色（GET/POST /v1/get_voice 查询 system / voice_cloning / voice_generation）；2. 用户提供 10s–5min 干声参考音频时，走官方快速声音复刻（/v1/files/upload purpose="voice_clone" → POST /v1/voice_clone）；3. 无参考音频需新造角色声线时，走官方音色设计（POST /v1/voice_design）。',
        noUnauthorizedConversion: '严禁未经用户明确同意使用本机 RVC / Applio / 变声器等第三方工具做声线转换；禁止为绕过重做伪造或冒充 voice_id。',
        samplePreview: '鼓励为每个角色 voice 锚点用选定 voice_id 生成 3–5 秒试听样音并通过 voices[].samplePath 提交，让导演在 references_checkpoint 直接试听定音色；无试听时需说明原因。',
        losslessRedub: '后续若仅修改 kind: "voice" 的音色锚点，编排器会保留所有已生成的视觉定妆与分镜成片，只重走音频与总剪辑。',
      },
    });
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
          promptStructure: [...h3PromptSections(shot.video_route!.mode)],
          promptLanguageRule: '画面与声音描述用英文撰写；对白、歌词和画内文字保留原语言原样。',
          promptStructureNote: '这些分节名属于提示词内部结构，不是 API 参数，不要逐项作为请求字段提交。',
          promptCraft,
          ...(shot.video_route!.mode === 'r2va' ? { r2vaReferenceLimit: { ...R2VA_REF_LIMITS, audioRequiresImageOrVideo: true } } : {}),
        });
      }
      if (stage === 'code_video_author') Object.assign(context, {
        directory: 'shots/' + shot.shot_id + '/code/', hyperframesGuide, motionGuide, soundGuide, reviewPolicy: state.reviewPolicy,
        codeFeedback: runtime?.codeFeedback, codeFailures: runtime?.codeFailures ?? [], feedback: state.feedback,
        styleKey: script ? styleKey(script) : undefined,
        styleApproved: script ? Boolean(state.styleGroups?.[styleKey(script)]) : false,
      });
      if (stage === 'shot_review') Object.assign(context, {
        video: runtime?.videoRef, localVideo: runtime?.file, frames: runtime?.frames, probe: runtime?.probe,
        m4ReviewRule: '必须使用 M4 原生视频理解能力观看完整 MP4 与关键帧，并提交 inspectionMethod 与至少 2 条不同时间点的 observedTimeline 实看证据；严禁未看视频直接填 true。',
        ...(shot.engine === 'h3_video' ? { tailMarginSec: TAIL_MARGIN_SEC } : {}),
      });
      if (stage === 'shot_review' && runtime?.file) Object.assign(context, {
        reviewSource: runtime.videoRef ? 'minimax_file' : 'local',
        localVideoPath: store.path(runtime.file),
        localFramePaths: (runtime.frames ?? []).map(path => store.path(path)),
      });
    }
    if (stage === 'references_review' && script) Object.assign(context, {
      styleBible: script.global.style_bible,
      exclusions: script.anchors.exclusions,
      anchors: Object.entries(state.anchors).map(([anchorId, localPath]) => {
        const entity = script.anchors.entities.find(e => e.anchor_id === anchorId);
        return { anchorId, name: entity?.name, description: entity?.description, localPath, absolutePath: store.path(localPath) };
      }),
      voices: Object.entries(state.voices).map(([anchorId, voiceId]) => {
        const entity = script.anchors.entities.find(e => e.anchor_id === anchorId);
        const samplePath = state.voiceSamples?.[anchorId];
        const audition = state.voiceAuditions?.[anchorId];
        return {
          anchorId, voiceId, name: entity?.name, description: entity?.description,
          ...(samplePath ? { samplePath, sampleAbsolutePath: store.path(samplePath) } : {}),
          ...(audition ? { auditionVideo: audition.videoPath, auditionVideoPath: store.path(audition.videoPath), videoRef: audition.videoRef } : {}),
        };
      }),
      m4ReviewRule: '逐项核对定妆图画风/禁物/一致性，并用 M4 视频理解能力听审 auditionVideo MP4 检查性别错配、英文默认音色、电音/暴速/静音等硬伤；每项必须写入 observations 实看/实听证据。',
    });
    if (stage === 'post_review' && state.pendingPostReview) {
      const p = state.pendingPostReview;
      Object.assign(context, {
        kind: p.kind, shotId: p.shotId,
        sourceFile: p.sourceFile, sourceVideoPath: store.path(p.sourceFile),
        file: p.file, localVideoPath: store.path(p.file),
        frames: p.frames, localFramePaths: p.frames.map(f => store.path(f)),
        video: p.videoRef,
        reviewSource: p.videoRef ? 'minimax_file' : 'local',
        m4ReviewRule: '用 M4 原生视频理解能力对比原片与后处理输出片，提交 inspectionMethod 与至少 2 条 observedTimeline 实看证据，拦截擦糊脸、超分伪影或补帧果冻拖影。',
      });
    }
    if (stage === 'audio_review' && script) {
      let subtitlePreview: unknown = null;
      if (state.audio.subtitles && existsSync(store.path(state.audio.subtitles))) {
        try { subtitlePreview = JSON.parse(readFileSync(store.path(state.audio.subtitles), 'utf8')); } catch { subtitlePreview = null; }
      }
      Object.assign(context, {
        audio: state.audio,
        reviewVideo: state.audioReviewMedia?.videoPath,
        localVideoPath: state.audioReviewMedia?.videoPath ? store.path(state.audioReviewMedia.videoPath) : undefined,
        video: state.audioReviewMedia?.videoRef,
        reviewSource: state.audioReviewMedia?.videoRef ? 'minimax_file' : 'local',
        subtitlePreview,
        m4ReviewRule: '用 M4 原生视频理解能力播放 reviewVideo（含混音轨）并核对 subtitlePreview，提交 observedTimeline 实听证据，拦截多音字/专有名词念错、跨镜音色突变、电音/暴速、BGM 盖人声与字幕错字。',
      });
    }
    if (stage === 'master_composition' && script) Object.assign(context, {
      entryHtml: 'composition/master.html', timeline: this.timeline(state, script), audio: state.audio, postProduction: script.post_production,
      aspectRatio: project.aspectRatio, resolution: project.resolution ?? this.config.minimax.video.defaultResolution,
      feedback: state.feedback,
      hyperframesGuide, motionGuide, masterGuide, musicGuide, soundGuide,
    });
    if (stage === 'master_review' && state.masterReviewMedia) {
      const m = state.masterReviewMedia;
      Object.assign(context, {
        file: m.file, localVideoPath: store.path(m.file),
        frames: m.frames, localFramePaths: m.frames.map(f => store.path(f)),
        video: m.videoRef,
        reviewSource: m.videoRef ? 'minimax_file' : 'local',
        audio: state.audio,
        m4ReviewRule: '用 M4 原生视频理解能力完整看/听成片 MP4 及关键帧，提交 inspectionMethod 与至少 2 条跨全片时间戳的 observedTimeline 证据，拦截转场闪白、单镜黑屏、字幕遮挡正文、声画错位、跨镜变声、BGM 盖人声与片尾截断。',
      });
    }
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
    if (humanStages.has(state.stage)) {
      const fg = activeShot(state, script);
      const runtime = fg ? state.shots[fg.shot_id] : undefined;
      return {
        code: 'BLOCKED_BY_HUMAN_CHECKPOINT', ...status,
        review: runtime?.review,
        ...(state.stage === 'code_qa_failed' ? { codeFailures: runtime?.codeFailures ?? [], codeFeedback: runtime?.codeFeedback } : {}),
        ...(state.stage === 'style_checkpoint' ? { style: { key: runtime?.styleKey ?? (script ? styleKey(script) : undefined), approved: false, plannedRange: runtime?.plannedRange } } : {}),
      };
    }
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
    if (state.stage === 'released' && pendingUpscale(state))
      return { code: 'WORKER_REQUIRED', operation: 'upscale_shot', ...status };
    if (state.stage === 'released') return { code: 'RELEASED', ...status };
    const ticket = this.ticket(store, state, state.stage as TicketStage, script);
    return { code: 'TICKET_READY', ticket, stepsSnapshot: ticket.stepsSnapshot };
  }

  next(root: string) {
    return this.enqueue(root, () => {
      const store = new ProjectStore(root, this.config);
      return store.lock(() => this.nextResult(store, store.state()));
    });
  }

  /** Read-only version history: unlike next/status it never acquires the lock or repairs the journal. */
  scriptVersions(root: string, options: { query?: string; cursor?: string; limit?: number } = {}) {
    return this.enqueue(root, () => {
      const store = new ProjectStore(root, this.config);
      return listScriptVersions(store, options);
    });
  }

  scriptVersion(root: string, commit: string) {
    return this.enqueue(root, () => {
      const store = new ProjectStore(root, this.config);
      return getScriptVersion(store, commit);
    });
  }

  scriptDiff(root: string, from: string, to: string) {
    return this.enqueue(root, () => {
      const store = new ProjectStore(root, this.config);
      return diffScriptVersions(store, from, to);
    });
  }

  /** Inspect or compact intermediate project artifacts (defaults to read-only dry-run). */
  projectCompact(root: string, options: ProjectCompactOptions = {}) {
    return this.enqueue(root, () => {
      const store = new ProjectStore(root, this.config);
      if (options.dryRun !== false) {
        return compactProject(store, readStateSafe(store), { ...options, dryRun: true });
      }
      return store.lock(() => compactProject(store, store.state(), { ...options, dryRun: false }));
    });
  }

  /** Read-only restore preview: computes impact and a short-lived plan, never writes the project. */
  scriptRestorePreview(root: string, input: RestoreInput) {
    return this.enqueue(root, async () => {
      const store = new ProjectStore(root, this.config);
      let state: WorkflowState;
      try { state = store.state(); }
      catch (error) {
        throw new WorkflowError('STATE_UNAVAILABLE', '当前项目没有可读取的账本状态：' + (error instanceof Error ? error.message : String(error)));
      }
      return buildRestorePreview(store, state, input);
    });
  }

  /** Apply a prepared restore plan after explicit human confirmation. */
  scriptRestore(root: string, input: RestoreApplyInput) {
    return this.enqueue(root, () => {
      const store = new ProjectStore(root, this.config);
      return store.lock(() => applyScriptRestore(store, input));
    });
  }

  importScript(root: string, raw?: unknown, inputPath?: string) {
    return this.enqueue(root, () => {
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
    });
  }

  submit(root: string, id: string, result: unknown) {
    return this.enqueue(root, async () => {
      const store = new ProjectStore(root, this.config);
      return store.lock(async () => {
      const state = store.state();
      const script = store.script(state);
      const dirty = store.dirty(state);
      if (!dirty.dirty && script && state.backgroundVideo?.kind === 'host' && !state.backgroundVideo.readyForQa &&
          id === state.backgroundVideo.hostTicketId) {
        if (unknownJobs(store).length) throw new WorkflowError('UNKNOWN_JOB_LOCKED', 'Resolve the pending paid submission first');
        const submission = submitSchemas.host_media.parse(result);
        if (!('assets' in submission)) {
          throw new WorkflowError('HOST_WORK_ALREADY_CLAIMED', 'Supply the completed video asset for background shot ' + state.backgroundVideo.shotId);
        }
        const bgShot = script.shots[state.backgroundVideo.shotIndex];
        if (!bgShot || bgShot.shot_id !== state.backgroundVideo.shotId) {
          throw new WorkflowError('SHOT_MISMATCH', state.backgroundVideo.shotId);
        }
        const bgRuntime = runtimeFor(state, bgShot.shot_id);
        await importBackgroundHostVideo(
          this.context(store, state, script), bgShot, bgRuntime,
          state.backgroundVideo.returnStage === 'video_regeneration', submission.assets,
        );
        state.hostClaim = undefined;
        state.backgroundVideo.readyForQa = true;
        if (!state.lookaheadShotId || state.stage === 'code_video_author') {
          resumeFromBackgroundVideo(state);
        }
        state.serial++;
        autoAdvance(state, script);
        syncResumedHostClaim(state);
        store.save(state, 'Receive background host video ' + bgShot.shot_id);
        return this.nextResult(store, state);
      }
      const work = !dirty.dirty && script ? hostWork(this.context(store, state, script)) : undefined;
      const stage = dirty.dirty ? 'script_sync_from_md' : work ? 'host_media' : state.stage;
      if (!Object.hasOwn(submitSchemas, stage)) throw new WorkflowError('NO_ACTIVE_TICKET', 'Current stage does not accept a submission');
      if (id !== ticketId(state, stage, dirty.dirty ? dirty.sha256 : undefined)) {
        throw new WorkflowError('STALE_TICKET', 'Request the current work ticket');
      }
      if (unknownJobs(store).length) throw new WorkflowError('UNKNOWN_JOB_LOCKED', 'Resolve the pending paid submission first');
      const shot = activeShot(state, script);
      const runtime = shot && runtimeFor(state, shot.shot_id);
      switch (stage) {
        case 'host_media': {
          const submission = submitSchemas.host_media.parse(result);
          const task = work!;
          if ('claim' in submission) {
            if (task.kind === 'recover_video') throw new WorkflowError('HOST_RECOVERY_ONLY', 'Recover the existing task without submitting a new one');
            if (state.hostClaim?.ticketId === id) throw new WorkflowError('HOST_WORK_ALREADY_CLAIMED', 'Resume the existing host work without generating again');
            if (submission.defer && task.kind !== 'video') {
              throw new WorkflowError('INVALID_INPUT', 'Only video host work can be deferred for code-shot lookahead');
            }
            const estimated = (state.hostEstimatedSpend ?? 0) + task.estimate;
            const cap = store.project().budgetCap;
            if (cap !== undefined && totalSpent(store.root) + estimated > cap) {
              throw new WorkflowError('BUDGET_EXCEEDED', 'This host work would exceed the project budget estimate');
            }
            state.hostClaim = { ticketId: id, tool: submission.tool };
            state.hostEstimatedSpend = estimated;
            const req = (task.request && typeof task.request === 'object' ? task.request : {}) as Record<string, unknown>;
            if (task.kind === 'video') {
              recordCloudUsage(state, {
                kind: 'video',
                durationSec: Number(req.duration ?? shot?.timing.duration_sec ?? 0),
                resolution: typeof req.resolution === 'string' ? req.resolution : undefined,
              });
            } else if (task.kind === 'image') {
              recordCloudUsage(state, { kind: 'image', count: Number(req.n ?? 1) || 1 });
            } else if (task.kind === 'speech') {
              recordCloudUsage(state, { kind: 'speech', chars: Number(req.speechChars ?? 0) || 0 });
            } else if (task.kind === 'music') {
              recordCloudUsage(state, { kind: 'music' });
            } else if (task.kind === 'transcription') {
              recordCloudUsage(state, { kind: 'asr' });
            }
            if (submission.defer) {
              const nextCode = findNextLookaheadCodeShot(state, script!);
              if (nextCode) {
                state.backgroundVideo = {
                  shotId: shot!.shot_id, shotIndex: state.index, kind: 'host',
                  returnStage: state.stage as 'video_submit' | 'video_regeneration',
                  hostTicketId: id, tool: submission.tool,
                  ...(submission.taskId ? { taskId: submission.taskId } : {}),
                  startedAt: new Date().toISOString(),
                };
                state.lookaheadShotId = nextCode.shot_id;
                state.stage = 'code_video_author';
                state.serial++;
                store.save(state, 'Claim and defer host video ' + shot!.shot_id + ' for code lookahead');
                return this.nextResult(store, state);
              }
            }
            store.save(state, 'Claim host media work');
            return this.nextResult(store, state);
          }
          if ('defer' in submission) {
            if (task.kind !== 'video') throw new WorkflowError('INVALID_INPUT', 'Only video host work can be deferred for code-shot lookahead');
            if (state.hostClaim?.ticketId !== id) throw new WorkflowError('HOST_WORK_NOT_CLAIMED', 'Claim the host video ticket before deferring');
            const nextCode = findNextLookaheadCodeShot(state, script!);
            if (!nextCode) return this.nextResult(store, state);
            state.backgroundVideo = {
              shotId: shot!.shot_id, shotIndex: state.index, kind: 'host',
              returnStage: state.stage as 'video_submit' | 'video_regeneration',
              hostTicketId: id, tool: state.hostClaim.tool,
              ...(submission.taskId ? { taskId: submission.taskId } : {}),
              startedAt: new Date().toISOString(),
            };
            state.lookaheadShotId = nextCode.shot_id;
            state.stage = 'code_video_author';
            state.serial++;
            store.save(state, 'Defer host video ' + shot!.shot_id + ' for code lookahead');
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
          discardReviewFrames(store.root, state);
          state.serial++;
          autoAdvance(state, validated.script);
          store.writeScript(project, state, validated, dirty.exists ? dirty.sha256 : undefined);
          return this.nextResult(store, state);
        }
        case 'references_author':
          await this.submitReferences(this.context(store, state, script!), submitSchemas.references_author.parse(result));
          break;
        case 'references_review': {
          const review = submitSchemas.references_review.parse(result);
          const hasVisualAnchors = Object.keys(state.anchors).length > 0;
          const hasVoiceSamples = Object.keys(state.voiceSamples ?? {}).length > 0;
          if (hasVisualAnchors && !review.anchorsReviewed) {
            throw new WorkflowError('REVIEW_INCOMPLETE', '请先用多模态能力复查全部定妆参考图后再提交 references_review');
          }
          if (hasVoiceSamples && !review.voicesReviewed) {
            throw new WorkflowError('REVIEW_INCOMPLETE', '请先用 M4 视频理解能力听审音色试音卡 MP4 后再提交 references_review');
          }
          state.referencesReview = review;
          const severe = review.issues.filter(item => item.severity === 'severe');
          if (severe.length) {
            state.feedback = '定妆与音色前置复查发现严重问题：' + severe.map(item => (item.targetId ? `[${item.targetId}] ` : '') + item.description).join('；');
            for (const item of severe) {
              if (item.targetId && state.anchors[item.targetId]) delete state.anchors[item.targetId];
              if (item.targetId && state.voiceSamples?.[item.targetId]) delete state.voiceSamples[item.targetId];
              if (item.targetId && state.voiceAuditions?.[item.targetId]) delete state.voiceAuditions[item.targetId];
            }
            state.stage = 'references_author';
          } else {
            state.feedback = undefined;
            state.stage = 'references_checkpoint';
          }
          break;
        }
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
          runtime!.codeFeedback = undefined;
          runtime!.review = undefined;
          runtime!.file = undefined;
          runtime!.probe = undefined;
          if (runtime!.frames?.length) discardReviewFrames(store.root, state, runtime!.frames);
          runtime!.frames = undefined;
          runtime!.videoRef = undefined;
          state.stage = 'code_render';
          break;
        }
        case 'shot_review': {
          const review = submitSchemas.shot_review.parse(result);
          if (!review.videoReviewed || !review.framesReviewed) throw new WorkflowError('REVIEW_INCOMPLETE', 'Review video and screenshots first');
          this.assertObservedTimeline(review.observedTimeline, runtime?.probe?.duration, '镜头 ' + shot!.shot_id);
          const severe = review.issues.filter(item => item.severity === 'severe');
          if (shot!.engine === 'hyperframes_code') {
            if (severe.length) {
              const desc = severe.map(item => item.description).join('；');
              recordCodeFailure(this.context(store, state, script!), shot!, runtime!, 'shot_review', new WorkflowError('SHOT_REVIEW_SEVERE', desc));
              break;
            }
            runtime!.review = review;
            const policy = state.reviewPolicy?.codeVideo ?? 'style_once';
            const key = runtime!.styleKey ?? styleKey(script!);
            const planned = runtime!.plannedRange ?? { in: 0, out: runtime!.probe!.duration };
            if (policy === 'per_shot') {
              state.stage = 'human_checkpoint';
            } else if (policy === 'full_auto' || state.styleGroups?.[key]) {
              const hadPlatformBg = state.backgroundVideo?.kind === 'platform' &&
                !state.backgroundVideo.readyForQa && !state.backgroundVideo.failedStatus;
              adoptShot(state, script!, planned, policy === 'full_auto' ? 'full_auto' : 'style_approved');
              discardReviewFrames(store.root, state);
              if (hadPlatformBg) {
                const ctx = this.context(store, state, script!);
                if (state.backgroundVideo?.kind === 'platform' &&
                    !state.backgroundVideo.readyForQa && !state.backgroundVideo.failedStatus &&
                    state.stage === 'code_video_author') {
                  const bg = state.backgroundVideo;
                  const bgShot = script!.shots[bg.shotIndex];
                  const bgRuntime = runtimeFor(state, bg.shotId);
                  try {
                    const outcome = await pollVideo(ctx, bgShot, bgRuntime, undefined, { background: true });
                    bg.lastPolledAt = new Date().toISOString();
                    if (outcome === 'succeeded') { bg.readyForQa = true; resumeFromBackgroundVideo(state); }
                    else if (outcome === 'failed') { bg.failedStatus = 'failed'; resumeFromBackgroundVideo(state); }
                  } catch { /* retry on next boundary */ }
                } else if (!state.backgroundVideo && state.stage === 'video_poll' && !state.drainingVideo) {
                  const frontierShot = script!.shots[state.index];
                  const frontierRuntime = frontierShot && runtimeFor(state, frontierShot.shot_id);
                  if (frontierShot && frontierRuntime?.taskId) {
                    try { await pollVideo(ctx, frontierShot, frontierRuntime); } catch { /* retry on next poll */ }
                  }
                }
              }
            } else {
              state.stage = 'style_checkpoint';
            }
            break;
          }
          // H3 AI shots keep review frames alive for human_checkpoint (and autoAdvance blocks auto-approve on severe issues).
          runtime!.review = review;
          state.stage = 'human_checkpoint';
          break;
        }
        case 'post_review': {
          const review = submitSchemas.post_review.parse(result);
          if (!review.videoReviewed || !review.framesReviewed) throw new WorkflowError('REVIEW_INCOMPLETE', 'Review enhanced video and keyframes first');
          const pending = state.pendingPostReview;
          if (!pending) throw new WorkflowError('STAGE_MISMATCH', 'No pending post-process review');
          const spec = existsSync(store.path(pending.file)) ? await this.media.probe(store.path(pending.file)).catch(() => undefined) : undefined;
          this.assertObservedTimeline(review.observedTimeline, spec?.duration, `后处理 ${pending.kind}/${pending.shotId}`);
          if (pending.frames.length) discardReviewFrames(store.root, state, pending.frames);
          const severe = review.issues.filter(item => item.severity === 'severe');
          delete state.pendingPostReview;
          if (severe.length) {
            const desc = severe.map(item => item.description).join('；');
            state.feedback = `后处理 ${pending.kind}（${pending.shotId}）复查发现严重画质问题：${desc}`;
            const rt = state.shots[pending.shotId];
            if (pending.kind === 'vsr') {
              if (rt) rt.vsr = undefined;
              state.explicitRequests.vsrShots = state.explicitRequests.vsrShots.filter(id => id !== pending.shotId);
            } else if (pending.kind === 'upscale_shot') {
              const plan = state.shotUpscales?.[pending.shotId];
              if (plan?.completed) {
                plan.history.push({ ...plan.completed, stale: true, staleReason: 'post_review_rejected' });
                delete plan.completed;
              }
            } else if (pending.kind === 'interpolate') {
              const target = state.interpolation?.shots?.[pending.shotId];
              if (target?.completed) {
                pushPrevious(target, target.completed, 'post_review_rejected');
                target.completed = undefined;
                target.failed = { multiplier: target.multiplier, error: desc, at: new Date().toISOString() };
              }
              if (rt) rt.interpolated = undefined;
            }
          }
          state.stage = pending.returnStage;
          break;
        }
        case 'audio_review': {
          const review = submitSchemas.audio_review.parse(result);
          const hasAudio = Boolean(state.audio.mix ?? state.audio.dialogue);
          const hasSubs = Boolean(state.audio.subtitles);
          if (hasAudio && !review.audioReviewed) throw new WorkflowError('REVIEW_INCOMPLETE', '请先通过试听 MP4 复查音频轨后再提交 audio_review');
          if (hasSubs && !review.subtitlesReviewed) throw new WorkflowError('REVIEW_INCOMPLETE', '请先核对字幕时间轴与文案后再提交 audio_review');
          state.audioReview = review;
          const severe = review.issues.filter(item => item.severity === 'severe');
          if (severe.length) {
            state.feedback = '音频与字幕复查发现严重问题：' + severe.map(item => item.description).join('；');
            const target = severe.some(item => !item.target || item.target === 'tts') ? 'tts'
              : severe.some(item => item.target === 'bgm') ? 'bgm' : 'asr';
            if (target === 'tts') state.audio = {};
            else if (target === 'bgm') { delete state.audio.bgm; delete state.audio.mix; }
            else delete state.audio.subtitles;
            state.audioReviewMedia = undefined;
            state.stage = target;
          } else {
            state.feedback = undefined;
            state.stage = 'master_composition';
          }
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
        case 'master_review': {
          const review = submitSchemas.master_review.parse(result);
          const hasAudio = Boolean(state.audio.mix ?? state.audio.dialogue);
          if (!review.videoReviewed || !review.framesReviewed || (hasAudio && !review.audioReviewed)) {
            throw new WorkflowError('REVIEW_INCOMPLETE', '请先完整观看并试听最终成片 MP4 及关键帧后再提交 master_review');
          }
          const media = state.masterReviewMedia;
          const masterPath = media?.file ?? state.output ?? state.master;
          const spec = masterPath && existsSync(store.path(masterPath))
            ? await this.media.probe(store.path(masterPath)).catch(() => undefined)
            : undefined;
          this.assertObservedTimeline(review.observedTimeline, spec?.duration, '最终成片');
          state.masterReview = review;
          const severe = review.issues.filter(item => item.severity === 'severe');
          if (severe.length) {
            state.feedback = '成片复查发现严重问题：' + severe.map(item => item.description).join('；');
            const returnTo = severe.find(item => item.returnTo)?.returnTo ?? 'master_composition';
            if (returnTo === 'tts') { state.audio = {}; invalidateMasterDerived(state, 'master_review_rejected', { keepMaster: false }); state.composition = undefined; }
            else if (returnTo === 'bgm') { delete state.audio.bgm; delete state.audio.mix; invalidateMasterDerived(state, 'master_review_rejected', { keepMaster: false }); state.composition = undefined; }
            else if (returnTo === 'asr') { delete state.audio.subtitles; invalidateMasterDerived(state, 'master_review_rejected', { keepMaster: false }); state.composition = undefined; }
            else if (returnTo === 'upscale') { state.upscale = undefined; state.output = state.master; }
            else if (returnTo === 'interpolate_master') {
              const mt = state.interpolation?.master;
              if (mt?.completed) { pushPrevious(mt, mt.completed, 'master_review_rejected'); mt.completed = undefined; }
              state.output = state.upscale?.outputPath ? 'exports/master.2k.mp4' : state.master;
            } else {
              invalidateMasterDerived(state, 'master_review_rejected', { keepMaster: false });
              state.composition = undefined;
            }
            state.stage = returnTo;
          } else {
            if (media?.frames?.length) discardReviewFrames(store.root, state, media.frames);
            state.masterReviewMedia = undefined;
            state.feedback = undefined;
            state.stage = 'release_checkpoint';
          }
          break;
        }
      }
      state.serial++;
      autoAdvance(state, script);
      if (stage === 'shot_review') discardReviewFrames(store.root, state);
      syncResumedHostClaim(state);
      store.save(state, 'Accept ' + stage + ' ticket');
      return this.nextResult(store, state);
      });
    });
  }

  private assertObservedTimeline(observations: Array<{ atSec: number }>, durationSec: number | undefined, label: string) {
    if (observations.length < 2) {
      throw new WorkflowError('REVIEW_EVIDENCE_REQUIRED', `${label} 需提交至少 2 条不同时间点的 observedTimeline 实看证据。`);
    }
    const maxAllowed = durationSec && durationSec > 0 ? durationSec + 0.5 : Infinity;
    for (const item of observations) {
      if (item.atSec > maxAllowed) {
        throw new WorkflowError('REVIEW_EVIDENCE_INVALID', `${label} 实看时间点 ${item.atSec}s 超出视频时长 ${durationSec?.toFixed(2)}s。`);
      }
    }
    if (durationSec && durationSec >= 1) {
      const times = observations.map(o => o.atSec);
      if (Math.max(...times) - Math.min(...times) < 0.25) {
        throw new WorkflowError('REVIEW_EVIDENCE_REQUIRED', `${label} 的 observedTimeline 须覆盖视频不同时间段（至少间隔 0.25s），不能重复填同一时间点。`);
      }
    }
  }

  private async enterPostReview(
    ctx: WorkerContext,
    kind: 'vsr' | 'upscale_shot' | 'interpolate',
    shotId: string,
    sourceFile: string,
    file: string,
    returnStage: Stage,
  ) {
    const abs = ctx.store.path(file);
    const dir = ctx.store.path('assets/review/post-' + kind + '-' + shotId + '-r' + ctx.state.revision + '-s' + ctx.state.serial);
    const extracted = await this.media.extractReviewFrames(abs, dir);
    const frames = extracted.map((frame, index) => registerAsset(ctx.store.root, {
      id: 'post-' + kind + '-' + shotId + '-r' + ctx.state.revision + '-s' + ctx.state.serial + '-f' + (index + 1),
      kind: 'keyframe',
      localPath: frame,
    }).localPath);
    const videoRef = this.config.generationMode === 'platform' && this.provider.http.hasCredentials()
      ? await this.provider.http.upload(abs, 'video_understanding', ctx.store.path('ledger/files-cache.json'))
      : undefined;
    ctx.state.pendingPostReview = { kind, shotId, sourceFile, file, frames, ...(videoRef ? { videoRef } : {}), returnStage };
    ctx.state.stage = 'post_review';
  }

  private async enterMasterReview(ctx: WorkerContext, file: string) {
    const abs = ctx.store.path(file);
    const dir = ctx.store.path('assets/review/master-r' + ctx.state.revision + '-s' + ctx.state.serial);
    const extracted = await this.media.extractReviewFrames(abs, dir);
    const frames = extracted.map((frame, index) => registerAsset(ctx.store.root, {
      id: 'master-r' + ctx.state.revision + '-s' + ctx.state.serial + '-f' + (index + 1),
      kind: 'keyframe',
      localPath: frame,
    }).localPath);
    const videoRef = this.config.generationMode === 'platform' && this.provider.http.hasCredentials()
      ? await this.provider.http.upload(abs, 'video_understanding', ctx.store.path('ledger/files-cache.json'))
      : undefined;
    ctx.state.masterReviewMedia = { file, frames, ...(videoRef ? { videoRef } : {}) };
    ctx.state.masterReview = undefined;
    ctx.state.stage = 'master_review';
  }

  private async submitReferences(ctx: WorkerContext, submission: z.infer<typeof submitSchemas.references_author>) {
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
    const audioExts = new Set(['.wav', '.mp3', '.m4a', '.flac', '.ogg', '.aac']);
    const voices = submission.voices.map(item => {
      validate(item.anchorId, true);
      if (item.samplePath !== undefined) {
        const localPath = existingFile(ctx.store, item.samplePath);
        if (!audioExts.has(extname(localPath).toLowerCase())) {
          throw new WorkflowError('INVALID_INPUT_FILE', 'Voice sample must be an audio file: ' + item.samplePath);
        }
        return { ...item, samplePath: localPath };
      }
      return item;
    });
    const images = submission.images.map(item => {
      validate(item.anchorId, false);
      const request = imageRequestSchema.parse({ model: ctx.config.minimax.image.defaultModel, ...item.request });
      const referenceCount = request.reference_image ? [request.reference_image].flat().length : 0;
      validatePrompt(request.prompt, ctx.script, { asset: 'image', referenceCount });
      return item;
    });
    for (const entity of entities.values()) {
      if (seen.has(entity.anchor_id)) continue;
      if (entity.kind === 'voice') {
        const existingVoice = entity.voice_spec?.voice_id ?? ctx.state.voices[entity.anchor_id];
        if (existingVoice) {
          voices.push({ anchorId: entity.anchor_id, voiceId: existingVoice });
          continue;
        }
      } else if (ctx.state.anchors[entity.anchor_id] && existsSync(ctx.store.path(ctx.state.anchors[entity.anchor_id]!))) {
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
    for (const item of voices) {
      Object.defineProperty(ctx.state.voices, item.anchorId, { value: item.voiceId, enumerable: true, configurable: true, writable: true });
      if (item.samplePath) {
        const id = 'voice-sample-' + item.anchorId + '-r' + ctx.state.revision + '-s' + ctx.state.serial;
        const asset = registerAsset(ctx.store.root, {
          id,
          localPath: item.samplePath,
          kind: 'voiceover',
          metadata: { anchorId: item.anchorId, voiceId: item.voiceId, role: 'voice_sample' },
        });
        ctx.state.voiceSamples ??= {};
        Object.defineProperty(ctx.state.voiceSamples, item.anchorId, { value: asset.localPath, enumerable: true, configurable: true, writable: true });
      }
    }
    ctx.state.imageQueue = images;
    if (images.length) ctx.state.stage = 'images';
    else await enterReferencesReview(ctx);
  }

  private revise(state: WorkflowState, old: Script | undefined, revised: Script, stage: Stage) {
    if (!old || ['script_author', 'script_checkpoint'].includes(state.stage)) {
      state.stage = 'script_checkpoint';
      return;
    }
    const bgShot = state.backgroundVideo?.kind === 'platform' ? old.shots[state.backgroundVideo.shotIndex] : undefined;
    const oldPending = state.drainingVideo ??
      (bgShot ? { shot: bgShot, runtime: structuredClone(runtimeFor(state, bgShot.shot_id)) } : undefined) ??
      (state.stage === 'video_poll' && old.shots[state.index] ? {
        shot: old.shots[state.index], runtime: structuredClone(runtimeFor(state, old.shots[state.index].shot_id)),
      } : undefined);
    delete state.lookaheadShotId;
    delete state.backgroundVideo;

    const oldVisualMap = new Map(old.anchors.entities.filter(e => e.kind !== 'voice').map(e => [e.anchor_id, e]));
    const newVisualMap = new Map(revised.anchors.entities.filter(e => e.kind !== 'voice').map(e => [e.anchor_id, e]));
    const oldVoiceMap = new Map(old.anchors.entities.filter(e => e.kind === 'voice').map(e => [e.anchor_id, e]));
    const newVoiceMap = new Map(revised.anchors.entities.filter(e => e.kind === 'voice').map(e => [e.anchor_id, e]));
    const allVoiceIds = new Set([...oldVoiceMap.keys(), ...newVoiceMap.keys()]);

    const changedVisualAnchorIds = new Set<string>();
    for (const [id, entity] of newVisualMap) {
      const prev = oldVisualMap.get(id);
      if (!prev || JSON.stringify(prev) !== JSON.stringify(entity)) changedVisualAnchorIds.add(id);
    }
    for (const id of oldVisualMap.keys()) {
      if (!newVisualMap.has(id)) changedVisualAnchorIds.add(id);
    }
    const exclusionsChanged = JSON.stringify(old.anchors.exclusions) !== JSON.stringify(revised.anchors.exclusions);
    const voiceAnchorsChanged = JSON.stringify([...oldVoiceMap.values()]) !== JSON.stringify([...newVoiceMap.values()]);

    const styleChanged = old.global.style_bible !== revised.global.style_bible;
    const audioStrategyChanged = old.global.audio_strategy !== revised.global.audio_strategy;
    const globalAnyChanged = JSON.stringify(old.global) !== JSON.stringify(revised.global);
    const audioTracksChanged = JSON.stringify(old.post_production.audio_tracks) !== JSON.stringify(revised.post_production.audio_tracks);
    const subtitlesChanged = JSON.stringify(old.post_production.subtitles) !== JSON.stringify(revised.post_production.subtitles);
    const postLayoutChanged =
      JSON.stringify(old.post_production.overlays) !== JSON.stringify(revised.post_production.overlays) ||
      JSON.stringify(old.post_production.transitions) !== JSON.stringify(revised.post_production.transitions) ||
      JSON.stringify(old.post_production.master) !== JSON.stringify(revised.post_production.master);

    const analysis = analyzeScriptDiff(old, revised);
    const timelineOrderChanged = analysis.stats.added > 0 || analysis.stats.removed > 0 || analysis.stats.moved > 0;
    const oldShotMap = new Map(old.shots.map(s => [s.shot_id, s]));
    const diffById = new Map(analysis.shots.items.map(item => [item.shotId, item]));
    const mediaRedo = new Set<string>();
    const audioOnlyShots = new Set<string>();
    let timelineDurationChanged = false;

    const classifyField = (key: string, prevShot: Shot, nextShot: Shot): 'note' | 'acceptance' | 'audio' | 'media' => {
      if (key === 'title' || key === 'scene_group' || key === 'source_excerpt' || key === 'dramatic_intent') return 'note';
      if (key === 'acceptance' || key === 'constraints') return 'acceptance';
      if (key === 'timing.speech_sec' || key === 'timing.action_pause_sec' || key === 'timing.rationale' || key === 'timing.budget_source') return 'audio';
      if (key === 'audio.speaker_voice_anchor_id' && nextShot.audio.mode === 'tts_voiceover') return 'audio';
      if (key.startsWith('beats.') && key.includes('.dialogue') && nextShot.audio.mode === 'tts_voiceover') return 'audio';
      if (key === 'anchor_refs' && nextShot.audio.mode === 'tts_voiceover') {
        const prevVisualRefs = prevShot.anchor_refs.filter(id => !allVoiceIds.has(id));
        const nextVisualRefs = nextShot.anchor_refs.filter(id => !allVoiceIds.has(id));
        if (JSON.stringify(prevVisualRefs) === JSON.stringify(nextVisualRefs)) return 'audio';
      }
      return 'media';
    };

    for (const shot of revised.shots) {
      const prev = oldShotMap.get(shot.shot_id);
      if (!prev) {
        mediaRedo.add(shot.shot_id);
        continue;
      }
      if (prev.timing.duration_sec !== shot.timing.duration_sec) timelineDurationChanged = true;
      if (styleChanged ||
          shot.anchor_refs.some(id => changedVisualAnchorIds.has(id)) ||
          (exclusionsChanged && shot.engine === 'h3_video')) {
        mediaRedo.add(shot.shot_id);
        continue;
      }
      const diffItem = diffById.get(shot.shot_id);
      const changedFields = diffItem?.fields.filter(f => f.change !== 'unchanged') ?? [];
      if (!changedFields.length) continue;
      const classes = changedFields.map(f => classifyField(f.key, prev, shot));
      if (classes.includes('media')) mediaRedo.add(shot.shot_id);
      else if (classes.includes('audio')) audioOnlyShots.add(shot.shot_id);
    }

    // Propagate media redo strictly along explicit tail_frame / video_extend dependencies.
    const revisedIds = new Set(revised.shots.map(s => s.shot_id));
    for (let pass = 0; pass < revised.shots.length + 2; pass++) {
      let propagated = false;
      for (const shot of revised.shots) {
        if (mediaRedo.has(shot.shot_id)) continue;
        if (shot.continuity.mode !== 'tail_frame' && shot.continuity.mode !== 'video_extend') continue;
        const fromId = shot.continuity.from_shot_id;
        if (!fromId || fromId === shot.shot_id) continue;
        if (mediaRedo.has(fromId) || !revisedIds.has(fromId)) {
          mediaRedo.add(shot.shot_id);
          propagated = true;
        }
      }
      if (!propagated) break;
    }

    const anyStructuralChange =
      globalAnyChanged || changedVisualAnchorIds.size > 0 || exclusionsChanged || voiceAnchorsChanged ||
      audioTracksChanged || subtitlesChanged || postLayoutChanged || timelineOrderChanged || analysis.stats.modified > 0;
    if (stage === 'script_sync' && !anyStructuralChange) {
      throw new WorkflowError('SCRIPT_SYNC_REQUIRED', 'Update the affected shot or creative constraints before regeneration');
    }

    // Update anchor & voice bindings without discarding unchanged bindings.
    for (const id of Object.keys(state.anchors)) {
      if (!newVisualMap.has(id) || changedVisualAnchorIds.has(id)) delete state.anchors[id];
    }
    const nextVoices: Record<string, string> = {};
    let voiceNeedsAuth = false;
    for (const entity of newVoiceMap.values()) {
      const prev = oldVoiceMap.get(entity.anchor_id);
      const changed = JSON.stringify(prev) !== JSON.stringify(entity);
      const hadExplicitVoiceId = Boolean(prev?.voice_spec?.voice_id);
      const resolvedId = entity.voice_spec?.voice_id ?? (hadExplicitVoiceId ? undefined : state.voices[entity.anchor_id]);
      if (resolvedId) {
        Object.defineProperty(nextVoices, entity.anchor_id, { value: resolvedId, enumerable: true, configurable: true, writable: true });
        if (changed && state.voiceSamples) delete state.voiceSamples[entity.anchor_id];
      } else if (entity.required_for_generation) {
        voiceNeedsAuth = true;
      }
    }
    if (!voiceNeedsAuth) {
      try { checkedSpeechLines(revised, nextVoices); } catch { voiceNeedsAuth = true; }
    }
    if (state.voiceSamples) {
      for (const id of Object.keys(state.voiceSamples)) {
        if (!newVoiceMap.has(id)) delete state.voiceSamples[id];
      }
    }
    state.voices = nextVoices;

    const visualNeedsAuth = [...newVisualMap.values()].some(
      entity => entity.required_for_generation && !state.anchors[entity.anchor_id],
    );
    const inReferencesStage = ['references_author', 'references_checkpoint', 'images'].includes(state.stage);
    const needsReferences = inReferencesStage || visualNeedsAuth || voiceNeedsAuth;

    // Invalidate ONLY affected shots; keep all unaffected completed shots intact.
    for (const id of Object.keys(state.shots)) {
      if (!revisedIds.has(id)) delete state.shots[id];
    }
    for (const shot of revised.shots) {
      const rt = state.shots[shot.shot_id];
      if (rt) {
        delete rt.resumeReady;
        delete rt.lookaheadCompleted;
      }
      if (!mediaRedo.has(shot.shot_id)) continue;
      invalidateShotDerived(state, shot.shot_id, 'script_revised', { vsr: true, keepMaster: true });
      const previous = runtimeFor(state, shot.shot_id);
      state.shots[shot.shot_id] = { attempt: previous.attempt + 1 };
    }
    for (const id of Object.keys(state.shotUpscales ?? {})) {
      if (!revised.shots.some(s => s.shot_id === id && s.engine === 'h3_video')) delete state.shotUpscales![id];
    }
    for (const id of Object.keys(state.interpolation?.shots ?? {})) {
      if (!revisedIds.has(id)) delete state.interpolation!.shots[id];
    }

    const isCompleted = (shotId: string) => {
      const rt = state.shots[shotId];
      return Boolean(rt?.file && rt.probe && rt.range);
    };
    const firstIncomplete = revised.shots.findIndex(s => !isCompleted(s.shot_id));
    const dialogueDirty = voiceAnchorsChanged || audioStrategyChanged || audioOnlyShots.size > 0 ||
      timelineOrderChanged || timelineDurationChanged || mediaRedo.size > 0;
    const bgmDirty = audioTracksChanged || timelineOrderChanged || timelineDurationChanged || mediaRedo.size > 0;
    const subtitlesDirty = subtitlesChanged || dialogueDirty;
    const masterDirty = postLayoutChanged || dialogueDirty || bgmDirty || subtitlesDirty;

    delete state.resumeAfterShots;
    const prevStage = state.stage;

    if (needsReferences) {
      state.imageQueue = [];
      state.index = 0;
      state.stage = 'references_author';
      for (const shot of revised.shots) {
        if (isCompleted(shot.shot_id)) state.shots[shot.shot_id]!.resumeReady = true;
      }
    } else if (firstIncomplete >= 0) {
      state.index = firstIncomplete;
      state.stage = startShot(revised.shots[firstIncomplete]!);
      for (let i = firstIncomplete + 1; i < revised.shots.length; i++) {
        const id = revised.shots[i]!.shot_id;
        if (isCompleted(id)) state.shots[id]!.resumeReady = true;
      }
    } else {
      state.index = revised.shots.length;
      if (dialogueDirty) {
        state.stage = postShotStage(state);
      } else if (bgmDirty) {
        state.stage = prevStage === 'tts' ? 'tts' : 'bgm';
      } else if (subtitlesDirty) {
        state.stage = ['tts', 'bgm'].includes(prevStage) ? prevStage : 'asr';
      } else if (masterDirty) {
        state.stage = ['tts', 'bgm', 'asr'].includes(prevStage) ? prevStage : 'master_composition';
      } else if (prevStage === 'released' || prevStage === 'script_sync') {
        state.stage = state.master ? 'release_checkpoint' : postShotStage(state);
      }
    }

    if (dialogueDirty) {
      state.audio = {};
      state.audioReview = undefined;
      state.audioReviewMedia = undefined;
    } else {
      if (bgmDirty) delete state.audio.bgm;
      if (subtitlesDirty) delete state.audio.subtitles;
      if (bgmDirty || subtitlesDirty) {
        state.audioReview = undefined;
        state.audioReviewMedia = undefined;
      }
    }
    if (masterDirty || needsReferences) {
      invalidateMasterDerived(state, 'script_revised', { keepMaster: false });
      state.composition = undefined;
      state.upscale = undefined;
      state.masterReview = undefined;
      state.masterReviewMedia = undefined;
    }
    if (needsReferences) {
      state.referencesReview = undefined;
      state.voiceAuditions = undefined;
    }
    delete state.pendingPostReview;

    if (oldPending?.runtime.taskId) {
      state.drainingVideo = { ...oldPending, resumeStage: state.stage };
      state.stage = 'video_poll';
    }
    state.explicitRequests.vsrShots = state.explicitRequests.vsrShots.filter(id => revisedIds.has(id));
    state.explicitRequests.interpolateShots = state.explicitRequests.interpolateShots.filter(id => revisedIds.has(id));
    state.feedback = undefined;
  }

  private context(store: ProjectStore, state: WorkflowState, script: Script): WorkerContext {
    return { store, state, script, project: store.project(), provider: this.provider, media: this.media, config: this.config };
  }

  runWorkers(root: string, operation?: WorkerStage) {
    return this.enqueue(root, () => {
      const store = new ProjectStore(root, this.config);
      return store.lock(async () => {
      const state = store.state();
      if (store.dirty(state).dirty || unknownJobs(store).length) return this.nextResult(store, state);
      if (operation === 'vsr') requireExplicit(state.explicitRequests.vsrShots.length > 0);
      if (operation === 'upscale') requireExplicit(state.explicitRequests.upscale2k);
      if (operation === 'interpolate') requireExplicit(state.explicitRequests.interpolateShots.length > 0);
      if (operation === 'interpolate_master') requireExplicit(state.explicitRequests.interpolateMaster);
      if (operation === 'upscale_shot') requireExplicit(Boolean(state.shotUpscales && Object.keys(state.shotUpscales).length));
      if (state.stage === 'released' && pendingUpscale(state) && (!operation || operation === 'upscale_shot')) {
        await this.upscaleShot(this.context(store, state, store.script(state)!));
        state.serial++;
        store.save(state, 'Add reusable 2K shot without changing the release');
        return this.nextResult(store, state);
      }
      if (operation === 'video_poll' && state.backgroundVideo?.kind === 'platform' &&
          !state.backgroundVideo.readyForQa && !state.backgroundVideo.failedStatus) {
        const script = store.script(state)!;
        const ctx = this.context(store, state, script);
        const bg = state.backgroundVideo;
        const bgShot = script.shots[bg.shotIndex];
        const bgRuntime = runtimeFor(state, bg.shotId);
        const outcome = await pollVideo(ctx, bgShot, bgRuntime, undefined, { background: true });
        bg.lastPolledAt = new Date().toISOString();
        if (outcome === 'succeeded') {
          bg.readyForQa = true;
          if (!state.lookaheadShotId || state.stage === 'code_video_author') resumeFromBackgroundVideo(state);
        } else if (outcome === 'failed') {
          bg.failedStatus = 'failed';
          if (!state.lookaheadShotId || state.stage === 'code_video_author') resumeFromBackgroundVideo(state);
        }
        state.serial++;
        if (!store.dirty(state).dirty && !unknownJobs(store).length) autoAdvance(state, script);
        store.save(state, 'Poll background video ' + bg.shotId);
        return this.nextResult(store, state);
      }
      if (!workerSet.has(state.stage)) return this.nextResult(store, state);
      if (operation && operation !== state.stage) throw new WorkflowError('WORKER_NOT_READY', 'Current worker is ' + state.stage);
      const script = store.script(state)!;
      const ctx = this.context(store, state, script);
      const work = hostWork(ctx);
      if (work && (work.localWorker !== operation || !operation || state.hostClaim?.ticketId === ticketId(state, 'host_media'))) {
        return this.nextResult(store, state);
      }
      const shot = activeShot(state, script)!;
      const runtime = shot && runtimeFor(state, shot.shot_id);
      const stage = state.stage;
      const hadPlatformBg = state.backgroundVideo?.kind === 'platform' && !state.backgroundVideo.readyForQa && !state.backgroundVideo.failedStatus;
      switch (stage) {
        case 'images': {
          const item = state.imageQueue[0];
          await generateImage(ctx);
          recordCloudUsage(state, { kind: 'image', count: Number(item?.request?.n ?? 1) || 1 });
          break;
        }
        case 'video_submit': {
          await submitVideo(ctx, shot, runtime);
          recordCloudUsage(state, { kind: 'video', durationSec: shot.timing.duration_sec, resolution: shotResolution(shot, runtime, ctx.project) });
          break;
        }
        case 'video_poll': {
          const draining = state.drainingVideo;
          if (!draining) {
            const outcome = await pollVideo(ctx, shot, runtime);
            if (outcome === 'pending') {
              const nextCode = findNextLookaheadCodeShot(state, script);
              if (nextCode) {
                const now = new Date().toISOString();
                state.backgroundVideo = {
                  shotId: shot.shot_id, shotIndex: state.index, kind: 'platform', returnStage: 'video_poll',
                  taskId: runtime.taskId, startedAt: now, lastPolledAt: now,
                };
                state.lookaheadShotId = nextCode.shot_id;
                state.stage = 'code_video_author';
              }
            }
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
        case 'code_render':
          if (shot.engine === 'hyperframes_code') {
            try { await renderCode(ctx, shot, runtime); } catch (error) { recordCodeFailure(ctx, shot, runtime, 'code_render', error); }
          } else await renderCode(ctx, shot, runtime);
          break;
        case 'media_qa': await prepareReview(ctx, shot, runtime); break;
        case 'video_regeneration': {
          await regenerateVideo(ctx, shot, runtime);
          recordCloudUsage(state, { kind: 'video', durationSec: shot.timing.duration_sec, resolution: '2K' });
          break;
        }
        case 'tail': {
          const id = shotAssetId(shot, runtime);
          const output = store.path('assets/tails/' + id + '.png');
          await this.media.extractTail(store.path(runtime.file!), output, runtime.range!.out, runtime.range!.in);
          runtime.tail = registerAsset(store.root, { id: id + '-tail', kind: 'tail', localPath: output, derivedFrom: id }).localPath;
          advance(state, script);
          break;
        }
        case 'upscale_shot': await this.upscaleShot(ctx); break;
        case 'vsr': await this.vsr(ctx); break;
        case 'interpolate':
          try { await this.interpolate(ctx); } catch (error) {
            state.serial++;
            store.save(state, 'Record interpolation failure');
            throw error;
          }
          break;
        case 'tts': await buildDialogue(ctx); break;
        case 'bgm': await buildMusic(ctx); break;
        case 'asr': await alignSubtitles(ctx); break;
        case 'master_render': await this.renderMaster(ctx); break;
        case 'upscale': await this.upscale(ctx); break;
        case 'interpolate_master':
          try { await this.interpolateMaster(ctx); } catch (error) {
            state.serial++;
            store.save(state, 'Record interpolation failure');
            throw error;
          }
          break;
      }
      if (!store.dirty(state).dirty && !unknownJobs(store).length) autoAdvance(state, script);
      if (stage === 'media_qa' || stage === 'tail') {
        if (state.backgroundVideo?.kind === 'platform' &&
            !state.backgroundVideo.readyForQa && !state.backgroundVideo.failedStatus &&
            state.stage === 'code_video_author') {
          const bg = state.backgroundVideo;
          const bgShot = script.shots[bg.shotIndex];
          const bgRuntime = runtimeFor(state, bg.shotId);
          try {
            const outcome = await pollVideo(ctx, bgShot, bgRuntime, undefined, { background: true });
            bg.lastPolledAt = new Date().toISOString();
            if (outcome === 'succeeded') { bg.readyForQa = true; resumeFromBackgroundVideo(state); }
            else if (outcome === 'failed') { bg.failedStatus = 'failed'; resumeFromBackgroundVideo(state); }
          } catch {
            // Keep the completed code shot; background video will be checked at the next boundary or explicit poll.
          }
        } else if (hadPlatformBg && !state.backgroundVideo && state.stage === 'video_poll' && !state.drainingVideo) {
          const frontierShot = script.shots[state.index];
          const frontierRuntime = frontierShot && runtimeFor(state, frontierShot.shot_id);
          if (frontierShot && frontierRuntime?.taskId) {
            try { await pollVideo(ctx, frontierShot, frontierRuntime); } catch { /* retry on next poll */ }
          }
        }
      }
      state.serial++;
      syncResumedHostClaim(state);
      store.save(state, 'Complete worker ' + stage);
      return this.nextResult(store, state);
      });
    });
  }

  humanDecide(root: string, raw: unknown, expectedSerial?: number) {
    const decision = decisionSchema.parse(raw);
    return this.enqueue(root, () => {
      const store = new ProjectStore(root, this.config);
      return store.lock(async () => {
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
          await this.applyDecision(store, state, decision, script);
        }
        state.serial++;
        if (!store.dirty(state).dirty && !unknownJobs(store).length) autoAdvance(state, script);
        syncResumedHostClaim(state);
        store.save(state, 'Record human decision ' + decision.type);
        return this.nextResult(store, state);
      });
    });
  }

  private async applyDecision(store: ProjectStore, state: WorkflowState, decision: Exclude<Decision, { type: 'resolve_unknown' }>, script?: Script) {
    const shot = activeShot(state, script);
    switch (decision.type) {
      case 'approve_script': {
        expectStage(state, 'script_checkpoint');
        const pending = state.pendingRestoreConfirmation;
        if (pending) {
          // Restored drafts resume from the first stage that needs work; reusable shots were flagged for advance() to skip.
          delete state.pendingRestoreConfirmation;
          state.stage = pending.resumeStage;
          state.index = pending.resumeIndex;
        } else {
          state.stage = 'references_author';
        }
        break;
      }
      case 'approve_anchors':
      case 'approve_references': expectStage(state, 'references_checkpoint'); resumeFromReferences(state, script!); break;
      case 'approve_style': {
        expectStage(state, 'style_checkpoint');
        if (!shot || !script || shot.engine !== 'hyperframes_code') {
          throw new WorkflowError('STAGE_MISMATCH', 'Style confirmation applies to the current code video shot');
        }
        const runtime = runtimeFor(state, shot.shot_id);
        const key = runtime.styleKey ?? styleKey(script);
        state.styleGroups ??= {};
        state.styleGroups[key] = {
          key, styleBible: script.global.style_bible, specVersion: STYLE_SPEC_VERSION,
          confirmedRevision: state.revision, confirmedAt: new Date().toISOString(),
          sampleShotId: shot.shot_id, ...(runtime.file ? { sampleVideo: runtime.file } : {}),
          approvedBy: 'director',
        };
        runtime.styleKey = key;
        const range = runtime.plannedRange ?? (runtime.probe ? { in: 0, out: runtime.probe.duration } : undefined);
        if (!range) throw new WorkflowError('REVIEW_INCOMPLETE', 'The style sample has no measured media');
        adoptShot(state, script, range, 'style_approved');
        discardReviewFrames(store.root, state);
        break;
      }
      case 'set_review_policy': {
        if (state.stage === 'released') throw new WorkflowError('STAGE_MISMATCH', 'The project was already released');
        if (decision.codeVideo === undefined && decision.aiVideo === undefined) {
          throw new WorkflowError('INVALID_INPUT', 'Specify codeVideo or aiVideo');
        }
        state.reviewPolicy = {
          codeVideo: decision.codeVideo ?? state.reviewPolicy?.codeVideo ?? 'style_once',
          aiVideo: decision.aiVideo ?? state.reviewPolicy?.aiVideo ?? 'per_shot',
        };
        if (state.stage === 'style_checkpoint' && state.reviewPolicy.codeVideo === 'full_auto' && shot && script) {
          const runtime = runtimeFor(state, shot.shot_id);
          if (runtime.probe && runtime.plannedRange) {
            adoptShot(state, script, runtime.plannedRange, 'full_auto');
            discardReviewFrames(store.root, state);
          }
        }
        break;
      }
      case 'approve_shot': {
        if (state.stage === 'code_qa_failed') {
          if (!shot || !script || shot.engine !== 'hyperframes_code') {
            throw new WorkflowError('STAGE_MISMATCH', 'code_qa_failed applies to the current code video shot');
          }
          if (decision.shotId && decision.shotId !== shot.shot_id) throw new WorkflowError('SHOT_MISMATCH', decision.shotId);
          const runtime = runtimeFor(state, shot.shot_id);
          if (!runtime.probe) throw new WorkflowError('REVIEW_INCOMPLETE', 'No rendered media is available to accept');
          adoptShot(state, script, { in: decision.in, out: decision.out }, 'manual_accept_after_qa_failure');
          discardReviewFrames(store.root, state);
          if (decision.enableAutoApprove !== undefined) state.autoApprove = decision.enableAutoApprove;
          break;
        }
        expectStage(state, 'human_checkpoint');
        if (decision.shotId && decision.shotId !== shot?.shot_id) throw new WorkflowError('SHOT_MISMATCH', decision.shotId);
        approveShot(state, script!, decision);
        discardReviewFrames(store.root, state);
        if (decision.enableAutoApprove !== undefined) state.autoApprove = decision.enableAutoApprove;
        break;
      }
      case 'reject_shot': {
        if (!['human_checkpoint', 'style_checkpoint', 'code_qa_failed'].includes(state.stage)) {
          throw new WorkflowError('STAGE_MISMATCH', 'Expected human_checkpoint, style_checkpoint or code_qa_failed, current stage is ' + state.stage);
        }
        if (decision.shotId && decision.shotId !== shot?.shot_id) throw new WorkflowError('SHOT_MISMATCH', decision.shotId);
        discardReviewFrames(store.root, state);
        state.feedback = decision.feedback;
        appendLesson(store.root, { shotId: shot!.shot_id, feedback: { text: decision.feedback } });
        if (requiresScriptSync(decision.feedback)) state.stage = 'script_sync';
        else {
          const runtime = runtimeFor(state, shot!.shot_id);
          invalidateShotDerived(state, shot!.shot_id, 'shot_rejected', { vsr: true });
          state.shots[shot!.shot_id] = {
            attempt: runtime.attempt + 1,
            ...(shot!.engine === 'hyperframes_code' ? { codeFeedback: decision.feedback } : {}),
          };
          state.stage = startShot(shot!);
        }
        break;
      }
      case 'set_auto_approve': state.autoApprove = decision.enabled; break;
      case 'request_vsr': {
        if (!script || decision.shotIds.some(id => !script.shots.some(item => item.shot_id === id))) throw new WorkflowError('SHOT_MISMATCH', 'VSR requires known shots');
        if (state.stage === 'released') throw new WorkflowError('STAGE_MISMATCH', 'The project was already released');
        delete state.resumeAfterShots;
        const postStages = ['upscale_shot', 'vsr', 'interpolate', 'tts', 'bgm', 'asr', 'master_composition', 'master_render', 'upscale', 'interpolate_master', 'release_checkpoint'];
        for (const id of decision.shotIds) {
          invalidateShotDerived(state, id, 'vsr_requested', { vsr: true });
        }
        state.explicitRequests.vsrShots = [...new Set([...state.explicitRequests.vsrShots, ...decision.shotIds])];
        if (postStages.includes(state.stage)) state.stage = 'vsr';
        break;
      }
      case 'request_upscale': {
        if (decision.master && decision.shotIds) throw new WorkflowError('INVALID_INPUT', 'Choose master or AI shots separately');
        if (!decision.master) {
          const ids = [...new Set(decision.shotIds ?? script?.shots.filter(s => s.engine === 'h3_video').map(s => s.shot_id))];
          if (!ids.length || ids.some(id => !script?.shots.some(s => s.shot_id === id && s.engine === 'h3_video')))
            throw new WorkflowError('SHOT_MISMATCH', '请选择有效 AI 视频镜头。整片超分需要明确指定 master: true');
          if (state.stage !== 'released' && state.explicitRequests.upscale2k)
            throw new WorkflowError('UPSCALE_STACK_RISK', '已安排母版超分，请勿重复增强');
          const plans = state.shotUpscales ??= {};
          for (const id of ids) {
            const runtime = state.shots[id];
            const source = runtime?.vsr ?? runtime?.file;
            const plan = plans[id] ??= { model: decision.model ?? 'seedvr2', history: [] };
            plan.model = decision.model ?? plan.model;
            if (plan.completed && source && await this.matchesUpscale(store, plan.completed, plan.model, source)) continue;
            if (plan.completed && !plan.history.some(rec => rec.outputPath === plan.completed?.outputPath)) plan.history.push(plan.completed);
            delete plan.completed;
            if (state.stage !== 'released') invalidateShotDerived(state, id, 'shot_upscale_changed');
          }
          if (pendingUpscale(state) && ['interpolate', 'post_review', 'tts', 'bgm', 'asr', 'audio_review', 'master_composition', 'master_render', 'interpolate_master', 'master_review', 'release_checkpoint'].includes(state.stage)) {
            if (state.stage === 'bgm' || state.stage === 'asr') state.resumeAfterShots = state.stage;
            if (['audio_review', 'master_composition', 'master_render', 'interpolate_master', 'master_review', 'release_checkpoint'].includes(state.stage)) {
              state.resumeAfterShots = 'master_composition';
              delete state.composition;
            }
            state.stage = postShotStage(state);
          }
          break;
        }
        if (Object.keys(state.shotUpscales ?? {}).length) throw new WorkflowError('UPSCALE_STACK_RISK', '已安排逐镜超分，请勿重复增强');
        if (state.stage === 'released') throw new WorkflowError('STAGE_MISMATCH', 'The master was already released');
        const model = decision.model ?? state.explicitRequests.upscaleModel ?? 'seedvr2';
        const previousRequested = state.explicitRequests.upscale2k;
        const previousModel = state.explicitRequests.upscaleModel;
        state.explicitRequests.upscale2k = true;
        state.explicitRequests.upscaleModel = model;
        const existing = state.upscale;
        const satisfied = Boolean(existing && !existing.stale && existing.model === model &&
          existing.sourcePath === state.master && state.output === 'exports/master.2k.mp4');
        const changed = !previousRequested || previousModel !== model || !satisfied;
        if (changed) {
          state.upscale = undefined;
          const masterTarget = state.interpolation?.master;
          if (masterTarget?.completed) {
            pushPrevious(masterTarget, masterTarget.completed, 'upscale_params_changed');
            masterTarget.completed = undefined;
          }
          if (masterTarget) masterTarget.failed = undefined;
          if (state.output && state.output !== state.master) state.output = undefined;
          if (state.master && ['master_review', 'release_checkpoint', 'interpolate_master', 'upscale'].includes(state.stage)) state.stage = 'upscale';
        } else if (['master_review', 'release_checkpoint'].includes(state.stage) && pendingMasterInterpolation(state)) {
          state.stage = 'interpolate_master';
        }
        break;
      }
      case 'request_interpolate': {
        if (state.stage === 'released') throw new WorkflowError('STAGE_MISMATCH', 'The project was already released');
        if (!decision.shotIds.length && !decision.master) {
          throw new WorkflowError('INVALID_INPUT', 'Request interpolation for shots, the master, or both');
        }
        if (decision.shotIds.length) {
          if (!script || decision.shotIds.some(id => !script.shots.some(item => item.shot_id === id))) {
            throw new WorkflowError('SHOT_MISMATCH', 'Interpolation requires known shots');
          }
          if (['bgm', 'asr', 'audio_review', 'master_composition', 'master_render', 'upscale', 'interpolate_master', 'master_review', 'release_checkpoint', 'released'].includes(state.stage)) {
            throw new WorkflowError('STAGE_MISMATCH', 'Request shot interpolation before audio post-production');
          }
        }
        const now = new Date().toISOString();
        const interpolation = state.interpolation ?? (state.interpolation = { shots: {} });
        interpolation.shots ??= {};
        const masterTarget = interpolation.master;
        const allowStacking = decision.allowStacking ?? masterTarget?.allowStacking ?? false;
        if ((decision.master || masterTarget) && (decision.shotIds.length || Object.keys(interpolation.shots).length) && !allowStacking) {
          throw new WorkflowError('INTERPOLATION_STACK_RISK', 'Shots and the master both request interpolation; confirm allowStacking explicitly');
        }
        if (masterTarget) masterTarget.allowStacking = allowStacking;
        for (const id of decision.shotIds) {
          const multiplier = decision.shotMultipliers?.[id] ?? decision.multiplier;
          const runtime = runtimeFor(state, id);
          const existing = interpolation.shots[id];
          if (!existing) {
            interpolation.shots[id] = { multiplier, requestedAt: now };
            continue;
          }
          if (existing.multiplier !== multiplier) {
            if (existing.completed) {
              pushPrevious(existing, existing.completed);
              existing.completed = undefined;
            }
            existing.multiplier = multiplier;
            existing.requestedAt = now;
            existing.failed = undefined;
            runtime.interpolated = undefined;
            const masterTarget = interpolation.master;
            if (masterTarget?.completed) {
              pushPrevious(masterTarget, masterTarget.completed, 'shot_interpolation_changed');
              masterTarget.completed = undefined;
            }
            if (masterTarget) masterTarget.failed = undefined;
            state.master = undefined;
            state.masterAssetId = undefined;
            state.output = undefined;
            state.upscale = undefined;
          } else {
            existing.failed = undefined;
            if (existing.completed && !await this.validInterpolation(store, existing.completed, multiplier, state.shotUpscales?.[id]?.completed?.outputPath ?? runtime.vsr ?? runtime.file)) {
              pushPrevious(existing, { ...existing.completed, status: 'completed' }, 'artifact_invalid');
              existing.completed = undefined;
              runtime.interpolated = undefined;
            }
          }
        }
        if (decision.master) {
          const multiplier = decision.multiplier;
          const current = interpolation.master;
          if (current?.completed && current.multiplier === multiplier) {
            if (!await this.validMasterInterpolation(store, state, current)) {
              pushPrevious(current, current.completed, 'artifact_invalid');
              current.completed = undefined;
              state.output = undefined;
            }
          }
          if (!current) {
            interpolation.master = { multiplier, allowStacking, requestedAt: now };
          } else {
            current.allowStacking = allowStacking;
            if (current.multiplier !== multiplier) {
              if (current.completed) {
                pushPrevious(current, current.completed);
                current.completed = undefined;
              }
              current.multiplier = multiplier;
              current.requestedAt = now;
              current.failed = undefined;
            } else {
              current.failed = undefined;
            }
          }
          state.explicitRequests.interpolateMaster = true;
        }
        state.explicitRequests.interpolateShots = [...new Set([...state.explicitRequests.interpolateShots, ...decision.shotIds])];
        state.explicitRequests.interpolateMultiplier = decision.multiplier;
        if (decision.shotIds.length && state.stage === 'tts') state.stage = postShotStage(state);
        if (decision.master) {
          if (['master_review', 'release_checkpoint'].includes(state.stage) && pendingMasterInterpolation(state)) state.stage = 'interpolate_master';
          else if (state.stage === 'interpolate_master' && !pendingMasterInterpolation(state)) state.stage = 'release_checkpoint';
        }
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
        if (state.interpolation?.master && !await this.validMasterInterpolation(store, state, state.interpolation.master)) {
          throw new WorkflowError('INTERPOLATION_STALE', '母版、补帧参数或成片已变化，请重新申请母版补帧后再交付');
        }
        state.output = state.output ?? state.master;
        if (!state.output) throw new WorkflowError('MASTER_REQUIRED', 'No rendered master is available');
        this.media.assertOutput(store.path(state.output));
        {
          // Keep an immutable archive and release record so later script restores cannot lose the delivered film.
          const release = await ensurePublishedRelease(store, state, store.project(), script, {
            source: 'release', publishedAt: new Date().toISOString(),
          });
          if (release.changed) atomicWrite(store.path(RELEASE_LOG), serializeReleaseRecords(release.records));
        }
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

  private async validInterpolation(store: ProjectStore, record: ArtifactRecord, multiplier: number, source?: string) {
    if (!source || record.stale || record.status !== 'completed' || record.multiplier !== multiplier ||
        record.model !== this.interpolationModel() || !record.outputPath || !record.outputSha256) return false;
    try {
      return record.sourceSha256 === await fileSha256(store.path(source)) &&
        record.outputSha256 === await fileSha256(store.path(record.outputPath)) &&
        Boolean(await this.verifyLegacyInterpolation({ store, media: this.media }, source, record.outputPath, multiplier, 0.1));
    } catch { return false; }
  }

  private async masterSource(store: ProjectStore, state: WorkflowState) {
    if (!state.explicitRequests.upscale2k) return state.master;
    const up = state.upscale;
    if (!up || up.stale || up.model !== (state.explicitRequests.upscaleModel ?? 'seedvr2') ||
        !state.master || !up.outputPath || !up.sourceSha256 || !up.outputSha256) return undefined;
    if (up.sourceSha256 !== await fileSha256(store.path(state.master)).catch(() => '') ||
        up.outputSha256 !== await fileSha256(store.path(up.outputPath)).catch(() => '')) return undefined;
    return up.outputPath;
  }

  private async validMasterInterpolation(store: ProjectStore, state: WorkflowState, target: InterpolationTarget) {
    if (!target.completed || !state.output) return false;
    const source = await this.masterSource(store, state);
    return await this.validInterpolation(store, target.completed, target.multiplier, source) &&
      await fileSha256(store.path(state.output)).catch(() => '') === target.completed.outputSha256;
  }

  private interpolationModel() {
    return 'interp-' + sha256(JSON.stringify(this.config.tools.interpolate ?? null)).slice(0, 8);
  }

  private async verifyLegacyInterpolation(ctx: Pick<WorkerContext, 'store' | 'media'>, sourceRel: string, outputPath: string | undefined, multiplier: number, tolerance: number) {
    if (!outputPath) return undefined;
    const sourceAbs = ctx.store.path(sourceRel);
    const outputAbs = ctx.store.path(outputPath);
    if (!existsSync(sourceAbs) || !existsSync(outputAbs)) return undefined;
    try {
      const before = await ctx.media.probe(sourceAbs);
      const after = await ctx.media.probe(outputAbs);
      if (!after.width || after.width !== before.width || after.height !== before.height) return undefined;
      if (Math.abs(after.duration - before.duration) > Math.max(tolerance, 2 / (after.fps || 1))) return undefined;
      if (!(before.fps > 0 && after.fps > 0) || Math.abs(after.fps - before.fps * multiplier) > 0.5) return undefined;
      return { inputFps: before.fps, outputFps: after.fps };
    } catch {
      return undefined;
    }
  }

  private async runInterpolation(ctx: WorkerContext, options: {
    target: InterpolationTarget; multiplier: number; sourceRel: string; historyBase: string; assetBaseId: string;
    runtime?: ShotRuntime; derivedFrom?: string; tolerance: number; onDiscardCompleted?: () => void;
  }): Promise<ArtifactRecord> {
    const { store, state } = ctx;
    const { target, multiplier, sourceRel } = options;
    const model = this.interpolationModel();
    const sourceAbs = store.path(sourceRel);
    if (!existsSync(sourceAbs)) throw new WorkflowError('INVALID_MEDIA', 'Interpolation source is missing: ' + sourceRel);
    const sourceSha = await fileSha256(sourceAbs);
    if (target.completed?.status === 'unverified') {
      const legacy = target.completed;
      if (legacy.multiplier === multiplier) {
        const verified = await this.verifyLegacyInterpolation(ctx, sourceRel, legacy.outputPath, multiplier, options.tolerance);
        if (verified) {
          const outputPath = legacy.outputPath!;
          const record: ArtifactRecord = {
            status: 'completed', multiplier, sourcePath: sourceRel, sourceSha256: sourceSha, outputPath,
            outputSha256: await fileSha256(store.path(outputPath)), model,
            inputFps: verified.inputFps, outputFps: verified.outputFps, createdAt: legacy.createdAt,
          };
          target.completed = record;
          target.failed = undefined;
          return record;
        }
        pushPrevious(target, { ...legacy, status: 'completed' }, 'unverified_invalid');
        target.completed = undefined;
        if (options.runtime) options.runtime.interpolated = undefined;
        options.onDiscardCompleted?.();
        throw new WorkflowError('INTERPOLATION_UNVERIFIED', '旧补帧产物无法核验，已保留历史文件；请重新请求该补帧目标');
      }
      pushPrevious(target, { ...legacy, status: 'completed' }, 'unverified_invalid');
      target.completed = undefined;
      options.onDiscardCompleted?.();
    }
    const failed = target.failed;
    if (failed && failed.multiplier === multiplier && failed.sourceSha256 === sourceSha &&
        (failed.model === undefined || failed.model === model)) {
      throw new WorkflowError('INTERPOLATION_FAILED', failed.error);
    }
    const candidates = [target.completed, ...(target.previous ?? [])].filter((item): item is ArtifactRecord => Boolean(item));
    for (const candidate of candidates) {
      if (candidate.stale || candidate.status !== 'completed' || candidate.multiplier !== multiplier ||
          candidate.sourceSha256 !== sourceSha || candidate.model !== model || !candidate.outputPath || !candidate.outputSha256) continue;
      const candidateAbs = store.path(candidate.outputPath);
      if (!existsSync(candidateAbs)) continue;
      if (await fileSha256(candidateAbs) !== candidate.outputSha256 ||
          !await this.verifyLegacyInterpolation(ctx, sourceRel, candidate.outputPath, multiplier, options.tolerance)) continue;
      if (target.completed && target.completed.outputPath !== candidate.outputPath) {
        pushPrevious(target, target.completed, 'superseded_by_reuse');
      }
      const reused: ArtifactRecord = { ...candidate };
      delete reused.stale;
      delete reused.staleReason;
      target.completed = reused;
      target.previous = (target.previous ?? []).filter(item => !(item.outputPath === candidate.outputPath &&
        item.multiplier === candidate.multiplier && item.sourceSha256 === candidate.sourceSha256));
      target.failed = undefined;
      return target.completed;
    }
    if (target.completed) {
      pushPrevious(target, target.completed, 'artifact_invalid');
      target.completed = undefined;
      options.onDiscardCompleted?.();
    }
    const serial = state.serial + 1;
    const srcHash = sourceSha.slice(0, 8);
    const modelHash = model.slice(-8);
    const fill = (template: string) => template
      .replace('{m}', String(multiplier)).replace('{src}', srcHash)
      .replace('{model}', modelHash).replace('{serial}', String(serial));
    const { rel: finalRel, id: assetId } = uniqueArtifact(store, fill(options.historyBase), fill(options.assetBaseId));
    const tmpAbs = store.path(finalRel + '.tmp');
    rmSync(tmpAbs, { force: true });
    const before = await ctx.media.probe(sourceAbs);
    try {
      await ctx.media.adapter('interpolate', { input: sourceAbs, output: tmpAbs, multiplier: String(multiplier) }, store.root);
      const after = await ctx.media.probe(tmpAbs);
      if (!after.width || after.width !== before.width || after.height !== before.height ||
          Math.abs(after.duration - before.duration) > Math.max(options.tolerance, 2 / (after.fps || 1)) ||
          Math.abs(after.fps - before.fps * multiplier) > 0.5) {
        throw new WorkflowError('INVALID_MEDIA', 'Interpolation must keep size and duration and multiply the frame rate');
      }
      mkdirSync(dirname(store.path(finalRel)), { recursive: true });
      renameSync(tmpAbs, store.path(finalRel));
      const outputSha = await fileSha256(store.path(finalRel));
      const derived = options.derivedFrom && readManifest(store.root).assets[options.derivedFrom] ? options.derivedFrom : undefined;
      registerAsset(store.root, {
        id: assetId, localPath: store.path(finalRel), kind: 'interpolated',
        ...(derived ? { derivedFrom: derived } : {}), metadata: after,
      });
      const record: ArtifactRecord = {
        status: 'completed', multiplier, sourcePath: sourceRel, sourceSha256: sourceSha,
        outputPath: finalRel, outputSha256: outputSha, model,
        inputFps: before.fps, outputFps: after.fps, createdAt: new Date().toISOString(),
      };
      target.completed = record;
      target.failed = undefined;
      return record;
    } catch (error) {
      rmSync(tmpAbs, { force: true });
      throw error;
    }
  }

  private async vsr(ctx: WorkerContext) {
    requireExplicit(ctx.state.explicitRequests.vsrShots.length > 0);
    const shot = ctx.script.shots.find(item => ctx.state.explicitRequests.vsrShots.includes(item.shot_id) && !ctx.state.shots[item.shot_id]?.vsr);
    if (!shot) { ctx.state.stage = postShotStage(ctx.state); return; }
    const runtime = runtimeFor(ctx.state, shot.shot_id);
    const baseId = shotAssetId(shot, runtime);
    if (!runtime.file) throw new WorkflowError('INVALID_MEDIA', 'Shot ' + shot.shot_id + ' has no finalized file to clean');
    const { rel: outputRel, id: assetId } = uniqueArtifact(ctx.store, 'assets/vsr/' + baseId + '.mp4', baseId + '-vsr');
    const output = ctx.store.path(outputRel);
    await this.media.adapter('vsr', { input: ctx.store.path(runtime.file), output }, ctx.store.root);
    const spec = await this.media.probe(output);
    if (!spec.width || Math.abs(spec.duration - runtime.probe!.duration) > Math.max(0.1, 2 / runtime.probe!.fps)) {
      throw new WorkflowError('INVALID_MEDIA', 'VSR changed the approved shot duration');
    }
    const derived = readManifest(ctx.store.root).assets[baseId] ? baseId : undefined;
    runtime.vsr = registerAsset(ctx.store.root, {
      id: assetId, localPath: output, kind: 'postprocessed',
      ...(derived ? { derivedFrom: derived } : {}), metadata: spec,
    }).localPath;
    const target = ctx.state.interpolation?.shots?.[shot.shot_id];
    if (target?.completed) {
      pushPrevious(target, target.completed, 'vsr_changed');
      target.completed = undefined;
    }
    if (target) target.failed = undefined;
    runtime.interpolated = undefined;
    await this.enterPostReview(ctx, 'vsr', shot.shot_id, runtime.file, runtime.vsr, postShotStage(ctx.state));
  }

  private async interpolate(ctx: WorkerContext) {
    requireExplicit(ctx.state.explicitRequests.interpolateShots.length > 0 || pendingShotInterpolationIds(ctx.state).length > 0);
    const { store, state, script } = ctx;
    const shot = script.shots.find(item => state.interpolation?.shots?.[item.shot_id] && !shotInterpolationSatisfied(state, item.shot_id));
    if (!shot) { state.stage = postShotStage(state); return; }
    const runtime = runtimeFor(state, shot.shot_id);
    const target = state.interpolation!.shots[shot.shot_id];
    let sourceRel: string;
    if (state.explicitRequests.vsrShots.includes(shot.shot_id)) {
      if (!runtime.vsr || !existsSync(store.path(runtime.vsr))) { state.stage = 'vsr'; return; }
      sourceRel = runtime.vsr;
    } else {
      if (!runtime.file || !existsSync(store.path(runtime.file))) {
        throw new WorkflowError('INVALID_MEDIA', 'Shot ' + shot.shot_id + ' has no rendered file to interpolate');
      }
      sourceRel = runtime.file;
    }
    const enhanced = state.shotUpscales?.[shot.shot_id]?.completed;
    if (enhanced) sourceRel = enhanced.outputPath;
    const baseId = shotAssetId(shot, runtime);
    try {
      const record = await this.runInterpolation(ctx, {
        target, multiplier: target.multiplier, sourceRel,
        historyBase: 'assets/interpolate/history/' + baseId + '-x{m}-{src}-{model}-s{serial}.mp4',
        assetBaseId: baseId + '-x{m}-s{serial}',
        runtime, derivedFrom: enhanced?.assetId ?? baseId, tolerance: 0.1,
      });
      runtime.interpolated = record.outputPath!;
      await this.enterPostReview(ctx, 'interpolate', shot.shot_id, sourceRel, record.outputPath!, postShotStage(state));
    } catch (error) {
      const wrapped = error instanceof WorkflowError ? error : new WorkflowError('INTERPOLATION_FAILED', error instanceof Error ? error.message : String(error));
      target.failed = {
        multiplier: target.multiplier,
        ...(existsSync(store.path(sourceRel)) ? { sourceSha256: await fileSha256(store.path(sourceRel)) } : {}),
        model: this.interpolationModel(),
        error: wrapped.message,
        at: new Date().toISOString(),
      };
      throw wrapped;
    }
  }

  private timeline(state: WorkflowState, script: Script, store?: ProjectStore) {
    let offset = 0;
    return script.shots.map(shot => {
      const runtime = state.shots[shot.shot_id];
      const range = runtime.range!;
      const interpolated = runtime.interpolated && shotInterpolationSatisfied(state, shot.shot_id) ? runtime.interpolated : undefined;
      const local = interpolated ?? state.shotUpscales?.[shot.shot_id]?.completed?.outputPath ?? runtime.vsr ?? runtime.file!;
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
    const { rel: revisionRel, id: masterId } = uniqueArtifact(
      store, 'exports/history/master-r' + state.revision + '.mp4', 'master-r' + state.revision,
    );
    const revisionOutput = store.path(revisionRel);
    await this.media.adapter('hyperframes', {
      role: 'master', input: store.path(entry.entryHtml), output: rendered, duration: String(duration), quality: 'delivery',
      timeline: JSON.stringify(timeline), materials: JSON.stringify(materials), resolution: renderResolution(ctx), aspectRatio: project.aspectRatio,
    }, store.root);
    await this.media.normalizeMaster(rendered, revisionOutput, script.post_production.master?.loudness_target_lufs ?? -14);
    const spec = await this.media.probe(revisionOutput);
    if (Math.abs(spec.duration - duration) > Math.max(0.2, 2 / spec.fps) || !spec.width || !spec.height) {
      throw new WorkflowError('INVALID_MEDIA', 'Master is missing video or does not match the approved timeline');
    }
    registerAsset(store.root, { id: masterId, localPath: revisionOutput, kind: 'master', metadata: spec });
    atomicCopyFile(revisionOutput, store.path('exports/master.mp4'));
    rmSync(rendered, { force: true });
    invalidateMasterDerived(state, 'master_rerendered', { keepMaster: true });
    state.master = 'exports/master.mp4';
    state.masterAssetId = masterId;
    pruneRollingDraftMasters(store, state, 2);
    if (state.explicitRequests.upscale2k) state.stage = 'upscale';
    else if (pendingMasterInterpolation(state)) state.stage = 'interpolate_master';
    else await this.enterMasterReview(ctx, 'exports/master.mp4');
  }

  private async matchesUpscale(store: ProjectStore, record: UpscaleRecord, model: string, source: string) {
    return record.model === model && record.version === sha256(JSON.stringify(this.config.tools.upscale ?? null)) &&
      !record.stale && record.sourceSha256 === await fileSha256(store.path(source)).catch(() => '') &&
      record.outputSha256 === await fileSha256(store.path(record.outputPath)).catch(() => '');
  }

  private async upscaleShot(ctx: WorkerContext) {
    const { store, state, script } = ctx;
    const id = pendingUpscale(state);
    if (!id) { state.stage = postShotStage(state); return; }
    const shot = script.shots.find(s => s.shot_id === id && s.engine === 'h3_video');
    const runtime = state.shots[id];
    const sourcePath = state.explicitRequests.vsrShots.includes(id) ? runtime?.vsr : runtime?.file;
    if (!shot || !runtime?.range || !sourcePath) throw new WorkflowError('INVALID_MEDIA', '缺少定稿镜头或字幕清理结果 ' + id);
    const plan = state.shotUpscales![id];
    for (const entry of plan.history) {
      if (await this.matchesUpscale(store, entry, plan.model, sourcePath)) { plan.completed = entry; break; }
    }
    if (!plan.completed) {
      const input = store.path(sourcePath);
      const sourceSha256 = await fileSha256(input);
      const version = sha256(JSON.stringify(this.config.tools.upscale ?? null));
      const base = 'shot-2k-' + id + '-' + plan.model + '-' + sourceSha256.slice(0, 10);
      const { rel, id: assetId } = uniqueArtifact(store, 'assets/upscale/' + id + '/' + base + '.mp4', base);
      const output = store.path(rel);
      mkdirSync(dirname(output), { recursive: true });
      const tmp = output + '.tmp.mp4';
      try {
        const before = await this.media.probe(input);
        await this.media.adapter('upscale', { input, output: tmp, model: plan.model }, store.root);
        const spec = await this.media.probe(tmp);
        if (!spec.width || !spec.height || Math.max(spec.width, spec.height) < 2048 ||
            Math.abs(spec.duration - before.duration) > 0.15 || Math.abs(spec.fps - before.fps) > 0.5 ||
            Math.abs(spec.width * before.height / (spec.height * before.width) - 1) > 0.02 ||
            sourceSha256 !== await fileSha256(input)) throw new WorkflowError('INVALID_MEDIA', '超分结果尺寸、时长、帧率或源素材异常 ' + id);
        renameSync(tmp, output);
        const parent = Object.values(readManifest(store.root).assets).find(a => a.localPath === sourcePath);
        registerAsset(store.root, { id: assetId, localPath: output, kind: 'upscaled', derivedFrom: parent?.id, metadata: spec });
        plan.completed = { model: plan.model, version, sourcePath, sourceSha256, outputPath: rel,
          outputSha256: await fileSha256(output), assetId, spec, createdAt: new Date().toISOString() };
      } finally { rmSync(tmp, { force: true }); }
    }
    if (state.stage !== 'released') {
      await this.enterPostReview(ctx, 'upscale_shot', id, sourcePath, plan.completed!.outputPath, postShotStage(state));
    }
  }

  private async upscale(ctx: WorkerContext) {
    requireExplicit(ctx.state.explicitRequests.upscale2k);
    const { store, state } = ctx;
    if (!state.master) throw new WorkflowError('MASTER_REQUIRED', 'Render the master before upscaling');
    const model = state.explicitRequests.upscaleModel ?? 'seedvr2';
    const sourceRel = state.master;
    const sourceAbs = store.path(sourceRel);
    if (!existsSync(sourceAbs)) throw new WorkflowError('MASTER_REQUIRED', 'The master file is missing');
    const sourceSha = await fileSha256(sourceAbs);
    const existing = state.upscale;
    if (existing && !existing.stale && existing.model === model && existing.sourceSha256 === sourceSha &&
        existing.outputPath && existsSync(store.path(existing.outputPath)) &&
        await fileSha256(store.path(existing.outputPath)) === existing.outputSha256) {
      atomicCopyFile(store.path(existing.outputPath), store.path('exports/master.2k.mp4'));
      state.output = 'exports/master.2k.mp4';
      if (pendingMasterInterpolation(state)) state.stage = 'interpolate_master';
      else await this.enterMasterReview(ctx, 'exports/master.2k.mp4');
      return;
    }
    const modelHash = sha256(model).slice(0, 6);
    const { rel: historyRel, id: assetId } = uniqueArtifact(
      store,
      'exports/history/master-2k-r' + state.revision + '-' + sourceSha.slice(0, 8) + '-' + modelHash + '.mp4',
      'master-2k-r' + state.revision + '-s' + (state.serial + 1),
    );
    const tmpAbs = store.path(historyRel + '.tmp.mp4');
    rmSync(tmpAbs, { force: true });
    try {
      await this.media.adapter('upscale', { input: sourceAbs, output: tmpAbs, model }, store.root);
      const spec = await this.media.probe(tmpAbs);
      const source = await this.media.probe(sourceAbs);
      if (Math.max(spec.width, spec.height) < 2048 || Math.abs(source.duration - spec.duration) > 0.15) {
        throw new WorkflowError('INVALID_MEDIA', 'Upscale must reach a 2K dimension and preserve master duration');
      }
      mkdirSync(dirname(store.path(historyRel)), { recursive: true });
      renameSync(tmpAbs, store.path(historyRel));
      const outputSha = await fileSha256(store.path(historyRel));
      const derived = state.masterAssetId && readManifest(store.root).assets[state.masterAssetId] ? state.masterAssetId : undefined;
      registerAsset(store.root, {
        id: assetId, localPath: store.path(historyRel), kind: 'upscaled',
        ...(derived ? { derivedFrom: derived } : {}), metadata: spec,
      });
      atomicCopyFile(store.path(historyRel), store.path('exports/master.2k.mp4'));
      state.upscale = {
        model, version: model, sourcePath: sourceRel, sourceSha256: sourceSha,
        outputPath: historyRel, outputSha256: outputSha, assetId, spec,
        createdAt: new Date().toISOString(),
      };
      state.output = 'exports/master.2k.mp4';
      if (pendingMasterInterpolation(state)) state.stage = 'interpolate_master';
      else await this.enterMasterReview(ctx, 'exports/master.2k.mp4');
    } catch (error) {
      rmSync(tmpAbs, { force: true });
      throw error;
    }
  }

  private async interpolateMaster(ctx: WorkerContext) {
    requireExplicit(ctx.state.explicitRequests.interpolateMaster);
    const { store, state } = ctx;
    const target = state.interpolation?.master;
    if (!target) throw new WorkflowError('INTERPOLATION_TARGET_MISSING', 'Request master interpolation before running the worker');
    if (!pendingMasterInterpolation(state)) { state.stage = 'release_checkpoint'; return; }
    if (!state.master) throw new WorkflowError('MASTER_REQUIRED', 'Render the master before interpolating');
    const sourceRel = await this.masterSource(store, state);
    if (!sourceRel) {
      state.stage = 'upscale';
      return;
    }
    try {
      const record = await this.runInterpolation(ctx, {
        target, multiplier: target.multiplier, sourceRel,
        historyBase: 'exports/history/master-x{m}-r' + state.revision + '-{src}-{model}-s{serial}.mp4',
        assetBaseId: 'master-x{m}-r' + state.revision + '-s{serial}',
        derivedFrom: state.upscale?.assetId ?? state.masterAssetId, tolerance: 0.15,
        onDiscardCompleted: () => { if (state.output?.includes('master.x')) state.output = undefined; },
      });
      const pointerRel = 'exports/master.x' + target.multiplier + '.mp4';
      mkdirSync(dirname(store.path(pointerRel)), { recursive: true });
      atomicCopyFile(store.path(record.outputPath!), store.path(pointerRel));
      state.output = pointerRel;
      await this.enterMasterReview(ctx, pointerRel);
    } catch (error) {
      const wrapped = error instanceof WorkflowError ? error : new WorkflowError('INTERPOLATION_FAILED', error instanceof Error ? error.message : String(error));
      target.failed = {
        multiplier: target.multiplier,
        ...(existsSync(store.path(sourceRel)) ? { sourceSha256: await fileSha256(store.path(sourceRel)) } : {}),
        model: this.interpolationModel(),
        error: wrapped.message,
        at: new Date().toISOString(),
      };
      throw wrapped;
    }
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

