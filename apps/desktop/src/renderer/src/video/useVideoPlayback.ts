import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { attachVideoPlayback, type VideoPlaybackState } from './videoPlayback';

export function useVideoPlayback(videoRef: RefObject<HTMLVideoElement>, stream: MediaStream | null, onFirstFrame?: () => void, visible = true) {
  const [state, setState] = useState<VideoPlaybackState>('loading');
  const playbackRef = useRef<ReturnType<typeof attachVideoPlayback> | null>(null);
  const firstFrameRef = useRef(onFirstFrame);
  firstFrameRef.current = onFirstFrame;
  useEffect(() => {
    if (!videoRef.current || !stream) return;
    const playback = attachVideoPlayback(videoRef.current, stream, setState, () => firstFrameRef.current?.());
    playback.setVisible(visible);
    playbackRef.current = playback;
    return () => {
      playback.dispose();
      if (playbackRef.current === playback) playbackRef.current = null;
    };
  }, [videoRef, stream]);
  useEffect(() => { playbackRef.current?.setVisible(visible); }, [visible, stream]);
  const retry = useCallback(() => playbackRef.current?.retry(), []);
  return { state, retry };
}
