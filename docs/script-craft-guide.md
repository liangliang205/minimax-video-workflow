# 剧本创作与审稿指南（剧本设计 Skills 调研落地）

> **来源与验证状态**：依据用户提供的《剧本设计 Skills 调研与选型》（`Screenwriting-Skills-Research.zh-CN.md`，2026-12-15）。本仓库没有安装或运行其中提到的第三方技能，也没有做同题盲测；下面的规则是对报告公开原则与本仓库现有流程的确定性落地，不代表模型演出、口型或成片效果已经实测。报告在另一个 VAO 工作区使用 `shots[].extensions.dramatic_intent`、`src/guards/plan-audit.ts`、`auditScriptPlan` 与《两把钥匙》示例做校验；本仓库的 `shotSchema` 为 strict 结构，因此改为顶层可选字段 `shots[].dramatic_intent`，审计实现在 `src/init-stage/plan-audit.ts` 的 `auditPlan`。本指南不预测播放量、完播率或投放表现，平台与题材合规要求需按实际渠道另行核验。

## 1. 一句话原则

先写清“这场戏改变了什么”，再写台词和镜头。剧本阶段只产出可读剧本与分镜内容，不添加镜头参数，也不提前生成视频。

## 2. 诊断与修改路由

| 你看到的症状 | 改什么 | 本仓库落点 | `scriptGuide` 键 |
|---|---|---|---|
| 有设定没戏，人物只是聊天 | 给双方各写下一步行动，让行动互相妨碍且各有理由；不硬塞反派或反转 | `shots[].dramatic_intent`、`beats[].action` | `conflict` |
| 大纲完整，但正文像简介 | 每场写一个可表演、可被镜头和声音捕捉的关键变化；用动作和画面信息替代解释 | `beats[].start_state` → `action` → `end_state` | `sceneChange` |
| 人物直说心情、台词在解释剧情 | 每句先问“他希望通过这句话让对方做什么”；换成试探、回避、讨价还价或不说话的动作；遮住角色名仍能分辨谁在说话 | `dialogue[].text` / `delivery`，审稿时逐条核对 | `dialogue` |
| 节奏拖，删掉一场不影响后文 | 明确进场时谁已经知道什么，找到真正改变局面的动作，尽早收场 | 删镜或合并镜、收紧 `timing.duration_sec` | `sceneChange` |
| 转折靠巧合、突然降智或临时证据 | 让转折改变观众已知的事实、筹码或关系，并提前埋下可见线索 | 在前序镜头补可见线索或道具锚点；`shots[].dramatic_intent` 记录意图 | `infoReveal` |
| 连载重复，人物或设定漂移 | 先固定人物与规则，再写本集 | `anchors.entities`、`global.style_bible`、`global.constraints` | `genres` |
| 首集或单集审稿意见空泛 | 每条意见给出原句、问题、最小修改与可能失去的效果 | 审稿指令；修改经 `script_sync` / `script_sync_from_md` 递增版本 | `review` |
| 知识口播像读文章 | 开头给一个可回答的问题，中段给证据，结尾让观众能做出判断；事实与限定条件回查原稿 | `global`、节拍结构、`source/brief.md` | `genres` |
| 产品片只在罗列功能 | 用户困境 → 真实操作 → 可验证结果；功能效果必须有依据 | 脚本结构与 `global.constraints` 的 `required_fact` | `genres` |
| 已有定稿，只需整理格式或润色 | 作者版与建议版分开保留；只整理格式时明确不改词；清理昵称和称呼前先确认 | `source.init_mode`、`source.author_model`、`shots[].source_excerpt` | `authorIntent` |

## 3. 从剧本到分镜的字段映射

