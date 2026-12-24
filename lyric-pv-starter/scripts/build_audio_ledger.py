#!/usr/bin/env python3
"""
Step 1: 录音室单轨混音母带探针分轨与 3A + 7 通道 3B 音乐账本编译器 (v3.2.2)
输入:
  - public/audio/master.wav (成片唯一无损声源，兼容 16/24/32-bit float WAV)
  - _work/raw_lyrics.txt    (纯文本标准歌词，一行一句；为空时默认纯器乐模式清空占位句，或加 --transcribe-empty 听写回填)
输出:
  - _work/.ledger.lock                                              (运行期物理 PID 锁，防止与 Chromium 并发 OOM)
  - _work/stems/<demucs_model>/master/{vocals,drums,bass,other}.wav (附 .source_hash.json 防串轨缓存)
  - _work/stems/.envelopes_cache.json & .align_cache.json           (修轴/调拍号/局部改词毫秒级增量复用缓存)
  - _work/ledger_report.json                                        (实测脉络、拍号探针诊断、15 秒能量窗口摘要与对齐健康体检报告)
  - src/data/timeline.grid.json   (3A: 奇变拍细分拍点帧表 + 原词空白真值对齐逐字帧表)
  - src/data/audio.envelopes.json (3B: 60fps 7 通道精确时间戳对齐包络)
"""
import argparse
import ctypes
from datetime import datetime, timezone
import gc
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import time
from tempfile import TemporaryDirectory
from uuid import uuid4
import wave
from pathlib import Path

FPS = 60
DEFAULT_DEMUCS_MODEL = "htdemucs"
HQ_DEMUCS_MODEL = "htdemucs_ft"
LOW_MEM_WHISPER_THRESHOLD_GB = 12.0
ROOT = Path(__file__).resolve().parent.parent
MASTER_WAV = ROOT / "public" / "audio" / "master.wav"
LYRICS_TXT = ROOT / "_work" / "raw_lyrics.txt"
TRANSCRIPT_TXT = ROOT / "_work" / "whisper_transcript.txt"
LEDGER_LOCK = ROOT / "_work" / ".ledger.lock"
LEDGER_REPORT_OUT = ROOT / "_work" / "ledger_report.json"
STEMS_DIR = ROOT / "_work" / "stems"
GRID_OUT = ROOT / "src" / "data" / "timeline.grid.json"
ENV_OUT = ROOT / "src" / "data" / "audio.envelopes.json"
HASH_FILENAME = ".source_hash.json"
ENV_CACHE_FILENAME = ".envelopes_cache.json"
ALIGN_CACHE_FILENAME = ".align_cache.json"

_lock_contents = None


def _pid_alive(pid: int) -> bool:
    if os.name == "nt":
        # On Windows os.kill(pid, 0) can terminate a process. Query a wait handle instead.
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = ctypes.c_void_p
        proc = kernel.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not proc:
            return ctypes.get_last_error() != 87  # ERROR_INVALID_PARAMETER
        handle = ctypes.c_void_p(proc)
        try:
            return kernel.WaitForSingleObject(handle, 0) != 0
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _lock_blocks(path: Path) -> bool:
    try:
        raw = path.read_bytes()
        try:
            lock = json.loads(raw)
            pid = lock.get("pid") if isinstance(lock, dict) else lock
        except ValueError:
            pid = None
        if type(pid) is int and 0 < pid < 2**31:
            return _pid_alive(pid)
        # Another process may still be writing its descriptor.
        return time.time() - path.stat().st_mtime < 30
    except FileNotFoundError:
        return False


def _acquire_ledger_lock() -> None:
    global _lock_contents
    work = LEDGER_LOCK.parent
    work.mkdir(parents=True, exist_ok=True)
    owner = json.dumps({"pid": os.getpid(), "token": uuid4().hex,
                        "startedAt": datetime.now(timezone.utc).isoformat()}).encode()
    try:
        with LEDGER_LOCK.open("xb") as f:
            f.write(owner)
    except FileExistsError:
        if _lock_blocks(LEDGER_LOCK):
            raise SystemExit("[Blocked] 本曲已有建账任务，请等待完成。")
        # Serialize stale cleanup. A second contender cannot unlink the new owner.
        marker = work / ".ledger-reaping.lock"
        try:
            with marker.open("xb") as fd:
                fd.write(owner)
        except FileExistsError:
            if not _lock_blocks(marker):
                marker.unlink(missing_ok=True)
            raise SystemExit("[Blocked] 另一个任务正在清理过期锁，请稍后重试。")
        try:
            if _lock_blocks(LEDGER_LOCK):
                raise SystemExit("[Blocked] 本曲已有建账任务。")
            LEDGER_LOCK.unlink(missing_ok=True)
            with LEDGER_LOCK.open("xb") as f:
                f.write(owner)
        finally:
            marker.unlink(missing_ok=True)
    _lock_contents = owner
    try:
        for path in [work / ".maintenance.lock", *work.glob(".render-*.lock")]:
            if _lock_blocks(path):
                raise SystemExit(f"[Blocked] 请等同曲渲染或维护完成后再建账 ({path.name})。")
    except BaseException:
        _release_ledger_lock()
        raise


def _release_ledger_lock() -> None:
    global _lock_contents
    if _lock_contents is not None:
        try:
            if LEDGER_LOCK.read_bytes() == _lock_contents:
                LEDGER_LOCK.unlink(missing_ok=True)
        except FileNotFoundError:
            pass
        _lock_contents = None


def _write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        tmp.write_bytes(data)
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def _json_bytes(data, indent=None) -> bytes:
    return (json.dumps(data, ensure_ascii=False, indent=indent, allow_nan=False) + "\n").encode()


def _read_cache(path: Path) -> dict:
    try:
        data = json.loads(path.read_bytes())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


PLACEHOLDER_LYRIC_MARKERS = ("第一句示例歌词", "在此粘贴纯文本歌词")

ASCII_ALNUM_RE = re.compile(r"^[A-Za-z0-9]+$")
ASCII_WORD_RE = re.compile(r"^[A-Za-z0-9'\-]+$")
CJK_CLUSTER_RE = re.compile(
    r"^[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]+$"
)
LRC_PREFIX_RE = re.compile(r"^(?:\[\s*\d{1,2}:\d{2}(?:[.:]\d{1,3})?\s*\])+")
SECTION_TAG_LINE_RE = re.compile(
    r"^[\[\【\(（]\s*(?:intro|outro|verse|chorus|pre[\s\-]?chorus|bridge|hook|interlude|solo|drop|coda|"
    r"前奏|间奏|尾奏|主歌|导歌|预副歌|副歌|桥段|过渡)(?:\s*[\dA-Za-z一二三四五六]+)?\s*[\]\】\)）]$",
    re.IGNORECASE,
)


def compute_file_fingerprint(file_path: Path) -> dict:
    h = hashlib.sha256()
    size = 0
    with file_path.open("rb") as fp:
        while True:
            chunk = fp.read(1024 * 1024)
            if not chunk:
                break
            size += len(chunk)
            h.update(chunk)
    return {"size": size, "sha256": h.hexdigest()}


def compute_text_sha256(lines: list[str]) -> str:
    joined = "\n".join(lines)
    return hashlib.sha256(joined.encode("utf-8")).hexdigest()


def resolve_song_title(explicit_title: str | None) -> str:
    """优先使用显式传入的 --title，其次保留已有非占位曲名，否则回退至源音频名或默认名"""
    if explicit_title and explicit_title.strip():
        return explicit_title.strip()

    placeholders = {"", "Original Studio Track", "Original Music PV"}
    if GRID_OUT.exists():
        try:
            existing = json.loads(GRID_OUT.read_text(encoding="utf-8"))
            prev_title = str(existing.get("songTitle", "")).strip()
            if prev_title not in placeholders:
                return prev_title
        except Exception:
            pass

    audio_exts = {".wav", ".flac", ".mp3", ".m4a", ".ogg", ".aac"}
    ignored_stems = {"master", "audio_listen"}
    for search_dir in (ROOT, ROOT / "_work", ROOT / "public" / "audio"):
        if not search_dir.exists():
            continue
        for p in sorted(search_dir.iterdir()):
            if (
                p.is_file()
                and p.suffix.lower() in audio_exts
                and p.stem.lower() not in ignored_stems
            ):
                return p.stem.strip()

    return "Untitled Track"


def clean_lyrics_lines(raw_content: str) -> list[str]:
    """剥离注释行、LRC 时间戳前缀、初始模板占位行与纯段落标记行，严格保留行内断句空格"""
    cleaned: list[str] = []
    for raw_ln in raw_content.splitlines():
        ln = raw_ln.strip()
        if not ln or ln.startswith("#"):
            continue
        ln = LRC_PREFIX_RE.sub("", ln).strip()
        if not ln or SECTION_TAG_LINE_RE.match(ln) or any(m in ln for m in PLACEHOLDER_LYRIC_MARKERS):
            continue
        cleaned.append(ln)
    return cleaned


def probe_total_memory_gb() -> float | None:
    """跨平台零依赖探测系统总物理内存 (GB)，用于低内存无独显机器 Whisper 自动防 OOM 分级"""
    try:
        if sys.platform == "win32":
            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_uint32),
                    ("dwMemoryLoad", ctypes.c_uint32),
                    ("ullTotalPhys", ctypes.c_uint64),
                    ("ullAvailPhys", ctypes.c_uint64),
                    ("ullTotalPageFile", ctypes.c_uint64),
                    ("ullAvailPageFile", ctypes.c_uint64),
                    ("ullTotalVirtual", ctypes.c_uint64),
                    ("ullAvailVirtual", ctypes.c_uint64),
                    ("ullAvailExtendedVirtual", ctypes.c_uint64),
                ]

            stat = MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                if stat.ullTotalPhys > 0:
                    return round(stat.ullTotalPhys / float(1024 ** 3), 2)
        elif sys.platform == "darwin":
            res = subprocess.run(
                ["sysctl", "-n", "hw.memsize"],
                capture_output=True,
                text=True,
                timeout=2,
                check=False,
            )
            if res.returncode == 0 and res.stdout.strip():
                total_bytes = int(res.stdout.strip())
                if total_bytes > 0:
                    return round(total_bytes / float(1024 ** 3), 2)
        else:
            meminfo = Path("/proc/meminfo")
            if meminfo.exists():
                m = re.search(
                    r"^MemTotal:\s+(\d+)\s+kB",
                    meminfo.read_text(encoding="utf-8", errors="ignore"),
                    flags=re.MULTILINE,
                )
                if m:
                    kb = int(m.group(1))
                    if kb > 0:
                        return round(kb / float(1024 ** 2), 2)
    except Exception:
        pass

    try:
        if hasattr(os, "sysconf"):
            pages = os.sysconf("SC_PHYS_PAGES")
            page_size = os.sysconf("SC_PAGE_SIZE")
            if pages > 0 and page_size > 0:
                return round((pages * page_size) / float(1024 ** 3), 2)
    except Exception:
        pass

    return None


def resolve_default_whisper_model(
    explicit_model: str | None = None,
    has_cuda: bool | None = None,
    total_mem_gb: float | None = None,
) -> str:
    """
    硬件自适应 Whisper 模型分级：
    - 显式传 --model 时严格尊重用户指定；
    - 有 CUDA 独显或系统总内存 >= 12GB：默认 large-v3-turbo（4 层 decoder，精度与速度最佳）；
    - 无 CUDA 且总内存 < 12GB（如 8GB 轻薄本）：自动降级 small (~1GB RAM) 杜绝 3.2GB FP32 权重触发 swap/OOM。
    """
    if explicit_model and explicit_model.strip():
        return explicit_model.strip()

    if has_cuda is None:
        try:
            import torch  # type: ignore

            has_cuda = bool(torch.cuda.is_available())
        except Exception:
            has_cuda = False

    if has_cuda:
        return "large-v3-turbo"

    resolved_mem = probe_total_memory_gb() if total_mem_gb is None else total_mem_gb
    if resolved_mem is not None and resolved_mem < LOW_MEM_WHISPER_THRESHOLD_GB:
        return "small"
    return "large-v3-turbo"


def _separate_stems_inprocess(
    master_path: Path,
    target_stem_folder: Path,
    demucs_model: str = DEFAULT_DEMUCS_MODEL,
) -> None:
    """
    纯 libsndfile (soundfile) + Demucs Python API 内存直推分轨：
    - 默认单模型 htdemucs + shifts=0（100% 确定性且快 4 倍，SDR 9.00 vs 9.20 dB，探针零感知差）；
    - 绕开 demucs CLI 输入端对系统全局 ffmpeg 的硬编码子进程调用；
    - 绕开 torchaudio 2.9+ 废弃 TORCHAUDIO_BACKEND 强走 torchcodec 导致的保存崩溃；
    - 内置 GPU 显存不足 (CUDA OOM) 自动无缝回退 CPU 保护。
    """
    import numpy as np
    import soundfile as sf  # type: ignore
    import torch  # type: ignore
    from demucs.apply import apply_model  # type: ignore
    from demucs.pretrained import get_model  # type: ignore

    model = get_model(demucs_model)
    model.eval()

    target_sr = int(getattr(model, "samplerate", 44100))
    target_channels = int(getattr(model, "audio_channels", 2))

    wav_np, sr = sf.read(str(master_path), dtype="float32", always_2d=True)
    if wav_np.size == 0:
        raise ValueError(f"母带音频文件为空: {master_path}")

    cur_channels = wav_np.shape[1]
    if cur_channels != target_channels:
        if target_channels == 1:
            wav_np = np.mean(wav_np, axis=1, keepdims=True)
        elif cur_channels == 1 and target_channels == 2:
            wav_np = np.repeat(wav_np, 2, axis=1)
        elif cur_channels > target_channels:
            wav_np = wav_np[:, :target_channels]
        else:
            repeats = int(math.ceil(target_channels / float(cur_channels)))
            wav_np = np.tile(wav_np, (1, repeats))[:, :target_channels]

    if sr != target_sr:
        try:
            from demucs.audio import convert_audio  # type: ignore

            wav_t = torch.from_numpy(np.ascontiguousarray(wav_np.T, dtype=np.float32))
            wav = convert_audio(wav_t, sr, target_sr, target_channels)
        except Exception:
            import librosa  # type: ignore

            resampled = librosa.resample(
                np.ascontiguousarray(wav_np.T, dtype=np.float32),
                orig_sr=sr,
                target_sr=target_sr,
            )
            wav = torch.from_numpy(np.ascontiguousarray(resampled, dtype=np.float32))
    else:
        wav = torch.from_numpy(np.ascontiguousarray(wav_np.T, dtype=np.float32))

    ref = wav.mean(0)
    ref_mean = ref.mean()
    ref_std = ref.std()
    safe_std = ref_std if float(ref_std) > 1e-8 else torch.tensor(1.0, dtype=wav.dtype)
    wav_norm = (wav - ref_mean) / safe_std

    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(
        f"[Demucs] 正在通过内存直推提取四分轨探针 (model={demucs_model}, device={device}, shifts=0, io=soundfile)..."
    )
    sources = None
    try:
        try:
            with torch.no_grad():
                sources = apply_model(
                    model,
                    wav_norm[None],
                    device=device,
                    shifts=0,
                    split=True,
                    overlap=0.25,
                    progress=True,
                )[0]
        except RuntimeError as exc:
            if device == "cuda" and "out of memory" in str(exc).lower():
                print("[Demucs Fallback] GPU 显存不足，自动切换至 CPU 完成分轨提取...")
                torch.cuda.empty_cache()
                model.cpu()
                with torch.no_grad():
                    sources = apply_model(
                        model,
                        wav_norm[None],
                        device="cpu",
                        shifts=0,
                        split=True,
                        overlap=0.25,
                        progress=True,
                    )[0]
            else:
                raise

        sources = sources * safe_std.to(sources.device) + ref_mean.to(sources.device)
        target_stem_folder.mkdir(parents=True, exist_ok=True)
        source_names = list(getattr(model, "sources", ["drums", "bass", "other", "vocals"]))

        for src_tensor, stem_name in zip(sources, source_names):
            stem_np = src_tensor.detach().cpu().numpy()
            peak = float(np.max(np.abs(stem_np))) if stem_np.size else 0.0
            if peak > 0.99:
                stem_np = stem_np / (1.01 * peak)
            out_wav = target_stem_folder / f"{stem_name}.wav"
            sf.write(str(out_wav), stem_np.T, target_sr, subtype="PCM_16")
    finally:
        # 显式释放 Demucs 模型与张量显存，避免 6–8GB 独显紧接加载 Whisper 触发 CUDA OOM
        del sources
        del model
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()


STEM_PARTS = ("vocals", "drums", "bass", "other")


def _stem_file(folder: Path | None, part: str, master: Path) -> Path:
    if folder is not None:
        track = folder / f"{part}.wav"
        if track.is_file():
            return track
    return master


