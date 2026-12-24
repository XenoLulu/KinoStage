# 原创音乐 PV 纯白板生产仓（KinoStage v3.2.2）

**零画风预设、零固定模板**。仓内实时代码渲染（矢量、Canvas、Shader、2.5D、3D）与任意外部离线素材（静帧、透明分层、任意长度连续视频、透明表演层、3D 模型）平等开放，按本曲需要自由组合。默认使用 Remotion 4.0.240，画幅 16∶9，时间轴 60 fps。

## 开工

在[父目录](../README.md)准备音频环境并复制本模板为 `<song>-pv/`，放入源音频与歌词。用 AI Agent 或 IDE 打开单曲目录，发送 **“开工”**。总导演从 [AGENTS.md](AGENTS.md) 进入，以下命令都在单曲副本内运行。

1. **阶段 0 ∥ 卡口 1 第 1 轮**　运行 `node scripts/bootstrap.mjs`。已有歌词或纯器乐曲时，在后台启动 `npm run ledger`，立即展开三极风味提案（A 本位极致、B 实验反差、C 空间剧场），先谈画面感受。有人声但没有歌词时先听写补词。
2. **卡口 1 第 2 轮 → 卡口 2**　结合 `_work/ledger_report.json` 的实测脉络、探拍健康度与体检结果，反推载体、外部工具、开源字体、纯代码手搓字形或定制艺术字标，并在末尾预告回复即开拍（可一并附上 `/swarm`）。拍板后写入 `DIRECTOR_BRIEF.md` 与 `sections.manifest.ts`，立即拉起子智能体并行推进。交验有声校时灰模 `animatic_preview.mp4` 和核心标杆段 `scene_<id>.mp4`。
3. **阶段 2 → 卡口 3**　修轴并置 `locked: true` 后，以标杆段为基准自由编组。可以共享建模和视觉基建，也可以按叙事线索或段落并发。独立审片角色可按需使用九宫格、切点四联图或有声短片把关，初剪后选择 1080p 直接封盘或两档 4K60 输出。

## 1. 音源与歌词

```bash
node scripts/bootstrap.mjs
npm run ledger
```

启动脚本会挂载共享依赖、检查硬件并准备 `public/audio/master.wav`（44.1 kHz 立体声 PCM）。监听代理以脚本返回的 `listenProxyPath` 为准，不参与合流。源音频有多个时用 `node scripts/bootstrap.mjs --audio "路径"`。若确定要替换已有的不同母带，追加 `--replace-master`，然后重新建账。

| 情况 | 用法 |
|---|---|
| 已有歌词或纯器乐 | 在 `_work/raw_lyrics.txt` 里一行一句；纯器乐留空或只保留注释，跳过听写。默认启用 `--meter auto` 自动探拍并检测变拍相位跳变 |
| 有人声但没有歌词 | `npm run ledger -- --transcribe-empty` 听写并回填歌词，核对后按需修订 |
| 只想看听写稿 | `npm run ledger -- --transcribe-only` 生成 `_work/whisper_transcript.txt`，保留已有时间表、包络和报告 |
| 需要核词 | `npm run ledger -- --verify-lyrics`。如因差异暂停，检查重复副歌、漏词和语言设置，修正后重跑 |
| 奇数拍、变拍与强拍校准 | 固定奇数复合拍如 `npm run ledger -- --meter 11 --beat-unit 8`（或简写 `--meter 11/8`），可加 `--first-downbeat-frame 240`（母带时间轴帧号）；分段变拍如 `npm run ledger -- --meter-map "1:4/4,17:7/8,21:11/8"`（亦支持 `0f:4/4,3388f:7/8` 帧锚点或 `0s:4/4,56.47s:7/8` 秒锚点） |
| 保词秒级重算拍网 | `npm run ledger -- --beats-only --meter 11 --beat-unit 8` 或 `npm run ledger -- --beats-only --meter-map "1:4/4,17:7/8,21:11/8"`，复用包络缓存约 0.2 秒重建拍网，完整保留已精修的歌词逐字帧号 |
| 分轨与对齐 | `--skip-demucs` 复用已有分轨，缺轨由母带补足。另可选 `--hq-stems`、`--force-demucs`、`--model`、`--lang`、`--force-align`。完整选项见 `npm run ledger -- --help` |

查看 `_work/ledger_report.json` 的状态、时长、拍号（`timeSignature`、`meterMode`、`meterConfidence`、`meterWarnings`）、能量和告警。弱起时 `firstDownbeatFrame` 是曲内最早的强拍，`bar1Beat1Frame` 才是第一小节首拍。核词暂停、母带或歌词正文变更时，核对后重新建账。建账期间可以讨论画面、准备字体，等建账结束再启动渲染或抽检。

**自带分轨**　把与母带从同一起点对齐的 `vocals.wav`、`drums.wav`、`bass.wav`、`other.wav` 全部或部分放进 `_work/stems/htdemucs/master/`，运行 `npm run ledger -- --skip-demucs`。使用高质量模型时对应目录为 `htdemucs_ft`。外部文件请放在独立的空目录中，保留原来带校验记录的整组备份。报告中的 `stemSource` 和 `stemTracks` 说明实际采用了哪些轨。无分轨或已有校验记录不匹配时，脚本会提示使用混音。

