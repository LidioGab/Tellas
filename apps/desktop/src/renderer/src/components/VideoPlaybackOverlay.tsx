import React from 'react';
import { Loader2, Play } from 'lucide-react';
import type { VideoPlaybackState } from '../video/videoPlayback';

export function VideoPlaybackOverlay({ state, onRetry, message }: { state: VideoPlaybackState; onRetry: () => void; message?: string | null }) {
  if (state === 'playing') return null;
  return (
    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-black/70 p-3 text-center text-white">
      {state === 'loading' ? <>
        <Loader2 className="h-5 w-5 animate-spin" />
        <span role="status" className="text-xs">Recebendo vídeo...</span>
      </> : <>
        <p role="status" className="text-xs">{state === 'blocked' ? 'Toque para reproduzir o vídeo.' : message || 'O vídeo não começou a reproduzir.'}</p>
        <button type="button" onClick={(event) => { event.stopPropagation(); onRetry(); }}
          className="min-h-11 flex items-center justify-center gap-2 rounded-lg bg-white px-3 py-2 text-xs font-semibold text-black focus-visible:outline focus-visible:outline-2 focus-visible:outline-white">
          <Play className="h-4 w-4" />{state === 'blocked' ? 'Reproduzir' : 'Tentar novamente'}
        </button>
      </>}
    </div>
  );
}