def _stem_digest(folder: Path) -> tuple[list[str], str]:
    # Keep the v3.2.1 ordering for complete sets. Missing tracks each have their own slot.
    parts = [name for name in STEM_PARTS if (folder / f"{name}.wav").is_file()]
    digest = compute_text_sha256([
        compute_file_fingerprint(folder / f"{name}.wav")["sha256"] if name in parts else "-"
        for name in STEM_PARTS
    ])
    return parts, digest


def _validate_tracks(folder: Path, parts: list[str]):
    for part in parts:
        path = folder / f"{part}.wav"
        try:
            audio_timing(path)
        except (Exception, SystemExit) as exc:
            raise SystemExit(f"[Blocked] 无法读取分轨 {path} ({exc})。") from exc


def _replaceable(folder: Path, verified: bool) -> bool:
    if folder.is_symlink() or getattr(folder, "is_junction", lambda: False)():
        return False
    entries = list(folder.iterdir())
    expected = {HASH_FILENAME, *(f"{name}.wav" for name in STEM_PARTS)}
    return not entries or (verified and all(
        p.name in expected and p.is_file() and not p.is_symlink() for p in entries
    ))


def run_demucs_probe(
    master_path: Path,
    out_dir: Path,
    current_fp: dict,
    demucs_model: str = DEFAULT_DEMUCS_MODEL,
    skip_demucs: bool = False,
    force_demucs: bool = False,
    info: dict | None = None,
) -> Path | None:
    base = out_dir / demucs_model
    identity = {**current_fp, "demucsModel": demucs_model}
    native = base / master_path.stem

    def use(folder, parts, digest, source):
        if info is not None:
            info.update(stemsSha256=digest, stemSource=source, stemTracks=parts)
        missing = [name for name in STEM_PARTS if name not in parts]
        print(f"[Stems] {source} {folder} | 分轨 {', '.join(parts)}"
              + (f" | 以下轨道使用母带 {', '.join(missing)}" if missing else ""))
        return folder

    alternate = base / f"{master_path.stem}.generated"
    # After a forced separation with extra user files in the native directory,
    # ordinary runs must keep using the newly generated set. Explicit reuse stays native.
    folders = [native, alternate]
    if not skip_demucs and native.is_dir() and (alternate / HASH_FILENAME).is_file():
        native_marker = native / HASH_FILENAME
        if not native_marker.is_file() or (alternate / HASH_FILENAME).stat().st_mtime_ns > native_marker.stat().st_mtime_ns:
            folders.reverse()
    for folder in folders:
        parts, digest = _stem_digest(folder)
        marker_path = folder / HASH_FILENAME
        marker = _read_cache(marker_path)
        same = (marker.get("sha256") == current_fp["sha256"]
                and marker.get("size") == current_fp["size"]
                and marker.get("demucsModel", demucs_model) == demucs_model)
        complete = len(parts) == len(STEM_PARTS)
        verified = complete and marker.get("stemsSha256") == digest
        if skip_demucs:
            if not parts:
                print("[Mix] 未放入分轨，所有通道使用母带。")
                return None
            if marker_path.exists() and (not same or ("stemsSha256" in marker and not verified)):
                print("[Mix] 分轨来源或内容校验不符，忽略旧组并使用母带。")
                return None
            # Opt-in legacy/external tracks are read-only. Never stamp them as model output.
            _validate_tracks(folder, parts)
            return use(folder, parts, digest, "demucs" if verified else "legacy" if same else "external")
        if same and verified and not force_demucs:
            return use(folder, parts, digest, "demucs")
        if not folder.exists():
            break
        # Only replace our own complete, unchanged cache. Keep external files in place.
        if _replaceable(folder, verified):
            break
        print(f"[Preserve] 已保留原目录 {folder}，不会改写外部分轨。")
    else:
        raise SystemExit("[Blocked] 两处分轨目录都有未验证的文件，请先整理目录或使用 --skip-demucs。")

    base.mkdir(parents=True, exist_ok=True)
    old_digest = digest
    with TemporaryDirectory(prefix=".separate-", dir=base) as scratch:
        new = Path(scratch) / "new"
        previous = Path(scratch) / "previous"
        try:
            _separate_stems_inprocess(master_path, new, demucs_model=demucs_model)
        except ImportError as exc:
            raise SystemExit(f"[Blocked] 缺少分轨依赖 ({exc})，请执行 pip install -r requirements.txt。")
        except Exception as exc:
            raise SystemExit(f"[Blocked] Demucs 分轨失败，已保留上次结果 ({exc})。")
        parts, digest = _stem_digest(new)
        if len(parts) != len(STEM_PARTS):
            raise SystemExit("[Blocked] 新分轨不完整，已保留上次结果。")
        _validate_tracks(new, parts)
        _write(new / HASH_FILENAME, _json_bytes({**identity, "stemsSha256": digest}))
        if folder.exists():
            if (not _replaceable(folder, verified) or _stem_digest(folder)[1] != old_digest
                    or _read_cache(marker_path) != marker):
                raise SystemExit("[Blocked] 分轨目录在建账期间发生变化，已保留原文件。")
            folder.rename(previous)
        try:
            new.rename(folder)
        except BaseException:
            if previous.exists():
                previous.rename(folder)
            raise
    return use(folder, parts, digest, "demucs")


def audio_timing(audio_path: Path) -> tuple[float, int]:
    """用源采样帧数计算总帧，整帧边界不经过浮点上取整。"""
    try:
        import soundfile as sf
        info = sf.info(str(audio_path))
        samples, rate = info.frames, info.samplerate
    except (ImportError, OSError, RuntimeError):
        try:
            with wave.open(str(audio_path), "rb") as wf:
                samples, rate = wf.getnframes(), wf.getframerate()
        except wave.Error:
            import librosa
            data, rate = librosa.load(str(audio_path), sr=None, mono=True)
            samples = len(data)
    if samples <= 0 or rate <= 0:
        raise SystemExit("[Blocked] 母带无有效采样。")
    return samples / rate, (samples * FPS + rate - 1) // rate


def get_audio_duration(audio_path: Path) -> float:
    return audio_timing(audio_path)[0]


def resample_and_normalize_timed(
    arr,
    sr: int,
    hop_length: int,
    total_frames: int,
    percentile: float = 99.2,
) -> list[float]:
    """按 STFT 精确物理时间戳插值对齐至 60fps 帧网格，消除长曲目首尾线性拉伸偏移"""
    import librosa  # type: ignore
    import numpy as np

    arr = np.asarray(arr, dtype=np.float64)
    arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
    if arr.size == 0 or total_frames <= 0:
        return [0.0] * max(0, total_frames)

    peak = float(np.percentile(arr, percentile))
    if peak <= 1e-9:
        return [0.0] * total_frames

    scaled = np.clip(arr / peak, 0.0, 1.0)
    if scaled.size == 1:
        return [round(float(scaled[0]), 4)] * total_frames

    t_old = librosa.frames_to_time(np.arange(scaled.size), sr=sr, hop_length=hop_length)
    t_new = np.arange(total_frames, dtype=np.float64) / float(FPS)
    resampled = np.interp(t_new, t_old, scaled, left=float(scaled[0]), right=float(scaled[-1]))
    return [round(float(v), 4) for v in resampled]


def band_transient_flux(S_mag, freqs, low_hz: float, high_hz: float):
    """从 STFT 幅度谱指定频段提取半波整流瞬态冲击包络"""
    import numpy as np

    mask = (freqs >= low_hz) & (freqs <= high_hz)
    if not np.any(mask):
        return np.zeros(S_mag.shape[1], dtype=np.float64)
    band_energy = np.mean(S_mag[mask, :], axis=0)
    diff = np.diff(band_energy, prepend=band_energy[:1])
    flux = np.maximum(0.0, diff)
    p_flux = float(np.percentile(flux, 99.2)) or 1.0
    p_eng = float(np.percentile(band_energy, 99.2)) or 1.0
    return 0.7 * (flux / p_flux) + 0.3 * (band_energy / p_eng)


def extract_vocal_pitch_curve(
    y_vocals,
    sr: int,
    hop_length: int,
    vocal_norm: list[float],
    total_frames: int,
) -> list[float]:
    """提取人声音高起伏曲线（降采样至 16kHz 算 yin 提速约 3 倍并平滑低频基频，休止期门控归零防乱跳）"""
    import librosa  # type: ignore
    import numpy as np

    y_arr = np.asarray(y_vocals, dtype=np.float32)
    if y_arr.size == 0 or total_frames <= 0:
        return [0.0] * max(0, total_frames)

    yin_sr = 16000
    if sr != yin_sr:
        y_16k = librosa.resample(y_arr, orig_sr=sr, target_sr=yin_sr)
        yin_hop = max(1, int(round(hop_length * (yin_sr / float(max(1, sr))))))
    else:
        y_16k = y_arr
        yin_hop = max(1, int(hop_length))

    f0 = librosa.yin(y_16k, fmin=65.0, fmax=1046.5, sr=yin_sr, hop_length=yin_hop)
    f0 = np.nan_to_num(f0, nan=65.0, posinf=65.0, neginf=65.0)
    t_old = librosa.frames_to_time(np.arange(f0.size), sr=yin_sr, hop_length=yin_hop)
    t_new = np.arange(total_frames, dtype=np.float64) / float(FPS)
    f0_resampled = np.interp(t_new, t_old, f0)

    v_raw = np.asarray(vocal_norm, dtype=np.float64)
    if v_raw.size < total_frames:
        v_arr = np.pad(v_raw, (0, total_frames - v_raw.size), mode="constant")
    else:
        v_arr = v_raw[:total_frames]

    voiced_mask = (v_arr > 0.06) & (f0_resampled > 68.0) & (f0_resampled < 1020.0)
    if np.sum(voiced_mask) < 5:
        return [0.0] * total_frames

    midi_all = 12.0 * np.log2(np.maximum(f0_resampled, 1e-3) / 440.0) + 69.0
    voiced_midi = midi_all[voiced_mask]
    low_m = float(np.percentile(voiced_midi, 5.0))
    high_m = float(np.percentile(voiced_midi, 95.0))
    span_m = max(3.0, high_m - low_m)

    norm_pitch = np.clip((midi_all - low_m) / span_m, 0.0, 1.0)
    noise_floor = 0.035
    gate = np.clip((v_arr - noise_floor) / 0.08, 0.0, 1.0)
    gated = norm_pitch * gate
    return [round(float(v), 4) for v in gated]


def _detect_sustained_music_onset_sec(
    kick_env: list[float],
    bass_env: list[float],
    accomp_env: list[float],
    vocal_env: list[float],
    threshold: float = 0.08,
    hold_frames: int = 6,
) -> float | None:
    """检测全曲首个持续发声（含无鼓钢琴/弦乐/清唱前奏）的物理起音秒数，忽略纯静音空白导音"""
    n = min(
        len(kick_env),
        len(bass_env) if bass_env else len(kick_env),
        len(accomp_env) if accomp_env else len(kick_env),
        len(vocal_env) if vocal_env else len(kick_env),
    )
    run = 0
    for f in range(n):
        lvl = max(
            kick_env[f],
            bass_env[f] if bass_env else 0.0,
            accomp_env[f] if accomp_env else 0.0,
            vocal_env[f] if vocal_env else 0.0,
        )
        if lvl >= threshold:
            run += 1
            if run >= hold_frames:
                onset_frame = f - run + 1
                return onset_frame / float(FPS)
        else:
            run = 0
    return None


VALID_BEAT_UNITS = (2, 4, 8, 16)
METER_PROBE_WARNING_PREFIX = "[拍号探针]"
ODD_EIGHTH_GROUPINGS: dict[int, list[tuple[int, ...]]] = {
    5: [(0, 2), (0, 3)],
    7: [(0, 2, 4), (0, 3, 5), (0, 2, 5)],
    9: [(0, 3, 6), (0, 2, 4, 6)],
    11: [(0, 3, 6, 9), (0, 3, 6, 8), (0, 3, 5, 8), (0, 2, 5, 8), (0, 2, 4, 6, 8)],
}


def parse_time_signature_token(token: str, fallback_den: int | None = None) -> tuple[int, int]:
    """解析拍号字符串：支持 '11/8'、'7/8'、'3/4'、'21/16' 或纯整数分子 '11'（配合 fallback_den）。"""
    s = str(token).strip()
    if "/" in s:
        parts = s.split("/")
        if len(parts) != 2:
            raise SystemExit(f"[Blocked] 非法拍号格式 '{token}'，请使用如 4/4、7/8、11/8。")
        try:
            num = int(parts[0].strip())
            den = int(parts[1].strip())
        except ValueError as exc:
            raise SystemExit(f"[Blocked] 非法拍号数值 '{token}'，分子分母须为正整数。") from exc
    else:
        try:
            num = int(s)
        except ValueError as exc:
            raise SystemExit(f"[Blocked] 非法拍号参数 '{token}'，请传 auto、正整数或 N/D（如 11/8）。") from exc
        den = int(fallback_den) if fallback_den is not None else 4

    if num < 1:
        raise SystemExit(f"[Blocked] 拍号分子须 >= 1（当前 '{token}'）。")
    if den not in VALID_BEAT_UNITS:
        raise SystemExit(f"[Blocked] 拍号分母仅支持 2、4、8、16（当前 '{token}' -> {den}）。")
    return num, den


def resolve_cli_meter_spec(
    meter_arg: str | int | None,
    beat_unit_arg: int | None,
) -> tuple[bool, int | None, int | None]:
    """
    解析 CLI --meter 与 --beat-unit：
    返回 (is_auto, explicit_num, explicit_den)。
    """
    if beat_unit_arg is not None and int(beat_unit_arg) not in VALID_BEAT_UNITS:
        raise SystemExit(f"[Blocked] --beat-unit 仅支持 2、4、8、16（当前 {beat_unit_arg}）。")

    raw = "auto" if meter_arg is None else str(meter_arg).strip()
    if not raw or raw.lower() == "auto":
        return True, None, (int(beat_unit_arg) if beat_unit_arg is not None else None)

    if "/" in raw:
        num, den = parse_time_signature_token(raw)
        if beat_unit_arg is not None and int(beat_unit_arg) != den:
            raise SystemExit(
                f"[Blocked] --meter {raw} 的分母 ({den}) 与 --beat-unit {beat_unit_arg} 冲突。"
            )
        return False, num, den

    num, den = parse_time_signature_token(raw, fallback_den=beat_unit_arg if beat_unit_arg is not None else 4)
    return False, num, den


def parse_meter_map_spec(
    meter_map_str: str,
    default_first_sig: tuple[int, int] = (4, 4),
) -> tuple[str, list[tuple[float | int, int, int]]]:
    """
    解析分段变拍映射 --meter-map：
    1. 小节锚定模式 ('bar'): '1:4/4,5:7/8,9:11/8,13:4/4' -> [('bar'), [(1, 4, 4), (5, 7, 8), ...]]
    2. 帧/秒锚定模式 ('time'): '0f:4/4,3388f:7/8' 或 '0s:4/4,56.47s:7/8' -> [('time'), [(0.0, 4, 4), ...]]
    """
    raw_items = [seg.strip() for seg in str(meter_map_str).split(",") if seg.strip()]
    if not raw_items:
        raise SystemExit("[Blocked] --meter-map 不能为空，示例: '1:4/4,9:7/8,17:11/8' 或 '0f:4/4,3388f:7/8'。")

    mode: str | None = None
    bar_entries: dict[int, tuple[int, int]] = {}
    time_entries: list[tuple[float, int, int]] = []

    for item in raw_items:
        if ":" not in item:
            raise SystemExit(
                f"[Blocked] --meter-map 片段 '{item}' 缺少 ':'，请使用如 '1:4/4,9:7/8' 或 '0f:4/4,3388f:7/8'。"
            )
        anchor_raw, sig_raw = item.split(":", 1)
        anchor = anchor_raw.strip().lower()
        if not anchor:
            raise SystemExit(f"[Blocked] --meter-map 片段 '{item}' 锚点为空。")
        num, den = parse_time_signature_token(sig_raw.strip())

        if anchor.endswith("f") or anchor.endswith("s"):
            cur_mode = "time"
            if mode is not None and mode != cur_mode:
                raise SystemExit(
                    "[Blocked] --meter-map 请统一使用小节锚点（如 1:4/4,9:7/8）或帧/秒锚点（如 0f:4/4,3388f:7/8），勿混用。"
                )
            mode = cur_mode
            val_str = anchor[:-1].strip()
            try:
                if anchor.endswith("f"):
                    frame_val = int(val_str)
                    if frame_val < 0:
                        raise ValueError("negative frame")
                    sec_val = frame_val / float(FPS)
                else:
                    sec_val = float(val_str)
                    if not math.isfinite(sec_val) or sec_val < 0.0:
                        raise ValueError("negative sec")
            except ValueError as exc:
                raise SystemExit(f"[Blocked] --meter-map 时间/帧锚点 '{anchor_raw}' 非法，须为非负帧(如 0f)或秒(如 12.5s)。") from exc
            time_entries.append((sec_val, num, den))
        else:
            cur_mode = "bar"
            if mode is not None and mode != cur_mode:
                raise SystemExit(
                    "[Blocked] --meter-map 请统一使用小节锚点（如 1:4/4,9:7/8）或帧/秒锚点（如 0f:4/4,3388f:7/8），勿混用。"
                )
            mode = cur_mode
            try:
                bar_no = int(anchor)
            except ValueError as exc:
                raise SystemExit(
                    f"[Blocked] --meter-map 小节锚点 '{anchor_raw}' 非法，须为 >= 1 的整数小节号，或加 f/s 后缀。"
                ) from exc
            if bar_no < 1:
                raise SystemExit(f"[Blocked] --meter-map 小节锚点须从 >= 1 开始（当前 {bar_no}）。")
            bar_entries[bar_no] = (num, den)

    if mode == "bar":
        if 1 not in bar_entries:
            bar_entries[1] = default_first_sig
        ordered_bars = [(b, bar_entries[b][0], bar_entries[b][1]) for b in sorted(bar_entries)]
        return "bar", ordered_bars

    # Sort stably by target_sec so duplicate timestamps let the later segment win
    dedup_time: dict[int, tuple[float, int, int]] = {}
    for sec_val, num, den in sorted(time_entries, key=lambda x: x[0]):
        key_us = int(round(sec_val * 1_000_000))
        dedup_time[key_us] = (sec_val, num, den)
    ordered_times = [dedup_time[k] for k in sorted(dedup_time)]
    return "time", ordered_times