**人工修轴**　可以直接微调 `src/data/timeline.grid.json` 中词句的 `startFrame`、`endFrame` 以及 `beats` 拍点数组（含变拍小节的 `bar`、`beatInBar`、`beatsInBar`、`timeSignature`），再预览或过 `preflight`（预检会自动校验拍点帧单调递增与小节拍序连续性，放行 `--beats-only` 或手工调整后的拍数、BPM 与拍号变化）。只改注释、空行或换行也无需重跑。源音频、歌词正文、词句内容、时长和包络仍会校验。普通全量 `npm run ledger` 会重写时间表（仅改拍号请优先加 `--beats-only`），全量重算前请保留精修稿。

### 旧工程校时

保留旧工程，在新副本带回同一首歌的 `public/audio/master.wav`、`_work/raw_lyrics.txt`、`src/data/timeline.grid.json`、`src/data/audio.envelopes.json` 和已有的 `_work/ledger_report.json`。确认这些文件同源后，运行 `npm run ledger -- --adopt-timing` 再做预检。它校验曲长、词句和七通道数据，只补写报告。没有历史摘要的项目无法自动辨认同长但不同的母带。

## 2. 切段、预览和抽检

| 命令 | 用途 |
|---|---|
| `npm run font:fetch -- --file <文件名> --url "<直链>"` | 按文件名复用或下载字体至 `public/assets/fonts/`，使用前登记到 `THEME_TOKENS.fontAssets` |
| `npm run preflight -- --stage graybox` | 建账后用自动覆盖全曲的占位段检查。填写 `src/config/sections.manifest.ts` 后复查时间轴、切点和字体。时间范围为左闭右开的 `[0, totalFrames)` |
| `npm run preflight -- --stage scene --scene <id>` | 校验指定场景。全曲检查用 `--stage full` |
| `npm run typecheck` / `npm run dev` | 严格类型检查 / 实时预览 |
| `npm run render:animatic` | 全曲有声灰模 `animatic_preview.mp4`，720p30，显示逐字状态和段落切点 |
| `npm run render:scene -- --scene <id>` | 有声标杆段 `scene_<id>.mp4`。可加 `--tag v2` 另存一版 |
| `npm run inspect -- --scene a,b` | 批量九宫格。`npm run inspect -- --all --seams` 同时抽检切点 |
| `npm run inspect:seams` | 切点前后各两帧。施工期间可加 `-- --allow-partial` |
| `npm run inspect:clip -- --scene <id> --range 20-95` | 段内帧，含两端，奇数起点向前对齐到偶数帧。省略范围看整段，也支持 `--all`。有初剪缓存时直接转出 540p30 有声短片 |

抽检结果在 `_work/qa_sheets/`。切穿歌词默认报错，刻意跨句时在切入段设置 `allowVocalOverlap: true`。真实缺字应补齐字库，使用纯代码手搓字形、定制字标等情形可设 `THEME_TOKENS.allowCustomGlyphs = true`。无法静态判断的 WOFF2 覆盖范围仍需留意，字体加载失败会中止渲染。

**循环、定格和分屏**　`useSceneTime()` 的 `localFrame` 和 `sectionProgress` 跟随当前局部动画，`sectionFrame` 从本段起点连续计时，`globalFrame`、节拍、包络和歌词跟随整曲。显式传入起点时，沿用起点加局部帧的算法。

## 3. 初剪与交付

确认时间边界后将各段设为 `locked: true`，在 `src/scenes/registry.ts` 完成登记并审片。初剪、终版都需完整清单。正式输出依赖 FFmpeg 和同目录的 FFprobe，优先使用项目附带的版本。成片保存在 `_work/renders/`，核对文件路径和本次命令的成功状态，失败时原路径可能仍是上一次的好片。

| 命令 | 产物或用途 |
|---|---|
| `npm run render:firstcut -- --allow-partial` | 施工试剪 `first_cut_partial_1080p60.mp4`，允许未锁段和未登记的占位段，另存并保留正式初剪。可用 `npm run preflight -- --stage draft --allow-partial` 先检查 |
| `npm run render:firstcut` | `first_cut_1080p60.mp4`。按段渲染长镜头，拼接时复制视频流并合入母带 |
| `npm run render:bench` | 在已登记的镜头上测速，无需先锁段。刻意保留占位时可加 `-- --allow-partial`，结果只代表施工状态 |
| `npm run render:4k-lite` | `master_4k60_lite.mp4`，4K60 轻量版 |
| `npm run render:4k-high` | `master_4k60_high.mp4`，4K60 高质量版。中间帧采用 PNG，成片为 H.264 CRF 12、4:2:0 和 AAC，有损编码 |
| `npm run render:4k-lossless` | 兼容旧自动化，使用同一高质量编码并保留旧文件名 `master_4k60_lossless.mp4` |
| `npm run clean:cache` | 无活跃任务时清理中间缓存，保留源码与正式成片 |

- 4K 支持按段续渲，可追加 `-- --keep-cache` 保留校验通过后的中间缓存。保存源音频、素材与工程，方便再制作。
- `public/assets/` 支持任意子目录。镜头、共享依赖或素材变动时，无法确认独立的段落也会重新计算。素材体积和场景复杂度都会影响耗时。
- 重度三维场景可尝试 `-- --tabs 1`。需要指定后端时可用 `REMOTION_GL` 或 `REMOTION_SOFTWARE_COMPOSITE=1`，默认先用本机设置。
