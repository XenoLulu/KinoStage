import React from 'react';
import {AbsoluteFill, useCurrentFrame, useVideoConfig} from 'remotion';
import {SECTIONS_MANIFEST, type SectionSpec} from '../../config/sections.manifest';
import {STAGE_FPS} from '../../config/stage.constants';
import {THEME_TOKENS} from '../../config/theme.tokens';
import {StageShell} from '../../core/stage/StageShell';
import {
  getActiveLinesAtFrame,
  getMusicalPosition,
  isVariableMeter,
  timelineGrid,
} from '../../data/ledger.hooks';

export type AnimaticFullProps = {
  withMasterAudio?: boolean;
  showDebugHud?: boolean;
};

const FALLBACK_PRIMARY_FONT =
  'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
const FALLBACK_MONO_FONT =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

function resolveAnimaticFonts(): {primary: string; mono: string} {
  const tokenObj = THEME_TOKENS as unknown as {
    fonts?: Record<string, string | undefined>;
    fontAssets?: ReadonlyArray<{family?: string}>;
  };
  const rawFonts = tokenObj.fonts;
  const rawAssets = tokenObj.fontAssets;

  const primaryToken = rawFonts?.primary?.trim();
  const monoToken = rawFonts?.mono?.trim();
  const registeredFamily =
    Array.isArray(rawAssets) &&
    typeof rawAssets[0]?.family === 'string' &&
    rawAssets[0].family.trim().length > 0
      ? rawAssets[0].family.trim()
      : undefined;
  const firstNamedFont = rawFonts
    ? Object.values(rawFonts).find(
        (v): v is string =>
          typeof v === 'string' &&
          v.trim().length > 0 &&
          v.trim() !== 'sans-serif' &&
          v.trim() !== 'serif'
      )
    : undefined;

  const primaryCandidate =
    primaryToken && primaryToken !== 'sans-serif'
      ? primaryToken
      : registeredFamily ?? firstNamedFont;
  const monoCandidate =
    monoToken && monoToken !== 'ui-monospace, monospace' ? monoToken : undefined;

  return {
    primary: primaryCandidate
      ? `${primaryCandidate}, ${FALLBACK_PRIMARY_FONT}`
      : FALLBACK_PRIMARY_FONT,
    mono: monoCandidate
      ? `${monoCandidate}, ${FALLBACK_MONO_FONT}`
      : FALLBACK_MONO_FONT,
  };
}

