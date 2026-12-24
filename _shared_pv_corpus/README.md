# 零耦合纯视听物理原语与多流派剧作库 (`_shared_pv_corpus` v4.0)

本知识库与 `lyric-pv-starter` 保持 **100% 物理与代码零耦合**，放在单曲工程仓的并列外部目录以保护主仓纯白板创造力：
- 主仓不内置、不强依赖本库，且仅认单一默认入口 `CATALOG.md`；仅在已立出本曲构想、遇具体视听物理、镜头、转场或跨媒介合流难题时，由 AI 按需查阅并提炼底层数学不变量（以本曲视觉语言原创重构，严禁照搬原卡案例外观或将 `ATOM-XXX` 编号写入工程文档与源码）。

## 一、 双视图极简目录结构

| 路径 | 职责边界 |
| :--- | :--- |
| `CATALOG.md` | **纯代码与通用视听原语主目录（46 枚）**：按 6 大物理功能分类组织，自动排除 4 枚纯视频专属卡，保障纯代码与文字 PV 零稀释查阅 |
| `CROSS_MEDIA.md` | **跨媒介物理桥接专目（14 枚）**：自动聚合 4 枚 `跨媒介核心` 与 10 枚 `双态枢纽`，供合流外部连续视频、透明表演层或离线三维底板的项目 3 秒直达 |
| `atoms/ATOM-001.md` – `ATOM-050.md` | **v4.0 7 字段 9 行「物理催化剂原语卡」**：每卡以统一结构凝练 `分类｜适用媒介`、`大师坐标`、`感知意图`、`共享不变量`、`物理法则`、`双态延展`、`破功红线` |
| `ARCHETYPES.md` | **多流派剧作拓扑与破局选修集**：8 种平级宏观结构原型（含双媒介张力对撞与谐波回文镜像）、跨学科物理同构法与纯器乐一等视觉音乐舞台解法 |
| `adapters/REMOTION_BRIDGE.md` | **单向薄桥接速查**：全库唯一感知 `lyric-pv-starter` 原生 API 的转译备忘 |
| `tools/corpus.mjs` | **v4.0 零依赖双表维护器**：支持 `lint`（7 字段 9 行与零耦合硬门禁）、`build`（自动双表编译 `CATALOG.md` + `CROSS_MEDIA.md`）与 `new`（顺延生成新卡骨架） |

## 二、 四态 `适用媒介` 自动分流机制

全库全部 50 枚卡片统一收纳于 `atoms/` 并共享 6 大物理功能分类，每张卡仅通过第 3 行 `适用媒介` 枚举声明媒介落位，由 `tools/corpus.mjs build` 自动零维护债编译双目录：
1. **`纯代码核心`**：仅入 `CATALOG.md`，沉淀高精排印动力学与空间大画布程序化硬核机制。
2. **`通用`**：入 `CATALOG.md`，纯代码与跨媒介项目均可直接取用。
3. **`双态枢纽`**：同时入 `CATALOG.md` 与 `CROSS_MEDIA.md` 第二节，既是纯代码高阶视听法则，也是跨媒介光学/遮挡/时空合流高频核心。
4. **`跨媒介核心`**：仅入 `CROSS_MEDIA.md` 第一节，专攻外部连续视频与程序化秩序引擎的专属物理接轨，物理隔离不污染纯代码查阅视野。

## 三、 即插即用工作区拓扑（无需打任何补丁）

直接将 `_shared_pv_corpus` 放置在与你的单曲工程仓并列的 `kinostage/` 根目录下即可：

```text
kinostage/
├── _shared_pv_node/            # (自动生成) 跨歌秒级共享 node_modules 与无头浏览器
├── _shared_pv_venv/            # (共享算力) 跨歌共享 Python 音频分轨与对齐虚拟环境
├── _shared_pv_cache/           # (透明缓存) fonts/ 按精确文件名复用的开源字体缓存 & 可选 models/
├── _shared_pv_corpus/          # <-- 本库（即放即认，移走即静默跳过，0 补丁维护）
└── my-new-song-pv/             # <-- 复制自 lyric-pv-starter 的单曲工程仓
```

## 四、 沉淀新原创物理原语（3 步闭环）

```bash
# 1. 生成顺延编号的 7 字段 9 行空白卡片
# 可选 --cat: time-counterpoint | camera-perspective | seam-transition | framing-eyetrace | form-kinetics | optics-texture
# 可选 --media: 纯代码核心 | 通用 | 双态枢纽 | 跨媒介核心
node _shared_pv_corpus/tools/corpus.mjs new "新物理机制名称" --cat seam-transition --media 通用

# 2. 剥离具体歌曲、工具与流派表皮，填入共享不变量、物理法则、双态延展与破功红线

# 3. 一键执行零耦合审计并自动刷新 CATALOG.md 与 CROSS_MEDIA.md 双速查表
node _shared_pv_corpus/tools/corpus.mjs build
```
