import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Volume2, VolumeX, Maximize, Minimize, Minimize2, Volume1, Square, X } from 'lucide-react';
import { useLayoutMode } from '../hooks/useLayoutMode';
import type { StreamViewerInfo } from '@stream-app/shared';
import { ViewerPresence } from './ViewerPresence';
import { attachVideoPlayback, type VideoPlaybackState } from '../video/videoPlayback';
import { VideoPlaybackOverlay } from './VideoPlaybackOverlay';

interface StreamViewerProps {
  remoteStream: MediaStream | null;
  peerId: string;
  streamerName?: string;
  roomId?: string;
  memberCount?: number;
  onClose?: () => void;
  isLoading?: boolean;
  errorMessage?: string | null;
  onFirstVideoFrame?: () => void;
  onRetryVideo?: () => void;
  embedded?: boolean;
  onExpand?: () => void;
  onCollapse?: () => void;
  initialPreferences?: { isMuted: boolean; volume: number };
  onPreferencesChange?: (preferences: { isMuted: boolean; volume: number }) => void;
  expandButtonRef?: (button: HTMLButtonElement | null) => void;
  interactive?: boolean;
  viewers?: StreamViewerInfo[];
}

export const StreamViewer: React.FC<StreamViewerProps> = ({
  remoteStream,
  streamerName,
  onClose,
  isLoading = false,
  errorMessage = null,
  onFirstVideoFrame,
  onRetryVideo,
  embedded = false,
  onExpand,
  onCollapse,
  initialPreferences,
  onPreferencesChange,
  expandButtonRef,
  interactive = true,
  viewers = [],
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const videoBoxRef = useRef<HTMLDivElement>(null);
  const [isMuted, setIsMuted] = useState<boolean>(initialPreferences?.isMuted ?? false);
  const [volume, setVolume] = useState<number>(initialPreferences?.volume ?? 1);
  const [autoplayBlocked, setAutoplayBlocked] = useState<boolean>(false);
  const [controlsVisible, setControlsVisible] = useState<boolean>(true);
  const [isAdjustingVolume, setIsAdjustingVolume] = useState<boolean>(false);
  const [controlsFocused, setControlsFocused] = useState(false);
  const lastAudibleVolumeRef = useRef(initialPreferences?.volume || 1);
  const [playbackState, setPlaybackState] = useState<VideoPlaybackState>('loading');
  const playbackRef = useRef<ReturnType<typeof attachVideoPlayback> | null>(null);
  const firstFrameRef = useRef(onFirstVideoFrame);
  firstFrameRef.current = onFirstVideoFrame;
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playbackPreferencesRef = useRef({ isMuted, volume });
  const preferencesChangeRef = useRef(onPreferencesChange);
  const collapseButtonRef = useRef<HTMLButtonElement>(null);
  preferencesChangeRef.current = onPreferencesChange;

  useEffect(() => { if (onCollapse) collapseButtonRef.current?.focus(); }, [Boolean(onCollapse)]);

  useEffect(() => {
    playbackPreferencesRef.current = { isMuted, volume };
    if (volume > 0) lastAudibleVolumeRef.current = volume;
    preferencesChangeRef.current?.({ isMuted, volume });
  }, [isMuted, volume]);

  const {
    layoutMode,
    isFullscreen,
    isTouchDevice,
    requestFullscreenWithLock,
    exitFullscreenWithUnlock,
  } = useLayoutMode();

  // ─── Auto-Hide Controls Handler ───────────────────────────────────────
  const resetHideTimer = useCallback(() => {
    setControlsVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);

    // Only set auto-hide timer if not actively adjusting slider and stream is active
    if (!isAdjustingVolume) {
      hideTimer.current = setTimeout(() => {
        setControlsVisible(false);
      }, isTouchDevice ? 3500 : 2500);
    }
  }, [isAdjustingVolume, isTouchDevice]);

  const handleMouseMove = () => {
    if (!isTouchDevice) {
      resetHideTimer();
    }
  };

  const handleMouseLeave = () => {
    if (!isTouchDevice && !isAdjustingVolume && !autoplayBlocked) {
      if (hideTimer.current) clearTimeout(hideTimer.current);
      setControlsVisible(false);
    }
  };

  // ─── Keyboard shortcut F ─────────────────────────────────────────────
  useEffect(() => {
    if (isTouchDevice || !interactive) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        (e.key === 'f' || e.key === 'F') &&
        remoteStream &&
        !['INPUT', 'TEXTAREA'].includes((e.target as HTMLElement)?.tagName)
      ) {
        toggleFullscreen();
      } else if (e.key === 'Escape' && !document.fullscreenElement) {
        if (onCollapse) onCollapse();
        else if (!embedded) onClose?.();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [remoteStream, isTouchDevice, onClose, onCollapse, embedded, interactive]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !remoteStream) return;
    video.muted = playbackPreferencesRef.current.isMuted;
    video.volume = playbackPreferencesRef.current.volume;
    setAutoplayBlocked(false);
    const playback = attachVideoPlayback(video, remoteStream, setPlaybackState,
      () => firstFrameRef.current?.(), 8_000,
      () => { setIsMuted(true); setAutoplayBlocked(true); setControlsVisible(true); });
    playbackRef.current = playback;
    return () => {
      playback.dispose();
      if (playbackRef.current === playback) playbackRef.current = null;
    };
  }, [remoteStream]);

  useEffect(() => { playbackRef.current?.setVisible(interactive); }, [interactive, remoteStream]);

  // Initial timer setup
  useEffect(() => {
    resetHideTimer();
    return () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
    };
  }, [resetHideTimer]);

  // ─── Actions ─────────────────────────────────────────────────────────

  const enableAudio = (e?: React.MouseEvent | React.TouchEvent) => {
    if (e) e.stopPropagation();
    setAutoplayBlocked(false);
    setIsMuted(false);
    const audibleVolume = volume > 0 ? volume : lastAudibleVolumeRef.current;
    setVolume(audibleVolume);
    if (videoRef.current) {
      videoRef.current.muted = false;
      videoRef.current.volume = audibleVolume;
      if (videoRef.current.paused) playbackRef.current?.retry();
    }
    resetHideTimer();
  };

  const toggleMute = (e?: React.MouseEvent | React.TouchEvent) => {
    if (e) e.stopPropagation();
    if (isMuted || volume === 0) { enableAudio(e); return; }
    if (videoRef.current) {
      const nextMuted = !isMuted;
      videoRef.current.muted = nextMuted;
      setIsMuted(nextMuted);
      setAutoplayBlocked(false);
      if (!nextMuted && videoRef.current.paused) playbackRef.current?.retry();
    }
    resetHideTimer();
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    e.stopPropagation();
    const val = parseFloat(e.target.value);
    setVolume(val);
    setAutoplayBlocked(false);
    if (videoRef.current) {
      videoRef.current.volume = val;
      videoRef.current.muted = val === 0;
      setIsMuted(val === 0);
      if (val > 0 && videoRef.current.paused) playbackRef.current?.retry();
    }
  };

  const toggleFullscreen = async (e?: React.MouseEvent | React.TouchEvent) => {
    if (e) e.stopPropagation();
    if (onExpand && !document.fullscreenElement) {
      onExpand();
      return;
    }
    if (!videoBoxRef.current) return;
    if (!document.fullscreenElement) {
      await requestFullscreenWithLock(videoBoxRef.current);
    } else {
      await exitFullscreenWithUnlock();
    }
    resetHideTimer();
  };

  const handleVideoTap = (e: React.TouchEvent | React.MouseEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest('button') || target.closest('input')) {
      return;
    }

    if (autoplayBlocked) {
      enableAudio(e);
      return;
    }

    if (controlsVisible) {
      setControlsVisible(false);
      if (hideTimer.current) clearTimeout(hideTimer.current);
    } else {
      resetHideTimer();
    }
  };

  const hasAudioTrack = remoteStream ? remoteStream.getAudioTracks().length > 0 : false;

  // Visual overlay visibility (auto-hide smooth transition)
  const isOverlayActive = controlsVisible || autoplayBlocked || isAdjustingVolume || controlsFocused || playbackState !== 'playing';
  const overlayVisibilityClass = isOverlayActive
    ? 'opacity-100 pointer-events-auto'
    : 'opacity-0 pointer-events-none';

  const isLandscapeMobile = layoutMode === 'MOBILE_LANDSCAPE';
  const isImmersive = isFullscreen || (!embedded && isLandscapeMobile);

  return (
    <div
      ref={videoBoxRef}
      onFocusCapture={() => setControlsFocused(true)}
      onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setControlsFocused(false); }}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      onDoubleClick={!isTouchDevice ? toggleFullscreen : undefined}
      onClick={!isTouchDevice ? handleVideoTap : undefined}
      onTouchEnd={isTouchDevice ? handleVideoTap : undefined}
      className={`relative w-full h-full bg-[#080A0D] flex items-center justify-center select-none overflow-hidden ${isImmersive
          ? 'fixed inset-0 z-50 rounded-none w-screen h-screen bg-black'
          : 'rounded-[10px] border border-[#252A34] shadow-[0_20px_50px_rgba(0,0,0,0.40)]'
        } ${!isOverlayActive && !isTouchDevice ? 'cursor-none' : 'cursor-default'}`}
    >
      {remoteStream ? (
        <>
          {/* Main Video Stream */}
          <video
            ref={videoRef}
            autoPlay
            playsInline
            className="w-full h-full object-contain"
          />

          <VideoPlaybackOverlay state={errorMessage && playbackState !== 'playing' ? 'failed' : playbackState} message={errorMessage} onRetry={() => {
            playbackRef.current?.retry();
            if (playbackState === 'failed' || errorMessage) onRetryVideo?.();
          }} />

          {/* ─── Top Overlay: Streamer info & Close button ─── */}
          <div
            onClick={(e) => e.stopPropagation()}
            onTouchEnd={(e) => e.stopPropagation()}
            className={`absolute top-0 left-0 right-0 px-4 py-3 bg-gradient-to-b from-black/75 via-black/35 to-transparent flex items-center justify-between z-20 transition-opacity duration-150 ${overlayVisibilityClass}`}
          >
            {/* Streamer Name & Discreet Live Dot */}
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="min-w-0 truncate text-[13px] font-semibold text-[#F4F6F8] tracking-tight">
                {streamerName || 'Streamer'}
              </span>
              <span className="flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-[#D5D9E0]">
                <span className="w-1.5 h-1.5 rounded-full bg-[#F87171]"></span>
                Ao vivo
              </span>
              <ViewerPresence viewers={viewers} compact={embedded || isImmersive} />
            </div>

            {/* Discreet Close Button */}
            {onCollapse && <button ref={collapseButtonRef} type="button" onClick={onCollapse} aria-label="Recolher transmissão" title="Voltar à miniatura (Esc)"
              className="min-w-14 min-h-11 shrink-0 flex flex-col items-center justify-center gap-0.5 rounded-md text-white hover:bg-white/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white">
              <Minimize2 className="h-4 w-4" /><span className="text-[10px]">Recolher</span>
            </button>}
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="Parar de assistir"
                title="Parar de assistir"
                className="min-w-11 min-h-11 shrink-0 rounded-md bg-[#0F1115]/70 hover:bg-[#1C1F25]/90 border border-white/[0.08] flex items-center justify-center text-[#B2B8C3] hover:text-white transition touch-manipulation focus:outline-none focus:ring-1 focus:ring-[#5B7CFA]"
              >
                <span className="flex flex-col items-center gap-0.5"><Square className="w-4 h-4" /><span className="text-[10px]">Parar</span></span>
              </button>
            )}
          </div>

          {/* ─── Contextual Autoplay Blocked Alert ─── */}
          {autoplayBlocked && playbackState === 'playing' && (
            <div className="absolute bottom-20 inset-x-3 z-30 flex justify-center pointer-events-none">
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); enableAudio(e); }}
                className="pointer-events-auto min-h-11 px-3 py-2 rounded-lg bg-[#171717]/95 border border-white/20 hover:bg-[#2A2A2A] text-white font-medium text-xs shadow-cta transition touch-manipulation flex items-center gap-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white"
              >
                <Volume1 className="w-4 h-4" />
                Ativar áudio
              </button>
              <button type="button" aria-label="Continuar sem áudio" title="Continuar sem áudio"
                onClick={(event) => { event.stopPropagation(); setAutoplayBlocked(false); }}
                className="pointer-events-auto min-h-11 min-w-11 rounded-lg bg-[#171717]/95 border border-white/20 text-white hover:bg-[#2A2A2A] flex items-center justify-center focus-visible:outline focus-visible:outline-2 focus-visible:outline-white">
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {/* ─── Bottom Overlay: Integrated Volume & Fullscreen Controls ─── */}
          <div
            onClick={(e) => e.stopPropagation()}
            onTouchEnd={(e) => e.stopPropagation()}
            className={`absolute bottom-0 left-0 right-0 px-4 py-3 bg-gradient-to-t from-black/80 via-black/40 to-transparent flex items-center justify-between z-20 transition-opacity duration-150 ${overlayVisibilityClass}`}
          >
            {/* Left: Volume Toggle & Thin Slider */}
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <button
                type="button"
                onClick={toggleMute}
                aria-label={isMuted || volume === 0 ? 'Ativar áudio' : 'Desativar áudio'}
                title={isMuted || volume === 0 ? 'Ativar áudio' : 'Desativar áudio'}
                className="min-w-11 min-h-11 shrink-0 rounded-md flex items-center justify-center text-[#D6DAE1] hover:text-white hover:bg-white/[0.08] transition touch-manipulation focus:outline-none focus:ring-1 focus:ring-[#5B7CFA]"
              >
                {isMuted || volume === 0 ? (
                  <VolumeX className="w-[18px] h-[18px] text-[#F87171]" />
                ) : (
                  <Volume2 className="w-[18px] h-[18px]" />
                )}
              </button>

              <div className="flex min-h-11 min-w-0 w-20 sm:w-28 items-center">
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={isMuted ? 0 : volume}
                  onChange={handleVolumeChange}
                  onMouseDown={() => setIsAdjustingVolume(true)}
                  onMouseUp={() => {
                    setIsAdjustingVolume(false);
                    resetHideTimer();
                  }}
                  onTouchStart={() => setIsAdjustingVolume(true)}
                  onTouchEnd={(e) => {
                    e.stopPropagation();
                    setIsAdjustingVolume(false);
                    resetHideTimer();
                  }}
                  aria-label="Controle de volume"
                  className="w-full min-w-0 accent-[#5B7CFA] cursor-pointer touch-manipulation focus:outline-none"
                  style={{ height: '3px' }}
                />
              </div>
            </div>

            {/* Right: Fullscreen Button */}
            <button
              ref={expandButtonRef}
              type="button"
              onClick={toggleFullscreen}
              aria-label={isFullscreen ? 'Sair da tela cheia' : onExpand ? 'Ampliar transmissão' : 'Entrar em tela cheia'}
              title={isFullscreen ? 'Sair da tela cheia (F)' : onExpand ? 'Ampliar transmissão' : 'Tela cheia (F)'}
              className="min-w-11 min-h-11 shrink-0 rounded-md flex items-center justify-center text-[#D6DAE1] hover:text-white hover:bg-white/[0.08] transition touch-manipulation focus:outline-none focus:ring-1 focus:ring-[#5B7CFA]"
            >
              {isFullscreen ? (
                <Minimize className="w-[18px] h-[18px]" />
              ) : (
                <Maximize className="w-[18px] h-[18px]" />
              )}
            </button>
          </div>
        </>
      ) : (
        /* Discreet Loading / Waiting for Stream */
        <div className="flex flex-col items-center justify-center p-8 text-center">
          {isLoading && <span className="w-5 h-5 mb-3 rounded-full border-2 border-[#252A34] border-t-[#5B7CFA] animate-spin" />}
          <p className={`text-xs font-medium ${errorMessage ? 'text-[#F87171]' : 'text-[#737C8A]'}`}>
            {errorMessage || `Conectando à transmissão de ${streamerName || 'Participante'}...`}
          </p>
        </div>
      )}
    </div>
  );
};
