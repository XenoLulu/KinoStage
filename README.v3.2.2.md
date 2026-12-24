# KinoStage v3.2.2

KinoStage 是一套 60 fps 音乐 PV 导演工作台。单曲模板保持**纯白板、零画风预设、零固定模板**。仓内实时代码渲染（排印、矢量、Canvas、Shader、2.5D、3D）与外部离线素材（静帧、拆层、任意长度的实拍或生成视频、透明表演层、三维模型）平等开放，可独立使用或自由混合。纯器乐曲可全程无字。

## 开始第一首歌

准备好 Node.js、npm 和 Python。首次安装依赖和音频模型时需要网络或本机缓存。在解压后的 `kinostage/` 下创建跨歌曲共享的音频环境。

**Windows PowerShell**

```powershell
python -m venv _shared_pv_venv
.\_shared_pv_venv\Scripts\python.exe -m pip install -r lyric-pv-starter\requirements.txt
Copy-Item -LiteralPath lyric-pv-starter -Destination my-song-pv -Recurse
```

**macOS / Linux**

```bash
python3 -m venv _shared_pv_venv
_shared_pv_venv/bin/python -m pip install -r lyric-pv-starter/requirements.txt
cp -R lyric-pv-starter my-song-pv
```

将源音频放进 `my-song-pv/`。已有歌词可按一行一句写入 `_work/raw_lyrics.txt`。用任意 AI Agent 或 IDE 打开这个单曲目录并发送 **“开工”**。若工具没有自动加载项目说明，让它从单曲根目录的 [AGENTS.md](lyric-pv-starter/AGENTS.md) 读起。也可按[命令速查](lyric-pv-starter/README.md)自行制作。以后每首歌从空白模板复制，保留模板原样。

## 怎样从构想到成片

1. **阶段 0 与卡口 1 并行起步**　后台分析节拍（默认自动探拍与变拍相位检测）、歌词和声音变化时，立即展开三极风味提案。第二轮再用实测结果反推制作方法、字形方案（开源字体、纯代码手搓字形或定制字标）与标杆段，并在末尾预告回复即开拍（可一并附上 `/swarm`）。
2. **卡口 2 双片验货**　方案拍板即拉起子智能体并行准备全曲节奏灰模和 Hero 标杆段，也可开启 `/swarm`。两支视频都有声音，分别看整曲节奏和关键镜头的表现力。
3. **全曲精铸与卡口 3**　修轴并确认切段后，按作品需要自由编组，以标杆段定调，独立审片、修订、初剪。可直接交付 1080p60，或输出 4K60 轻量版、高质量版。成片先写临时文件，校验通过才替换上一次结果。

**版本说明**　v3.2.2 升级奇数拍与分段变拍声学账本（默认 `--meter auto` 自动探拍、`--meter-map` 分段变拍、`--beats-only` 保词秒级重算拍网及灰模动态拍格），并在卡口 1 第 2 轮补齐三路平权字形选角与开拍预告栏。命令、兼容性和输出规格见[单曲工程说明](lyric-pv-starter/README.md)。手册沿用的 `render:4k-lossless` 仍可用，输出为高质量有损视频。抽检和合流耗时以本机实测为准。

## 工作区

| 路径 | 用途 |
|---|---|
| [lyric-pv-starter/](lyric-pv-starter/) | 单曲模板。`AGENTS.md` 负责分工，`DIRECTOR_BRIEF.md` 记录本曲决策，`src/` 保存画面与时间数据 |
| [_shared_pv_corpus/](_shared_pv_corpus/README.md) | 可选技法库 v4.0。已有构想又遇到具体难题时按需征询调阅，移走后单曲照常工作 |
| `_shared_pv_node/` | 单曲启动时准备的共享 Node 依赖。联接不可用时可回退到单曲本地安装 |
| `_shared_pv_venv/` | 上面创建的共享 Python 环境 |
| `_shared_pv_cache/` | 可复用的字体缓存，以及可选的 `models/` 模型缓存 |
| `my-song-pv/` | 单曲副本。根目录的 Git 忽略规则排除以 `-pv` 结尾的项目，请单独备份创作文件 |

## 可选技法库

已有构想、遇到具体的镜头或叙事难题时，再向用户征询是否调阅。从 [CATALOG.md](_shared_pv_corpus/CATALOG.md) 进入，需要处理跨媒介合成时可查 [CROSS_MEDIA.md](_shared_pv_corpus/CROSS_MEDIA.md)，剧作结构和破局思路见 [ARCHETYPES.md](_shared_pv_corpus/ARCHETYPES.md)。将技法转化成本曲自己的画面语言，创作总纲和业务源码里不写卡片编号。整个库都可以独立移走。

## 从旧版迁移

保留原单曲。在新副本中带回母带、歌词、素材、总纲、场景和本曲自定义的配置。保留新版本的舞台时钟，原有手动传入起点的镜头仍按局部时间换算。旧渲染缓存留在原项目中。已有手工校过的时间轴时，按[旧工程校时](lyric-pv-starter/README.md#旧工程校时)迁移。需要重新分析音频时再运行 `npm run ledger`。
