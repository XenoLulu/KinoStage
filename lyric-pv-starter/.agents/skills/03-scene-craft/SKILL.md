---
name: 03-scene-craft
description: 视觉基建与分镜创作手册（供建模/基建/分镜角色按需加载）：提供核心原语 API 速查、四条零风格束缚的视听物理直觉与外部媒体（图像/透明层/视频/3D）接入约定。
---
# 工序 3：视觉基建、分镜精铸与核心原语速查

开工前先读 `DIRECTOR_BRIEF.md`、分配给你的职责/段落范围，以及已有的共享底座或**卡口 2 标杆段代码**（对齐视觉完成度与代码质感，不凭空降档）。

## 一、核心工程原语速查（纯白板积木，按需自由组合）

| 模块 | 导出能力 | 典型用途 |
| :--- | :--- | :--- |
| `src/data/ledger.hooks.ts` | `useSceneTime()`、`getEnvelopePulse()`、`getMusicalPosition()`、`isVariableMeter()` | 无参获取 `localFrame`/`globalFrame`/`sectionProgress`、暴露逐小节动态 `beatsInBar` 与 `timeSignature` 的 `musicalPos`（适配奇数拍与分段变拍）、7 通道阻尼脉冲 `pulse()`、`linesInSection()`、`wordTiming()`；查询切点或前瞻帧时直接调纯函数传精确 `globalFrame` |
| `src/core/camera/Stage25D.tsx` | `<Stage25D>`、`<DepthPlane>`、`computeSafeOverscan()` | 纯数学针孔透视景深（防 CSS 3D 大字糊边），支持动态焦距 Dolly Zoom 与景深虚化；`computeSafeOverscan` 防摇镜/震屏露黑边 |
| `src/core/transitions/seamMath.ts` | `getCutWindow()`、`relayOut()`、`relayIn()`、`relayContinuousOffset()`、`lerpRect()` | 跨独立渲染切片的 C1 速度严格连续运动学交棒（100% 兼容 `-c:v copy` 秒合） |
| `src/core/camera/CameraRig2D.tsx` | `<CameraRig2D>` | 轻量 2D 镜头平移/缩放/旋转容器（故意不设 `willChange: 'transform'` 防推镜糊字） |
| `src/core/plates/MotionPlate.tsx` | `<MotionPlate>` | 极简自动静音图片/任意长度离线视频/透明表演层薄原语（支持 `assetDir` 或直接传 `public/assets/` 子路径、显式 `transparent` 透明通道、`videoStartFrom`/`videoEndAt`/`playbackRate`；循环与定格直接组合 Remotion 原生 `<Loop>`/`<Freeze>`） |
| `src/core/stage3d/` | `<ThreeStage>`、`ThreeSuspenseBlocker`、`<GlbActor>` | 确定性 Three.js 3D 舞台（默认暗房零预设灯，开放 `near`/`far`/`orthographic`/`shadows`/`gl` 并导出 `ThreeSuspenseBlocker` 供原生 `<ThreeCanvas>` 复用）与自由路径确定性骨骼 `<GlbActor>` |
| `src/core/typography/LyricSlot.tsx` | `<LyricSlot>` | 基于全局帧的左闭右开 `[enterFrame, exitFrame)` 纯时间窗插槽（不传 `style` 时返回 Fragment，跨 HTML / SVG / 3D 通用） |
| `src/core/postfx/PostFXRack.tsx` | `<PostFXRack>` | 全曲跨段共享光学层（位于 `StageSectionProvider` 上下文内可按段感知，非负责全局光学职责勿擅动） |

### 外部媒体资产（图像 / 透明层 / 视频 / 3D）与 2.5D 景深接入约定
- **目录约定（兼容扩展）**：标准资产归位至 `public/assets/{plates,cutouts,overlays,models}/`（不透明静图与不透明外部视频底板放 `plates/`；透明 RGBA 分层、透明通道表演视频与定制透明底艺术字标 PNG/SVG 放 `cutouts/`；光学/氛围叠层放 `overlays/`；GLB 放 `models/`）；亦可在 `public/assets/` 下按本曲需要自由自建子目录（如 `videos/`、`textures/` 或按段落建目录），渲染缓存引擎会自动追踪并按段精准隔离。
- **任意长度视频与 2.5D 深度穿插**：无论短片段还是整段/全曲级外部连续视频，统一经 `<MotionPlate>` 静音接入（带 Alpha 通道视频显式传 `transparent`）；多图层景深穿插时，将视觉主体对齐至 `Stage25D` 的 `z = 0`、远景映射至 `z > 0`（如 `+200` 至 `+900`）、前景遮挡映射至 `z < 0`（如 `-120` 至 `-400`），需要人物或透明视频遮挡歌词时直接将歌词置于对应 `<DepthPlane>` 之间即可。

## 二、四条普适视听物理直觉（不限画风，激发极致表达）

1. **段落内多微镜演进，绝不做静态 PPT 刷字**：`SECTIONS_MANIFEST` 只是渲染缓存分区；单个段落内部应随乐句情绪自然推进构图、景别与镜头运动，杜绝单一 `lines.map` 机械淡入循环或重复乐段原地复读（总纲刻意确立极简静态凝视美学除外）。
2. **单一视觉主焦点与动静层次**：同一瞬间让观众明确知道视线落在哪里——避免无主次的全屏同权乱跳；相机急甩与主体内部剧烈形变注意节奏错峰，连续运镜避免无意义原地往返拉抽屉致晕。
3. **声学物理重量与视觉动作匹配**：重锤低频（`kick`/`bass`）驱动宏观体量与空间泵感，中频（`snare`）驱动局部切分，细碎高频（`hihat`）留给边缘细节肌理（无鼓/抒情曲由 `vocal`/`vocalPitch`/`accompaniment` 主导，亦可按总纲做反拍留白与冷对位）；善用瞬态抢拍（如 `leadFrames: 2`）与有摩擦力的加速/落锁缓动，长音阅读期注入克制微动消除僵死感；遇奇数拍、数学摇滚或 `variable`/`low_confidence` 变拍段落，微镜切分与律动重音直接锚定 7 通道分轨物理包络（`pulse('kick'|'snare'|'bass')`、`vocal`）与真实人声气口，勿假设均等 4 拍小节取模或渲染未经核实的小节/拍号 HUD。
4. **干净的光学与 4K 刀锋清晰度**：跨明暗底色避免数十帧慢速线性灰泥过渡（用硬切、实体遮挡或短促光切）；过渡模糊/畸变滤镜在静态阅读帧务必归零卸载；高频高密度千级图元统一走单 `<canvas>` 或 WebGL Shader。

## 三、编码边界与交付规范

- **职责边界**：按委派的模块范围施工（跨段共用的 3D 场景、材质或图形系统下沉至 `src/core/`；并发施工时仅修改分配给自己的文件范围）。
- **默认导出约定**：每个段落入口 `src/scenes/<id>/index.tsx` 必须提供 `export default`（签名为 `React.FC<SceneProps>`）。
- **完工自检**：交稿前确认 `npm run typecheck` 通过，同步必要的跨模块接口或切点交接参数。
