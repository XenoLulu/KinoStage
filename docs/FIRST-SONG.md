# 第一首歌 · KinoStage v3.2.2

[回到首页](../README.md) · [全部命令](../lyric-pv-starter/README.md) · [单曲导演约定](../lyric-pv-starter/AGENTS.md)

## 先给这首歌建个文件夹

1. 在 [KinoStage 首页](../) 点 **Code → Download ZIP**，下载后解压。已经下载过就直接打开解压后的文件夹。
2. 找到 [`lyric-pv-starter`](../lyric-pv-starter/) 文件夹，在同一位置复制一份。把新文件夹改成歌名，比如 `把星轨折成纸`。下次做另一首歌，再复制一次原模板就行。
3. 用 Codex 等能读写本地文件、运行命令的 AI 编程助手打开 `把星轨折成纸`，把它设为工作目录。

### 音频和歌词放哪儿？

我推荐直接拖进刚才改好名的文件夹。比如，打开 `把星轨折成纸`，把 `把星轨折成纸.wav` 和 `把星轨折成纸.lrc` 拖进去，和 `AGENTS.md` 放在同一层。AI 会自己读。歌词用普通的 `.txt` 文件也行，纯音乐只放音频就好。

没提前放文件，也能直接开始。AI 会问你音频在哪里、有没有歌词。要是有好几个录音版本，告诉它用哪一个。

## 在聊天框里，只发这两个字

```text
开工
```

## 接下来，三个卡口由你拍板

**第一关，定方向。** 等助手给出提案后，试着用画面回答它。例如「选 B 的铅字和 C 的镜头，字要从云里飞到我面前，再落在铁轨上。不要在画面下方重复打一行字幕」。

第一轮决定风格、文字与叙事。第二轮结合实际节拍，商量素材、实现方式和先精做哪一段。问答界面由你选择的助手提供。可以查看 [三极风味提案的具体设计](../lyric-pv-starter/.agents/skills/02-animatic-graybox/SKILL.md)。

**第二关，看样片。** 你会收到两支带音乐的预览。用全曲灰模听节奏，用一段精做的样片看质感。拿不准文字出现的时机？趁现在试一版快的、一版慢的，选好再做全片。

**第三关，审成片。** 看完 1080p60 初剪，直接告诉 AI 哪一秒想改。比如「第一镜保留，第二镜的字晚半拍再落下」。没变的段落能复用缓存，你可以多试几次。改到满意后，再决定直接交片还是导出 4K60。

[看《把星轨折成纸》的三卡口图册（PDF）](./KinoStage.pdf)

## 想知道 AI 在后台做什么？

下面是给想自己检查进度或排查问题的人看的。第一次用，可以先跟着 AI 的提问往下走。

<details>
<summary>第一次需要安装哪些东西？</summary>

准备好 Node.js 与 npm、Python、FFmpeg 和 FFprobe，以及 Chrome 或 Edge。模板默认在方案确定后安排子智能体分工，实际并行需要宿主支持并允许使用该功能。首次安装依赖和下载音频模型需要网络与磁盘空间。

在能看到 `lyric-pv-starter` 的那一层文件夹打开 Windows PowerShell，检查本机命令。FFmpeg 工具也可以由仓库依赖提供，后续以实际环境探测为准。

```powershell
node --version
npm.cmd --version
python --version
ffmpeg -version
ffprobe -version
```

首次使用在**同一层**创建共享的 Python 环境。已有可用的 `_shared_pv_venv` 时跳过。下面直接调用环境中的 Python，无需修改 PowerShell 执行策略。

```powershell
python -m venv .\_shared_pv_venv
.\_shared_pv_venv\Scripts\python.exe -m pip install -r .\lyric-pv-starter\requirements.txt
```

如果要用显卡做音频分析，先看 [requirements.txt 的说明](../lyric-pv-starter/requirements.txt)。依赖有报错时，保留第一条错误，让助手检查当前 Python 版本与安装的组件。

</details>

<details>
<summary>AI 怎么整理音频和歌词？</summary>

启动脚本会在歌曲文件夹里查找音频和歌词。音频支持 WAV、FLAC、MP3、M4A、OGG 和 AAC，歌词支持 LRC、TXT 和 SRT。只放一份源音频最省事。请给原曲保留自己的文件名，`public/audio/master.wav` 由脚本生成。

AI 会把歌词整理到 `_work/raw_lyrics.txt`，一行一句。纯器乐可以留空。有人声但没有歌词时，可以请 AI 先听写，做完后一起核对。

</details>

### 看懂开工体检

运行 `node scripts/bootstrap.mjs` 或等价的 `npm.cmd run bootstrap` 后，查看输出的 `environment`。`availMemGB` 是当前可用内存，`freeDiskGB` 是工程所在磁盘的余量，`freeVramGB` 是能探测到的可用显存。显存显示 `null` 表示未取得数据。先读 `tier` 和 `advice`，再决定是做轻量预览、降低并发，还是先腾出磁盘。渲染时程序还会按当时资源安排并行任务。

