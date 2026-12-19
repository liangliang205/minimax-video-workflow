# 项目交付后中间产物优化设计（源头止血 + 三档精简）

## 一、背景与实测基线

以真实交付项目 `minimax_12h_experiment`（3 分 30 秒，24 镜）为例，交付时总占用 **3.44 GB**：

| 目录 / 产物 | 占用 | 占比 | 说明 |
| --- | ---: | ---: | --- |
| `exports/history/` | 1,590 MB | 46% | 12 份过程成片，其中最新一份与 `exports/master.mp4` 重复 |
| `assets/audio/r5~r7/` | 587 MB | 17% | 旧轮次未压缩 WAV（当前有效音频仅 14 MB） |
| `shots/*/code/assets/fonts/` | ~366 MB | 11% | 同一个 8.3 MB 中文字体被每个代码镜头各拷贝一份 |
| `assets/shots/history/` | 278 MB | 8% | 80 个被替换的废弃分镜渲染 |
| `composition/assets/` | 186 MB | 5% | 合成阶段生成的镜头与混音拷贝 |
| `exports/master.rendered.mp4` | 133 MB | 4% | 响度归一化前的中间渲染成片 |
| **核心完备资产** | **~295 MB** | **9%** | 终版成片、当前 24 镜、当前音频字幕、定妆图、剧本 Git 与代码源码 |

## 二、源头止血（制作过程自动防膨胀）

1. **成片归一化后自动清理中间裸片**：`renderMaster()` 完成 `normalizeMaster()` 并将终稿写入 `exports/history/master-rN.mp4` 与 `exports/master.mp4` 后，立即清理临时 `exports/master.rendered.mp4`。
2. **过程成片滚动上限**：每次 `renderMaster()` 注册新成片后，自动滚动清理 `exports/history/master-*.mp4` 中**未发布**的旧过程草稿，默认仅保留 **最近 2 份未发布草稿** + **全部已发布版本（`ledger/releases.jsonl`）** + **当前 `masterAssetId`**，并在 `assets/manifest.json` 软标记 `prunedAt` / `prunedLevel: 'rolling'`。更新 `exports/master*.mp4` 指针采用同目录临时文件 + 原子替换，确保绝不覆盖历史归档 inode。
3. **代码镜头共享字体规范**：在 HyperFrames 指南中明确项目内重复字体可通过去重/共享减少体积；L1 清理对相同 SHA-256 的字体与合成副本执行同盘硬链接去重（零功能损失）。

## 三、交付后三档精简（`project-compact`）

暴露统一引擎操作 `project-compact`（CLI：`mvw project-compact`，MCP：`mvw_project_compact`），默认 `dryRun: true` 仅做只读预演，绝不静默删文件。

| 档位 | 目标 | 处理范围 | 默认前提 |
| --- | --- | --- | --- |
| `l1` | 无损去重 | 删除未引用的 `exports/master.rendered.mp4`；对 `shots/*/code/assets/fonts/` 中同 SHA-256 重复字体及 `composition/assets/` 中与 `assets/` 相同的重复文件做硬链接去重（绝不将可变指针 `exports/master.mp4` 与不可变历史 `exports/history/` 互链） | 随时可执行 |
| `l2` | 归档精简（推荐） | 含 L1；清理 `exports/history/` 中未发布的旧过程成片、清理 `assets/shots/history/` 中未选用的历史镜头（按真实镜头 ID 分组，可选 `keepShotHistory` 每镜留 N 份，默认 0）、清理 `assets/audio/` 与 `assets/interpolate/history/` 中未被当前状态引用的旧轮次产物，以及 `composition/assets/` 中未登记在 `composition.materials` 的非字体暂存副本 | 需 `stage === 'released'`（除非显式传 `allowUnreleased: true`） |
| `l3` | 冷归档封存 | 含 L2；进一步清理当前单镜渲染 MP4 与全部 `composition/assets/` 中间拷贝，仅留终版成片、发布物料、定妆图、当前字幕与终稿混音、代码源码及剧本 Git 历史 | 需 `stage === 'released'`（除非显式传 `allowUnreleased: true`） |

### 受保护白名单（任何档位绝不误删）

- `project.yaml`、`script.yaml`、`script.md`、`state.json`、`.git/`、`ledger/`、`kb/`、`assets/manifest.json`
- `ledger/releases.jsonl` 登记的所有已发布成片（`output_path`、`archive_path`）
- `assets/anchors/`（定妆图）、`assets/evidence/`、封面与发布文案（`exports/*.jpg|png|txt|md`）
- `shots/*/code` 代码源码与 `composition/*.html`
- L1/L2 额外严格保护 `state.json` 当前引用的 `master`、`output`、全部当前镜头 `file`/`vsr`、已完成的超分/补帧输出以及当前 `audio.{dialogue,bgm,mix,subtitles,ttsSubtitles}`。

### 清单软标记（不破坏溯源与幕序 · Actria）

`assets/manifest.json` 的资产项新增可选字段：

- `prunedAt?: string`（ISO 时间戳）
- `prunedLevel?: 'l1' | 'l2' | 'l3' | 'rolling'`

清理后保留条目元信息并写入软标记，不造成 `derivedFrom` 血缘悬空；`resolveAsset()` 遇已清理资产抛出明确错误码 `ASSET_PRUNED`。

## 四、幕序 · Actria 只读展示联动

1. 服务端新增只读路由 `GET /api/storage`：调用 `project-compact`（`dryRun: true`）返回项目总占用以及 L1 / L2 / L3 三档各自的可释放字节数、精简后体积与分类明细。
2. 审阅台顶栏新增独立标签 **「归档」**（位于 `概览 / 剧本 / 视觉 / 音频 / 后期 / 归档` 末尾），展示总占用与比例条、L1/L2/L3 三档交互式说明卡（清晰解释每档清理范围、保留内容与适用场景）、对应档位的分类释放明细以及一键 **「复制：让 Agent 预演并执行对应档位」** 按钮（严格遵守幕序只读不写项目边界）。
3. 素材台「历史素材」对含 `prunedAt` 的条目显示柔和灰态标识（`已归档释放 · 138 MB`），不再请求已释放的媒体流或出现破图。