def _build_combined_transient_curve(
    total_frames: int,
    kick_env: list[float],
    snare_env: list[float] | None,
    hihat_env: list[float] | None,
    bass_env: list[float] | None,
):
    """构建 60fps 复合瞬态冲击曲线: 0.45*kick + 0.45*snare + 0.25*hihat + 0.20*max(0, diff(bass))"""
    import numpy as np

    if total_frames <= 0:
        return np.zeros(0, dtype=np.float64)

    def _arr(seq):
        if not seq:
            return np.zeros(total_frames, dtype=np.float64)
        a = np.asarray(seq, dtype=np.float64)
        if a.size < total_frames:
            return np.pad(a, (0, total_frames - a.size), mode="constant")
        return a[:total_frames]

    kick = _arr(kick_env)
    snare = _arr(snare_env)
    hihat = _arr(hihat_env)
    bass = _arr(bass_env)
    bass_diff = np.maximum(0.0, np.diff(bass, prepend=bass[:1]))
    return 0.45 * kick + 0.45 * snare + 0.25 * hihat + 0.20 * bass_diff


def _extrapolate_quarter_pulses(
    beat_times,
    duration_sec: float,
    bpm: float,
    first_downbeat_sec: float | None = None,
) -> tuple[list[float], float, float]:
    """将 librosa 1/4 拍脉冲序列平滑双向补齐至 [0, duration_sec]，返回 (quarter_times, lead_period, tail_period)。"""
    import numpy as np

    default_period = 60.0 / max(20.0, float(bpm))
    times = sorted(float(t) for t in beat_times if 0.0 <= float(t) <= duration_sec)

    if len(times) < 2:
        origin = (
            first_downbeat_sec
            if (first_downbeat_sec is not None and first_downbeat_sec >= 0.0)
            else 0.0
        )
        while origin - default_period >= -1e-3:
            origin = max(0.0, origin - default_period)
            if origin == 0.0:
                break
        times = []
        cur = origin
        while cur <= duration_sec + 1e-6:
            times.append(cur)
            cur += default_period
        return times or [0.0], default_period, default_period

    head_diffs = [
        times[i + 1] - times[i]
        for i in range(min(8, len(times) - 1))
        if 0.15 <= (times[i + 1] - times[i]) <= 2.5
    ]
    lead_period = float(np.median(head_diffs)) if head_diffs else default_period

    tail_diffs = [
        times[i + 1] - times[i]
        for i in range(max(0, len(times) - 9), len(times) - 1)
        if 0.15 <= (times[i + 1] - times[i]) <= 2.5
    ]
    tail_period = float(np.median(tail_diffs)) if tail_diffs else lead_period

    lead_tol = min(1.5 / float(FPS), 0.20 * lead_period)
    prepend: list[float] = []
    cur = times[0] - lead_period
    while cur >= -lead_tol:
        prepend.append(max(0.0, cur))
        if cur <= 1e-3:
            break
        cur -= lead_period
    if prepend:
        prepend.reverse()
        times = prepend + times

    cur_tail = times[-1] + tail_period
    while cur_tail <= duration_sec - 1e-3:
        times.append(cur_tail)
        cur_tail += tail_period

    return times or [0.0], lead_period, tail_period


def derive_subdivided_pulses(
    quarter_times: list[float],
    subdiv: int,
    lead_period: float,
    tail_period: float,
    duration_sec: float,
    total_frames: int,
    transient_curve=None,
) -> list[float]:
    """
    从 1/4 拍脉冲派生 1/4 (1x)、1/8 (2x) 或 1/16 (4x) 细分脉冲网格：
    - 在相邻四分拍 [t_i, t_{i+1}] 间均匀插值 subdiv 子步，并补齐首尾细分脉冲（防止奇偶半拍起音漏掉首拍 0s）；
    - 对内部细分点在 +-2 帧（且 <30% 子步跨度）窗口内向 60fps 复合瞬态局部峰值吸附；
    - 严格保证输出帧号 int(round(t * FPS)) 单调递增且不超过 total_frames - 1。
    """
    subdiv = max(1, int(subdiv))
    safe_total = max(1, int(total_frames))
    if not quarter_times:
        return [0.0]

    def snap_sub_pulse(t_nom: float, sub_span: float, is_internal: bool) -> float:
        if transient_curve is None or len(transient_curve) == 0:
            return t_nom
        if not is_internal:
            max_sec = min(1.5 / float(FPS), 0.25 * sub_span)
        else:
            max_sec = min(2.0 / float(FPS), 0.295 * sub_span)
        center_f = int(round(t_nom * FPS))
        if center_f < 0 or center_f >= len(transient_curve):
            return t_nom
        lo = max(0, center_f - 2)
        hi = min(len(transient_curve) - 1, center_f + 2)
        best_f = center_f
        base_v = float(transient_curve[center_f])
        best_v = base_v
        for f in range(lo, hi + 1):
            dt_sec = abs((f / float(FPS)) - t_nom)
            if dt_sec >= 0.30 * sub_span or dt_sec > max_sec + 1e-6:
                continue
            v = float(transient_curve[f])
            if v > best_v:
                best_v = v
                best_f = f
        if best_f != center_f and best_v >= 0.08 and best_v > base_v * 1.12 + 0.015:
            return best_f / float(FPS)
        return t_nom

    raw_pulses: list[float] = []
    sub_lead = max(1e-3, lead_period / float(subdiv))
    sub_tail = max(1e-3, tail_period / float(subdiv))

    if subdiv > 1:
        lead_tol = min(1.5 / float(FPS), 0.20 * sub_lead)
        pre: list[float] = []
        cur = quarter_times[0] - sub_lead
        while cur >= -lead_tol:
            pre.append(snap_sub_pulse(max(0.0, cur), sub_lead, True))
            if cur <= 1e-3:
                break
            cur -= sub_lead
        if pre:
            pre.reverse()
            raw_pulses.extend(pre)

    for i in range(len(quarter_times) - 1):
        t0 = quarter_times[i]
        t1 = quarter_times[i + 1]
        span = max(1e-4, (t1 - t0) / float(subdiv))
        raw_pulses.append(snap_sub_pulse(t0, span, False) if subdiv > 1 else t0)
        for k in range(1, subdiv):
            t_nom = t0 + (t1 - t0) * (k / float(subdiv))
            raw_pulses.append(snap_sub_pulse(t_nom, span, True))

    raw_pulses.append(
        snap_sub_pulse(quarter_times[-1], sub_tail, False) if subdiv > 1 else quarter_times[-1]
    )

    if subdiv > 1:
        cur_t = quarter_times[-1] + sub_tail
        while cur_t <= duration_sec - 1e-3:
            raw_pulses.append(snap_sub_pulse(cur_t, sub_tail, True))
            cur_t += sub_tail

    clean_times: list[float] = []
    clean_frames: list[int] = []
    for t in raw_pulses:
        tc = max(0.0, float(t))
        f = int(round(tc * FPS))
        if clean_frames and f <= clean_frames[-1]:
            f = clean_frames[-1] + 1
            tc = max(tc, clean_times[-1] + 1e-4, f / float(FPS))
        if f >= safe_total:
            break
        clean_frames.append(f)
        clean_times.append(tc)

    return clean_times or [0.0]


def _count_local_halfbeat_ibi_slips(quarter_times: list[float]) -> int:
    """
    检测稳速曲目内部因插入奇数八分过渡小节（如 4/4 中插入 1 小节 7/8 或 5/8）
    导致 librosa 动态规划局部压缩/拉伸半拍（~0.5 四分拍）的独立相位滑移事件数。
    对渐快/渐慢的真人演奏速度漂移完全免疫（仅比对前后各 4 拍稳定局部速度相等的跳变窗口）。
    """
    import numpy as np

    if len(quarter_times) < 12:
        return 0
    q = np.asarray(quarter_times, dtype=np.float64)
    diffs = np.diff(q)
    n = diffs.size
    slips = 0
    i = 4
    while i <= n - 6:
        prev_win = diffs[i - 4 : i]
        prev_med = float(np.median(prev_win))
        if prev_med <= 0.12 or float(np.max(np.abs(prev_win - prev_med))) > 0.065 * prev_med:
            i += 1
            continue
        matched_slip = False
        for k in (1, 2, 3, 4):
            if i + k + 4 > n:
                break
            local_slice = diffs[i : i + k]
            if float(np.max(np.abs(local_slice - prev_med))) < 0.11 * prev_med:
                continue
            next_win = diffs[i + k : i + k + 4]
            next_med = float(np.median(next_win))
            if (
                float(np.max(np.abs(next_win - next_med))) <= 0.065 * next_med
                and abs(next_med - prev_med) <= 0.065 * prev_med
            ):
                ref_dt = 0.5 * (prev_med + next_med)
                elapsed_beats = (q[i + k] - q[i]) / ref_dt
                frac_err = abs(elapsed_beats - round(elapsed_beats))
                if frac_err >= 0.32:
                    slips += 1
                    i += k + 3
                    matched_slip = True
                    break
        if not matched_slip:
            i += 1
    return slips