1. **保留作者意图**：`source.init_mode`、`source.author_model`、`source.canonical_text`、`source.verbatim_coverage`（`exact` / `ordered_excerpts` / `none`）、`source.brief_path` 与 `source.brief_sha256` 负责原稿溯源；逐镜 `shots[].source_excerpt` 按原稿顺序映射，`exact` 要求逐字覆盖。固定事实、关键台词、结局与禁词放进 `global.constraints`（`required_fact` / `forbidden_term` / `compliance`）。需要改写时，作者版与建议版分开保留并单列改动理由，不覆盖作者已确认的定稿。
2. **完成可读剧本**：每场写清谁想做什么、为何此时行动、谁拿走什么、观众何时发现。`shots[].dramatic_intent`（可选，1–500 字符）只记录导演与审稿意图；它随 `script.yaml` 一起校验，渲染进 `script.md`（`> 戏剧意图：…`）与 `script.preview.html`，**不会**写入 H3 Prompt，也不是 API 参数。旧脚本不填该字段仍合法。
3. **转换镜头**：H3 镜头用具体节拍 `start_state` / `action` / `end_state` 写出可表演、可拍、可见的变化；H3 镜头中同一节拍同时写了相同的 `start_state` 与 `end_state` 会得到 `PLAN_AUDIT_BEAT_STATIC_STATE` warning（不拒收；代码镜头不检查此项）。人物和道具由 `anchors.entities` 管理并写入 `anchor_refs`；换手、归属等容易穿帮的信息要写清谁拿着什么，必要时拆镜或补特写；精确文字、图表与 UI 交给 `hyperframes_code`。
4. **决定声音与时长**：原生对白保留对手反应，避免同一镜内说完话再追加动作；画外音用 `dialogue[].speech_text` 试读后回填 `timing.speech_sec`；动作与停顿写 `timing.action_pause_sec` 与 `rationale`；画面文字与字幕交给 `post_production.overlays` / `subtitles` 或代码镜头，不写进 `beats.action`（会触发 `PLAN_AUDIT_POST_PRODUCTION_IN_BEAT`）。
5. **审稿再渲染**：遮住角色名读台词 → 静音看节拍动作 → 检查结尾是否兑现开头承诺。审读意见与结构检查（`ledger/plan-audit.json`）分别记录；确认后的修改经 `script_sync` 或 `script_sync_from_md` 回写并递增剧本版本。

## 4. 题材与场景路由

- **短剧与强情节**：可以借鉴高密度冲突的节奏，但模板节奏与市场、投放合规适配需另行核验；本仓库不安装社区技能。
- **家庭片、悬疑留白、灰度人物**：只借“指出具体证据（原句或段落）”的审稿方式，不套强情节模板，不把留白强行解释成台词。
- **连载**：先维护人物与规则的一致性（`anchors.entities`、`style_bible`、`constraints`），再写单集；重复的开场和关系设定先合并。
- **知识口播与解说**：开头抛一个可回答的问题，中段给证据与限定条件（回查原稿），结尾给观众能做出的判断；必须出现的事实放进 `required_fact`。
- **产品片与短广告**：先选一个用户困境与核心卖点，再写真实操作与可验证结果；功能效果必须有依据，不虚构数据；按实际时长裁剪结构，不把长片结构套进短广告。
- **短视频前 3 秒钩子与留存节拍**（吸收社区短视频编剧方法）：开场 3 秒内必须抛出明确冲突、反差结果或可回答的问题，跳过寒暄与背景铺垫；中段每隔 5–10 秒至少有一次新证据、新视角或局势反转；结尾 2 秒内完成对开头承诺的兑现与收束。
- **已定稿稿件的格式整理**：统一对白、动作、画外音、音效、画面文字的标记与人名；保留昵称、称呼差异与亲疏关系；清理定稿前先得到作者确认。

## 5. 可复用的审稿指令

```text
你是一位剧本审稿人。保留我的题材、人物关系、已确认事实与结局，不要添加镜头参数，也不要提前生成视频。
1. 用一句话写清这场戏开始时和结束时，谁改变了什么决定或关系。
2. 标出两句最像作者替人物解释的台词，各给一版更克制的替换，其中一处只用动作。
3. 检查每个转折有没有提前埋下可见线索，指出只靠巧合、突然降智或临时证据的地方。
4. 每条意见给出：原句、问题、最小修改、可能失去的效果。
5. 最后交付一版能直接试演的中文场景，单列改动理由与可能失去的信息。
```

## 6. 样例：报告的原创试写《两把钥匙》如何落到本仓库字段

报告中的《两把钥匙》（约 32 秒，4 镜各 8 秒）是调研阶段的原创示例，尚未做模型、口型或演出验证。按本仓库字段可这样表达：