### 怎样知道工程正常工作

下表给出助手在**以歌名命名的文件夹**中使用的主要命令。按制作进度执行。若助手已经在运行同一任务，等它完成即可。

| 进度 | 命令 | 你可以核对的结果 |
| --- | --- | --- |
| 准备音频 | `npm.cmd run bootstrap` | `public/audio/master.wav` 出现。检查输出中的原始音频路径与监听文件。 |
| 分析音乐 | `npm.cmd run ledger` | `_work/ledger_report.json` 的时长、帧数和歌词状态合理。听写结果需要人工核对。 |
| 落实分镜 | 由助手填写创作总纲，按音乐更新 `src/config/sections.manifest.ts`，实现并注册场景 | 原始模板中的 `01-intro` 只有 360 帧，画面是纯色占位。时长要与分析结果一致。 |
| 预览节奏 | `npm.cmd run preflight -- --stage graybox`，通过后 `npm.cmd run render:animatic` | `_work/renders/animatic_preview.mp4` 可以播放，听得见音乐，看得清切点。 |
| 检验一个镜头 | `npm.cmd run render:scene -- --scene 01-intro` | `_work/renders/scene_01-intro.mp4`。若已改段名，替换为清单里的真实 ID。 |
| 预览和修订 | `npm.cmd run dev` | 在 Remotion Studio 中查看合成，核对动作、文字与节拍。 |
| 定稿前检查 | `npm.cmd run typecheck`、`npm.cmd run preflight -- --stage full`、`npm.cmd run inspect -- --all --seams` | 确认切点后才设置 `locked: true`。检查完整场景注册、字体与 `_work/qa_sheets/`。 |
| 输出初剪 | `npm.cmd run render:firstcut` | 播放 `_work/renders/first_cut_1080p60.mp4`，画面和声音要一起验收。 |

默认自动探拍。读 `_work/ledger_report.json` 中的 `meterMode`、`meterConfidence` 和 `meterWarnings`，并对着音乐听强拍。遇到变拍提醒，先核对哪一小节开始改变。已经有同一份音频的有效分析缓存和校准过的词轴，才使用以下示例。按歌曲实际情况选择其中一条，变拍表的数字是起始小节号。

```powershell
npm.cmd run ledger -- --beats-only --meter 11/8
npm.cmd run ledger -- --beats-only --meter-map "1:4/4,9:7/8,17:11/8,25:4/4"
```

灰模的拍格会随小节变化。重算后保留校好的歌词时间，再做一次预检和试听。自动探测有不确定性，已知拍号时可以在第一次建账就指定 `--meter` 或 `--meter-map`。

音频分析、镜头编排和素材制作是不同步骤。生成音频报告后需要实际创作场景。输入 `开工` 只在与助手的对话中使用。

## 改一镜再合片

1. 正常完成一次 `npm.cmd run render:firstcut`。把想保留的初剪另存到渲染目录外。
2. 只改第二个镜头的局部动画，重跑同一命令。看终端里的 `[Cache]` 命中数。可复用的切片会直接进入合流，引用同一份修改过的代码或素材的镜头也可能一起重算。
3. 如果想对比原来的设计，恢复此前的局部实现再跑一次。有效的历史切片有机会重新命中。全部命中时能跳过打包与浏览器启动，仍需完成合流。
4. 提交成片前主动问一次「还要改吗，还是清理缓存？」。确认无活跃任务且要保留的历史成片已经另存，再在该单曲目录运行 `npm.cmd run clean:cache`。命令会清理渲染缓存、`revisions` 与临时文件，保留当前正式成片和源码。它不会清掉所有模型、分轨和电脑缓存。

4K 可选 `npm.cmd run render:4k-lite` 或 `npm.cmd run render:4k-high`。定稿通过验证后默认清理中间缓存，需要继续修改可追加 `-- --keep-cache`。旧命令 `render:4k-lossless` 为兼容入口，输出是高质量有损编码。详细参数见[单曲说明](../lyric-pv-starter/README.md)。

## 卡住时先看这四处

- **没看到第一轮提案**　核对助手打开的目录。某些助手需要手动指定工程说明。
- **始终是 6 秒纯色**　核对助手是否已更新分段清单、`src/scenes/01-intro/index.tsx` 和 `src/scenes/registry.ts`。刚解压时这是正常的占位画面。
- **换歌后仍听到上一首**　脚本会复用已有的 `master.wav`。建议重新复制一份干净模板，保留旧工程。
- **词和节拍对不上**　先核对音源、歌词与报告。纯器乐的示例文案需要自己编排时间。详细检查方法见 [单曲说明](../lyric-pv-starter/README.md)。
