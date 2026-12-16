# 摄影视听语言、布光与跨镜连戏指南

> **来源与验证状态**：依据社区 `fal-ai-community/skills`（`cinematography` 及 `shot-language.md` / `lighting-lens-color.md`）、`zenstory-ai/drama-skills`（`short-drama-storyboard`）与 `geegl/directorskills` 的公开摄影/调度原则（2026-12-16 核对），剔除第三方模型路由后适配本仓库 MiniMax H3 工作流。本指南用于提升分镜与提示词的视听专业度，不改变 H3 4–15s / Ref2VA 技术契约。

## 一、SCLCAM 电影化写词顺序

不要写「cinematic / 电影感 / 大片感」等空泛形容词，用可执行的视觉方向按 **SCLCAM** 顺序落地（写进 H3 官方分节的 `integrated_multimodal_description` 或 `detailed_description`）：

1. **Subject（主体）**：画面里是谁或什么物件，正在做什么具体动作。
2. **Context（情境）**：地点、时段、天气与当前剧情节点。
3. **Lens / Framing（景别与焦段）**：距离、机位角度、焦段透视与景深。
4. **Camera Motion（运镜）**：仅视频镜头或需要动态模糊时使用，运动轨迹物理可行且有起止落点。
5. **Atmosphere（环境质感）**：薄雾、雨滴、实用光源、反光、表面颗粒与空气感。
6. **Mood / Color（布光与色调）**：主光方向、对比度、色温倾向与纹理。

## 二、景别、角度与焦段速查

| 维度 | 常用选择 | 叙事功能与避坑 |
|---|---|---|
| **景别** | 特写（CU）/ 大特写（ECU） | 表情微变化、眼神、手部交接、核心道具材质（H3 演表情需脸占画面 ≥1/3）。 |
| | 中近景（MCU）/ 中景（MS） | 对白交流、肢体动作与人物关系。 |
| | 全景（FS）/ 远景（WS）/ 大远景（EWS） | 空间建立、体态剪影、孤立感与环境规模（远景不写面部微表情）。 |
| **机位角度** | 平视 / 低角度 / 高角度 / 过肩（OTS）/ 主观（POV）/ 侧面剪影 | 低角度显压迫或敬畏；高角度显弱势或交代平面布局；荷兰角（倾斜）仅用于强烈不安且克制使用；桌面场景机位放桌面高度，慎用俯角以免人物变形。 |
| **焦段体感** | 14–20mm（超广）/ 24–28mm（广角纪实）/ 35mm（自然叙事）/ 50mm（经典均衡）/ 85mm（人像压缩）/ 100mm（微距材质） | 焦段与景别、景深不能互相矛盾（如「浅景深虚化一切」不要同时要求「远景背景建筑细节清晰可读」）。 |
| **运镜** | 缓推（slow push-in）/ 拉远（pull-back）/ 横移（dolly）/ 跟拍（tracking）/ 升格摇臂（crane up）/ 手持（handheld）/ 固定（locked-off）/ 环绕（orbit） | 固定机位在 H3 中仅写一句 `static, on a tripod, with no camera movement whatsoever`；运动镜头必须写清起点、方向与终点，单镜只做一种主导运镜。 |

## 三、布光、色彩与画面质感

- **布光方向与情绪**：
  - **柔光主光（Soft key）**：商业、克制、亲和；**硬光主光（Hard key）**：强反差、黑色电影、戏剧冲突。
  - **逆光 / 轮廓光（Backlight / Rim light）**：把主体与背景分离，突出玻璃、金属、发丝边缘。
  - **实用光与有源光（Practical / Motivated light）**：台灯、屏幕、霓虹、窗光，让画面光线有可见来源，同场各镜主光方向必须一致。
  - **低调（Low key）vs 高调（High key）**：悬疑压抑用低调留局部高光；科技/产品/轻快题材用高调干净画面。
- **调色与纹理**：明确写色板倾向（如中性商业、暖金怀旧、冷青暗部夜景、低饱和大地写实、高对比黑白）与纹理（干净数码 / 细腻胶片颗粒 / 高光晕影 halation / 柔焦雾镜），避免把相互冲突的质感堆在同一镜。

## 四、空间调度、180° 轴线与跨镜连戏

- **180° 轴线守恒**：双人对话正反打或连续动作剪接时，机位保持在对话轴线同侧，确保 A 始终在左向右看、B 始终在右向左看；确需越轴时必须通过中性过渡镜（正面/背面/过场动作）交代空间变化。
- **三人以上群戏先定站位标尺**：在场头或首镜先锁定各角色左右前后关系与环境主光方向，再拆正反打或特写。
- **连戏短语（Continuity Phrases）**：
  - `same subject and wardrobe as the reference` / `preserve product shape and label`
  - `continue from the uploaded first frame` / `single continuous shot, no cutaways, no time jump`
  - `same lighting direction throughout`
- **分镜修订镜号稳定原则**：调顺序或微调同镜时保留原 `shot_id` 并修复相邻衔接；新插反应镜/道具特写时新开 `shot_id`，不把后续老镜号整体顺延重排，减少资产与版本追踪混乱。

## 五、镜头设计提交前核对

- [ ] 运镜在物理空间上可行，且单镜不超过一种主导运镜。
- [ ] 景别、机位角度、焦段与景深彼此自洽。
- [ ] 同场多镜主光方向、色温与 180° 人物朝向一致。
- [ ] 若成片显得平庸，优先把机位、站位、光影方向和环境细节写具体，而不是堆砌形容词。

## 六、本仓库落点与未采纳项

- `src/engine/orchestrator.ts`：`storyboardGuide` 补充轴线/站位与同场主光一致；`promptCraft` 补充 SCLCAM 构图顺序、焦段景别自洽与连戏短语。
- 关联指南：[H3 分镜与表演指南](h3-storyboard-guide.md)、[H3 Image 图像提示词指南](image-generation-guide.md)。
- **未采纳**：上游 `fal-ai-community/skills` 中的第三方模型路由（GPT Image / Flux / Seedance / Kling / Grok）与 `genmedia` CLI 调用命令；本仓库统一路由至 MiniMax 宿主与 H3 通道。