| 镜头 | 时长 | 剧情变化 | `dramatic_intent` | 节拍可见起止状态 |
|---|---|---|---|---|
| `shot_01` | 8s | 女儿把旧铜钥匙放桌上还钥匙 | 让父亲先以为她只是来还钥匙 | 起：女儿放下旧铜钥匙；止：父亲看了一眼，没有伸手 |
| `shot_02` | 8s | 父亲把钥匙推回：“留着。半夜回来，别敲门。” | 父亲用生硬的话挽留，关系开始松动 | 起：钥匙在两人之间；止：钥匙被推回女儿一侧 |
| `shot_03` | 8s | 女儿收起旧钥匙，递出系红绳的银钥匙：“那这把你留着。我那儿的。” | 观众此时才知道还有第二把钥匙 | 起：女儿收起旧钥匙；止：红绳银钥匙交到父亲手里 |
| `shot_04` | 8s | 父亲把银钥匙套上钥匙圈：“那我明早，带几根油条？” | 用一句日常话确认和解 | 起：银钥匙在父亲掌心；止：钥匙挂上钥匙圈，父亲抬头 |

- **信息时机**：红绳银钥匙若在开场给特写会提前制造预期；放到第三镜揭晓，观众才会先与父亲一样以为只还了旧钥匙。台词可以完全相同，区别只在何时让观众知道。
- **声画与制作**：两把钥匙的归属容易穿帮，用两个独立道具锚点（如 `prop_old_key`、`prop_new_key`）并在 `start_state` / `action` / `end_state` 写清谁拿着哪把；若模型演不清两次换手，拆成特写或分镜。原生对白保留对手反应；画外音先用 `speech_text` 试读再回填 `timing.speech_sec`。样例未做实际生成验证。
- **审稿**：遮住角色名读四句台词仍能分辨父女；静音看四次换手仍能读出关系变化；结尾的“油条”回答开头的归家承诺。

## 7. 验收清单

- [ ] 一句话前提能说清“谁、眼下要做什么、失败会失去什么”，且能说出他做了与没做两个版本的结局。
- [ ] 每场都有可表演的改变；删掉它会改变后文，否则删镜或合并。
- [ ] 冲突双方都有理由且下一步行动互相妨碍；转折没有靠巧合、突然降智或临时证据。
- [ ] 每句台词都有“希望对方做什么”；遮住角色名仍可分辨说话人。
- [ ] 信息揭晓时机是有意选择；开头抛出的承诺在结尾兑现。
- [ ] 作者已确认的事实、关键台词、结局与逐字原稿未改；改动理由与可能失去的信息已单列。
- [ ] `shots[].dramatic_intent` 写清本镜意图，且没有被当作 H3 参数；`start_state` / `action` / `end_state` 有可见变化。
- [ ] 声音与画面文字归属正确：`speech_text` / `speech_sec` 归语音，画面文字与字幕归 HyperFrames 或 `post_production`。
- [ ] 计划核对通过；`PLAN_AUDIT_BEAT_STATIC_STATE` 等 warning 已处理或记录保留原因。

## 8. 本仓库落点与未采纳项

- `src/schemas/script.ts`：`shots[].dramatic_intent`（可选，trim 后 1–500 字符；`shotSchema` 仍为 strict，旧脚本兼容）。
- `src/init-stage/doc-renderer.ts`：`script.md` 渲染 `> 戏剧意图：…`，`script.preview.html` 渲染 `.intent` 段落。
- `src/init-stage/plan-audit.ts`：`PLAN_AUDIT_BEAT_STATIC_STATE` warning（不拒收）；`dramatic_intent` 参与全局 `forbidden_term` 扫描（仅 `scope: all`），不按 `prompt` / `dialogue` 范围检查。
- `src/engine/orchestrator.ts`：`script_author` / `script_sync` / `script_sync_from_md` 工单注入 `context.scriptGuide`。
- `templates/external-script-prompt.md`：新增“剧本创作与审稿（必须遵守）”一节与 `dramatic_intent` 示例。
- 相关指南：[H3 分镜与表演指南](h3-storyboard-guide.md)、[摄影视听语言、布光与跨镜连戏指南](cinematography-guide.md)、[H3 Image 图像提示词指南](image-generation-guide.md)、[语音生成指南](speech-generation-guide.md)、[HyperFrames 代码镜头与总剪辑指南](hyperframes-authoring-guide.md)、[代码视频动效美学指南](motion-design-guide.md)、[音乐生成指南](music-generation-guide.md)、[视频音效设计指南](sound-design-guide.md)、[视频剪辑与后期指南](video-editing-guide.md)。
- **未采纳**：安装或运行报告中的第三方技能；照搬其他 VAO 的 `extensions`、`Two-Keys.vao.json`、`auditScriptPlan` 命名；同题盲测；播放量或完播率预测；把调研中的市场与合规结论当作本仓库结论。
