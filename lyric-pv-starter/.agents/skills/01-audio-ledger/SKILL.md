---
name: 01-audio-ledger
description: 阶段 0 纯工程起步与后台声学建账（主代理执行）：一键 bootstrap 挂载共享 Node 池、产出 master.wav 与轻量监听代理 audio_listen.mp3，已有歌词或纯器乐曲后台异步跑 ledger 立即并行切入卡口 1 创意共创。
---
# 工序 1：极速起步与声学双账本并行编译（纯工程阶段）

本阶段负责把环境、母带音频与帧精确声学账本准备就绪，并与 `02-animatic-graybox` 卡口 1 第 1 轮**并行推进**，消除人类在阶段 0 的干等时间。

1. **一步自愈开局（约 1 秒）**：
   - 第一条命令直接运行 `node scripts/bootstrap.mjs`（无需先有 `node_modules`）：自动通过目录联接挂载上级共享 `../_shared_pv_node`、输出跨平台硬件体检（仅 `tier === "CRITICAL"` 时预警），将唯一候选音频无损转码为 44.1kHz 立体声 `public/audio/master.wav`，并同步产出轻量监听代理 `_work/audio_listen.mp3`（约 1.5–2.5 MB，严禁进成片）。
   - 若返回 `audioStatus: "missing"`，一句话向用户索要音频；若有多个候选音频，请用户指定后带 `--audio <路径>` 运行。
2. **三类曲目建账分支（并行流水线）**：
   - **已有歌词（主流场景）**：将歌词剥离段落标签、LRC 时间戳与未唱括注写入 `_work/raw_lyrics.txt`，随后**后台异步启动**单遍对齐编译：
     `npm run ledger -- --title "<曲名>" --lang zh|ja|en|auto`
     （默认启用 `--meter auto` 自动探拍与变拍相位跳变检测；仅当用户开局已明确告知已知拍号如 `3/4`、`6/8`、`11/8` 或分段变拍时，才显式传入 `--meter <N|N/D> [--beat-unit 4|8|16]` 或 `--meter-map "1:4/4,17:7/8,21:11/8"`；无需默认传 `--verify-lyrics`，脚本默认采用单模型 `htdemucs` 提速 4 倍并按系统总内存自动分级防 OOM，单遍 `align` 结束后自动跑三重零成本体检；需 4 模型分轨可按需加 `--hq-stems`，弱起可加 `--anchor-zero`）。
   - **有人声无文字歌词**：需先同步运行 `npm run ledger -- --transcribe-empty --title "<曲名>" --lang zh|ja|en|auto` 从干人声听写回填 `_work/raw_lyrics.txt`，再进入卡口 1。
   - **纯器乐无词曲**：保持 `_work/raw_lyrics.txt` 为空（仅注释行），直接后台异步运行 `npm run ledger -- --title "<曲名>"`（已知特殊拍号或分段变拍同上按需传参），0 秒跳过人声听写、自动清除占位歌词句为 `lines: []`，专注输出精准节拍网格与 7 通道声学包络。
   - **零等待并行交接**：后台命令拉起后，**不等 Python 跑完**，立即阅读 `02-animatic-graybox/SKILL.md` 启动卡口 1 第 1 轮创意共创，利用用户阅读与回复时间彻底掩盖阶段 0 算力耗时。
3. **落盘验收与账本摘要读取**：
   - 待后台 `ledger` 进程完全退出后（无论是否命中缓存均会自动落盘 `_work/ledger_report.json`），直接读取 `_work/ledger_report.json` 核验实测曲长/总帧数、BPM、拍号与探拍健康度（`timeSignature` 及 `meterMode` / `meterConfidence` / `meterWarnings` 自动奇数拍与相位跳变变拍告警）、15 秒能量滑窗及三重对齐体检告警（① 连续大于 4 秒高人声无词空洞、② 单句大于 15 秒或单字大于 2 秒异常拉伸、③ 词级置信度均值低于 0.35 错位句）；若检出歌词对齐告警，提示用户补齐漏写重复副歌或补跑 `npm run ledger -- --verify-lyrics` 核词对照。
   - 若用户后续澄清了非 `4/4` 拍号或分段变拍（或由子代理测绘出奇数拍/变拍区间），统一运行 `npm run ledger -- --beats-only --meter <N|N/D> [--beat-unit 4|8|16]` 或 `npm run ledger -- --beats-only --meter-map "..."`（支持小节号或 `0f:4/4,3388f:7/8` 帧锚点，亦可直接编辑 `src/data/timeline.grid.json` 的 `beats` 数组），约 0.2 秒极速重算节拍网格，**绝不覆盖已手工精修的歌词逐字帧号**。
   - 运行 `npm run preflight -- --stage graybox` 确认基础契约无误，汇总实测声学脉络与体检结果并入卡口 1 第 2 轮。
