import { VIDEO_QUALITY_PRESETS, type VideoQualityPreset } from '@stream-app/shared';
import { applyVideoEncodingPolicy } from '../video/videoEncodingPolicy';
import { MediaOperationQueue, MediaOperationCancelledError } from './mediaOperationQueue';

export interface RemoteStreamInfo {
  participantId: string;
  displayName: string;
  stream: MediaStream;
  source: 'screen' | 'camera';
}

export type RealtimeConnectionState = 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed';

export interface CloudflareRealtimeCallbacks {
  onRemoteTrackSubscribed: (info: RemoteStreamInfo) => void;
  onRemoteTrackUnsubscribed: (participantId: string, source?: 'screen' | 'camera') => void;
  onConnectionStateChanged: (state: RealtimeConnectionState) => void;
  onError: (error: Error) => void;
  onSubscriptionFailed?: (participantId: string, error: Error, cameraOnly?: boolean) => void;
  onParticipantDisconnected?: (participantId: string) => void;
  onCameraPublicationChanged?: (published: boolean) => void;
  onPublicationRecoveryFailed?: (error: Error, sources?: { screen: boolean; camera: boolean }) => void;
}

interface SessionDescriptionPayload {
  sdp: string;
  type: 'offer' | 'answer';
}

interface ApiErrorPayload {
  error?: string;
  code?: string;
}
export class RealtimeApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'RealtimeApiError';
  }
}

export function isRoomNotFoundError(error: unknown): boolean {
  return (error instanceof RealtimeApiError && error.code === 'ROOM_NOT_FOUND')
    || (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ROOM_NOT_FOUND');
}
const DEV = import.meta.env.DEV;
type CleanupReason = 'viewer-close' | 'switch-target' | 'stream-stopped' | 'user-left' | 'timeout' | 'reconnect' | 'cleanup' | 'other';

function getBackendUrl(): string {
  const envUrl = import.meta.env.VITE_BACKEND_URL as string | undefined;
  if (envUrl?.trim()) return envUrl.trim();
  return 'https://tellas.fly.dev';
}

function toPayload(description: RTCSessionDescription | RTCSessionDescriptionInit): SessionDescriptionPayload {
  if (!description.sdp || (description.type !== 'offer' && description.type !== 'answer')) {
    throw new Error('Descrição WebRTC inválida.');
  }
  return { sdp: description.sdp, type: description.type };
}

async function waitForIceGathering(peerConnection: RTCPeerConnection): Promise<void> {
  if (peerConnection.iceGatheringState === 'complete') return;
  await new Promise<void>((resolve) => {
    let candidateGraceTimeout: number | null = null;
    const maximumWaitTimeout = window.setTimeout(done, 2_000);

    function done() {
      window.clearTimeout(maximumWaitTimeout);
      if (candidateGraceTimeout !== null) window.clearTimeout(candidateGraceTimeout);
      peerConnection.removeEventListener('icegatheringstatechange', check);
      peerConnection.removeEventListener('icecandidate', handleCandidate);
      resolve();
    }

    function check() {
      if (peerConnection.iceGatheringState === 'complete') done();
    }

    function handleCandidate(event: RTCPeerConnectionIceEvent) {
      const candidate = event.candidate?.candidate || '';
      if (!candidate) {
        if (peerConnection.iceGatheringState === 'complete') done();
        return;
      }
      if (/ typ (srflx|relay) /i.test(candidate)) {
        done();
        return;
      }
      if (candidateGraceTimeout === null) {
        candidateGraceTimeout = window.setTimeout(done, 500);
      }
    }

    peerConnection.addEventListener('icegatheringstatechange', check);
    peerConnection.addEventListener('icecandidate', handleCandidate);

    const existingSdp = peerConnection.localDescription?.sdp || '';
    if (/ typ (srflx|relay) /i.test(existingSdp)) done();
    else if (/a=candidate:/i.test(existingSdp)) candidateGraceTimeout = window.setTimeout(done, 500);
  });
}

async function waitForPeerConnectionConnected(peerConnection: RTCPeerConnection): Promise<void> {
  if (peerConnection.connectionState === 'connected') return;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => finish(new Error('A conexão de mídia não ficou pronta para transmitir.')), 10_000);

    function finish(error?: Error) {
      window.clearTimeout(timeout);
      peerConnection.removeEventListener('connectionstatechange', handleStateChange);
      if (error) reject(error);
      else resolve();
    }

    function handleStateChange() {
      if (peerConnection.connectionState === 'connected') finish();
      else if (peerConnection.connectionState === 'failed' || peerConnection.connectionState === 'closed') {
        finish(new Error(`A conexão de mídia falhou antes da publicação (${peerConnection.connectionState}).`));
      }
    }

    peerConnection.addEventListener('connectionstatechange', handleStateChange);
    handleStateChange();
  });
}

export class CloudflareRealtimeService {
  private peerConnection: RTCPeerConnection | null = null;
  private callbacks: CloudflareRealtimeCallbacks | null = null;
  private sessionToken: string | null = null;
  private sessionId: string | null = null;
  private connectingPromise: Promise<void> | null = null;
  private readonly mediaOperations = new MediaOperationQueue();
  private readonly apiRequests = new Set<AbortController>();
  private sessionGeneration = 0;
  private recoveryScheduled = false;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private cameraPublishInFlight = false;
  private desiredCameraTrack: MediaStreamTrack | null = null;
  private remoteStreams = new Map<string, MediaStream>();
  private remoteCameraStreams = new Map<string, MediaStream>();
  private remoteTrackSources = new Map<string, 'screen' | 'camera' | 'audio'>();
  private currentlySubscribedParticipantId: string | null = null;
  private currentSubscriptionCameraOnly = false;
  private subscriptionGeneration = 0;
  private subscriptionTimeout: ReturnType<typeof setTimeout> | null = null;
  private remoteMids: string[] = [];
  private localStream: MediaStream | null = null;
  private recovering = false;
  private intentionalClose = false;
  private participantId: string | null = null;
  private roomId: string | null = null;
  private reconnectAttempt = 0;
  private publishInFlight = false;
  private publicationConfirmed = false;
  private recoveryPending = false;
  private currentVideoPreset: VideoQualityPreset = VIDEO_QUALITY_PRESETS['1080p30'];
  private publishedCameraTrack: MediaStreamTrack | null = null;
  private sessionNeedsReplacement = false;
  private readonly backendUrl = getBackendUrl();

