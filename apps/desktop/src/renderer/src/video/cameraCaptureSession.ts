/** Owns one local capture. Network or player failures never stop this source. */
export class CameraCaptureSession {
  version = 0;
  stream: MediaStream | null = null;
  private detach: (() => void) | null = null;

  begin(): number { this.stop(); return this.version; }
  isCurrent(version: number, stream?: MediaStream): boolean {
    return version === this.version && (!stream || this.stream === stream);
  }
  attach(stream: MediaStream, version: number, onEnded: () => void): boolean {
    if (!this.isCurrent(version)) { stream.getTracks().forEach((track) => track.stop()); return false; }
    this.stream = stream;
    const tracks = stream.getVideoTracks();
    const ended = () => {
      if (!this.isCurrent(version, stream)) return;
      this.stop();
      onEnded();
    };
    tracks.forEach((track) => track.addEventListener('ended', ended));
    this.detach = () => tracks.forEach((track) => track.removeEventListener('ended', ended));
    return true;
  }
  stop(previewStream?: MediaStream | null): void {
    this.version++;
    this.detach?.(); this.detach = null;
    // React Fast Refresh can preserve the preview state across controller changes.
    // Release both references, including a preview created by an older controller.
    const tracks = new Set([...this.stream?.getTracks() || [], ...previewStream?.getTracks() || []]);
    tracks.forEach((track) => track.stop());
    this.stream = null;
  }
}
