# 视频剪辑节奏、节拍切镜、字幕样式与避让混音指南

> **来源与验证状态**：依据社区 `affaan-m/ecc`（`skills/video-editing/SKILL.md`）、`kajisho5/ffmpeg-skill`、`vidmoat/skills`（`audio-ducking` / `caption-styling`）与 HyperFrames `seam-craft` 的剪辑与后期工艺原则（2026-12-16 核对），适配本仓库「`in/out` 核准区间 → FFmpeg 确定性处理 → HyperFrames 总剪辑 → FFmpeg `-14 LUFS` 归一化」流水线。

## 一、核心理念：剪辑的价值是“压缩”

- **压缩优先于堆素材**：删去冗余气口、重复表达、起势过慢的空白帧和结束后的拖尾帧，让每个镜头只保留信息密度最高、表演最稳的 `[in, out]` 区间。
- **分层分工不越界**：
  - 结构与切点决策：在剧本与逐镜审片（`shot_review` 定 `in/out`）完成；
  - 确定性音视频处理（裁剪、抽帧、混音、响度归一化、格式校验）：交由 FFmpeg / ffprobe；
  - 画面叠层、动态字幕、统一转场与母版合帧：交由 HyperFrames `composition/master.html`。

## 二、剪辑节奏与切点技巧

1. **H3 片尾崩解收紧**：AI 生成视频（H3）最后约 `1.2–1.7 秒` 易出现面部漂移或物理失真；审片定 `out` 时结合 `context.tailMarginSec`（1.5 秒）提前收刀，切在动作自然落定处。
2. **J-Cut 与 L-Cut（声画错位衔接）**：
   - **J-Cut**：下一镜的对白或环境音比画面提前 `0.2–0.5 秒` 进入，弱化硬切突兀感、提前把观众拉入下一场。
   - **L-Cut**：上一镜的语音或余音延续到下一镜画面 `0.2–0.5 秒`，用来给听者反应镜头或空镜留白。
   - 在 HyperFrames 总剪辑中，通过独立 `<audio>` 元素和偏移 `data-start` 实现 J/L-cut，不要把画面 `<video>` 硬拖长。
3. **音乐节拍同步切镜（Beat-Sync Editing）**：
   - MV / 产品快剪 / 品牌动效片先锁定音乐，用 `npx hyperframes beats --json` 获取真实拍点秒数。
   - 换算帧号必须基于**绝对时间** `round(t * fps)`，绝不逐段累加四舍五入，防止 30fps 下产生持续漂移。
   - 不要机械地“每一拍都切”：快节奏段可每 2 拍或 4 拍切，高潮揭晓前留 0.3–0.75s 气口，Drop 落在主视觉揭晓帧。
4. **切镜视觉连贯**：
   - 同场动作在动作进行到 ~50% 时切景别（动作剪接 Match on Action），比停稳后再切流畅得多。
   - 尽量保持全片仅使用 2–3 种统一转场词汇；总剪辑 `#root` 必须设不透明实底色防止转场白闪（详见 [代码视频动效美学指南](motion-design-guide.md)）。

## 三、音频分层与避让（Audio Ducking）

- **三层优先级**：**对白/旁白（最前） > 关键 SFX（中层点缀） > BGM（底层托底）**。
- **避让策略**：
  - 旁白进入前约 `0.15–0.3s` 提前压低 BGM，结束后 `0.3–0.6s` 平滑回升，避免突兀“抽吸感”。
  - 旁白段 BGM 通常下压 `6–12 dB`（或从配器阶段先减少中频乐器，比死压音量更自然）。
  - 混音在 `script.yaml` 的 `audio_tracks[].cues` 中通过 `enter / exit / duck / mute / swell` 声明，由引擎 `mixAudio` 执行；母版响度统一交由渲染后的 FFmpeg `normalizeMaster` 归一化至目标 LUFS（默认 `-14 LUFS`）。

## 四、移动端静音可读字幕样式（Caption Styling）

- **安全区硬线**：字幕与关键文字必须留在 **80% 标题安全区**内；16:9 横屏字幕底边距底 `80–120px`；9:16 竖屏字幕底边距底至少 `672px`（避开底部评论/按钮遮挡，且不压人物下巴与口型）。
- **可读性与断行**：
  - 对比度达到 `4.5:1`（大字 `3:1`）；复杂实拍画面上给字幕加克制的半透明底条、柔和阴影或细描边，避免纯白细字融进亮背景。
  - 单行中文建议控制在 `12–16 字` 内，最多两行，按语义停顿断行，不把专有名词或数字拆成两行。
- **时间同步纪律**：
  - 字幕严格跟随最终混音轨与真实 TTS/ASR 时间戳；逐词高亮按显示词组聚合，**禁止**平分整句时长冒充逐词时间。
  - 切换场景或停顿前及时撤下上一句字幕，避免字幕跨无关镜头滞留。

## 五、交付前剪辑验收清单

- [ ] 全片无黑帧、无切镜白闪、无 H3 片尾崩解残留。
- [ ] 所有镜头 `[in, out]` 与 `master.html` 时间线严丝合缝，总时长与 `ffprobe` 实测一致。
- [ ] 全片旁白音色统一、剪辑接缝无爆音/吞字，BGM 在对白段清晰退让，片尾收束完整。
- [ ] 静音观看整片一遍：靠画面与字幕能否完整看懂核心信息、无越界/遮挡/缺字。
- [ ] 耳机与小音箱各听一遍，核验 `-14 LUFS` 响度与真实音画同步。

## 六、本仓库落点与未采纳项

- `src/engine/orchestrator.ts`：`master_composition` 的 `context.masterGuide` 注入 J/L-cut、节拍换算、防白闪实底、字幕安全区与避让混音要点；`shot_review` 结合 `tailMarginSec` 把关单镜收刀。
- 关联指南：[HyperFrames 代码镜头与总剪辑指南](hyperframes-authoring-guide.md)、[代码视频动效美学指南](motion-design-guide.md)、[视频音效设计指南](sound-design-guide.md)。
- **未采纳**：上游 `video-editing` 中的 Screen Studio / Descript / CapCut / Remotion / ElevenLabs 外部工具链与 DAW XML 回读流程；本仓库剪辑闭环完全收敛在 `script.yaml` + FFmpeg + HyperFrames。