  connect(): Promise<void> { return this.mediaOperations.run(() => this.connectNow()); }
  publishStream(stream: MediaStream, preset?: VideoQualityPreset): Promise<void> {
    return this.mediaOperations.run(() => this.publishStreamNow(stream, preset));
  }
  replacePublishedVideoTrack(track: MediaStreamTrack, preset?: VideoQualityPreset): Promise<MediaStreamTrack> {
    return this.mediaOperations.run(() => this.replacePublishedVideoTrackNow(track, preset));
  }
  subscribeToParticipant(id: string, cameraOnly = false): Promise<void> {
    return this.mediaOperations.run(() => this.subscribeToParticipantNow(id, cameraOnly));
  }
  refreshSubscription(id: string): Promise<void> {
    return this.mediaOperations.run(() => this.refreshSubscriptionNow(id));
  }
  retryRemoteVideo(id: string, source: 'screen' | 'camera'): Promise<void> {
    return this.mediaOperations.run(() => this.retryRemoteVideoNow(id, source));
  }
  unsubscribeFromParticipant(id: string, invalidate = true, reason: CleanupReason = 'viewer-close'): Promise<void> {
    return this.mediaOperations.run(() => this.unsubscribeFromParticipantNow(id, invalidate, reason));
  }
  unsubscribeAll(): Promise<void> { return this.mediaOperations.run(() => this.unsubscribeAllNow()); }
  unpublishAllTracks(): Promise<void> { return this.mediaOperations.run(() => this.unpublishAllTracksNow()); }

  private async recover(): Promise<void> {
    if (this.recoveryScheduled || this.intentionalClose) return;
    this.recoveryScheduled = true;
    try { await this.mediaOperations.run(() => this.recoverNow()); }
    finally { this.recoveryScheduled = false; }
  }

  get subscribedParticipantId(): string | null {
    return this.currentlySubscribedParticipantId;
  }

  get cameraOnlySubscription(): boolean {
    return this.currentSubscriptionCameraOnly;
  }

  hasRemoteCamera(participantId: string): boolean {
    return this.currentlySubscribedParticipantId === participantId
      && [...this.remoteTrackSources.values()].includes('camera');
  }

  setCallbacks(callbacks: CloudflareRealtimeCallbacks): void {
    this.callbacks = callbacks;
  }

  setSessionToken(token: string | null): void {
    this.sessionToken = token;
  }

  setDiagnosticContext(roomId: string | null, participantId: string | null): void {
    this.roomId = roomId;
    this.participantId = participantId;
    if (DEV) console.log('[CLOUDFLARE][ACTIVE_MEDIA_PROVIDER]', { provider: 'cloudflare' });
  }

