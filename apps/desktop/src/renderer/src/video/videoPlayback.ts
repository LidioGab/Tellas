export type VideoPlaybackState = 'loading' | 'playing' | 'blocked' | 'failed';

export function attachVideoPlayback(
  video: HTMLVideoElement,
  stream: MediaStream,
  onState: (state: VideoPlaybackState) => void,
  onFirstFrame?: () => void,
  timeoutMs = 8_000,
  onMutedFallback?: () => void,
) {
  let disposed = false;
  let attempt = 0;
  let firstFrameReported = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frameCallback: number | undefined;
  let visible = true;

  const clearWatch = () => {
    clearTimeout(timer);
    if (frameCallback !== undefined) video.cancelVideoFrameCallback(frameCallback);
    frameCallback = undefined;
  };
  const reportFrame = () => {
    if (disposed || video.videoWidth <= 0 || video.videoHeight <= 0) return;
    clearWatch();
    onState('playing');
    if (!firstFrameReported) {
      firstFrameReported = true;
      onFirstFrame?.();
    }
  };
  const fallbackFrame = () => {
    if (typeof video.requestVideoFrameCallback !== 'function' && video.readyState >= 2) reportFrame();
  };
  const reportError = () => {
    if (disposed) return;
    clearWatch();
    onState('failed');
  };
  const reportTimeout = () => {
    if (disposed) return;
    timer = undefined;
    // Keep the frame callback alive: a late frame must dismiss the error.
    onState('failed');
  };
  const retry = (reuseFrame = false) => {
    if (disposed) return;
    const currentAttempt = ++attempt;
    clearWatch();
    const hasReadyFrame = reuseFrame && firstFrameReported && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
    onState(hasReadyFrame ? 'playing' : 'loading');
    if (visible && !hasReadyFrame && typeof video.requestVideoFrameCallback === 'function') {
      frameCallback = video.requestVideoFrameCallback(reportFrame);
    }
    if (visible && !hasReadyFrame) timer = setTimeout(reportTimeout, timeoutMs);
    // Invoke synchronously so a retry button retains browser user activation.
    void video.play().then(fallbackFrame).catch((error: unknown) => {
      if (disposed || currentAttempt !== attempt) return;
      if (onMutedFallback && !video.muted && error && typeof error === 'object' && 'name' in error && error.name === 'NotAllowedError') {
        video.muted = true;
        onMutedFallback();
        retry();
        return;
      }
      clearWatch();
      onState(error && typeof error === 'object' && 'name' in error && error.name === 'NotAllowedError' ? 'blocked' : 'failed');
    });
  };
  const handleUnmute = () => { if (!disposed) retry(); };
  const handleWaiting = () => {
    if (!disposed && visible && firstFrameReported) {
      clearWatch();
      onState('loading');
      if (typeof video.requestVideoFrameCallback === 'function') frameCallback = video.requestVideoFrameCallback(reportFrame);
      timer = setTimeout(reportTimeout, timeoutMs);
    }
  };
  const tracks = stream.getVideoTracks();
  video.srcObject = stream;
  video.addEventListener('loadeddata', fallbackFrame);
  video.addEventListener('playing', fallbackFrame);
  video.addEventListener('error', reportError);
  video.addEventListener('waiting', handleWaiting);
  tracks.forEach((track) => {
    track.addEventListener('ended', reportError);
    track.addEventListener('unmute', handleUnmute);
  });
  retry();
  return {
    retry,
    setVisible(nextVisible: boolean) {
      if (disposed || visible === nextVisible) return;
      visible = nextVisible;
      if (visible) retry(true);
      else clearWatch();
    },
    dispose() {
      disposed = true;
      attempt++;
      clearWatch();
      video.removeEventListener('loadeddata', fallbackFrame);
      video.removeEventListener('playing', fallbackFrame);
      video.removeEventListener('error', reportError);
      video.removeEventListener('waiting', handleWaiting);
      tracks.forEach((track) => {
        track.removeEventListener('ended', reportError);
        track.removeEventListener('unmute', handleUnmute);
      });
      if (video.srcObject === stream) {
        video.pause();
        video.srcObject = null;
        video.load();
      }
    },
  };
}