function formatTimecode(frameIndex: number, fps: number): string {
  const safeFps = Math.max(1, Math.round(fps));
  const safeFrame = Math.max(0, Math.floor(frameIndex));
  const totalSeconds = Math.floor(safeFrame / safeFps);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const frames = safeFrame % safeFps;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(
    2,
    '0'
  )}:${String(frames).padStart(2, '0')}`;
}

export const AnimaticFull: React.FC<AnimaticFullProps> = ({
  withMasterAudio = false,
  showDebugHud = true,
}) => {
  const frame = useCurrentFrame();
  const {fps: videoFps, durationInFrames} = useVideoConfig();

  const fps = Math.max(1, Math.round(videoFps || timelineGrid.fps || STAGE_FPS));
  const totalFrames = Math.max(
    1,
    Math.round(durationInFrames || 0),
    Math.round(timelineGrid.totalFrames || 0)
  );
  const fonts = resolveAnimaticFonts();
  const pos = getMusicalPosition(frame);
  const beatsPerBar = Math.max(1, pos.beatsInBar);
  const [sigNum, sigDen] = pos.timeSignature;
  const variableMeter = isVariableMeter();
  const cellWidth = beatsPerBar <= 6 ? 22 : beatsPerBar <= 12 ? 14 : 9;
  const cellGap = beatsPerBar <= 6 ? 6 : beatsPerBar <= 12 ? 4 : 3;
  const formattedBar =
    pos.bar < 0
      ? `-${String(Math.abs(pos.bar)).padStart(2, '0')}`
      : String(pos.bar).padStart(3, '0');

  const sections: ReadonlyArray<SectionSpec> = SECTIONS_MANIFEST;
  const matchedSectionIndex = sections.findIndex(
    (s) => frame >= s.startFrame && frame < s.startFrame + Math.max(1, s.durationInFrames)
  );
  const currentSectionIndex =
    matchedSectionIndex >= 0 ? matchedSectionIndex : sections.length > 0 ? 0 : -1;
  const currentSection =
    currentSectionIndex >= 0 ? sections[currentSectionIndex] : undefined;

  const lines = Array.isArray(timelineGrid.lines) ? timelineGrid.lines : [];
  let firstLineStart = Infinity;
  let lastLineEnd = -Infinity;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (ln.startFrame < firstLineStart) firstLineStart = ln.startFrame;
    if (ln.endFrame > lastLineEnd) lastLineEnd = ln.endFrame;
  }

  const activeLines = getActiveLinesAtFrame(frame);
  const primaryLine =
    activeLines.length > 0 ? activeLines[activeLines.length - 1] : undefined;
  const currentWord = primaryLine
    ? primaryLine.words.find(
        (w) => frame >= w.startFrame && frame < w.endFrame
      ) ??
      [...primaryLine.words].reverse().find((w) => frame >= w.startFrame) ??
      primaryLine.words[0]
    : undefined;

  let statusTag: string;
  if (primaryLine) {
    statusTag = primaryLine.id;
  } else if (lines.length === 0) {
    statusTag = 'INSTRUMENTAL';
  } else if (frame < firstLineStart) {
    statusTag = 'INTRO';
  } else if (frame >= lastLineEnd && lastLineEnd > 0) {
    statusTag = 'OUTRO';
  } else {
    statusTag = 'INTERLUDE';
  }

  const sectionTitle = currentSection
    ? currentSection.label && currentSection.label !== currentSection.id
      ? `${currentSection.id} · ${currentSection.label}`
      : currentSection.id
    : 'N/A';

  const lyricFontSize =
    activeLines.length >= 3 ? 50 : activeLines.length === 2 ? 58 : 70;
  const playheadPct =
    totalFrames > 1
      ? Math.min(100, Math.max(0, (frame / (totalFrames - 1)) * 100))
      : 0;

  return (
    <StageShell withMasterAudio={withMasterAudio} disablePostFX>
      <AbsoluteFill
        style={{
          backgroundColor: '#0A0C10',
          color: '#F8FAFC',
          fontFamily: fonts.primary,
        }}
      >
        {showDebugHud ? (
          <div
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              padding: '22px 44px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 24,
              backgroundColor: 'rgba(15, 19, 26, 0.9)',
              borderBottom: '1px solid rgba(255, 255, 255, 0.12)',
              fontFamily: fonts.mono,
            }}
          >
            {/* 左侧：段落标识 + 时间码 */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 18,
                minWidth: 0,
                flex: '1 1 0',
              }}
            >
              <span
                style={{
                  fontSize: 22,
                  fontWeight: 700,
                  color: '#F8FAFC',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {sectionTitle}
              </span>
              <span
                style={{
                  fontSize: 19,
                  color: '#94A3B8',
                  whiteSpace: 'nowrap',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {formatTimecode(frame, fps)} / {formatTimecode(totalFrames, fps)}
              </span>
            </div>

            {/* 中段：BAR : BEAT 与拍点脉冲块 */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 16,
                flexShrink: 0,
              }}
            >
              <span
                style={{
                  fontSize: 21,
                  fontWeight: 700,
                  color: pos.isDownbeatFlash ? '#FDE047' : '#E2E8F0',
                  fontVariantNumeric: 'tabular-nums',
                  whiteSpace: 'nowrap',
                }}
              >
                BAR {formattedBar} : BEAT {pos.beatInBar}/{beatsPerBar} ·{' '}
                {sigNum}/{sigDen}
              </span>
              {beatsPerBar <= 24 ? (
                <div
                  style={{display: 'flex', alignItems: 'center', gap: cellGap}}
                >
                  {Array.from({length: beatsPerBar}, (_, idx) => {
                    const beatNumber = idx + 1;
                    const isCurrentBeat = beatNumber === pos.beatInBar;
                    const isDownbeat = beatNumber === 1;
                    const pulseOpacity = isCurrentBeat
                      ? Math.max(0.45, 1 - pos.beatProgress * 0.5)
                      : 1;
                    const bgColor = isCurrentBeat
                      ? isDownbeat
                        ? pos.isDownbeatFlash
                          ? '#FDE047'
                          : '#F59E0B'
                        : pos.isBeatFlash
                          ? '#7DD3FC'
                          : '#38BDF8'
                      : 'rgba(255, 255, 255, 0.14)';

                    return (
                      <span
                        key={beatNumber}
                        style={{
                          width: cellWidth,
                          height: 14,
                          borderRadius: beatsPerBar <= 12 ? 3 : 2,
                          backgroundColor: bgColor,
                          opacity: pulseOpacity,
                          boxSizing: 'border-box',
                          border: isCurrentBeat
                            ? '1px solid rgba(255, 255, 255, 0.5)'
                            : '1px solid rgba(255, 255, 255, 0.12)',
                        }}
                      />
                    );
                  })}
                </div>
              ) : (
                (() => {
                  const clampedBeat = Math.min(
                    beatsPerBar,
                    Math.max(1, pos.beatInBar)
                  );
                  const isDownbeat = clampedBeat === 1;
                  const fillPct = Math.min(
                    100,
                    Math.max(
                      0,
                      ((clampedBeat - 1 + pos.beatProgress) / beatsPerBar) * 100
                    )
                  );
                  const pillWidthPct = Math.max(4.5, (1 / beatsPerBar) * 100);
                  const pillLeftPct =
                    beatsPerBar > 1
                      ? ((clampedBeat - 1) / (beatsPerBar - 1)) *
                        (100 - pillWidthPct)
                      : 0;
                  const pillColor = isDownbeat
                    ? pos.isDownbeatFlash
                      ? '#FDE047'
                      : '#F59E0B'
                    : pos.isBeatFlash
                      ? '#7DD3FC'
                      : '#38BDF8';
                  const pulseOpacity = Math.max(
                    0.5,
                    1 - pos.beatProgress * 0.45
                  );

                  return (
                    <div
                      style={{
                        position: 'relative',
                        width: 240,
                        height: 14,
                        borderRadius: 4,
                        backgroundColor: 'rgba(255, 255, 255, 0.12)',
                        border: '1px solid rgba(255, 255, 255, 0.16)',
                        boxSizing: 'border-box',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          position: 'absolute',
                          top: 0,
                          bottom: 0,
                          left: 0,
                          width: `${fillPct.toFixed(2)}%`,
                          backgroundColor: isDownbeat
                            ? 'rgba(245, 158, 11, 0.25)'
                            : 'rgba(56, 189, 248, 0.24)',
                        }}
                      />
                      <span
                        style={{
                          position: 'absolute',
                          top: 0,
                          bottom: 0,
                          left: `${pillLeftPct.toFixed(2)}%`,
                          width: `${pillWidthPct.toFixed(2)}%`,
                          borderRadius: 3,
                          backgroundColor: pillColor,
                          opacity: pulseOpacity,
                          boxSizing: 'border-box',
                          border: '1px solid rgba(255, 255, 255, 0.55)',
                        }}
                      />
                    </div>
                  );
                })()
              )}
            </div>

            {/* 右侧：全局帧号 + 当前句/状态 */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'flex-end',
                gap: 14,
                minWidth: 0,
                flex: '1 1 0',
              }}
            >
              <span
                style={{
                  fontSize: 19,
                  color: '#CBD5E1',
                  fontVariantNumeric: 'tabular-nums',
                  whiteSpace: 'nowrap',
                }}
              >
                FRAME {String(frame).padStart(5, '0')}
              </span>
              <span
                style={{
                  padding: '4px 12px',
                  borderRadius: 6,
                  fontSize: 18,
                  fontWeight: 700,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  maxWidth: 320,
                  backgroundColor: primaryLine
                    ? 'rgba(56, 189, 248, 0.18)'
                    : 'rgba(148, 163, 184, 0.16)',
                  border: primaryLine
                    ? '1px solid rgba(56, 189, 248, 0.55)'
                    : '1px solid rgba(148, 163, 184, 0.35)',
                  color: primaryLine ? '#7DD3FC' : '#E2E8F0',
                }}
              >
                {statusTag}
                {primaryLine && currentWord && currentWord.text.trim()
                  ? ` · 「${currentWord.text.trim()}」`
                  : ''}
              </span>
            </div>
          </div>
        ) : null}

        {/* 中央校时舞台：有词时三态逐字高亮，无词时保持干净画幅 */}
        <div
          style={{
            position: 'absolute',
            top: showDebugHud ? 96 : 48,
            bottom: showDebugHud ? 128 : 48,
            left: 72,
            right: 72,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            alignItems: 'center',
            gap: 28,
          }}
        >
          {activeLines.length > 0
            ? activeLines.map((ln) => (
                <div
                  key={ln.id}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 10,
                    maxWidth: '100%',
                  }}
                >
                  {showDebugHud ? (
                    <div
                      style={{
                        fontFamily: fonts.mono,
                        fontSize: 17,
                        color: 'rgba(148, 163, 184, 0.78)',
                        letterSpacing: '0.04em',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {ln.id} · [{ln.rawStartFrame}–{ln.rawEndFrame}]
                    </div>
                  ) : null}
                  <div
                    style={{
                      fontFamily: fonts.primary,
                      fontSize: lyricFontSize,
                      fontWeight: 700,
                      lineHeight: 1.4,
                      textAlign: 'center',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {ln.words.length > 0 ? (
                      ln.words.map((w) => {
                        const isUnsung = frame < w.startFrame;
                        const isSinging =
                          frame >= w.startFrame && frame < w.endFrame;
                        return (
                          <span
                            key={w.id}
                            style={{
                              color: isSinging ? '#38BDF8' : '#F8FAFC',
                              opacity: isUnsung ? 0.3 : isSinging ? 1 : 0.85,
                              borderBottom: isSinging
                                ? '4px solid #38BDF8'
                                : '4px solid transparent',
                              paddingBottom: 4,
                              backgroundColor: isSinging
                                ? 'rgba(56, 189, 248, 0.14)'
                                : 'transparent',
                              borderRadius: isSinging ? 4 : 0,
                              whiteSpace: 'pre-wrap',
                            }}
                          >
                            {w.text}
                          </span>
                        );
                      })
                    ) : (
                      <span style={{opacity: 0.85}}>{ln.text}</span>
                    )}
                  </div>
                </div>
              ))
            : null}
        </div>

        {/* 底部全曲分段切点进度条 */}
        {showDebugHud ? (
          <div
            style={{
              position: 'absolute',
              bottom: 0,
              left: 0,
              right: 0,
              padding: '14px 44px 24px',
              backgroundColor: 'rgba(15, 19, 26, 0.92)',
              borderTop: '1px solid rgba(255, 255, 255, 0.12)',
              fontFamily: fonts.mono,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: 10,
                fontSize: 16,
                color: '#94A3B8',
              }}
            >
              <span>
                {timelineGrid.songTitle || 'ANIMATIC'} · BPM{' '}
                {timelineGrid.bpm ? Math.round(timelineGrid.bpm) : '--'} ·{' '}
                {variableMeter
                  ? 'VAR METER'
                  : `${timelineGrid.timeSignature?.[0] ?? 4}/${
                      timelineGrid.timeSignature?.[1] ?? 4
                    }`}
                {timelineGrid.meterMode === 'low_confidence' ? (
                  <span style={{color: '#FBBF24', fontWeight: 700}}>
                    {' · CHECK METER'}
                  </span>
                ) : null}
              </span>
              <span style={{fontVariantNumeric: 'tabular-nums'}}>
                {sections.length > 0 && currentSection
                  ? `SECTION ${currentSectionIndex + 1}/${sections.length} · ${
                      currentSection.locked ? 'LOCKED' : 'DRAFT'
                    }`
                  : 'NO SECTIONS'}
              </span>
            </div>

            <div
              style={{
                position: 'relative',
                width: '100%',
                height: 40,
                borderRadius: 6,
                backgroundColor: 'rgba(255, 255, 255, 0.06)',
                overflow: 'hidden',
              }}
            >
              {sections.length > 0 ? (
                sections.map((s, idx) => {
                  const secStart = Math.max(0, s.startFrame);
                  const secDur = Math.max(1, s.durationInFrames);
                  const secEnd = secStart + secDur;
                  const clampedStart = Math.min(totalFrames, secStart);
                  const clampedEnd = Math.min(totalFrames, secEnd);
                  const clampedSpan = Math.max(0, clampedEnd - clampedStart);
                  if (clampedSpan <= 0) return null;

                  const leftPct = (clampedStart / totalFrames) * 100;
                  const widthPct = (clampedSpan / totalFrames) * 100;
                  const isActive = frame >= secStart && frame < secEnd;
                  const isPast = frame >= secEnd;
                  const fillPct = isPast
                    ? 100
                    : isActive
                      ? Math.min(
                          100,
                          Math.max(
                            0,
                            ((frame - clampedStart + 1) /
                              Math.max(1, clampedSpan)) *
                              100
                          )
                        )
                      : 0;

                  return (
                    <div
                      key={`${s.id}-${idx}`}
                      style={{
                        position: 'absolute',
                        top: 0,
                        bottom: 0,
                        left: `${leftPct.toFixed(4)}%`,
                        width: `${widthPct.toFixed(4)}%`,
                        boxSizing: 'border-box',
                        borderRight:
                          idx < sections.length - 1
                            ? '3px solid #0A0C10'
                            : 'none',
                        backgroundColor: isActive
                          ? 'rgba(56, 189, 248, 0.14)'
                          : 'rgba(255, 255, 255, 0.05)',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          position: 'absolute',
                          top: 0,
                          bottom: 0,
                          left: 0,
                          width: `${fillPct.toFixed(3)}%`,
                          backgroundColor: isActive
                            ? 'rgba(56, 189, 248, 0.55)'
                            : 'rgba(56, 189, 248, 0.28)',
                        }}
                      />
                      {widthPct >= 4.5 ? (
                        <div
                          style={{
                            position: 'relative',
                            zIndex: 1,
                            height: '100%',
                            padding: '0 10px',
                            display: 'flex',
                            alignItems: 'center',
                            fontSize: 15,
                            fontWeight: isActive ? 700 : 500,
                            color: isActive
                              ? '#FFFFFF'
                              : isPast
                                ? 'rgba(226, 232, 240, 0.78)'
                                : 'rgba(148, 163, 184, 0.82)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {s.id}
                        </div>
                      ) : null}
                    </div>
                  );
                })
              ) : (
                <div
                  style={{
                    position: 'absolute',
                    top: 0,
                    bottom: 0,
                    left: 0,
                    width: `${Math.min(
                      100,
                      Math.max(0, ((frame + 1) / totalFrames) * 100)
                    ).toFixed(3)}%`,
                    backgroundColor: 'rgba(56, 189, 248, 0.5)',
                  }}
                />
              )}

              {/* 当前全局播放头指针 */}
              <div
                style={{
                  position: 'absolute',
                  top: 0,
                  bottom: 0,
                  left: `${playheadPct.toFixed(4)}%`,
                  width: 3,
                  backgroundColor: '#FDE047',
                  transform: 'translateX(-1.5px)',
                  zIndex: 2,
                }}
              />
            </div>
          </div>
        ) : null}
      </AbsoluteFill>
    </StageShell>
  );
};