  private async api<T>(path: string, body: unknown = {}): Promise<T> {
    if (!this.sessionToken) throw new Error('Sessão Tellas ausente.');
    const generation = this.sessionGeneration;
    const controller = new AbortController();
    this.apiRequests.add(controller);
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const serializedBody = JSON.stringify(body);
      const response = await fetch(`${this.backendUrl}/api/realtime/${path}`, {
        signal: controller.signal,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.sessionToken}`,
        },
        body: serializedBody,
      });
      const payload = await response.json().catch((error) => {
        if (controller.signal.aborted) throw error;
        return {};
      }) as T & ApiErrorPayload;
      if (generation !== this.sessionGeneration) throw new MediaOperationCancelledError();
      if (!response.ok) throw new RealtimeApiError(payload.error || `Falha no transporte Cloudflare (HTTP ${response.status}).`, response.status, payload.code);
      return payload;
    } finally {
      clearTimeout(timeout);
      this.apiRequests.delete(controller);
    }
  }

  private async connectNow(): Promise<void> {
    const generation = this.sessionGeneration;
    if (this.connected || this.connectingPromise) return this.connectingPromise || Promise.resolve();
    if (this.peerConnection || this.sessionId) await this.discardMediaSession('invalid-session');
    const startedAt = performance.now();
    if (DEV) console.log('[CLOUDFLARE][SESSION_CREATE_REQUEST]', {
      participantId: this.participantId,
      roomId: this.roomId,
      hasExistingSession: Boolean(this.sessionId),
      peerConnectionState: this.peerConnection?.connectionState || 'none',
    });
    this.connectingPromise = (async () => {
      this.intentionalClose = false;
      const result = await this.api<{ sessionId: string; sessionDescription?: SessionDescriptionPayload }>('session', {
        forceNew: true,
      });
      if (generation !== this.sessionGeneration) throw new MediaOperationCancelledError();
      this.sessionId = result.sessionId;
      this.sessionNeedsReplacement = false;
      this.createPeerConnection();
      if (result.sessionDescription) await this.peerConnection!.setRemoteDescription(result.sessionDescription);
      if (DEV) console.log('[CLOUDFLARE][SESSION_CREATED]', { participantId: this.participantId, roomId: this.roomId, sessionId: this.sessionId, elapsedMs: Math.round(performance.now() - startedAt) });
    })().finally(() => {
      this.connectingPromise = null;
    });
    return this.connectingPromise;
  }

  private createPeerConnection(): void {
    const peerConnection = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] });
    if (DEV) console.log('[CLOUDFLARE][PC_CREATED]', { sessionId: this.sessionId, participantId: this.participantId, roomId: this.roomId, iceServerCount: 1 });
    let previousConnection = peerConnection.connectionState;
    peerConnection.onconnectionstatechange = () => {
      if (peerConnection !== this.peerConnection) return;
      if (DEV && previousConnection !== peerConnection.connectionState) console.log('[CLOUDFLARE][PC_CONNECTION_STATE]', { previous: previousConnection, current: peerConnection.connectionState, sessionId: this.sessionId });
      previousConnection = peerConnection.connectionState;
      this.callbacks?.onConnectionStateChanged(peerConnection.connectionState);
      if (peerConnection.connectionState === 'connected') {
        if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
        this.disconnectTimer = null;
        return;
      }
      if (!this.intentionalClose && (peerConnection.connectionState === 'failed' || peerConnection.connectionState === 'disconnected')) {
        if (DEV) console.log('[CLOUDFLARE][RECONNECT_TRIGGERED]', { participantId: this.participantId, roomId: this.roomId, previousSessionId: this.sessionId, reason: peerConnection.connectionState, wasPublishing: Boolean(this.localStream), watchingParticipantId: this.currentlySubscribedParticipantId });
        if (this.publishInFlight || this.cameraPublishInFlight || (this.localStream && !this.publicationConfirmed)) {
          this.recoveryPending = true;
          if (DEV) console.log('[CLOUDFLARE][RECONNECT_DEFERRED]', { publishInFlight: this.publishInFlight, publicationConfirmed: this.publicationConfirmed });
          return;
        }
        if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
        const recoverIfNeeded = () => {
          this.disconnectTimer = null;
          if (peerConnection !== this.peerConnection || this.intentionalClose || peerConnection.connectionState === 'connected') return;
          void this.recover().catch((error) => this.callbacks?.onError(error instanceof Error ? error : new Error(String(error))));
        };
        if (peerConnection.connectionState === 'failed') recoverIfNeeded();
        else this.disconnectTimer = setTimeout(recoverIfNeeded, 3_000);
      }
    };
    peerConnection.ontrack = (event) => {
      if (peerConnection !== this.peerConnection) { event.track.stop(); return; }
      const target = this.currentlySubscribedParticipantId;
      if (!target || (event.track.kind !== 'video' && event.track.kind !== 'audio')) {
        event.track.stop();
        return;
      }
      const requestedSource = this.remoteTrackSources.get(event.transceiver.mid || '');
      const source = this.currentSubscriptionCameraOnly && event.track.kind === 'video'
        ? 'camera'
        : requestedSource === 'camera' ? 'camera' : 'screen';
      const streamMap = source === 'camera' ? this.remoteCameraStreams : this.remoteStreams;
      const previousStream = streamMap.get(target);
      if (previousStream?.getTracks().some((track) => track.id === event.track.id)) return;
      const stream = new MediaStream(previousStream?.getTracks() || []);
      if (!stream.getTracks().some((track) => track.id === event.track.id)) stream.addTrack(event.track);
      streamMap.set(target, stream);
      event.track.onended = () => this.removeRemoteTrack(target, event.track.id, source);
      if (DEV) console.log('[CLOUDFLARE][REMOTE_TRACK_RECEIVED]', { targetParticipantId: target, source, kind: event.track.kind, mid: event.transceiver.mid, readyState: event.track.readyState, generation: this.subscriptionGeneration });
      this.callbacks?.onRemoteTrackSubscribed({ participantId: target, displayName: '', stream, source });
    };
    this.peerConnection = peerConnection;
  }

  private async publishStreamNow(stream: MediaStream, preset?: VideoQualityPreset): Promise<void> {
    const generation = this.sessionGeneration;
    if (!this.recovering) this.publicationConfirmed = false;
    this.publishInFlight = true;
    const preservedCameraTrack = this.publishedCameraTrack;
    let senders: RTCRtpSender[] = [];
    try {
      const transitioningFromViewer = !this.localStream
        && !this.publishedCameraTrack
        && Boolean(this.peerConnection?.getTransceivers().length);
      if (transitioningFromViewer) {
        if (DEV) console.log('[CLOUDFLARE][MEDIA_ROLE_TRANSITION]', {
          from: 'viewer',
          to: 'publisher',
          previousSessionId: this.sessionId,
          transceiverCount: this.peerConnection?.getTransceivers().length || 0,
        });
        await this.discardMediaSession('viewer-to-publisher');
      }
      await this.connectNow();
      if (!this.peerConnection) throw new Error('PeerConnection Cloudflare indisponível.');
      const videoTracks = stream.getVideoTracks();
      const audioTracks = stream.getAudioTracks();
      if (videoTracks.length !== 1 || audioTracks.length > 1) throw new Error('A publicação requer uma tela e no máximo um áudio de sistema.');
      if (DEV) {
        console.log('[CLOUDFLARE][PUBLISH_REQUEST]', { participantId: this.participantId, roomId: this.roomId, hasVideoTrack: videoTracks.length > 0, hasAudioTrack: audioTracks.length > 0 });
      }
      senders = [...videoTracks, ...audioTracks].map((track) => this.peerConnection!.addTrack(track, stream));
      if (preset) this.currentVideoPreset = preset;
      const videoSender = senders.find((sender) => sender.track?.kind === 'video');
      if (videoSender) await this.applyVideoPolicy(videoSender, videoTracks[0]);
      const offer = await this.peerConnection.createOffer();
      await this.peerConnection.setLocalDescription(offer);
      await waitForIceGathering(this.peerConnection);
      const localDescription = this.peerConnection.localDescription;
      if (!localDescription) throw new Error('Oferta WebRTC local ausente.');
      const tracks = [...videoTracks, ...audioTracks].map((track) => {
        const transceiver = this.peerConnection!.getTransceivers().find((item) => item.sender.track?.id === track.id);
        if (!transceiver?.mid) throw new Error(`MID ausente para track ${track.kind}.`);
        return { mid: transceiver.mid, kind: track.kind as 'video' | 'audio' };
      });
      const result = await this.api<{ sessionDescription: SessionDescriptionPayload }>('publish', {
        sessionDescription: toPayload(localDescription),
        tracks,
      });
      await this.peerConnection.setRemoteDescription(result.sessionDescription);
      await waitForPeerConnectionConnected(this.peerConnection);
      if (generation !== this.sessionGeneration) throw new MediaOperationCancelledError();
      this.localStream = stream;
      if (preservedCameraTrack?.readyState === 'live') {
        try {
          await this.setCameraTrackNow(preservedCameraTrack);
        } catch (error) {
          console.error('[CLOUDFLARE][CAMERA_REPUBLISH_AFTER_SCREEN_START_FAILED]', error);
        }
      }
    } catch (error) {
      for (const sender of senders) this.peerConnection?.removeTrack(sender);
      this.localStream = null;
      if (error instanceof RealtimeApiError && error.status === 410) await this.discardMediaSession('cloudflare-session-disconnected');
      else if (this.peerConnection?.signalingState === 'have-local-offer') await this.peerConnection.setLocalDescription({ type: 'rollback' }).catch(() => undefined);
      throw error;
    } finally {
      this.publishInFlight = false;
      if (!this.localStream && !this.publicationConfirmed) this.recoveryPending = false;
    }
  }

  markPublicationConfirmed(): void {
    this.publicationConfirmed = true;
    this.reconnectAttempt = 0;
    const state = this.peerConnection?.connectionState;
    if (this.recoveryPending && (state === 'failed' || state === 'disconnected')) {
      this.recoveryPending = false;
      void this.recover().catch((error) => this.callbacks?.onError(error instanceof Error ? error : new Error(String(error))));
    }
  }

  setCameraTrack(track: MediaStreamTrack | null): Promise<void> {
    const previousTracks = [this.desiredCameraTrack, this.publishedCameraTrack];
    this.desiredCameraTrack = track;
    if (!track) {
      // Release capture immediately, even if signaling is queued or offline.
      const screenTracks = new Set(this.localStream?.getTracks() || []);
      const cameraSenders = this.peerConnection?.getSenders().filter((sender) =>
        sender.track?.kind === 'video' && !screenTracks.has(sender.track)) || [];
      const cameraTracks = new Set([...previousTracks, ...cameraSenders.map((sender) => sender.track)]);
      cameraTracks.forEach((cameraTrack) => cameraTrack?.stop());
      for (const sender of cameraSenders) {
        void sender.replaceTrack(null).catch((error) => {
          this.callbacks?.onError(error instanceof Error ? error : new Error(String(error)));
        });
      }
      this.callbacks?.onCameraPublicationChanged?.(false);
    }
    return this.mediaOperations.run(async () => {
      if (track !== this.desiredCameraTrack) return;
      return this.setCameraTrackNow(track);
    });
  }

  private async setCameraTrackNow(track: MediaStreamTrack | null): Promise<void> {
    this.cameraPublishInFlight = Boolean(track);
    try { await (track ? this.publishCameraTrack(track) : this.unpublishCameraTrack()); }
    finally {
      this.cameraPublishInFlight = false;
      if (this.recoveryPending && !this.recovering && !this.intentionalClose) {
        this.recoveryPending = false;
        const state = this.peerConnection?.connectionState;
        if (state === 'failed' || state === 'disconnected') void this.recover().catch((error) => this.callbacks?.onError(error instanceof Error ? error : new Error(String(error))));
      }
    }
  }

  private async publishCameraTrack(track: MediaStreamTrack, allowExistingCleanup = true): Promise<void> {
    if (track.readyState !== 'live') throw new Error('A câmera foi encerrada antes de iniciar a transmissão.');
    if (this.publishedCameraTrack?.id === track.id) return;
    if (this.publishedCameraTrack && this.peerConnection) {
      const previousTrack = this.publishedCameraTrack;
      const sender = this.peerConnection.getSenders().find((item) => item.track === previousTrack);
      if (sender) {
        await sender.replaceTrack(track);
        this.publishedCameraTrack = track;
        this.callbacks?.onCameraPublicationChanged?.(track.readyState === 'live');
        return;
      }
    }
    if (this.publishedCameraTrack) await this.unpublishCameraTrack();
    if (!this.peerConnection) await this.connectNow();
    if (!this.peerConnection) throw new Error('Sessão de mídia da câmera indisponível.');
    const peerConnection = this.peerConnection;
    const sender = peerConnection.addTrack(track, new MediaStream([track]));
    try {
      const offer = await peerConnection.createOffer();
      await peerConnection.setLocalDescription(offer);
      await waitForIceGathering(peerConnection);
      const localDescription = peerConnection.localDescription;
      const mid = peerConnection.getTransceivers().find((item) => item.sender === sender)?.mid;
      if (!localDescription || !mid) throw new Error('Oferta SDP da câmera inválida.');
      const result = await this.api<{ sessionDescription: SessionDescriptionPayload }>('publish-camera', {
        sessionDescription: toPayload(localDescription),
        mid,
      });
      await peerConnection.setRemoteDescription(result.sessionDescription);
      if (peerConnection !== this.peerConnection) throw new MediaOperationCancelledError();
      await waitForPeerConnectionConnected(peerConnection);
      if (track.readyState !== 'live' || (this.desiredCameraTrack && this.desiredCameraTrack !== track)) {
        this.publishedCameraTrack = track;
        await this.unpublishCameraTrack();
        return;
      }
      await this.api('camera-ready', { mid });
      this.publishedCameraTrack = track;
      this.callbacks?.onCameraPublicationChanged?.(track.readyState === 'live');
      if (track.readyState !== 'live') await this.unpublishCameraTrack();
    } catch (error) {
      if (error instanceof RealtimeApiError && error.code === 'CAMERA_ALREADY_PUBLISHED' && allowExistingCleanup) {
        peerConnection.removeTrack(sender);
        if (peerConnection.signalingState === 'have-local-offer') {
          await peerConnection.setLocalDescription({ type: 'rollback' }).catch(() => undefined);
        }
        const stale = await this.api<{ sessionDescription?: SessionDescriptionPayload }>('unpublish-camera');
        await this.applyRemoteOffer(stale.sessionDescription);
        for (const oldSender of peerConnection.getSenders()) {
          if (oldSender.track?.kind === 'video'
            && !this.localStream?.getTracks().some((localTrack) => localTrack.id === oldSender.track?.id)) {
            peerConnection.removeTrack(oldSender);
          }
        }
        this.publishedCameraTrack = null;
        return this.publishCameraTrack(track, false);
      }
      peerConnection.removeTrack(sender);
      if (peerConnection.signalingState === 'have-local-offer') {
        await peerConnection.setLocalDescription({ type: 'rollback' }).catch(() => undefined);
      }
      throw error;
    }
  }

  private async unpublishCameraTrack(): Promise<void> {
    const track = this.publishedCameraTrack;
    if (!track) return;
    const sender = this.peerConnection?.getSenders().find((item) => item.track?.id === track.id);
    try {
      const result = await this.api<{ sessionDescription?: SessionDescriptionPayload }>('unpublish-camera');
      if (result.sessionDescription) await this.applyRemoteOffer(result.sessionDescription);
    } finally {
      if (sender) this.peerConnection?.removeTrack(sender);
      this.publishedCameraTrack = null;
    }
  }

  private async replacePublishedVideoTrackNow(newTrack: MediaStreamTrack, preset?: VideoQualityPreset): Promise<MediaStreamTrack> {
    if (!this.peerConnection || !this.localStream) {
      throw new Error('Publicação Cloudflare ativa não encontrada.');
    }
    if (newTrack.kind !== 'video') {
      throw new Error('A nova fonte precisa fornecer uma track de vídeo.');
    }

    const currentTrack = this.localStream.getVideoTracks()[0];
    if (!currentTrack) throw new Error('Track de vídeo atual não encontrada.');
    const sender = this.peerConnection.getSenders().find((item) => item.track?.id === currentTrack.id)
      || this.peerConnection.getSenders().find((item) => item.track?.kind === 'video');
    if (!sender) throw new Error('Sender de vídeo ativo não encontrado.');

    if (preset) this.currentVideoPreset = preset;
    await sender.replaceTrack(newTrack);
    await this.applyVideoPolicy(sender, newTrack);
    this.localStream.removeTrack(currentTrack);
    this.localStream.addTrack(newTrack);
    return currentTrack;
  }

  private async subscribeToParticipantNow(participantId: string, cameraOnly = false): Promise<void> {
    if (this.currentlySubscribedParticipantId === participantId) {
      if (this.currentSubscriptionCameraOnly === cameraOnly) return;
      await this.syncSubscriptionModeNow(participantId, cameraOnly);
      return;
    }
    if (this.currentlySubscribedParticipantId) {
      await this.unsubscribeFromParticipantNow(this.currentlySubscribedParticipantId, false, 'switch-target');
    }
    await this.subscribeOnce(participantId, true, 0, cameraOnly);
  }

  private async refreshSubscriptionNow(participantId: string): Promise<void> {
    if (this.currentlySubscribedParticipantId !== participantId) return;
    await this.syncSubscriptionModeNow(participantId, this.currentSubscriptionCameraOnly);
  }

  private async syncSubscriptionModeNow(participantId: string, cameraOnly: boolean): Promise<void> {
    const previousMode = this.currentSubscriptionCameraOnly;
    try {
      for (const phase of ['close', 'subscribe'] as const) {
        const result = await this.api<{
          sessionDescription?: SessionDescriptionPayload;
          remoteMids: string[];
          remoteTrackSources: Record<string, 'screen' | 'camera' | 'audio'>;
        }>('subscription-mode', { targetParticipantId: participantId, cameraOnly, phase });
        const keptMids = new Set(result.remoteMids);
        const affected = new Set<'screen' | 'camera'>();
        for (const transceiver of this.peerConnection?.getTransceivers() || []) {
          const mid = transceiver.mid;
          if (!mid || !this.remoteTrackSources.has(mid) || keptMids.has(mid)) continue;
          const source = this.remoteTrackSources.get(mid) === 'camera' ? 'camera' : 'screen';
          const streams = source === 'camera' ? this.remoteCameraStreams : this.remoteStreams;
          const stream = streams.get(participantId);
          const track = transceiver.receiver.track;
          if (stream?.getTracks().some((item) => item.id === track.id)) {
            track.onended = null;
            track.stop();
            stream.removeTrack(track);
            affected.add(source);
          }
        }
        for (const source of affected) {
          const streams = source === 'camera' ? this.remoteCameraStreams : this.remoteStreams;
          const stream = streams.get(participantId);
          if (!stream || !stream.getTracks().length) {
            streams.delete(participantId);
            this.callbacks?.onRemoteTrackUnsubscribed(participantId, source);
          }
        }
        this.remoteMids = result.remoteMids;
        this.remoteTrackSources = new Map(Object.entries(result.remoteTrackSources));
        // Incoming screen tracks must be classified as screen during the upgrade.
        this.currentSubscriptionCameraOnly = cameraOnly;
        await this.applyRemoteOffer(result.sessionDescription);
      }
      this.watchRemoteVideoStartup(participantId, this.subscriptionGeneration);
    } catch (error) {
      this.currentSubscriptionCameraOnly = previousMode;
      if (error instanceof RealtimeApiError && error.code === 'SUBSCRIPTION_CHANGED') {
        await this.unsubscribeFromParticipantNow(participantId);
        await this.subscribeOnce(participantId, true, 0, cameraOnly);
        return;
      }
      throw error;
    }
  }

  private async applyRemoteOffer(sessionDescription?: SessionDescriptionPayload): Promise<void> {
    if (!sessionDescription) return;
    if (sessionDescription.type !== 'offer') throw new Error('Oferta WebRTC remota inválida.');
    if (!this.peerConnection) throw new Error('PeerConnection Cloudflare indisponível.');
    await this.peerConnection.setRemoteDescription(sessionDescription);
    const answer = await this.peerConnection.createAnswer();
    await this.peerConnection.setLocalDescription(answer);
    await waitForIceGathering(this.peerConnection);
    if (!this.peerConnection.localDescription) throw new Error('Resposta WebRTC local ausente.');
    await this.api('renegotiate', { sessionDescription: toPayload(this.peerConnection.localDescription) });
  }

  private async subscribeOnce(participantId: string, allowSessionRetry: boolean, recoveryRetry = 0, cameraOnly = false): Promise<void> {
    const previous = this.currentlySubscribedParticipantId;
    if (previous && previous !== participantId) {
      if (DEV) console.log('[CLOUDFLARE][SWITCH_TARGET]', { previousParticipantId: previous, nextParticipantId: participantId, generation: this.subscriptionGeneration + 1 });
      await this.unsubscribeFromParticipantNow(previous, false, 'switch-target');
      if (DEV) console.log('[CLOUDFLARE][SWITCH_OLD_TARGET_CLOSED]', { previousParticipantId: previous });
    }
    await this.connectNow();
    if (!this.peerConnection) throw new Error('PeerConnection Cloudflare indisponível.');
    const generation = ++this.subscriptionGeneration;
    this.currentlySubscribedParticipantId = participantId;
    this.currentSubscriptionCameraOnly = cameraOnly;
    this.remoteStreams.delete(participantId);
    this.remoteCameraStreams.delete(participantId);
    this.callbacks?.onRemoteTrackUnsubscribed(participantId);
    if (DEV) console.log('[CLOUDFLARE][SUBSCRIBE_REQUEST]', { callerParticipantId: this.participantId, targetParticipantId: participantId, roomId: this.roomId, sessionId: this.sessionId, generation });
    try {
      const result = await this.api<{
        sessionDescription: SessionDescriptionPayload;
        remoteMids: string[];
        remoteTrackSources?: Record<string, 'screen' | 'camera' | 'audio'>;
      }>('subscribe', { targetParticipantId: participantId, cameraOnly });
      if (generation !== this.subscriptionGeneration || participantId !== this.currentlySubscribedParticipantId) {
        if (DEV) console.log('[CLOUDFLARE][STALE_OPERATION_IGNORED]', { operation: 'subscribe', participantId, operationGeneration: generation, currentGeneration: this.subscriptionGeneration });
        await this.api('unsubscribe').catch(() => undefined);
        return;
      }
      this.remoteMids = result.remoteMids || [];
      this.remoteTrackSources = new Map(Object.entries(result.remoteTrackSources || {}));
      await this.applyRemoteOffer(result.sessionDescription);
      this.watchRemoteVideoStartup(participantId, generation);
    } catch (error) {
      const transientTargetError = error instanceof RealtimeApiError
        && ['TARGET_STREAM_RECOVERING', 'CLOUDFLARE_SDP_MISSING', 'empty_track_error'].includes(error.code || '');
      const retryLimit = error instanceof RealtimeApiError && error.code === 'TARGET_STREAM_RECOVERING' ? 5 : 2;
      if (transientTargetError && recoveryRetry < retryLimit) {
        const delayMs = Math.min(1_000, 250 * (2 ** recoveryRetry));
        if (DEV) console.log('[CLOUDFLARE][TARGET_RECOVERY_WAIT]', { targetParticipantId: participantId, attempt: recoveryRetry + 1, delayMs });
        await new Promise<void>((resolve) => window.setTimeout(resolve, delayMs));
        if (generation !== this.subscriptionGeneration || participantId !== this.currentlySubscribedParticipantId) return;
        return this.subscribeOnce(participantId, allowSessionRetry, recoveryRetry + 1, cameraOnly);
      }
      if (generation === this.subscriptionGeneration) {
        await this.api('unsubscribe').catch(() => undefined);
        this.currentlySubscribedParticipantId = null;
        this.currentSubscriptionCameraOnly = false;
        this.callbacks?.onSubscriptionFailed?.(participantId, error instanceof Error ? error : new Error(String(error)), cameraOnly);
      }
      if (error instanceof RealtimeApiError && error.status === 410) await this.discardMediaSession('cloudflare-session-disconnected');
      throw error;
    }
  }

  private async remoteVideoHasFrames(source: 'screen' | 'camera'): Promise<boolean> {
    const receivers = this.peerConnection?.getTransceivers().filter((transceiver) =>
      transceiver.mid && this.remoteTrackSources.get(transceiver.mid) === source
      && transceiver.receiver.track.kind === 'video' && transceiver.receiver.track.readyState === 'live') || [];
    for (const transceiver of receivers) {
      const stats = await transceiver.receiver.getStats();
      let hasFrames = false;
      stats.forEach((stat) => {
        if (stat.type !== 'inbound-rtp' || stat.isRemote) return;
        if (stat.trackIdentifier && stat.trackIdentifier !== transceiver.receiver.track.id) return;
        if (stat.mid !== undefined && stat.mid !== transceiver.mid) return;
        if (typeof stat.framesDecoded === 'number' && stat.framesDecoded > 0) hasFrames = true;
      });
      if (hasFrames) return true;
    }
    return false;
  }

  private watchRemoteVideoStartup(participantId: string, generation: number, attempted = new Set<string>()): void {
    this.clearSubscriptionTimeout();
    this.subscriptionTimeout = setTimeout(() => {
      void this.mediaOperations.run(async () => {
        if (generation !== this.subscriptionGeneration || participantId !== this.currentlySubscribedParticipantId) return;
        const sources = new Set([...this.remoteTrackSources.values()].filter((source): source is 'screen' | 'camera' => source !== 'audio'));
        let recovered = false;
        for (const source of sources) {
          const hasFrames = await this.remoteVideoHasFrames(source);
          if (generation !== this.subscriptionGeneration || participantId !== this.currentlySubscribedParticipantId) return;
          if (hasFrames) continue;
          if (attempted.has(source)) {
            this.callbacks?.onSubscriptionFailed?.(participantId, new Error(`O vídeo de ${source === 'camera' ? 'câmera' : 'tela'} não começou a chegar. Tente novamente.`), source === 'camera');
            continue;
          }
          attempted.add(source);
          try {
            await this.retryRemoteVideoNow(participantId, source);
            recovered = true;
          } catch (error) {
            this.callbacks?.onSubscriptionFailed?.(participantId, error instanceof Error ? error : new Error(String(error)), source === 'camera');
          }
        }
        if (recovered && generation === this.subscriptionGeneration) this.watchRemoteVideoStartup(participantId, generation, attempted);
      }).catch((error) => {
        if (!(error instanceof MediaOperationCancelledError)) this.callbacks?.onError(error instanceof Error ? error : new Error(String(error)));
      });
    }, 8_000);
  }

  private async retryRemoteVideoNow(participantId: string, source: 'screen' | 'camera'): Promise<void> {
    if (participantId !== this.currentlySubscribedParticipantId) return;
    for (const phase of ['close', 'subscribe'] as const) {
      const result = await this.api<{
        sessionDescription?: SessionDescriptionPayload;
        remoteMids: string[];
        remoteTrackSources: Record<string, 'screen' | 'camera' | 'audio'>;
      }>('refresh-video', { targetParticipantId: participantId, source, phase });
      if (phase === 'close') {
        const streams = source === 'camera' ? this.remoteCameraStreams : this.remoteStreams;
        const stream = streams.get(participantId);
        stream?.getVideoTracks().forEach((track) => { track.onended = null; track.stop(); stream.removeTrack(track); });
        // Keep the other source and any screen audio alive.
        if (stream && stream.getTracks().length === 0) streams.delete(participantId);
      }
      this.remoteMids = result.remoteMids;
      this.remoteTrackSources = new Map(Object.entries(result.remoteTrackSources));
      await this.applyRemoteOffer(result.sessionDescription);
    }
  }

  private async unsubscribeFromParticipantNow(participantId: string, invalidate = true, reason: CleanupReason = 'viewer-close'): Promise<void> {
    const isCurrent = participantId === this.currentlySubscribedParticipantId;
    if (invalidate && isCurrent) this.subscriptionGeneration++;
    if (DEV) console.log('[CLOUDFLARE][UNSUBSCRIBE_REQUEST]', { participantId, sessionId: this.sessionId, generation: this.subscriptionGeneration, reason });
    if (isCurrent) {
      this.clearSubscriptionTimeout();
      const result = await this.api<{ sessionDescription?: SessionDescriptionPayload }>('unsubscribe').catch((error) => {
        if (DEV) console.warn('[CLOUDFLARE][UNSUBSCRIBE_FAILED]', error);
        return null;
      });
      if (result?.sessionDescription) await this.applyRemoteOffer(result.sessionDescription);
    }
    const stream = this.remoteStreams.get(participantId);
    const cameraStream = this.remoteCameraStreams.get(participantId);
    const removedVideoTracks = stream?.getVideoTracks().length || 0;
    const removedAudioTracks = stream?.getAudioTracks().length || 0;
    stream?.getTracks().forEach((track) => track.stop());
    cameraStream?.getTracks().forEach((track) => track.stop());
    this.remoteStreams.delete(participantId);
    this.remoteCameraStreams.delete(participantId);
    if (isCurrent) {
      this.remoteTrackSources.clear();
      this.remoteMids = [];
      this.currentlySubscribedParticipantId = null;
    }
    if (this.currentlySubscribedParticipantId === null) this.currentSubscriptionCameraOnly = false;
    this.callbacks?.onRemoteTrackUnsubscribed(participantId);
    if (DEV) console.log('[CLOUDFLARE][REMOTE_MEDIA_CLEARED]', { participantId, removedVideoTracks, removedAudioTracks, reason });
  }

  private async unsubscribeAllNow(): Promise<void> {
    const target = this.currentlySubscribedParticipantId;
    if (target) await this.unsubscribeFromParticipantNow(target);
    else {
      for (const stream of this.remoteStreams.values()) stream.getTracks().forEach((track) => track.stop());
      for (const stream of this.remoteCameraStreams.values()) stream.getTracks().forEach((track) => track.stop());
      this.remoteStreams.clear();
      this.remoteCameraStreams.clear();
      this.remoteTrackSources.clear();
    }
  }

  private async unpublishAllTracksNow(): Promise<void> {
    if (!this.localStream) {
      this.publicationConfirmed = false;
      this.recoveryPending = false;
      return;
    }
    if (DEV) console.log('[CLOUDFLARE][STOP_PUBLISH_REQUEST]', { participantId: this.participantId, sessionId: this.sessionId, watchingParticipantId: this.currentlySubscribedParticipantId });
    const result = await this.api<{ sessionDescription?: SessionDescriptionPayload }>('unpublish');
    if (result.sessionDescription) await this.applyRemoteOffer(result.sessionDescription);
    if (this.peerConnection) {
      for (const sender of this.peerConnection.getSenders()) {
        if (sender.track && this.localStream.getTracks().some((track) => track.id === sender.track?.id)) {
          this.peerConnection.removeTrack(sender);
        }
      }
    }
    this.localStream = null;
    this.publicationConfirmed = false;
    this.recoveryPending = false;
    if (DEV) console.log('[CLOUDFLARE][STOP_PUBLISH_COMPLETE]', { participantId: this.participantId, stillWatchingParticipantId: this.currentlySubscribedParticipantId });
  }

  async disconnect(): Promise<void> {
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
    this.desiredCameraTrack = null;
    this.sessionGeneration++;
    this.mediaOperations.invalidate();
    this.apiRequests.forEach((controller) => controller.abort());
    this.intentionalClose = true;
    this.subscriptionGeneration++;
    this.clearSubscriptionTimeout();
    this.remoteStreams.forEach((stream) => stream.getTracks().forEach((track) => track.stop()));
    this.remoteCameraStreams.forEach((stream) => stream.getTracks().forEach((track) => track.stop()));
    this.remoteStreams.clear();
    this.remoteCameraStreams.clear();
    this.remoteTrackSources.clear();
    this.peerConnection?.close();
    this.peerConnection = null;
    this.sessionId = null;
    this.currentlySubscribedParticipantId = null;
    this.currentSubscriptionCameraOnly = false;
    this.remoteMids = [];
    this.localStream = null;
    this.publishedCameraTrack = null;
    this.publicationConfirmed = false;
    this.recoveryPending = false;
    this.callbacks?.onConnectionStateChanged('closed');
    const cleanup = this.api('disconnect').catch(() => undefined);
    await this.mediaOperations.run(async () => { await cleanup; });
  }

  private async recoverNow(): Promise<void> {
    if (this.recovering || this.intentionalClose) return;
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
    this.recovering = true;
    const generation = this.sessionGeneration;
    const localStream = this.localStream;
    const cameraTrack = this.desiredCameraTrack?.readyState === 'live' ? this.desiredCameraTrack : this.publishedCameraTrack;
    if (cameraTrack) this.callbacks?.onCameraPublicationChanged?.(false);
    const target = this.currentlySubscribedParticipantId;
    const cameraOnly = this.currentSubscriptionCameraOnly;
    const oldSessionId = this.sessionId;
    const attempt = ++this.reconnectAttempt;
    if (DEV) console.log('[CLOUDFLARE][RECONNECT_ATTEMPT]', { attempt, delayMs: 0, generation: this.subscriptionGeneration });
    try {
      this.intentionalClose = true;
      await this.api('disconnect').catch(() => undefined);
      if (generation !== this.sessionGeneration) throw new MediaOperationCancelledError();
      this.peerConnection?.close();
      this.peerConnection = null;
      this.sessionId = null;
      this.currentlySubscribedParticipantId = null;
      this.remoteStreams.clear();
      this.remoteCameraStreams.clear();
      this.remoteTrackSources.clear();
      this.publishedCameraTrack = null;
      this.localStream = null;
      this.intentionalClose = false;
      await this.connectNow();
      if (DEV) console.log('[CLOUDFLARE][RECONNECT_SESSION_CREATED]', { oldSessionId, newSessionId: this.sessionId });
      if (localStream) {
        await this.api('restore-publication', { announce: false });
        if (DEV) console.log('[CLOUDFLARE][RECONNECT_REPUBLISH]', { video: localStream.getVideoTracks().length > 0, audio: localStream.getAudioTracks().length > 0 });
        await this.publishStreamNow(localStream);
      }
      if (cameraTrack?.readyState === 'live') await this.setCameraTrackNow(cameraTrack);
      if (localStream) await this.api('announce-recovered-publication');
      if (target) {
        await this.subscribeToParticipantNow(target, cameraOnly).catch((error) => this.callbacks?.onError(error instanceof Error ? error : new Error(String(error))));
      }
      else if (DEV) console.log('[CLOUDFLARE][RECONNECT_IDLE]', { remoteTracksRequested: 0 });
      this.recoveryPending = false;
      if (DEV) console.log('[CLOUDFLARE][RECONNECT_COMPLETE]', { isPublishing: Boolean(this.localStream), watchingParticipantId: this.currentlySubscribedParticipantId });
    } catch (error) {
      if (generation !== this.sessionGeneration) throw error;
      if (localStream || cameraTrack) {
        await this.api('abandon-publication').catch(() => undefined);
        this.peerConnection?.close();
        this.peerConnection = null;
        this.sessionId = null;
        this.localStream = null;
        this.publishedCameraTrack = null;
        this.publicationConfirmed = false;
        this.recoveryPending = false;
        this.callbacks?.onPublicationRecoveryFailed?.(error instanceof Error ? error : new Error(String(error)), { screen: Boolean(localStream), camera: Boolean(cameraTrack) });
      }
      throw error;
    } finally {
      this.recovering = false;
    }
  }

  private async discardMediaSession(reason: string): Promise<void> {
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
    const generation = this.sessionGeneration;
    if (DEV) console.log('[CLOUDFLARE][SESSION_INVALIDATED]', { participantId: this.participantId, roomId: this.roomId, sessionId: this.sessionId, reason, connectionState: this.peerConnection?.connectionState, signalingState: this.peerConnection?.signalingState });
    await this.api('disconnect').catch(() => undefined);
    if (generation !== this.sessionGeneration) throw new MediaOperationCancelledError();
    this.peerConnection?.close();
    this.peerConnection = null;
    this.sessionId = null;
    this.localStream = null;
    this.publishedCameraTrack = null;
    this.publicationConfirmed = false;
    this.recoveryPending = false;
    this.currentlySubscribedParticipantId = null;
    this.remoteStreams.forEach((remoteStream, participantId) => {
      remoteStream.getTracks().forEach((track) => track.stop());
      this.callbacks?.onRemoteTrackUnsubscribed(participantId);
    });
    this.remoteCameraStreams.forEach((remoteStream, participantId) => {
      remoteStream.getTracks().forEach((track) => track.stop());
      this.callbacks?.onRemoteTrackUnsubscribed(participantId, 'camera');
    });
    this.remoteStreams.clear();
    this.remoteCameraStreams.clear();
    this.remoteTrackSources.clear();
    this.remoteMids = [];
    this.sessionNeedsReplacement = true;
  }

  private removeRemoteTrack(participantId: string, trackId: string, source: 'screen' | 'camera'): void {
    const streamMap = source === 'camera' ? this.remoteCameraStreams : this.remoteStreams;
    const stream = streamMap.get(participantId);
    const track = stream?.getTracks().find((item) => item.id === trackId);
    if (stream && track) stream.removeTrack(track);
    if (!stream || stream.getTracks().length === 0) {
      streamMap.delete(participantId);
      this.callbacks?.onRemoteTrackUnsubscribed(participantId, source);
    }
  }

  private clearSubscriptionTimeout(): void {
    if (this.subscriptionTimeout) clearTimeout(this.subscriptionTimeout);
    this.subscriptionTimeout = null;
  }

  private async applyVideoPolicy(sender: RTCRtpSender, track: MediaStreamTrack): Promise<void> {
    try {
      await applyVideoEncodingPolicy(sender, track, this.currentVideoPreset);
    } catch (error) {
      // Keep publishing on Chromium versions that reject optional encoding parameters.
      console.warn('[CLOUDFLARE] Video encoding policy could not be fully applied:', error);
    }
  }

  async getInboundMediaStats(): Promise<{ participantId: string | null; videoBytesReceived: number; videoFramesDecoded: number; audioBytesReceived: number; videoTracks: number; audioTracks: number; audioPacketsLost: number; audioJitterMs: number; audioJitterBufferMs: number; concealedSamples: number }> {
    let videoBytesReceived = 0;
    let videoFramesDecoded = 0;
    let audioBytesReceived = 0;
    let videoTracks = 0;
    let audioTracks = 0;
    let audioPacketsLost = 0;
    let audioJitterMs = 0;
    let audioJitterBufferMs = 0;
    let concealedSamples = 0;
    if (this.peerConnection) {
      const report = await this.peerConnection.getStats();
      report.forEach((stat) => {
        if (stat.type !== 'inbound-rtp' || stat.isRemote || typeof stat.bytesReceived !== 'number') return;
        if (stat.kind === 'video' || stat.mediaType === 'video') {
          videoTracks++;
          videoBytesReceived += stat.bytesReceived;
          videoFramesDecoded += typeof stat.framesDecoded === 'number' ? stat.framesDecoded : 0;
        } else if (stat.kind === 'audio' || stat.mediaType === 'audio') {
          audioTracks++;
          audioBytesReceived += stat.bytesReceived;
          audioPacketsLost += typeof stat.packetsLost === 'number' ? stat.packetsLost : 0;
          audioJitterMs = Math.max(audioJitterMs, typeof stat.jitter === 'number' ? stat.jitter * 1000 : 0);
          concealedSamples += typeof stat.concealedSamples === 'number' ? stat.concealedSamples : 0;
          if (typeof stat.jitterBufferDelay === 'number' && typeof stat.jitterBufferEmittedCount === 'number' && stat.jitterBufferEmittedCount > 0) {
            audioJitterBufferMs = Math.max(audioJitterBufferMs, stat.jitterBufferDelay / stat.jitterBufferEmittedCount * 1000);
          }
        }
      });
    }
    return { participantId: this.currentlySubscribedParticipantId, videoBytesReceived, videoFramesDecoded, audioBytesReceived, videoTracks, audioTracks, audioPacketsLost, audioJitterMs, audioJitterBufferMs, concealedSamples };
  }

  get connected(): boolean {
    return Boolean(this.peerConnection && this.sessionId && this.peerConnection.connectionState !== 'closed' && this.peerConnection.connectionState !== 'failed');
  }

  get isConnecting(): boolean {
    return this.connectingPromise !== null;
  }
}

export const cloudflareRealtimeService = new CloudflareRealtimeService();
