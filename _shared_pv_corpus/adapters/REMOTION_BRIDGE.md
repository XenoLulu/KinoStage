# `lyric-pv-starter v3.2.1` 单向薄桥接速查 (`REMOTION_BRIDGE.md`)

> 本文件是整个 `_shared_pv_corpus` 中**唯一**感知 `lyric-pv-starter` 具体 API 的单向转译备忘；`atoms/`、`CATALOG.md`、`CROSS_MEDIA.md` 与 `ARCHETYPES.md` 均保持 100% 渲染引擎无关。

| 技法库通用物理概念 | `lyric-pv-starter v3.2.1` 零侵入原生实现方式 |
| :--- | :--- |
| **内外帧率解耦抽帧 (`ATOM-003`)** | 外层 `Stage25D` / `CameraRig2D` 喂入连续 `localFrame` 保持 60fps 丝滑运镜；内层局部主体喂入 `Math.floor(localFrame / 4) * 4`（15fps）或 `/ 5 * 5`（12fps）整数分频。 |
| **滑动变焦透视压扁 (`ATOM-006`)** | `Stage25D` 的投影距离为 `focalPx + z - camZ`。保持 `camZ={0}`，将 `focalPx` 从 900 推至 12,000，`z={0}` 的主体始终等大。远景 `<DepthPlane z={300} compensateScale={false}>` 内可用 `<AbsoluteFill>` 包住整张底板并按首帧预放大 `(900 + 300) / 900` 倍，可见远景随焦距变化拉近。 |
| **Z 轴前后夹层与焦点转移 (`ATOM-015/023`)** | 使用 `<Stage25D aperture={...} focusZ={...}>` 配合 `<DepthPlane z={300}>`（远景）、`z={0}`（主体）、`z={-220}`（近景掠镜遮挡），焦内 `< 0.35px` 自动零 `filter` 开销，且纯数学投影杜绝 CSS 3D 大字发糊。 |
| **跨独立缓存切片波峰速度交棒 (`ATOM-013`)** | 两段共用 `seamMath.ts` 的 `getCutWindow(globalFrame, cutFrame, pre, post)`。`relayContinuousOffset(dt, pre, post, travel)` 返回相对各段基点的偏移。两侧共用正整数帧长与曲线参数，后段基点取 `前段基点 + travel × (1 + post / pre)`，使位置与速度连续（C1）。例如前后各 10 帧、位移 100，基点为 0 与 200，切点两侧都接到 100。框体也可用 `lerpRect` 按共同进度插值。两段可独立缓存并用 `-c:v copy` 合流，用 `npm run inspect:seams` 核验切点。 |
| **震屏/微滚转防露黑边** | 居中旋转时，给 `computeSafeOverscan({maxPanX, maxPanY, maxRollDeg, minScale})` 传入投影后最大位移（像素）、最大滚转角绝对值和最小正缩放比例。按返回倍率预放大整层（包括其裁切容器），覆盖旋转途中的四角。 |
| **声学包络与确定性随机** | 统一无参调用 `useSceneTime()` 读取 `pulse(channel, releaseFrames)` 与 `wordTiming()`；随机种子统一调用 `remotion` 的 `random('seed-' + idx)`。 |
| **非线性源时重映射与瞬态锁相 (`ATOM-034`)** | 利用极简 `<MotionPlate playbackRate={...} videoStartFrom={...} videoEndAt={...} />` 配合 `<Sequence>` 按斜坡拐点切分速率微段锁相 `useSceneTime()` 脉冲峰帧（定速巡航段 24fps 素材优先取 `1.25x`→30fps 或 `0.8333x`→20fps 防 3:2 抖动）；需周期循环时外包原生 `<Loop layout="none" durationInFrames={...}>`；连续光滑变速可离线预烘后再经 `<MotionPlate>` 静音帧精确接入。 |
| **平面单应性共面钉固 (`ATOM-035`)** | 底层挂载 `<MotionPlate>`，上层程序化排版或几何容器将逐帧四点 DLT 解算的 4×4 齐次投影矩阵直接写入 `style={{ transform: 'matrix3d(...)', transformOrigin: '0 0' }}`，避免浏览器 `preserve-3d` 触发 1x 位图缓存发糊。 |
| **薄透镜弥散圆与等效焦段同步 (`ATOM-036`)** | 向 `<Stage25D focalPx={...} focusZ={...} aperture={...} maxBlurPx={...}>` 传入标定后的等效像素焦距（全画幅 50mm = `DEFAULT_FOCAL_PX_50MM` ≈ `2666.67`、85mm ≈ `4533`、28mm ≈ `1493`），以 `<DepthPlane z={...}>` 承载程序化层并随 `focusZ(t)` 同步移焦（焦内 `< 0.35px` 零滤镜开销）。 |
| **连续影像定格接管与透视续航 (`ATOM-037`)** | 用 `remotion` 原生 `<Freeze frame={cutLocalFrame} active={localFrame >= cutLocalFrame}>` 包裹 `<MotionPlate>`（严守 `MotionPlate` 极简静音原语不内包定格），同帧由外层 `<Stage25D>` 或 `<CameraRig2D>` 以与底板末端光流相等的一阶初速接棒，配合 `computeSafeOverscan(...)` 预留出血。 |
| **动态夹层遮挡与透明表演三明治 (`ATOM-039`)** | 在同一 `<Stage25D>` 内依次排布远景 `<DepthPlane z={+240}><MotionPlate assetDir="plates" plateFile="..." /></DepthPlane>`、中景 `<DepthPlane z={0}>`（排版/几何）与前景 `<DepthPlane z={-140}><MotionPlate assetDir="cutouts" plateFile="actor.webm" transparent /></DepthPlane>`（`assetDir` 支持 `public/assets/` 下任意子目录，`transparent` 显式透传 `<OffthreadVideo transparent />`）。 |
| **光学黑电平、颗粒、折射与接地 (`ATOM-038/041/042/043`)** | 黑电平底座色写入 `src/config/theme.tokens.ts`（弃用绝对死黑）；微颗粒在 `PostFXRack.tsx` 中用小尺寸预烘焙无缝纹理按 `random('grain-' + globalFrame)` 确定性切帧偏移叠加（禁用全屏 `<feTurbulence>`）；有机遮罩相变 (`ATOM-038`) 与平滑梯度折射 (`ATOM-041`) 优先走片元着色器（`<ThreeStage>` 平面或原生 Canvas/WebGL）；接地双瓣暗影 (`ATOM-043`) 严格限定在构件局部紧凑包围盒内做 `mixBlendMode: 'multiply'`，避免全屏混合拖垮 4K 渲染。 |
| **同框复时并置与回文因果对称 (`ATOM-046`)** | 多窗 `<Sequence>` 或独立局部时钟 `t_k`（例如 `useCurrentFrame()`）驱动纯代码复时分屏与视觉卡农；若涉及连续视频正倒放回文，由上游预烘倒放流经 `<MotionPlate>` 与正放流按中点帧对称对齐（严禁浏览器端尝试负 `playbackRate`）。 |
| **负性闪击帧与景深色版错位 (`ATOM-049/050`)** | 1–3F 二值反相闪击仅在 `frame ∈ [t_hit, t_hit + 1]` 瞬时挂局部高反差样式或着色器并在第 3 帧彻底卸载；景深色版错位依托 `<DepthPlane z={...}>` 与 `focusZ` 差值驱动互补通道离散 `translate3d`（焦内 `0.0px` 零开销），避免全屏实时模糊。 |