def detect_auto_meter_and_stability(
    quarter_times: list[float],
    eighth_times: list[float],
    envelopes: dict,
    total_frames: int,
    restrict_beat_unit: int | None = None,
) -> tuple[tuple[int, int], str, float, int]:
    """
    零依赖自动拍号与分段相位稳定性探针：
    - 评估候选稳拍：(4,4), (3,4), (5,4), (7,4) 与 (6,8), (5,8), (7,8), (9,8), (11,8), (12,8)；
    - 结合强拍重音对比度 (0.75*kick + 0.25*bass_flux)、反拍/复合拍分组结构与简约先验打分；
    - 对活跃音乐区间做滚动窗口强拍相位审计：
      * >= 2 次窗口相位跳变（含奇拍过渡小节半拍滑移）且瞬态清晰 -> meterMode='variable', meterConfidence < 0.5
      * 整体打击/低频瞬态极弱（散板/无鼓氛围） -> meterMode='low_confidence', meterConfidence < 0.45
      * 否则 -> meterMode='constant'
    """
    import numpy as np

    safe_total = max(0, int(total_frames))
    if safe_total < FPS or len(eighth_times) < 12:
        fallback_den = restrict_beat_unit if restrict_beat_unit in VALID_BEAT_UNITS else 4
        fallback_num = 6 if fallback_den == 8 else 4
        return (fallback_num, fallback_den), "low_confidence", 0.2, 0

    def _env_arr(key: str):
        seq = envelopes.get(key) or []
        a = np.asarray(seq, dtype=np.float64)
        if a.size < safe_total:
            return np.pad(a, (0, safe_total - a.size), mode="constant")
        return a[:safe_total]

    kick = _env_arr("kick")
    snare = _env_arr("snare")
    hihat = _env_arr("hihat")
    bass = _env_arr("bass")
    accomp = _env_arr("accompaniment")

    bass_flux_raw = np.maximum(0.0, np.diff(bass, prepend=bass[:1]))
    accomp_flux_raw = np.maximum(0.0, np.diff(accomp, prepend=accomp[:1]))
    bf_scale = max(0.06, float(np.percentile(bass_flux_raw, 99.0))) if bass_flux_raw.size else 1.0
    af_scale = max(0.06, float(np.percentile(accomp_flux_raw, 99.0))) if accomp_flux_raw.size else 1.0
    bass_flux = np.clip(bass_flux_raw / bf_scale, 0.0, 1.0)
    accomp_flux = np.clip(accomp_flux_raw / af_scale, 0.0, 1.0)

    act = np.maximum.reduce([kick, snare, bass, accomp])
    active_frames = np.flatnonzero(act > 0.08)
    if active_frames.size < FPS:
        fallback_den = restrict_beat_unit if restrict_beat_unit in VALID_BEAT_UNITS else 4
        fallback_num = 6 if fallback_den == 8 else 4
        return (fallback_num, fallback_den), "low_confidence", 0.2, 0

    f_start, f_end = int(active_frames[0]), int(active_frames[-1])
    perc_curve = (
        0.45 * kick
        + 0.45 * snare
        + 0.25 * hihat
        + 1.0 * bass_flux_raw
        + 0.8 * accomp_flux_raw
    )
    active_perc = perc_curve[f_start : f_end + 1]
    p95_perc = float(np.percentile(active_perc, 95.0)) if active_perc.size else 0.0
    p50_perc = float(np.percentile(active_perc, 50.0)) if active_perc.size else 0.0

    e_diffs = np.diff(eighth_times) if len(eighth_times) > 1 else np.array([0.25])
    med_e_frames = max(2.0, float(np.median(e_diffs)) * FPS)
    rad = min(2, max(1, int(round(med_e_frames * 0.18))))

    m = len(eighth_times)
    K = np.zeros(m, dtype=np.float64)
    S = np.zeros(m, dtype=np.float64)
    H = np.zeros(m, dtype=np.float64)
    BF = np.zeros(m, dtype=np.float64)
    AF = np.zeros(m, dtype=np.float64)
    ACT_E = np.zeros(m, dtype=bool)

    for idx, t in enumerate(eighth_times):
        cf = int(round(t * FPS))
        lo = max(0, cf - rad)
        hi = min(safe_total, cf + rad + 1)
        if lo < hi:
            K[idx] = float(np.max(kick[lo:hi]))
            S[idx] = float(np.max(snare[lo:hi]))
            H[idx] = float(np.max(hihat[lo:hi]))
            BF[idx] = float(np.max(bass_flux[lo:hi]))
            AF[idx] = float(np.max(accomp_flux[lo:hi]))
        w_lo = max(0, cf - FPS)
        w_hi = min(safe_total, cf + FPS)
        ACT_E[idx] = (f_start <= cf <= f_end) and (
            w_lo < w_hi and float(np.max(act[w_lo:w_hi])) > 0.08
        )

    has_drums = float(np.percentile(K + S, 95.0)) >= 0.15
    if has_drums:
        DB = 0.75 * K + 0.25 * BF
        ACC = 0.52 * K + 0.42 * S + 0.16 * BF + 0.08 * H
    else:
        DB = 0.60 * BF + 0.40 * AF
        ACC = 0.50 * BF + 0.50 * AF

    act_indices = np.flatnonzero(ACT_E)
    fallback_den = restrict_beat_unit if restrict_beat_unit in VALID_BEAT_UNITS else 4
    fallback_num = 6 if fallback_den == 8 else 4
    if act_indices.size < 12:
        return (fallback_num, fallback_den), "low_confidence", 0.25, 0

    pulse_perc_mean = float(np.mean(ACC[act_indices]))
    if p95_perc < 0.12 or (p95_perc - p50_perc) < 0.08 or pulse_perc_mean < 0.08:
        conf = round(min(0.42, max(0.10, p95_perc * 2.0)), 3)
        return (fallback_num, fallback_den), "low_confidence", conf, 0

    candidates = [
        (4, 4), (3, 4), (5, 4), (7, 4),
        (6, 8), (5, 8), (7, 8), (9, 8), (11, 8), (12, 8),
    ]
    if restrict_beat_unit in (4, 8):
        candidates = [c for c in candidates if c[1] == restrict_beat_unit]
    elif restrict_beat_unit in (2, 16):
        default_n = 2 if restrict_beat_unit == 2 else 16
        return (default_n, restrict_beat_unit), "low_confidence", 0.40, 0

    parsimony = {
        (4, 4): 0.09,
        (3, 4): 0.055,
        (6, 8): 0.055,
        (5, 4): 0.015,
        (12, 8): 0.015,
        (5, 8): 0.01,
        (7, 8): 0.01,
        (9, 8): 0.01,
        (7, 4): 0.0,
        (11, 8): 0.0,
    }

    def phase_template_scores_for_slice(sl_idx, num: int, den: int):
        L = num * (8 // den)
        db_b = np.zeros(L, dtype=np.float64)
        k_b = np.zeros(L, dtype=np.float64)
        s_b = np.zeros(L, dtype=np.float64)
        acc_b = np.zeros(L, dtype=np.float64)
        mods = sl_idx % L
        for r in range(L):
            mask = mods == r
            if np.any(mask):
                idx_r = sl_idx[mask]
                db_b[r] = float(np.mean(DB[idx_r]))
                k_b[r] = float(np.mean(K[idx_r]))
                s_b[r] = float(np.mean(S[idx_r]))
                acc_b[r] = float(np.mean(ACC[idx_r]))

        scores = np.zeros(L, dtype=np.float64)
        for p in range(L):
            rdb = np.roll(db_b, -p)
            rk = np.roll(k_b, -p)
            rs = np.roll(s_b, -p)
            racc = np.roll(acc_b, -p)
            db0 = rdb[0] - 0.25 * max(0.0, rs[0] - rk[0])

            if den == 4:
                even = np.arange(0, L, 2)
                odd = np.arange(1, L, 2)
                other_q = even[1:]
                q_align = float(np.mean(racc[even]) - np.mean(racc[odd]))
                if (num, den) == (4, 4):
                    non_kick_q = 0.5 * (rdb[2] + rdb[6])
                    backbeat = 0.5 * (rs[2] + rs[6]) - 0.5 * (rs[0] + rs[4])
                    b1_vs_b3 = rdb[0] - rdb[4]
                    base = (
                        (db0 - non_kick_q)
                        + 0.35 * max(0.0, backbeat)
                        + 0.25 * b1_vs_b3
                        + 0.45 * q_align
                    )
                elif (num, den) == (3, 4):
                    other_db = 0.5 * (rdb[2] + rdb[4])
                    triple_q = 0.5 * (racc[2] + racc[4]) - racc[3]
                    base = (db0 - other_db) + 0.45 * triple_q + 0.40 * q_align
                else:
                    other_db = float(np.mean(rdb[other_q]))
                    half_penalty = 0.35 * max(0.0, rdb[L // 2] - 0.65 * rdb[0])
                    q_gate = q_align if q_align > 0.05 else (q_align - 0.35)
                    base = (db0 - other_db) + 0.55 * q_gate - half_penalty
            else:
                other_all = float(np.mean(rdb[1:]))
                if (num, den) == (6, 8):
                    mid_accent = racc[3] - 0.5 * (racc[2] + racc[4])
                    weak_sub = float(np.mean(racc[[1, 2, 4, 5]]))
                    duple_struct = 0.5 * (racc[0] + racc[3]) - weak_sub
                    base = (
                        0.75 * (db0 - float(np.mean(rdb[[1, 2, 4, 5]])))
                        + 0.50 * mid_accent
                        + 0.35 * duple_struct
                        + 0.15 * (rdb[0] - rdb[3])
                    )
                elif (num, den) == (12, 8):
                    comp_beats = np.array([0, 3, 6, 9])
                    non_comp = np.array([1, 2, 4, 5, 7, 8, 10, 11])
                    comp_align = float(np.mean(racc[comp_beats]) - np.mean(racc[non_comp]))
                    subharm_pen = 0.30 * max(0.0, rdb[6] - 0.75 * rdb[0])
                    base = (db0 - other_all) + 0.55 * comp_align - subharm_pen
                elif (num, den) == (9, 8):
                    comp_beats = np.array([0, 3, 6])
                    non_comp = np.array([1, 2, 4, 5, 7, 8])
                    comp_align = float(np.mean(racc[comp_beats]) - np.mean(racc[non_comp]))
                    base = (db0 - other_all) + 0.45 * comp_align
                else:
                    best_grp = 0.0
                    for heads in ODD_EIGHTH_GROUPINGS.get(num, []):
                        h_arr = np.array(heads)
                        nh_arr = np.array([x for x in range(L) if x not in heads])
                        g_diff = float(np.mean(racc[h_arr]) - np.mean(racc[nh_arr]))
                        if g_diff > best_grp:
                            best_grp = g_diff
                    base = 1.05 * (db0 - other_all) + 0.45 * best_grp
            scores[p] = base
        return scores

    ibi_slips = _count_local_halfbeat_ibi_slips(quarter_times)

    def audit_windows(num: int, den: int, global_p: int) -> tuple[int, float]:
        L = num * (8 // den)
        bars_per_win = 4 if L <= 8 else 3
        win_len = max(20, bars_per_win * L)
        hop_len = max(12, (win_len * 2) // 3)
        start_e = int(act_indices[0])
        end_e = int(act_indices[-1]) + 1

        win_phases: list[int] = []
        win_global_ratios: list[float] = []
        cur_e = start_e
        while cur_e + max(14, 2 * L) <= end_e:
            w_end = min(end_e, cur_e + win_len)
            sl = np.arange(cur_e, w_end)
            sl = sl[ACT_E[sl]]
            if sl.size >= max(12, 2 * L):
                sc = phase_template_scores_for_slice(sl, num, den)
                p_best = int(np.argmax(sc))
                sc_max = float(sc[p_best])
                sc_mean = float(np.mean(sc))
                sc_global = float(sc[global_p])
                contrast = sc_max - sc_mean
                if contrast > 0.08:
                    prev_ref = win_phases[-1] if (win_phases and win_phases[-1] >= 0) else global_p
                    if L % 2 == 0 and (p_best - prev_ref) % L == (L // 2):
                        if float(sc[prev_ref]) >= sc_max - 0.12:
                            p_best = prev_ref
                    elif float(sc[prev_ref]) >= sc_max - 0.04:
                        p_best = prev_ref
                    win_phases.append(p_best)
                    win_global_ratios.append(
                        1.0
                        if p_best == global_p
                        else max(0.0, (sc_global - sc_mean) / max(1e-6, contrast))
                    )
                elif float(np.mean(ACC[sl])) > 0.18:
                    win_phases.append(-1)
                    win_global_ratios.append(0.0)
            cur_e += hop_len

        jumps = 0
        incoherent = 0
        prev_valid: int | None = None
        for wp in win_phases:
            if wp < 0:
                incoherent += 1
                continue
            if prev_valid is not None and wp != prev_valid:
                jumps += 1
            prev_valid = wp

        extra_slips = ibi_slips if L % 2 == 0 else 0
        effective_jumps = jumps + incoherent + extra_slips
        consistency = float(np.mean(win_global_ratios)) if win_global_ratios else 0.5
        if extra_slips >= 2:
            consistency = min(consistency, 0.45)
        return effective_jumps, consistency

    evals = []
    for num, den in candidates:
        g_scores = phase_template_scores_for_slice(act_indices, num, den)
        g_p = int(np.argmax(g_scores))
        raw_peak = float(g_scores[g_p])
        raw_contrast = raw_peak - float(np.mean(g_scores))
        jumps, consistency = audit_windows(num, den, g_p)
        total_score = (
            (0.55 * raw_peak + 0.45 * raw_contrast) * (0.45 + 0.55 * consistency)
            + parsimony.get((num, den), 0.0)
        )
        evals.append((total_score, (num, den), jumps, consistency, raw_contrast))

    evals.sort(key=lambda x: x[0], reverse=True)
    best_score, best_sig, best_jumps, best_cons, raw_contrast = evals[0]
    runner_up = evals[1] if len(evals) > 1 else evals[0]

    if best_jumps >= 2:
        conf = round(min(0.46, max(0.18, 0.45 * best_cons)), 3)
        return best_sig, "variable", conf, best_jumps

    if best_score < 0.16 or raw_contrast < 0.07:
        conf = round(min(0.43, max(0.15, best_score * 2.0)), 3)
        return best_sig, "low_confidence", conf, best_jumps

    margin = max(0.0, best_score - runner_up[0])
    conf = round(min(0.99, max(0.55, 0.52 + 0.30 * best_cons + min(0.17, margin * 0.8))), 3)
    return best_sig, "constant", conf, best_jumps


def derive_meter_sections_from_beats(
    beats: list[dict],
    fallback_sig: tuple[int, int] = (4, 4),
) -> list[dict]:
    """从最终拍点序列提取连续拍号分段列表 meterSections（保证与 beats 帧号和小节号 100% 一致）。"""
    sections: list[dict] = []
    formal_downbeats = [b for b in beats if b.get("bar", 0) >= 1 and b.get("isDownbeat")]
    source_beats = formal_downbeats if formal_downbeats else (beats[:1] if beats else [])
    for b in source_beats:
        sig = b.get("timeSignature") or [fallback_sig[0], fallback_sig[1]]
        sig_list = [int(sig[0]), int(sig[1])]
        if not sections or sections[-1]["timeSignature"] != sig_list:
            sections.append(
                {
                    "startFrame": int(b["frame"]),
                    "startBar": int(b["bar"]),
                    "timeSignature": sig_list,
                }
            )
    if not sections:
        sections.append(
            {
                "startFrame": 0,
                "startBar": 1,
                "timeSignature": [int(fallback_sig[0]), int(fallback_sig[1])],
            }
        )
    return sections


def _choose_primary_time_signature(
    beats: list[dict],
    meter_sections: list[dict],
    fallback_sig: tuple[int, int],
    total_frames: int,
) -> list[int]:
    """统计覆盖帧跨度最大的主导拍号作为顶层 timeSignature（跨度并列时取最早出现段）。"""
    if len(meter_sections) <= 1:
        sig = meter_sections[0]["timeSignature"] if meter_sections else fallback_sig
        return [int(sig[0]), int(sig[1])]

    span_by_sig: dict[tuple[int, int], int] = {}
    first_order: dict[tuple[int, int], int] = {}
    for idx, sec in enumerate(meter_sections):
        s_frame = max(0, int(sec["startFrame"]))
        e_frame = (
            max(s_frame, int(meter_sections[idx + 1]["startFrame"]))
            if idx + 1 < len(meter_sections)
            else max(s_frame, int(total_frames))
        )
        key = (int(sec["timeSignature"][0]), int(sec["timeSignature"][1]))
        span_by_sig[key] = span_by_sig.get(key, 0) + (e_frame - s_frame)
        if key not in first_order:
            first_order[key] = idx

    best_key = max(span_by_sig.keys(), key=lambda k: (span_by_sig[k], -first_order[k]))
    return [best_key[0], best_key[1]]


def compile_beat_grid(
    beat_times,
    envelopes: dict,
    duration_sec: float,
    total_frames: int,
    bpm: float,
    meter: str | int = "auto",
    beat_unit: int | None = None,
    meter_map: str | None = None,
    first_downbeat_sec: float | None = None,
) -> dict:
    """
    统一编译稳拍、奇复合拍（7/8、11/8、21/16 等）与分段变拍（--meter-map）拍网：
    返回包含 beats, timeSignature, meterMode, meterConfidence, meterSections, meterWarnings 的完整元数据字典。
    """
    import numpy as np

    kick_env = envelopes.get("kick") or []
    snare_env = envelopes.get("snare") or []
    hihat_env = envelopes.get("hihat") or []
    bass_env = envelopes.get("bass") or []
    accomp_env = envelopes.get("accompaniment") or []
    vocal_env = envelopes.get("vocal") or []
    safe_total = max(1, int(total_frames) if total_frames else len(kick_env))

    is_auto, exp_num, exp_den = resolve_cli_meter_spec(meter, beat_unit)
    transient_curve = _build_combined_transient_curve(
        safe_total, kick_env, snare_env, hihat_env, bass_env
    )
    quarter_times, lead_period, tail_period = _extrapolate_quarter_pulses(
        beat_times, duration_sec, bpm, first_downbeat_sec
    )

    meter_warnings: list[str] = []
    map_mode: str | None = None
    parsed_map: list[tuple[float | int, int, int]] = []

    if meter_map and str(meter_map).strip():
        default_first = (exp_num, exp_den) if (not is_auto and exp_num and exp_den) else (4, 4)
        map_mode, parsed_map = parse_meter_map_spec(str(meter_map), default_first_sig=default_first)
        all_dens = [den for _, _, den in parsed_map]
        base_den = max(4, max(all_dens))
        meter_conf = 1.0
        distinct_sigs = {(num, den) for _, num, den in parsed_map}
        meter_mode = "variable" if len(distinct_sigs) > 1 else "constant"
    elif is_auto:
        eighth_times = derive_subdivided_pulses(
            quarter_times, 2, lead_period, tail_period, duration_sec, safe_total, transient_curve
        )
        (auto_num, auto_den), meter_mode, meter_conf, phase_jumps = detect_auto_meter_and_stability(
            quarter_times, eighth_times, envelopes, safe_total, restrict_beat_unit=exp_den
        )
        map_mode = "bar"
        parsed_map = [(1, auto_num, auto_den)]
        base_den = max(4, auto_den)
        print(
            f"[MeterProbe] 自动拍号探针 -> {auto_num}/{auto_den} "
            f"(mode={meter_mode}, confidence={meter_conf:.3f}, phaseJumps={phase_jumps})"
        )
        if meter_mode == "variable":
            warn = (
                f"{METER_PROBE_WARNING_PREFIX} 检出分段强拍相位跳变 "
                f"(confidence={meter_conf:.2f}, phaseJumps={phase_jumps})，"
                f"疑似变拍/数学摇滚或含过渡小节；当前默认 {auto_num}/{auto_den} 拍网仅供参考，"
                "请核实原曲并用 `npm run ledger -- --beats-only --meter-map ...` 校准，或以分轨包络驱动切点。"
            )
            meter_warnings.append(warn)
            print(f"[Meter Probe Warning] {warn}")
        elif meter_mode == "low_confidence":
            warn = (
                f"{METER_PROBE_WARNING_PREFIX} 鼓组与低频周期瞬态较弱 "
                f"(confidence={meter_conf:.2f})，疑似无鼓散板/氛围段落或自由速度；"
                f"当前默认 {auto_num}/{auto_den} 拍网仅供参考，建议核实拍号或直接以人声气口与分轨包络驱动切点。"
            )
            meter_warnings.append(warn)
            print(f"[Meter Probe Warning] {warn}")
    else:
        assert exp_num is not None and exp_den is not None
        map_mode = "bar"
        parsed_map = [(1, exp_num, exp_den)]
        base_den = max(4, exp_den)
        meter_mode = "constant"
        meter_conf = 1.0

    subdiv = base_den // 4
    base_pulses = derive_subdivided_pulses(
        quarter_times, subdiv, lead_period, tail_period, duration_sec, safe_total, transient_curve
    )
    n_base = len(base_pulses)

    # 低频强拍权重辅助函数（自适应搜索半径防高密细分串拍）
    avg_step_frames = (
        float(np.median(np.diff(base_pulses))) * FPS if n_base >= 2 else (60.0 / max(20.0, bpm)) * FPS
    )
    weight_rad = min(3, max(1, int(round(avg_step_frames * 0.22))))
    total_env = len(kick_env)
    bass_arr_full = np.asarray(bass_env, dtype=np.float64) if bass_env else np.zeros(0, dtype=np.float64)
    bass_flux_full = (
        np.maximum(0.0, np.diff(bass_arr_full, prepend=bass_arr_full[:1]))
        if bass_arr_full.size
        else np.zeros(0, dtype=np.float64)
    )
    bf_norm_scale = (
        max(0.06, float(np.percentile(bass_flux_full, 99.0))) if bass_flux_full.size else 1.0
    )

    def pulse_low_weight(t_sec: float) -> float:
        if total_env <= 0:
            return 0.0
        center = int(round(t_sec * FPS))
        lo = max(0, center - weight_rad)
        hi = min(total_env, center + weight_rad + 1)
        if lo >= hi:
            return 0.0
        k_max = max(kick_env[lo:hi])
        b_max = max(bass_env[lo:hi]) if bass_env and hi <= len(bass_env) else 0.0
        bf_max = (
            min(1.0, float(np.max(bass_flux_full[lo : min(bass_flux_full.size, hi)])) / bf_norm_scale)
            if bass_flux_full.size and lo < bass_flux_full.size
            else 0.0
        )
        s_max = max(snare_env[lo:hi]) if snare_env and hi <= len(snare_env) else 0.0
        snare_pen = 0.12 * max(0.0, s_max - k_max)
        return max(0.0, 0.72 * k_max + 0.16 * bf_max + 0.12 * b_max - snare_pen)

    first_num, first_den = int(parsed_map[0][1]), int(parsed_map[0][2])
    first_step = max(1, base_den // first_den)
    first_bar_span = first_num * first_step

    # 确定 Bar 1 Beat 1 所在的 base_pulses 锚点索引 anchor_base_idx
    if first_downbeat_sec is not None:
        anchor_base_idx = int(np.argmin([abs(t - first_downbeat_sec) for t in base_pulses]))
        print(
            f"[BeatGrid] 已按指定强拍锚定 Bar 1 Beat 1 -> pulse#{anchor_base_idx} "
            f"(t={base_pulses[anchor_base_idx]:.3f}s, frame={int(round(base_pulses[anchor_base_idx] * FPS))})"
        )
    elif map_mode == "time":
        first_target_sec = float(parsed_map[0][0])
        anchor_base_idx = int(np.argmin([abs(t - first_target_sec) for t in base_pulses]))
        print(
            f"[BeatGrid] 已按分段拍号首锚点锁定 Bar 1 Beat 1 -> pulse#{anchor_base_idx} "
            f"(t={base_pulses[anchor_base_idx]:.3f}s, frame={int(round(base_pulses[anchor_base_idx] * FPS))})"
        )
    elif len(parsed_map) == 1:
        phase_vals: list[list[float]] = [[] for _ in range(first_bar_span)]
        pulse_weights = [pulse_low_weight(t) for t in base_pulses]
        for idx, w in enumerate(pulse_weights):
            if w > 0.02:
                phase_vals[idx % first_bar_span].append(w)
        phase_means = [
            (0.55 * float(np.mean(vs)) + 0.45 * float(np.median(vs))) if vs else 0.0
            for vs in phase_vals
        ]
        max_pm = max(phase_means) if phase_means else 0.0
        best_phase = int(np.argmax(phase_means)) if phase_means else 0

        # 若小节内存在副强拍底鼓（如 4/4 第 3 拍或 11/8 内部次重音）与首强拍分值接近，
        # 优先对齐全曲首个真实底鼓/低频强起音所在相位，避免整曲半小节错相并把开篇主强拍误判为弱起
        if max_pm > 0.15:
            first_strong_idx = next(
                (i for i, w in enumerate(pulse_weights) if w >= max(0.25, 0.45 * max_pm)),
                None,
            )
            if first_strong_idx is not None:
                p_first = first_strong_idx % first_bar_span
                if phase_means[p_first] >= 0.88 * max_pm:
                    best_phase = p_first

        drum_anchor_idx = best_phase
        for idx in range(best_phase, n_base, first_bar_span):
            if pulse_weights[idx] >= 0.12:
                drum_anchor_idx = idx
                break

        anchor_base_idx = drum_anchor_idx
        music_onset = _detect_sustained_music_onset_sec(
            kick_env=kick_env,
            bass_env=bass_env,
            accomp_env=accomp_env,
            vocal_env=vocal_env,
        )
        if music_onset is not None:
            est_beat_period = (
                (base_pulses[1] - base_pulses[0]) * first_step
                if n_base >= 2
                else (60.0 / max(20.0, bpm)) * (4.0 / first_den)
            )
            while (
                anchor_base_idx - first_bar_span >= 0
                and base_pulses[anchor_base_idx - first_bar_span]
                >= music_onset - 0.35 * est_beat_period
            ):
                anchor_base_idx -= first_bar_span

        print(
            f"[BeatGrid] 相位锁定完成 (拍号 {first_num}/{first_den}, 最优相位={best_phase}) -> "
            f"Bar 1 Beat 1 锚定于 t={base_pulses[anchor_base_idx]:.3f}s "
            f"(frame={int(round(base_pulses[anchor_base_idx] * FPS))})"
        )
    else:
        # 多段小节锚定 --meter-map：沿整曲变拍轨迹模拟强拍命中得分锁定最优起始锚点
        music_onset = _detect_sustained_music_onset_sec(
            kick_env=kick_env,
            bass_env=bass_env,
            accomp_env=accomp_env,
            vocal_env=vocal_env,
        )
        onset_idx = (
            int(np.argmin([abs(t - music_onset) for t in base_pulses]))
            if music_onset is not None
            else 0
        )
        cand_lo = max(0, onset_idx - 1)
        cand_hi = min(n_base - 1, onset_idx + first_bar_span - 1)

        def _simulate_downbeat_score(cand_anchor: int) -> float:
            cur_p = cand_anchor
            cur_bar = 1
            seg_ptr = 0
            total_w = 0.0
            cnt = 0
            while cur_p < n_base:
                while seg_ptr + 1 < len(parsed_map) and int(parsed_map[seg_ptr + 1][0]) <= cur_bar:
                    seg_ptr += 1
                s_num, s_den = int(parsed_map[seg_ptr][1]), int(parsed_map[seg_ptr][2])
                s_step = max(1, base_den // s_den)
                total_w += pulse_low_weight(base_pulses[cur_p])
                cnt += 1
                cur_p += s_num * s_step
                cur_bar += 1
            return total_w / max(1, cnt)

        best_cand = cand_lo
        best_sc = -1.0
        for cand in range(cand_lo, cand_hi + 1):
            sc = _simulate_downbeat_score(cand)
            if sc > best_sc + 1e-6:
                best_sc = sc
                best_cand = cand
        anchor_base_idx = best_cand
        print(
            f"[BeatGrid] 变拍轨迹相位锁定完成 ({len(parsed_map)} 段) -> "
            f"Bar 1 Beat 1 锚定于 t={base_pulses[anchor_base_idx]:.3f}s "
            f"(frame={int(round(base_pulses[anchor_base_idx] * FPS))})"
        )

    # 1) 生成 Bar 1 之前的弱起拍 (bar <= 0)，严格保持 bar 连续递增与 beatInBar 末尾对齐至 beatsInBar
    pickup_records: list[tuple[int, int, int, int, int, int]] = []
    if anchor_base_idx > 0:
        back_steps: list[int] = []
        p_cur = anchor_base_idx - first_step
        while p_cur >= 0:
            back_steps.append(p_cur)
            p_cur -= first_step
        back_steps.reverse()
        m_pick = len(back_steps)
        for idx_in_pick, p_idx in enumerate(back_steps):
            rel = idx_in_pick - m_pick  # -m_pick .. -1
            bar_no = 1 + (rel // first_num)
            beat_in_bar = (rel % first_num) + 1
            pickup_records.append(
                (p_idx, bar_no, beat_in_bar, first_num, first_num, first_den)
            )

    # 2) 生成 Bar >= 1 正式小节拍点序列
    formal_records: list[tuple[int, int, int, int, int, int]] = []
    if map_mode == "bar":
        cur_p = anchor_base_idx
        cur_bar = 1
        seg_ptr = 0
        while cur_p < n_base:
            while seg_ptr + 1 < len(parsed_map) and int(parsed_map[seg_ptr + 1][0]) <= cur_bar:
                seg_ptr += 1
            cur_num, cur_den = int(parsed_map[seg_ptr][1]), int(parsed_map[seg_ptr][2])
            step = max(1, base_den // cur_den)
            for b_idx in range(cur_num):
                p_pos = cur_p + b_idx * step
                if p_pos >= n_base:
                    break
                formal_records.append(
                    (p_pos, cur_bar, b_idx + 1, cur_num, cur_num, cur_den)
                )
            cur_p += cur_num * step
            cur_bar += 1
    else:
        # 帧/秒锚定模式：切点吸附至最近细分脉冲并另起新小节 (beatInBar = 1)
        snapped_anchors: list[tuple[int, int, int]] = [(anchor_base_idx, first_num, first_den)]
        for sec_val, s_num, s_den in parsed_map[1:]:
            p_snap = int(np.argmin([abs(t - float(sec_val)) for t in base_pulses]))
            if p_snap <= snapped_anchors[-1][0]:
                snapped_anchors[-1] = (snapped_anchors[-1][0], int(s_num), int(s_den))
            else:
                snapped_anchors.append((p_snap, int(s_num), int(s_den)))

        cur_bar = 1
        for s_idx, (seg_start_p, cur_num, cur_den) in enumerate(snapped_anchors):
            seg_end_p = snapped_anchors[s_idx + 1][0] if s_idx + 1 < len(snapped_anchors) else n_base
            has_next_seg = (s_idx + 1) < len(snapped_anchors)
            step = max(1, base_den // cur_den)
            bar_span = cur_num * step
            cur_p = seg_start_p

            while cur_p < seg_end_p:
                rem_base = seg_end_p - cur_p
                if has_next_seg and rem_base < bar_span:
                    # 切点前不足整小节的过渡尾小节：按实际剩余脉冲收缩 beatsInBar，确保 preflight 换小节完备性恒成立
                    if rem_base % step == 0:
                        turn_beats = rem_base // step
                        turn_den = cur_den
                        turn_step = step
                    else:
                        turn_beats = rem_base
                        turn_den = base_den
                        turn_step = 1
                    for b_idx in range(turn_beats):
                        formal_records.append(
                            (
                                cur_p + b_idx * turn_step,
                                cur_bar,
                                b_idx + 1,
                                turn_beats,
                                turn_beats,
                                turn_den,
                            )
                        )
                    cur_p = seg_end_p
                    cur_bar += 1
                    break

                for b_idx in range(cur_num):
                    p_pos = cur_p + b_idx * step
                    if p_pos >= seg_end_p:
                        break
                    formal_records.append(
                        (p_pos, cur_bar, b_idx + 1, cur_num, cur_num, cur_den)
                    )
                cur_p += bar_span
                cur_bar += 1

    all_records = pickup_records + formal_records
    beats: list[dict] = []
    for out_idx, (p_pos, bar_no, beat_in_bar, beats_in_bar, sig_num, sig_den) in enumerate(all_records):
        t_val = base_pulses[p_pos]
        beats.append(
            {
                "index": out_idx,
                "bar": int(bar_no),
                "beatInBar": int(beat_in_bar),
                "beatsInBar": int(beats_in_bar),
                "timeSignature": [int(sig_num), int(sig_den)],
                "timeSec": round(float(t_val), 4),
                "frame": int(round(t_val * FPS)),
                "isDownbeat": int(beat_in_bar) == 1,
            }
        )

    fallback_sig = (first_num, first_den)
    meter_sections = derive_meter_sections_from_beats(beats, fallback_sig=fallback_sig)
    if map_mode == "time" and len({tuple(s["timeSignature"]) for s in meter_sections}) > 1:
        meter_mode = "variable"
    primary_sig = _choose_primary_time_signature(beats, meter_sections, fallback_sig, safe_total)

    return {
        "beats": beats,
        "timeSignature": primary_sig,
        "meterMode": meter_mode,
        "meterConfidence": round(float(meter_conf), 3),
        "meterSections": meter_sections,
        "meterWarnings": meter_warnings,
    }


def build_phase_locked_beats(
    beat_times,
    kick_env: list[float],
    bass_env: list[float],
    duration_sec: float,
    bpm: float,
    meter: int | str,
    beat_unit: int | None,
    first_downbeat_sec: float | None,
    accomp_env: list[float] | None = None,
    vocal_env: list[float] | None = None,
    snare_env: list[float] | None = None,
    hihat_env: list[float] | None = None,
    meter_map: str | None = None,
    total_frames: int | None = None,
) -> list[dict]:
    """构建支持无鼓前奏网格补齐、弱起小节（Bar <= 0）、奇变拍细分与底鼓相位自动对齐的节拍网格（向后兼容接口）。"""
    env = {
        "kick": kick_env,
        "snare": snare_env or [],
        "hihat": hihat_env or [],
        "bass": bass_env,
        "accompaniment": accomp_env or [],
        "vocal": vocal_env or [],
    }
    resolved_frames = total_frames if total_frames is not None else max(1, len(kick_env))
    return compile_beat_grid(
        beat_times=beat_times,
        envelopes=env,
        duration_sec=duration_sec,
        total_frames=resolved_frames,
        bpm=bpm,
        meter=meter,
        beat_unit=beat_unit,
        meter_map=meter_map,
        first_downbeat_sec=first_downbeat_sec,
    )["beats"]


def extract_beats_and_envelopes(
    master_path: Path,
    stem_dir: Path | None,
    master_fp: dict,
    total_frames: int,
    duration_sec: float,
    demucs_model: str = DEFAULT_DEMUCS_MODEL,
    meter: int | str = "auto",
    beat_unit: int | None = None,
    bpm_override: float | None = None,
    first_downbeat_sec: float | None = None,
    force_recompute: bool = False,
    meter_map: str | None = None,
    return_meter_meta: bool = False,
):
    """
    从四分轨探针提取 3A 节拍表与 7 通道 60fps 声学包络（内置 SHA-256 + demucsModel 包络缓存）：
    修轴平移强拍 (--first-downbeat-frame)、切换拍号 (--meter / --meter-map / --beats-only) 或仅修改歌词时，
    0.02s 秒读缓存免重算 STFT 与 yin 基频。
    """
    env_cache_file = STEMS_DIR / ENV_CACHE_FILENAME
    bpm_key = round(float(bpm_override), 3) if (bpm_override and bpm_override > 0) else None

    source = {**master_fp, "totalFrames": total_frames, "bpmOverride": bpm_key,
              "demucsModel": demucs_model, "fps": FPS, "schema": 2}

    def finish(bpm_val, beat_times, env):
        meta = compile_beat_grid(
            beat_times=beat_times,
            envelopes=env,
            duration_sec=duration_sec,
            total_frames=total_frames,
            bpm=bpm_val,
            meter=meter,
            beat_unit=beat_unit,
            meter_map=meter_map,
            first_downbeat_sec=first_downbeat_sec,
        )
        if return_meter_meta:
            return round(bpm_val, 2), meta["beats"], env, meta
        return round(bpm_val, 2), meta["beats"], env

    cached = _read_cache(env_cache_file)
    if not force_recompute and cached.get("source") == source:
        try:
            result = finish(float(cached["bpm"]), cached["beatTimes"], cached["envelopes"])
            print(f"[Cache Hit] 复用 {demucs_model} 七通道包络，重排节拍。")
            return result
        except (KeyError, TypeError, ValueError, IndexError):
            pass

    try:
        import librosa  # type: ignore
        import numpy as np
    except ImportError as exc:
        print(f"[Error] 缺少核心音频分析库 ({exc})。请先执行: pip install -r requirements.txt")
        sys.exit(1)

    sr = 44100
    hop_length = max(1, int(round(sr / FPS)))
    n_fft = 2048

    tracks = {part: _stem_file(stem_dir, part, master_path) for part in STEM_PARTS}
    signals = {p: librosa.load(str(p), sr=sr, mono=True)[0] for p in dict.fromkeys(tracks.values())}
    y_vocals, y_drums, y_other = (signals[tracks[part]] for part in ("vocals", "drums", "other"))

    S_drums = np.abs(librosa.stft(y_drums, n_fft=n_fft, hop_length=hop_length))
    freqs = librosa.fft_frequencies(sr=sr, n_fft=n_fft)

    kick_raw = band_transient_flux(S_drums, freqs, 20.0, 130.0)
    snare_raw = band_transient_flux(S_drums, freqs, 200.0, 2800.0)
    hihat_raw = band_transient_flux(S_drums, freqs, 6000.0, 16000.0)

    kick_norm = resample_and_normalize_timed(kick_raw, sr, hop_length, total_frames)
    snare_norm = resample_and_normalize_timed(snare_raw, sr, hop_length, total_frames)
    hihat_norm = resample_and_normalize_timed(hihat_raw, sr, hop_length, total_frames)

    def energy(y):
        rms = librosa.feature.rms(y=y, frame_length=n_fft, hop_length=hop_length)[0]
        return resample_and_normalize_timed(rms, sr, hop_length, total_frames)

    rms_paths = [tracks[part] for part in ("vocals", "bass", "other")]
    levels = {p: energy(signals[p]) for p in dict.fromkeys(rms_paths)}
    vocal_norm, bass_norm, accomp_norm = (levels[p] for p in rms_paths)
    vocal_pitch = extract_vocal_pitch_curve(y_vocals, sr, hop_length, vocal_norm, total_frames)

    drum_peak = float(np.max(np.abs(y_drums))) if y_drums.size else 0.0
    beat_source = y_drums if drum_peak > 0.015 else y_other

    if bpm_override is not None and bpm_override > 0:
        tempo, beat_frames_lr = librosa.beat.beat_track(
            y=beat_source, sr=sr, hop_length=hop_length, start_bpm=float(bpm_override), tightness=200
        )
        bpm = float(bpm_override)
    else:
        tempo, beat_frames_lr = librosa.beat.beat_track(y=beat_source, sr=sr, hop_length=hop_length)
        bpm_raw = float(np.atleast_1d(tempo)[0])
        bpm = bpm_raw if bpm_raw > 0 else 120.0

    beat_times = [
        round(float(t), 5)
        for t in librosa.frames_to_time(beat_frames_lr, sr=sr, hop_length=hop_length)
    ]

    envelopes = {
        "fps": FPS,
        "totalFrames": total_frames,
        "kick": kick_norm,
        "snare": snare_norm,
        "hihat": hihat_norm,
        "bass": bass_norm,
        "accompaniment": accomp_norm,
        "vocal": vocal_norm,
        "vocalPitch": vocal_pitch,
    }

    _write(env_cache_file, _json_bytes({"source": source, "bpm": bpm,
                                       "beatTimes": beat_times, "envelopes": envelopes}))
    return finish(bpm, beat_times, envelopes)


def format_word_token(raw_word: str, prev_clean_token: str | None) -> str:
    cleaned = raw_word.replace("\r", "").replace("\n", "")
    leading_ws = cleaned[: len(cleaned) - len(cleaned.lstrip())]
    core = cleaned.strip()
    if not core:
        return ""
    if prev_clean_token is None:
        return core
    if "\u3000" in leading_ws:
        return f"\u3000{core}"
    if leading_ws:
        return f" {core}"
    if ASCII_WORD_RE.match(prev_clean_token) and ASCII_ALNUM_RE.match(core):
        return f" {core}"
    return core


class ReferenceWhitespaceCursor:
    """以用户原词文本（_work/raw_lyrics.txt）为唯一空白真值的单向字符游标"""

    def __init__(self, lyrics_lines: list[str]) -> None:
        self.ref_text = "\n".join(ln.strip() for ln in lyrics_lines if ln.strip())
        self.ref_lower = self.ref_text.lower()
        self.cursor = 0

    def next_word(
        self, raw_word: str, is_line_start: bool, prev_core: str | None
    ) -> str:
        core = raw_word.strip()
        if not core:
            return ""
        if not self.ref_text:
            return core if is_line_start else format_word_token(raw_word, prev_core)

        n = len(self.ref_text)
        scan = self.cursor
        while scan < n and self.ref_text[scan].isspace():
            scan += 1

        core_lower = core.lower()
        core_len = len(core)
        matched_pos = -1

        if self.ref_lower[scan : scan + core_len] == core_lower:
            matched_pos = scan
        else:
            window_end = min(n, scan + max(24, core_len + 16))
            found = self.ref_lower.find(core_lower, scan, window_end)
            if found != -1:
                matched_pos = found

        if matched_pos != -1:
            between = self.ref_text[self.cursor : matched_pos]
            canonical_core = self.ref_text[matched_pos : matched_pos + core_len]
            self.cursor = matched_pos + core_len
            if is_line_start:
                return canonical_core
            if "\u3000" in between:
                return f"\u3000{canonical_core}"
            if any(ch.isspace() for ch in between):
                return f" {canonical_core}"
            return canonical_core

        return core if is_line_start else format_word_token(raw_word, prev_core)


def subdivide_cjk_cluster(
    formatted_text: str, start_sec: float, end_sec: float
) -> list[tuple[str, float, float]]:
    leading_len = len(formatted_text) - len(formatted_text.lstrip())
    prefix = formatted_text[:leading_len]
    core = formatted_text[leading_len:]

    if len(core) <= 1 or not CJK_CLUSTER_RE.match(core):
        return [(formatted_text, start_sec, end_sec)]

    count = len(core)
    safe_end = max(start_sec + 0.02 * count, end_sec)
    step = (safe_end - start_sec) / float(count)
    pieces: list[tuple[str, float, float]] = []
    for idx, ch in enumerate(core):
        s = start_sec + idx * step
        e = start_sec + (idx + 1) * step if idx < count - 1 else safe_end
        txt = f"{prefix}{ch}" if idx == 0 else ch
        pieces.append((txt, s, e))
    return pieces


def _median3_filter(seq: list[float]) -> list[float]:
    n = len(seq)
    if n < 3:
        return list(seq)
    out = [seq[0]] * n
    for i in range(1, n - 1):
        a, b, c = seq[i - 1], seq[i], seq[i + 1]
        if a > b:
            a, b = b, a
        if b > c:
            b, c = c, b
        if a > b:
            a, b = b, a
        out[i] = b
    out[-1] = seq[-1]
    return out


def _refine_word_tail(
    start_frame: int,
    raw_end_frame: int,
    next_onset_frame: int,
    vocal_med: list[float],
    silence_hold_frames: int,
    has_next_onset: bool,
    silence_floor: float = 0.045,
    reverb_pad_frames: int = 6,
) -> int:
    capped_end = min(raw_end_frame, max(start_frame + 4, next_onset_frame))
    if capped_end - start_frame <= 16 or not vocal_med:
        return capped_end

    n = len(vocal_med)
    scan_start = min(capped_end, start_frame + 8)
    scan_limit = min(n, capped_end)

    quiet_run = 0
    for f in range(scan_start, scan_limit):
        if vocal_med[f] < silence_floor:
            quiet_run += 1
            if quiet_run >= silence_hold_frames:
                silence_onset = f - quiet_run + 1
                return min(capped_end, max(start_frame + 6, silence_onset + reverb_pad_frames))
        else:
            quiet_run = 0

    guard = 3 if (has_next_onset and capped_end >= next_onset_frame - 2) else 0
    tail_cursor = min(n - 1, max(scan_start, capped_end - 1 - guard))
    if vocal_med[tail_cursor] >= silence_floor:
        return capped_end

    while tail_cursor > scan_start and vocal_med[tail_cursor] < silence_floor:
        tail_cursor -= 1

    return min(capped_end, max(start_frame + 6, tail_cursor + 1 + reverb_pad_frames))


def trim_reverb_tails(lines_out: list[dict], vocal_norm: list[float], total_frames: int) -> None:
    if not lines_out or not vocal_norm:
        return

    vocal_med = _median3_filter(vocal_norm)
    line_count = len(lines_out)

    for i, ln in enumerate(lines_out):
        words = ln.get("words") or []
        if not words:
            continue

        has_next_line = (i + 1) < line_count
        next_line_start = lines_out[i + 1]["startFrame"] if has_next_line else total_frames

        for w_idx in range(len(words) - 1):
            cur_w = words[w_idx]
            nxt_w = words[w_idx + 1]
            if cur_w["endFrame"] - cur_w["startFrame"] > 30:
                cur_w["endFrame"] = _refine_word_tail(
                    start_frame=cur_w["startFrame"],
                    raw_end_frame=cur_w["endFrame"],
                    next_onset_frame=nxt_w["startFrame"],
                    vocal_med=vocal_med,
                    silence_hold_frames=15,
                    has_next_onset=True,
                )

        last_w = words[-1]
        refined_end = _refine_word_tail(
            start_frame=last_w["startFrame"],
            raw_end_frame=last_w["endFrame"],
            next_onset_frame=next_line_start,
            vocal_med=vocal_med,
            silence_hold_frames=12,
            has_next_onset=has_next_line,
        )
        last_w["endFrame"] = refined_end
        ln["endFrame"] = min(total_frames, max(ln["startFrame"] + 4, refined_end))


def _segments_to_lyric_lines(
    segments,
    reference_lines: list[str],
    vocal_norm: list[float],
    total_frames: int,
) -> list[dict]:
    lines_out: list[dict] = []
    same_line_count = bool(reference_lines) and len(segments) == len(reference_lines)
    ws_cursor = ReferenceWhitespaceCursor(reference_lines)
    word_counter = 1

    for seg_idx, seg in enumerate(segments):
        words_payload = []
        prev_core: str | None = None
        for w in seg.words:
            formatted = ws_cursor.next_word(
                w.word,
                is_line_start=(prev_core is None),
                prev_core=prev_core,
            )
            if not formatted:
                continue
            prev_core = formatted.strip()

            sub_tokens = subdivide_cjk_cluster(
                formatted, float(w.start), float(w.end)
            )
            for sub_txt, sub_s, sub_e in sub_tokens:
                ws = min(total_frames - 1, max(0, round(sub_s * FPS)))
                we = min(total_frames, max(ws + 2, round(sub_e * FPS)))
                words_payload.append(
                    {
                        "id": f"w_{word_counter:04d}",
                        "text": sub_txt,
                        "startFrame": ws,
                        "endFrame": we,
                    }
                )
                word_counter += 1

        if words_payload:
            line_num = len(lines_out) + 1
            canonical_text = (
                reference_lines[seg_idx].strip()
                if same_line_count
                else "".join(x["text"] for x in words_payload).strip()
            )
            lines_out.append(
                {
                    "id": f"line_{line_num:03d}",
                    "text": canonical_text,
                    "startFrame": words_payload[0]["startFrame"],
                    "endFrame": words_payload[-1]["endFrame"],
                    "words": words_payload,
                }
            )

    trim_reverb_tails(lines_out, vocal_norm, total_frames)
    return lines_out


def _extract_segment_line_probs(segments, lines_out: list[dict]) -> dict[str, list[float]]:
    """从 stable-ts 对齐结果中提取每句的词级 probability（不污染 timeline.grid.json schema）"""
    probs_by_line: dict[str, list[float]] = {}
    seg_list = [s for s in segments if getattr(s, "words", None)]
    for seg, ln in zip(seg_list, lines_out):
        vals: list[float] = []
        for w in seg.words:
            p = getattr(w, "probability", None)
            if isinstance(p, (int, float)) and not isinstance(p, bool) and not math.isnan(p):
                vals.append(float(p))
        if vals:
            probs_by_line[ln["id"]] = vals
    return probs_by_line


def audit_alignment_health(
    lines_out: list[dict],
    vocal_norm: list[float],
    total_frames: int,
    fps: int = FPS,
    line_probs: dict[str, list[float]] | None = None,
) -> list[str]:
    """
    单遍 align 后的三重零成本健康体检（返回告警列表，空列表代表健康）：
    1. 连续 >4s 高 vocal 能量无词空洞（防漏写重复副歌）；
    2. 单句 >15s 或单字 >2s 异常拉伸（防 DTW 强行跨段涂抹）；
    3. 词级 probability 均值 <0.35 错位句（防歌词与人声跑偏错位）。
    """
    warnings: list[str] = []
    safe_fps = max(1, int(fps))
    safe_total = max(0, int(total_frames))

    if safe_total > 0 and vocal_norm:
        covered = [False] * safe_total
        for ln in lines_out:
            s = max(0, min(safe_total, int(ln.get("startFrame", 0))))
            e = max(s, min(safe_total, int(ln.get("endFrame", s))))
            for f in range(s, e):
                covered[f] = True

        padded_vocal = list(vocal_norm[:safe_total])
        if len(padded_vocal) < safe_total:
            padded_vocal.extend([0.0] * (safe_total - len(padded_vocal)))
        vocal_med = _median3_filter(padded_vocal)

        active_threshold = 0.12
        min_gap_frames = int(round(4.0 * safe_fps))
        max_dip_frames = int(round(0.25 * safe_fps))

        run_start = -1
        run_end = -1
        active_frames = 0
        dip_frames = 0

        def flush_gap() -> None:
            nonlocal run_start, run_end, active_frames, dip_frames
            if run_start >= 0 and active_frames > min_gap_frames:
                s_sec = run_start / float(safe_fps)
                e_sec = (run_end + 1) / float(safe_fps)
                a_sec = active_frames / float(safe_fps)
                warnings.append(
                    f"[空洞检测] {s_sec:.1f}s–{e_sec:.1f}s 存在持续 {a_sec:.1f}s (>4s) 高人声能量但无对齐歌词，疑似漏写重复段。"
                )
            run_start = -1
            run_end = -1
            active_frames = 0
            dip_frames = 0

        for f in range(safe_total):
            if covered[f]:
                flush_gap()
                continue
            if vocal_med[f] >= active_threshold:
                if run_start < 0:
                    run_start = f
                run_end = f
                active_frames += 1
                dip_frames = 0
            elif run_start >= 0:
                dip_frames += 1
                if dip_frames > max_dip_frames:
                    flush_gap()
        flush_gap()

    max_line_frames = int(round(15.0 * safe_fps))
    max_word_frames = int(round(2.0 * safe_fps))

    for ln in lines_out:
        line_id = str(ln.get("id", "?"))
        line_text = str(ln.get("text", "")).strip()
        preview = line_text[:20] + ("…" if len(line_text) > 20 else "")
        l_start = int(ln.get("startFrame", 0))
        l_end = int(ln.get("endFrame", l_start))
        if (l_end - l_start) > max_line_frames:
            warnings.append(
                f"[异常拉伸] 句 {line_id}「{preview}」持续 {(l_end - l_start) / float(safe_fps):.1f}s (>15s)，疑似跨空洞拉伸。"
            )

        words = ln.get("words") or []
        long_words: list[str] = []
        inline_probs: list[float] = []
        for w in words:
            w_start = int(w.get("startFrame", 0))
            w_end = int(w.get("endFrame", w_start))
            if (w_end - w_start) > max_word_frames:
                w_txt = str(w.get("text", "")).strip()
                long_words.append(
                    f"{w.get('id', '?')}「{w_txt}」({(w_end - w_start) / float(safe_fps):.2f}s)"
                )
            p = w.get("probability")
            if isinstance(p, (int, float)) and not isinstance(p, bool) and not math.isnan(p):
                inline_probs.append(float(p))

        if long_words:
            head_str = "、".join(long_words[:3])
            more = f" 等 {len(long_words)} 处" if len(long_words) > 3 else ""
            warnings.append(
                f"[异常拉伸] 句 {line_id} 存在超长单字/词 (>2s): {head_str}{more}。"
            )

        probs = (line_probs or {}).get(line_id)
        if not probs:
            probs = inline_probs
        if probs:
            mean_p = sum(probs) / float(len(probs))
            if mean_p < 0.35:
                warnings.append(
                    f"[低置信错位] 句 {line_id}「{preview}」平均对齐置信度 {mean_p:.2f} (<0.35)，疑似与人声错位。"
                )

    return warnings


def _write_whisper_transcript(segments) -> list[str]:
    """统一格式化并写入干人声听写对照稿 _work/whisper_transcript.txt"""
    heard_lines = [
        f"[{s.start:06.2f}s -> {s.end:06.2f}s] {s.text.strip()}"
        for s in segments
        if getattr(s, "text", None) and s.text.strip()
    ]
    _write(TRANSCRIPT_TXT, "".join(line + "\n" for line in heard_lines).encode())
    return heard_lines


def _print_alignment_health(health_warnings: list[str]) -> None:
    if health_warnings:
        print(
            f"[Align Health Warning] 三重体检检出 {len(health_warnings)} 项疑似漏词/错位异常："
        )
        for w in health_warnings:
            print(f"  - {w}")
        print(
            "  建议：核对 _work/raw_lyrics.txt 是否漏写重复副歌，或运行 `npm run ledger -- --verify-lyrics` 输出干人声听写对照稿。"
        )
    else:
        print("[Align Health OK] 三重零成本对齐体检通过（无高人声空洞、异常拉伸或低置信错位句）。")


def align_lyrics_detailed(
    vocals_path: Path,
    master_fp: dict,
    lyrics_lines: list[str],
    vocal_norm: list[float],
    total_frames: int,
    model_name: str = "large-v3-turbo",
    demucs_model: str = DEFAULT_DEMUCS_MODEL,
    lang: str = "zh",
    verify_lyrics: bool = False,
    transcribe_only: bool = False,
    auto_transcribe_empty: bool = False,
    force_align: bool = False,
    run_info: dict | None = None,
) -> tuple[list[dict], bool, list[str]]:
    """
    带 SHA-256 增量缓存、单遍对齐三重零成本体检与单进程模型驻留的逐字对齐器。
    返回 (lines_out, aligned, health_warnings)：
    - 纯器乐无词曲（无歌词且未开听写）：返回 ([], True, [])，允许主流程将模板占位句清空为 lines: []；
    - --transcribe-only 或 --verify-lyrics 差异 >8% 暂停：返回 ([], False, [])，主流程保留已有真词绝不误清空；
    - 命中缓存或新鲜对齐：无论是否命中缓存均运行 <5ms 三重健康体检并返回 (lines, True, health_warnings)。
    """
    if run_info is None:
        run_info = {}
    if not lyrics_lines and not auto_transcribe_empty and not transcribe_only:
        run_info["whisperModel"] = None
        return [], True, []

    align_cache_file = STEMS_DIR / ALIGN_CACHE_FILENAME
    lyrics_hash = compute_text_sha256(lyrics_lines)
    resolved_lang = None if lang.lower() in ("auto", "none", "") else lang

    run_info["whisperModel"] = model_name
    source = {**master_fp, "lyricsSha256": lyrics_hash, "model": model_name, "fps": FPS,
              "totalFrames": total_frames, "demucsModel": demucs_model,
              "lang": resolved_lang or "auto", "schema": 2}
    # Explicit verification always compares a fresh transcript with these lyrics.
    if lyrics_lines and not (force_align or transcribe_only or verify_lyrics):
        cached = _read_cache(align_cache_file)
        if cached.get("source") == source and cached.get("lines"):
            lines = cached["lines"]
            warnings = audit_alignment_health(lines, vocal_norm, total_frames,
                                              fps=FPS, line_probs=cached.get("lineProbs"))
            print("[Cache Hit] 复用同一母带、探针、歌词和实际模型的逐字轴。")
            _print_alignment_health(warnings)
            return lines, True, warnings

    try:
        import stable_whisper  # type: ignore
    except ImportError:
        print(
            "[Blocked] 未安装 stable-ts，已阻断编译以防产出失真假轴。\n"
            "请在虚拟环境中执行: pip install -r requirements.txt"
        )
        sys.exit(1)

    import librosa  # type: ignore
    import numpy as np

    y_16k, _ = librosa.load(str(vocals_path), sr=16000, mono=True)
    audio_16k = np.asarray(y_16k, dtype=np.float32)
    if audio_16k.size == 0:
        raise SystemExit("[Blocked] 未读取到用于听写或对齐的有效音频。")

    whisper_dl_root = os.environ.get("PV_WHISPER_CACHE_DIR") or None
    print(
        f"[Whisper] 正在单次驻留加载 '{model_name}' (lang={resolved_lang or 'auto'})..."
    )
    try:
        model = stable_whisper.load_model(model_name, download_root=whisper_dl_root)
    except Exception as exc:
        if model_name != "small":
            print(f"[Whisper Fallback] 加载 '{model_name}' 失败 ({exc})，自动回退轻量模型 'small'...")
            model = stable_whisper.load_model("small", download_root=whisper_dl_root)
            source["model"] = run_info["whisperModel"] = "small"
        else:
            raise

    if transcribe_only:
        print("[Whisper] 正在仅执行干人声听写 -> _work/whisper_transcript.txt ...")
        tx_res = model.transcribe(audio_16k, language=resolved_lang)
        heard_lines = _write_whisper_transcript(tx_res.segments)
        print(
            f"[Transcribe Done] 共输出 {len(heard_lines)} 段听写文本，已保留原 timeline.grid.json 歌词不覆写；"
            "请核对补齐 _work/raw_lyrics.txt 后再跑对齐。"
        )
        return [], False, []

    line_probs: dict[str, list[float]] = {}

    # 情况 A: 用户未提供歌词 (--transcribe-empty)，单次转录自动生成原词与单字账本
    if not lyrics_lines and auto_transcribe_empty:
        print("[Whisper] 未检测到自定义歌词，正在从干人声自动听写并生成单字账本...")
        tx_res = model.transcribe(audio_16k, language=resolved_lang)
        tx_segments = list(tx_res.segments)
        draft_lines = [s.text.strip() for s in tx_segments if s.text and s.text.strip()]
        run_info["draft"] = ("\n".join(draft_lines) + "\n").encode()
        _write_whisper_transcript(tx_segments)
        lines_out = _segments_to_lyric_lines(tx_segments, draft_lines, vocal_norm, total_frames)
        line_probs = _extract_segment_line_probs(tx_segments, lines_out)
        source["lyricsSha256"] = compute_text_sha256(draft_lines)
    else:
        # 情况 B: 可选同进程听写核词对照
        if verify_lyrics:
            print("[Whisper] 正在同一显存会话内生成干人声核词对照稿 -> _work/whisper_transcript.txt ...")
            tx_res = model.transcribe(audio_16k, language=resolved_lang)
            heard = list(tx_res.segments)
            heard_lines = _write_whisper_transcript(heard)
            heard_chars = sum(len(re.sub(r"\s+", "", s.text)) for s in heard if s.text)
            ref_chars = sum(len(re.sub(r"\s+", "", ln)) for ln in lyrics_lines)
            diff_ratio = abs(heard_chars - ref_chars) / max(1, max(heard_chars, ref_chars))
            print(
                f"[Lyrics Check] 原词行数={len(lyrics_lines)} (净字数={ref_chars}) | 干人声听写段数={len(heard_lines)} (净字数={heard_chars}, 差异={diff_ratio*100:.1f}%)"
            )
            if diff_ratio > 0.08 and not force_align:
                print(
                    "[Lyrics Check Pause] 原词与干人声听写净字数差异 > 8%，疑似漏写重复副歌或含未唱段落。"
                    "已跳过本次对齐（原 timeline.grid.json 歌词完整保留，分轨与包络已缓存），"
                    "请对照 _work/whisper_transcript.txt 补齐 _work/raw_lyrics.txt 后重跑 ledger（或加 --force-align 强制对齐）。"
                )
                return [], False, []

        raw_text = "\n".join(lyrics_lines)
        result = model.align(
            audio_16k,
            raw_text,
            language=resolved_lang,
            original_split=True,
        )
        res_segments = list(result.segments)
        lines_out = _segments_to_lyric_lines(
            res_segments, lyrics_lines, vocal_norm, total_frames
        )
        line_probs = _extract_segment_line_probs(res_segments, lines_out)

    if not lines_out:
        raise SystemExit("[Blocked] 未生成有效对齐词行，请检查音源和听写稿。纯器乐请留空歌词并关闭听写。")
    health_warnings = audit_alignment_health(
        lines_out=lines_out,
        vocal_norm=vocal_norm,
        total_frames=total_frames,
        fps=FPS,
        line_probs=line_probs,
    )
    _print_alignment_health(health_warnings)

    _write(align_cache_file, _json_bytes({"source": source, "lines": lines_out, "lineProbs": line_probs}))
    return lines_out, True, health_warnings


def align_lyrics(*args, **kwargs) -> list[dict]:
    return align_lyrics_detailed(*args, **kwargs)[0]


def build_energy_windows_summary(
    envelopes: dict,
    total_frames: int,
    window_sec: float = 15.0,
) -> list[dict]:
    """按 15 秒窗口聚合 7 通道声学包络均值与主驱动源，供 02 阶段快速把脉全曲编曲弧线"""
    step = max(1, int(round(window_sec * FPS)))
    windows: list[dict] = []
    channels = ("kick", "snare", "hihat", "bass", "accompaniment", "vocal")
    for start_f in range(0, max(0, total_frames), step):
        end_f = min(total_frames, start_f + step)
        if end_f <= start_f:
            continue
        avgs: dict[str, float] = {}
        for ch in channels:
            arr = envelopes.get(ch) or []
            seg = arr[start_f:end_f]
            avgs[ch] = round(sum(seg) / float(len(seg)), 3) if seg else 0.0
        vocal_seg = (envelopes.get("vocal") or [])[start_f:end_f]
        vocal_peak = round(max(vocal_seg), 3) if vocal_seg else 0.0
        driver = max(avgs.items(), key=lambda kv: kv[1])[0] if any(avgs.values()) else "silence"
        windows.append(
            {
                "startSec": round(start_f / float(FPS), 2),
                "endSec": round(end_f / float(FPS), 2),
                "startFrame": start_f,
                "endFrame": end_f,
                "kickAvg": avgs["kick"],
                "snareAvg": avgs["snare"],
                "bassAvg": avgs["bass"],
                "accompAvg": avgs["accompaniment"],
                "vocalAvg": avgs["vocal"],
                "vocalPeak": vocal_peak,
                "dominantDriver": driver,
            }
        )
    return windows


def _recover_ledger() -> None:
    """A killed writer leaves an undo record. Only a writer holding the ledger lock restores it."""
    undo = LEDGER_REPORT_OUT.with_name(".ledger.undo.json")
    if undo.exists():
        previous = json.loads(undo.read_bytes())
        for path in (GRID_OUT, ENV_OUT, LEDGER_REPORT_OUT):
            prior = previous[path.name]
            if prior is None:
                path.unlink(missing_ok=True)
            else:
                _write(path, prior.encode())
        undo.unlink()


def _sources(raw: bytes, master: dict) -> dict:
    return {
        "masterSha256": master["sha256"],
        "lyricsSourceSha256": hashlib.sha256(raw).hexdigest(),
        "lyricsContentSha256": compute_text_sha256([
            text for ln in re.split(r"\r\n?|\n", raw.decode("utf-8-sig"))
            if (text := ln.strip()) and not text.startswith("#")
        ]),
    }


def _bind_outputs(grid, env, report, grid_bytes, env_bytes):
    total = grid["totalFrames"]
    channels = ("kick", "snare", "hihat", "bass", "accompaniment", "vocal", "vocalPitch")
    if (env.get("totalFrames") != total or env.get("fps") != FPS
            or any(len(env.get(ch, ())) != total or not all(map(math.isfinite, env[ch])) for ch in channels)):
        raise SystemExit("[Blocked] 七通道包络与母带帧数不一致。")
    for line in grid["lines"]:
        for token in [line, *line["words"]]:
            if (not all(type(token[k]) is int for k in ("startFrame", "endFrame"))
                    or not 0 <= token["startFrame"] < token["endFrame"] <= total):
                raise SystemExit("[Blocked] 词句超出母带范围。")
    texts = [[line["id"], line["text"], [[w["id"], w["text"]] for w in line["words"]]]
             for line in grid["lines"]]
    report["gridTextSha256"] = hashlib.sha256(
        json.dumps(texts, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    report.update(gridSha256=hashlib.sha256(grid_bytes).hexdigest(),
                  envelopesSha256=hashlib.sha256(env_bytes).hexdigest())


def _adopt_timing(raw: bytes, master: dict, lyrics: list[str]) -> None:
    """只为确认同源的旧工程补齐报告，原有时间表、分轨、包络均不写回。"""
    prior = json.loads(LEDGER_REPORT_OUT.read_bytes()) if LEDGER_REPORT_OUT.exists() else {}
    if LEDGER_REPORT_OUT.exists() and (prior.get("aligned") is not True or prior.get("pausedForLyricsCheck") is not False):
        raise SystemExit("[Blocked] 请先完成核词，不能用迁移解除暂停。")
    grid_bytes, env_bytes = GRID_OUT.read_bytes(), ENV_OUT.read_bytes()
    grid, env = json.loads(grid_bytes), json.loads(env_bytes)
    seconds, total = audio_timing(MASTER_WAV)
    lines, beats = grid["lines"], grid["beats"]
    top_sig = grid.get("timeSignature")
    valid_top_sig = (
        isinstance(top_sig, list)
        and len(top_sig) == 2
        and all(type(x) is int for x in top_sig)
        and top_sig[0] >= 1
        and top_sig[1] in (1, 2, 4, 8, 16, 32)
    )
    if (grid["fps"] != FPS or grid["totalFrames"] != total or abs(grid["durationSec"] - seconds) > 0.0001
            or not valid_top_sig or not beats
            or [ln["text"].strip() for ln in lines] != lyrics
            # v3.2 允许在音频终点记录下一拍，作为最后一个拍距的边界。
            or any(type(b.get("frame")) is not int or not 0 <= b["frame"] <= total
                   or (i and b["frame"] <= beats[i - 1]["frame"])
                   or type(b.get("bar")) is not int
                   or type(b.get("beatInBar")) is not int or b["beatInBar"] < 1
                   or type(b.get("isDownbeat")) is not bool or b["isDownbeat"] != (b["beatInBar"] == 1)
                   for i, b in enumerate(beats))):
        raise SystemExit("[Blocked] 旧时间表与母带长度、帧率、歌词或拍点不匹配，原文件已保留。")

    fallback_sig = (int(top_sig[0]), int(top_sig[1]))
    raw_sections = grid.get("meterSections")
    if (
        isinstance(raw_sections, list)
        and raw_sections
        and all(
            isinstance(s, dict)
            and type(s.get("startFrame")) is int
            and type(s.get("startBar")) is int
            and isinstance(s.get("timeSignature"), list)
            and len(s["timeSignature"]) == 2
            and all(type(v) is int for v in s["timeSignature"])
            for s in raw_sections
        )
    ):
        meter_sections = raw_sections
    else:
        meter_sections = derive_meter_sections_from_beats(beats, fallback_sig=fallback_sig)

    raw_mode = grid.get("meterMode")
    if raw_mode in ("constant", "variable", "low_confidence"):
        meter_mode = raw_mode
    else:
        distinct_sigs = {tuple(s["timeSignature"]) for s in meter_sections}
        distinct_bar_lens = {
            int(b["beatsInBar"])
            for b in beats
            if type(b.get("beatsInBar")) is int and b.get("bar", 1) >= 1
        }
        meter_mode = "variable" if (len(distinct_sigs) > 1 or len(distinct_bar_lens) > 1) else "constant"

    raw_conf = grid.get("meterConfidence")
    if isinstance(raw_conf, (int, float)) and not isinstance(raw_conf, bool) and math.isfinite(raw_conf):
        meter_conf = round(float(raw_conf), 3)
    elif isinstance(prior.get("meterConfidence"), (int, float)) and not isinstance(prior.get("meterConfidence"), bool):
        meter_conf = round(float(prior["meterConfidence"]), 3)
    else:
        meter_conf = 1.0

    meter_warnings = (
        [w for w in prior.get("meterWarnings", []) if isinstance(w, str)]
        if isinstance(prior.get("meterWarnings"), list)
        else []
    )
    report = {
        **prior,
        **{k: grid[k] for k in ("songTitle", "durationSec", "totalFrames", "fps", "bpm", "timeSignature")},
        "meterMode": meter_mode,
        "meterConfidence": meter_conf,
        "meterSections": meter_sections,
        "meterWarnings": meter_warnings,
        **_sources(raw, master),
        "aligned": True,
        "pausedForLyricsCheck": False,
        "adoptedTiming": True,
    }
    _bind_outputs(grid, env, report, grid_bytes, env_bytes)
    for key in ("masterSha256", "envelopesSha256", "gridTextSha256", "lyricsContentSha256"):
        if key in prior and prior[key] != report[key]:
            raise SystemExit(f"[Blocked] 已有来源校验 {key} 不符，请检查旧工程。")
    _summarize(report, beats, lines, env)
    _write(LEDGER_REPORT_OUT, _json_bytes(report, 2))
    print("[Done] 已按当前母带和旧时间表补齐报告，未重算或覆盖原有校时。")


def _summarize(report, beats, lines, env):
    down = [b for b in beats if b["isDownbeat"]]
    report.update(
        isInstrumental=report["aligned"] and not lines, lineCount=len(lines),
        wordCount=sum(len(line["words"]) for line in lines), beatCount=len(beats),
        downbeatCount=len(down), firstDownbeatFrame=down[0]["frame"] if down else None,
        bar1Beat1Frame=next((b["frame"] for b in down if b["bar"] == 1), None),
        energyWindows15s=build_energy_windows_summary(env, report["totalFrames"]),
    )


def _publish(grid: dict, env: dict, report: dict) -> None:
    grid_bytes, env_bytes = _json_bytes(grid, 2), _json_bytes(env)
    _bind_outputs(grid, env, report, grid_bytes, env_bytes)
    files = {GRID_OUT: grid_bytes, ENV_OUT: env_bytes, LEDGER_REPORT_OUT: _json_bytes(report, 2)}
    undo = LEDGER_REPORT_OUT.with_name(".ledger.undo.json")
    _write(undo, _json_bytes({p.name: p.read_bytes().decode() if p.exists() else None for p in files}))
    try:
        for path, data in files.items():  # Report is the commit marker, always publish it last.
            _write(path, data)
        undo.unlink()
    except BaseException:
        _recover_ledger()
        raise


def parse_cli_args():
    parser = argparse.ArgumentParser(description="录音室母带探针分轨与 3A + 7 通道 3B 声画账本编译器 (v3.2.2)")
    parser.add_argument("--title", default=None, help="可选：指定曲目名称")
    parser.add_argument("--adopt-timing", action="store_true", help="单独使用。确认同源后迁移旧工程的时间表和包络，只补齐报告")
    parser.add_argument(
        "--beats-only",
        action="store_true",
        help="仅重编节拍与拍号网格（复用已有 timeline.grid.json 逐字帧与 .envelopes_cache.json 包络缓存，0.2s 级免重跑 Whisper）",
    )
    parser.add_argument("--skip-demucs", action="store_true", help="使用同源缓存或手放的 vocals/drums/bass/other.wav，缺轨用母带")
    parser.add_argument("--force-demucs", action="store_true", help="强制重新运行 Demucs 拆轨与包络提取")
    parser.add_argument(
        "--hq-stems",
        action="store_true",
        help="使用 4 模型集成 htdemucs_ft 替代默认单模型 htdemucs（慢 4 倍，仅 +0.2dB SDR）",
    )
    parser.add_argument("--force-align", action="store_true", help="忽略对齐缓存强制重跑 Whisper 对齐")
    parser.add_argument(
        "--verify-lyrics",
        action="store_true",
        help="在同一显存会话内顺带输出干人声听写对照稿 _work/whisper_transcript.txt（若净字数差 > 8% 自动暂停提醒核词）",
    )
    parser.add_argument(
        "--transcribe-only",
        action="store_true",
        help="仅跑干人声听写输出 _work/whisper_transcript.txt 供核对补词，跳过对齐（保留原 timeline.grid.json 歌词）",
    )
    parser.add_argument(
        "--transcribe-empty",
        action="store_true",
        help="当 _work/raw_lyrics.txt 为空时，自动从干人声听写回填歌词并生成账本（纯器乐无词曲请勿开启）",
    )
    parser.add_argument(
        "--model",
        default=None,
        help="stable-ts 模型名称（默认按硬件防 OOM 分级：CUDA 或总内存>=12GB 用 large-v3-turbo，低内存无独显自动降 small）",
    )
    parser.add_argument(
        "--lang",
        default="zh",
        help="歌词主语种代码（默认 zh；日语传 ja，英语传 en，多语混排传 auto）",
    )
    parser.add_argument("--bpm", type=float, default=None, help="可选：手动指定参考四分拍 BPM")
    parser.add_argument(
        "--meter",
        type=str,
        default="auto",
        help="拍号或每小节拍数（默认 auto 自动探拍；支持整数如 3、4、7、11 或简写如 3/4、6/8、7/8、11/8、21/16）",
    )
    parser.add_argument(
        "--beat-unit",
        type=int,
        default=None,
        choices=list(VALID_BEAT_UNITS),
        help="拍号音符分母（可选 2、4、8、16；未传时从 --meter N/D 或自动探拍推断，否则默认 4）",
    )
    parser.add_argument(
        "--meter-map",
        type=str,
        default=None,
        help="分段变拍映射（支持小节锚定如 '1:4/4,9:7/8,17:11/8,25:4/4' 或帧/秒锚定如 '0f:4/4,3388f:7/8' / '0s:4/4,56.47s:7/8'）",
    )
    parser.add_argument("--anchor-zero", action="store_true", help="将 frame=0 附近开篇首拍锚定为 Bar 1 Beat 1")
    parser.add_argument("--first-downbeat", type=float, default=None, help="手动指定 Bar 1 Beat 1 所在秒数")
    parser.add_argument(
        "--first-downbeat-frame",
        type=int,
        default=None,
        help="按灰模水牌帧号指定 Bar 1 Beat 1 首强拍（命中缓存时 0.2s 秒级重编网格）",
    )
    return parser.parse_args()


def _try_load_beats_only_cached_envelopes(
    master_fp: dict,
    total_frames: int,
    bpm_override: float | None,
    require_hq_stems: bool,
    prior_report: dict,
) -> tuple[float, list[float], dict, str, dict] | None:
    """--beats-only 快速通道：直接校验并复用 .envelopes_cache.json，省去重扫或重跑 Demucs。"""
    env_cache_file = STEMS_DIR / ENV_CACHE_FILENAME
    cached = _read_cache(env_cache_file)
    src = cached.get("source")
    if not isinstance(src, dict):
        return None

    bpm_key = round(float(bpm_override), 3) if (bpm_override and bpm_override > 0) else None
    if (
        src.get("sha256") != master_fp["sha256"]
        or src.get("size") != master_fp["size"]
        or src.get("totalFrames") != total_frames
        or src.get("fps") != FPS
        or src.get("bpmOverride") != bpm_key
        or src.get("schema") != 2
    ):
        return None

    cached_demucs = str(src.get("demucsModel") or DEFAULT_DEMUCS_MODEL)
    if require_hq_stems and cached_demucs != HQ_DEMUCS_MODEL:
        return None

    cached_stems_sha = src.get("stemsSha256")
    stem_tracks: list[str] = list(prior_report.get("stemTracks") or [])
    stem_source: str = str(prior_report.get("stemSource") or ("mix" if cached_demucs == "mix" else "demucs"))

    if cached_stems_sha is not None:
        # 若分轨目录仍在磁盘上，核对一次摘要防串轨；若与 prior_report 一致则沿用原轨道元数据
        base = STEMS_DIR / cached_demucs
        checked = False
        for cand_dir in (base / MASTER_WAV.stem, base / f"{MASTER_WAV.stem}.generated"):
            if cand_dir.is_dir():
                parts, digest = _stem_digest(cand_dir)
                if digest == cached_stems_sha:
                    stem_tracks = parts
                    checked = True
                    break
        if not checked and prior_report.get("stemsSha256") != cached_stems_sha:
            return None

    try:
        bpm_val = float(cached["bpm"])
        beat_times = list(cached["beatTimes"])
        envelopes = dict(cached["envelopes"])
    except (KeyError, TypeError, ValueError):
        return None

    stems_meta = {
        "stemSource": stem_source,
        "stemTracks": stem_tracks,
        "stemsSha256": cached_stems_sha,
    }
    return bpm_val, beat_times, envelopes, cached_demucs, stems_meta


def main():
    args = parse_cli_args()
    if not MASTER_WAV.exists():
        print(f"[Error] 未找到录音室母带文件: {MASTER_WAV}")
        print("请放入源音频并运行 `node scripts/bootstrap.mjs` 自动无损转码就位。")
        sys.exit(1)

    # 前置校验 CLI 拍号参数合法性，避免跑完分轨后才报格式错误
    resolve_cli_meter_spec(args.meter, args.beat_unit)
    if args.meter_map:
        parse_meter_map_spec(args.meter_map)

    _acquire_ledger_lock()
    try:
        _recover_ledger()
        song_title = resolve_song_title(args.title)
        master_fp = compute_file_fingerprint(MASTER_WAV)
        demucs_model = HQ_DEMUCS_MODEL if args.hq_stems else DEFAULT_DEMUCS_MODEL
        raw = LYRICS_TXT.read_bytes() if LYRICS_TXT.exists() else b""
        lyrics_lines = clean_lyrics_lines(raw.decode("utf-8-sig"))
        if args.adopt_timing:
            if len(sys.argv) != 2:
                raise SystemExit("[Blocked] --adopt-timing 请单独使用。")
            _adopt_timing(raw, master_fp, lyrics_lines)
            return

        if args.beats_only and (args.transcribe_only or args.verify_lyrics or args.transcribe_empty or args.force_align):
            raise SystemExit("[Blocked] --beats-only 仅重算节拍网格，请勿与听写或强制对齐参数同用。")

        first_downbeat_sec = 0.0 if args.anchor_zero else args.first_downbeat
        if args.first_downbeat_frame is not None:
            first_downbeat_sec = float(args.first_downbeat_frame) / float(FPS)

        duration_sec, total_frames = audio_timing(MASTER_WAV)

        if args.beats_only:
            if not GRID_OUT.exists():
                raise SystemExit(f"[Blocked] --beats-only 需要已存在的 {GRID_OUT}。")
            try:
                existing_grid = json.loads(GRID_OUT.read_bytes())
            except (OSError, ValueError) as exc:
                raise SystemExit(f"[Blocked] 无法解析现有 {GRID_OUT}: {exc}") from exc

            if (
                not isinstance(existing_grid, dict)
                or existing_grid.get("fps") != FPS
                or existing_grid.get("totalFrames") != total_frames
                or not isinstance(existing_grid.get("lines"), list)
            ):
                raise SystemExit(
                    "[Blocked] 现有 timeline.grid.json 与母带帧率/总帧数不符或缺少 lines，请先运行完整建账。"
                )

            prior_report = _read_cache(LEDGER_REPORT_OUT) if LEDGER_REPORT_OUT.exists() else {}
            if LEDGER_REPORT_OUT.exists() and (
                prior_report.get("aligned") is False or prior_report.get("pausedForLyricsCheck") is True
            ):
                raise SystemExit("[Blocked] 当前账本处于待核词暂停态，请先完成歌词对齐后再运行 --beats-only。")

            preserved_lines = existing_grid["lines"]
            fast_hit = (
                None
                if args.force_demucs
                else _try_load_beats_only_cached_envelopes(
                    master_fp=master_fp,
                    total_frames=total_frames,
                    bpm_override=args.bpm,
                    require_hq_stems=args.hq_stems,
                    prior_report=prior_report,
                )
            )
            if fast_hit is not None:
                raw_bpm, cached_bt, envelopes, demucs_model, stems = fast_hit
                print(f"[Cache Hit] --beats-only 复用 {demucs_model} 七通道包络缓存，秒级重编拍网。")
                meter_meta = compile_beat_grid(
                    beat_times=cached_bt,
                    envelopes=envelopes,
                    duration_sec=duration_sec,
                    total_frames=total_frames,
                    bpm=raw_bpm,
                    meter=args.meter,
                    beat_unit=args.beat_unit,
                    meter_map=args.meter_map,
                    first_downbeat_sec=first_downbeat_sec,
                )
                bpm = round(raw_bpm, 2)
                beats = meter_meta["beats"]
                stem_dir = None
            else:
                stems = {"stemSource": "mix", "stemTracks": [], "stemsSha256": None}
                effective_skip = args.skip_demucs or (
                    not args.force_demucs
                    and prior_report.get("stemSource") in ("external", "legacy", "mix")
                )
                stem_dir = run_demucs_probe(
                    MASTER_WAV,
                    STEMS_DIR,
                    current_fp=master_fp,
                    demucs_model=demucs_model,
                    skip_demucs=effective_skip,
                    force_demucs=args.force_demucs,
                    info=stems,
                )
                if stem_dir is None:
                    demucs_model = "mix"
                else:
                    master_fp_with_stems = {**master_fp, "stemsSha256": stems["stemsSha256"]}
                bpm, beats, envelopes, meter_meta = extract_beats_and_envelopes(
                    MASTER_WAV,
                    stem_dir,
                    master_fp=master_fp_with_stems if stem_dir is not None else master_fp,
                    total_frames=total_frames,
                    duration_sec=duration_sec,
                    demucs_model=demucs_model,
                    meter=args.meter,
                    beat_unit=args.beat_unit,
                    bpm_override=args.bpm,
                    first_downbeat_sec=first_downbeat_sec,
                    force_recompute=args.force_demucs,
                    meter_map=args.meter_map,
                    return_meter_meta=True,
                )

            if (
                (LYRICS_TXT.read_bytes() if LYRICS_TXT.exists() else b"") != raw
                or compute_file_fingerprint(MASTER_WAV)["sha256"] != master_fp["sha256"]
                or (stem_dir and _stem_digest(stem_dir)[1] != stems["stemsSha256"])
            ):
                raise SystemExit("[Blocked] 计算期间音源、分轨或歌词改变，请重新运行。")

            prior_hw = prior_report.get("healthWarnings")
            if isinstance(prior_hw, list):
                lyric_warnings = [
                    w for w in prior_hw
                    if isinstance(w, str) and not w.startswith(METER_PROBE_WARNING_PREFIX)
                ]
            else:
                lyric_warnings = audit_alignment_health(
                    preserved_lines, envelopes["vocal"], total_frames, fps=FPS
                )
            meter_warnings = meter_meta["meterWarnings"]
            merged_warnings = [*lyric_warnings, *meter_warnings]
            primary_sig = meter_meta["timeSignature"]

            grid = {
                "songTitle": song_title,
                "fps": FPS,
                "durationSec": round(duration_sec, 4),
                "totalFrames": total_frames,
                "bpm": bpm,
                "timeSignature": primary_sig,
                "meterMode": meter_meta["meterMode"],
                "meterConfidence": meter_meta["meterConfidence"],
                "meterSections": meter_meta["meterSections"],
            }
            report = {
                **grid,
                **_sources(raw, master_fp),
                "demucsModel": demucs_model,
                **stems,
                "whisperModel": prior_report.get("whisperModel"),
                "requestedWhisperModel": prior_report.get("requestedWhisperModel"),
                "aligned": True,
                "pausedForLyricsCheck": False,
                "meterWarnings": meter_warnings,
                "healthWarnings": merged_warnings,
            }
            _summarize(report, beats, preserved_lines, envelopes)
            _publish({**grid, "lines": preserved_lines, "beats": beats}, envelopes, report)
            sig_label = (
                f"{primary_sig[0]}/{primary_sig[1]}"
                if meter_meta["meterMode"] != "variable" or len(meter_meta["meterSections"]) <= 1
                else f"VAR({len(meter_meta['meterSections'])}段, 主拍号 {primary_sig[0]}/{primary_sig[1]})"
            )
            print(
                f"[Done --beats-only] {song_title} | {total_frames}f | {bpm} BPM | {sig_label} | "
                f"mode={meter_meta['meterMode']} | 完整保留 {len(preserved_lines)} 行原有词轴"
            )
            print(f"[Done] 已更新 {GRID_OUT.name}, {ENV_OUT.name}, {LEDGER_REPORT_OUT}")
            return

        needs_whisper = bool(lyrics_lines) or args.transcribe_only or args.transcribe_empty
        whisper_model = resolve_default_whisper_model(args.model) if needs_whisper else ""
        run_info = {}

        stems = {"stemSource": "mix", "stemTracks": [], "stemsSha256": None}
        stem_dir = run_demucs_probe(
            MASTER_WAV,
            STEMS_DIR,
            current_fp=master_fp,
            demucs_model=demucs_model,
            skip_demucs=args.skip_demucs,
            force_demucs=args.force_demucs,
            info=stems,
        )
        if stem_dir is None:
            demucs_model = "mix"
        else:
            master_fp["stemsSha256"] = stems["stemsSha256"]
        vocals_wav = _stem_file(stem_dir, "vocals", MASTER_WAV)
        if args.transcribe_only:
            align_lyrics_detailed(vocals_wav, master_fp, lyrics_lines, [], total_frames,
                                  model_name=whisper_model, lang=args.lang, transcribe_only=True)
            return
        bpm, beats, envelopes, meter_meta = extract_beats_and_envelopes(
            MASTER_WAV,
            stem_dir,
            master_fp=master_fp,
            total_frames=total_frames,
            duration_sec=duration_sec,
            demucs_model=demucs_model,
            meter=args.meter,
            beat_unit=args.beat_unit,
            bpm_override=args.bpm,
            first_downbeat_sec=first_downbeat_sec,
            force_recompute=args.force_demucs,
            meter_map=args.meter_map,
            return_meter_meta=True,
        )
        aligned_lines, aligned, lyric_health_warnings = align_lyrics_detailed(
            vocals_wav,
            master_fp=master_fp,
            lyrics_lines=lyrics_lines,
            vocal_norm=envelopes["vocal"],
            total_frames=total_frames,
            model_name=whisper_model,
            demucs_model=demucs_model,
            lang=args.lang,
            verify_lyrics=args.verify_lyrics,
            auto_transcribe_empty=args.transcribe_empty,
            force_align=args.force_align,
            run_info=run_info,
        )

        if ((LYRICS_TXT.read_bytes() if LYRICS_TXT.exists() else b"") != raw
                or compute_file_fingerprint(MASTER_WAV)["sha256"] != master_fp["sha256"]
                or (stem_dir and _stem_digest(stem_dir)[1] != stems["stemsSha256"])):
            raise SystemExit("[Blocked] 计算期间音源、分轨或歌词改变，请重新建账。")
        if aligned and "draft" in run_info:
            raw = run_info["draft"]
            _write(LYRICS_TXT, raw)

        meter_warnings = meter_meta["meterWarnings"]
        health_warnings = [*lyric_health_warnings, *meter_warnings]
        primary_sig = meter_meta["timeSignature"]
        grid = {
            "songTitle": song_title,
            "fps": FPS,
            "durationSec": round(duration_sec, 4),
            "totalFrames": total_frames,
            "bpm": bpm,
            "timeSignature": primary_sig,
            "meterMode": meter_meta["meterMode"],
            "meterConfidence": meter_meta["meterConfidence"],
            "meterSections": meter_meta["meterSections"],
        }
        report = {
            **grid, **_sources(raw, master_fp),
            "demucsModel": demucs_model, **stems,
            "whisperModel": run_info["whisperModel"], "requestedWhisperModel": whisper_model or None,
            "aligned": aligned, "pausedForLyricsCheck": not aligned,
            "meterWarnings": meter_warnings,
            "healthWarnings": health_warnings,
        }
        _summarize(report, beats, aligned_lines, envelopes)
        if not aligned:
            _write(LEDGER_REPORT_OUT, _json_bytes(report, 2))
            print("[Paused] 本次仅更新诊断，未发布新的时间表或包络。")
            sys.exit(2)
        _publish({**grid, "lines": aligned_lines, "beats": beats}, envelopes, report)
        sig_label = (
            f"{primary_sig[0]}/{primary_sig[1]}"
            if meter_meta["meterMode"] != "variable" or len(meter_meta["meterSections"]) <= 1
            else f"VAR({len(meter_meta['meterSections'])}段, 主拍号 {primary_sig[0]}/{primary_sig[1]})"
        )
        print(f"[Done] {song_title} | {total_frames}f | {bpm} BPM | {sig_label} | "
              f"mode={meter_meta['meterMode']} | 分轨={demucs_model} | Whisper={report['whisperModel']} | {len(aligned_lines)} 行")
        print(f"[Done] 已更新 {GRID_OUT.name}, {ENV_OUT.name}, {LEDGER_REPORT_OUT}")
    finally:
        _release_ledger_lock()


if __name__ == "__main__":
    main()
