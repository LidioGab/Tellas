export interface ParticipantMediaSession {
  participantId: string;
  roomId: string;
  cloudflareSessionId: string;
  createdAt: number;
}

export interface ActiveCloudflareStream {
  participantId: string;
  roomId: string;
  cloudflareSessionId: string;
  videoTrackId: string;
  videoMid: string;
  audioTrackId: string | null;
  audioMid: string | null;
}

export interface ActiveCloudflareCamera {
  ready?: boolean;
  participantId: string;
  roomId: string;
  cloudflareSessionId: string;
  trackId: string;
  mid: string;
}

export interface ActiveSubscription {
  viewerParticipantId: string;
  targetParticipantId: string;
  roomId: string;
  remoteMids: string[];
  remoteTrackSources: Record<string, 'screen' | 'camera' | 'audio'>;
  cameraOnly?: boolean;
}

const DEV = process.env.NODE_ENV !== 'production';

class CloudflareSessionRegistry {
  private readonly sessions = new Map<string, ParticipantMediaSession>();
  private readonly streams = new Map<string, ActiveCloudflareStream>();
  private readonly cameras = new Map<string, ActiveCloudflareCamera>();
  private readonly subscriptions = new Map<string, ActiveSubscription>();
  private readonly pendingSubscriptions = new Set<string>();
  private subscriptionChangeListener: ((roomId: string, targetParticipantId: string) => void) | null = null;

  setSubscriptionChangeListener(listener: ((roomId: string, targetParticipantId: string) => void) | null): void {
    this.subscriptionChangeListener = listener;
  }

  getViewerParticipantIds(targetParticipantId: string): string[] {
    return Array.from(this.subscriptions.values())
      .filter((subscription) => subscription.targetParticipantId === targetParticipantId && !subscription.cameraOnly)
      .map((subscription) => subscription.viewerParticipantId);
  }

  getStats(): { sessions: number; streams: number; subscriptions: number } {
    return {
      sessions: this.sessions.size,
      streams: this.streams.size,
      subscriptions: this.subscriptions.size,
    };
  }

  setSession(session: ParticipantMediaSession): void {
    this.sessions.set(session.participantId, session);
    if (DEV) console.log('[CLOUDFLARE][SESSION_REGISTRY_SET]', {
      participantId: session.participantId,
      roomId: session.roomId,
      sessionId: session.cloudflareSessionId,
    });
  }

  getSession(participantId: string): ParticipantMediaSession | undefined {
    return this.sessions.get(participantId);
  }

  setStream(stream: ActiveCloudflareStream): void {
    this.streams.set(stream.participantId, stream);
    if (DEV) {
      console.log('[CLOUDFLARE][ACTIVE_STREAM_SET]', {
        participantId: stream.participantId,
        roomId: stream.roomId,
        publisherSessionId: stream.cloudflareSessionId,
        videoTrackId: stream.videoTrackId,
        audioTrackId: stream.audioTrackId,
      });
    }
  }

  getStream(participantId: string): ActiveCloudflareStream | undefined {
    return this.streams.get(participantId);
  }

  setCamera(camera: ActiveCloudflareCamera): void {
    this.cameras.set(camera.participantId, camera);
    if (DEV) console.log('[CLOUDFLARE][CAMERA_TRACK_SET]', {
      participantId: camera.participantId,
      roomId: camera.roomId,
      sessionId: camera.cloudflareSessionId,
      trackId: camera.trackId,
      mid: camera.mid,
    });
  }

  getCamera(participantId: string): ActiveCloudflareCamera | undefined {
    return this.cameras.get(participantId);
  }

  getCameraParticipantIds(roomId: string): string[] {
    return Array.from(this.cameras.values())
      .filter((camera) => camera.roomId === roomId && camera.ready !== false)
      .map((camera) => camera.participantId);
  }

  removeCamera(participantId: string): ActiveCloudflareCamera | undefined {
    const camera = this.cameras.get(participantId);
    this.cameras.delete(participantId);
    return camera;
  }

  removeStream(participantId: string, reason = 'explicit-cleanup'): void {
    const stream = this.streams.get(participantId);
    this.streams.delete(participantId);
    if (DEV && stream) {
      console.log('[CLOUDFLARE][ACTIVE_STREAM_DELETE]', { participantId, roomId: stream.roomId, reason });
    }
  }

  setSubscription(subscription: ActiveSubscription): void {
    this.pendingSubscriptions.delete(subscription.viewerParticipantId);
    this.subscriptions.set(subscription.viewerParticipantId, subscription);
    this.subscriptionChangeListener?.(subscription.roomId, subscription.targetParticipantId);
  }

  beginSubscription(viewerParticipantId: string): boolean {
    if (this.subscriptions.has(viewerParticipantId) || this.pendingSubscriptions.has(viewerParticipantId)) return false;
    this.pendingSubscriptions.add(viewerParticipantId);
    return true;
  }

  endPendingSubscription(viewerParticipantId: string): void {
    this.pendingSubscriptions.delete(viewerParticipantId);
  }

  getSubscription(viewerParticipantId: string): ActiveSubscription | undefined {
    return this.subscriptions.get(viewerParticipantId);
  }

  removeSubscription(viewerParticipantId: string): void {
    const subscription = this.subscriptions.get(viewerParticipantId);
    this.pendingSubscriptions.delete(viewerParticipantId);
    this.subscriptions.delete(viewerParticipantId);
    if (subscription) this.subscriptionChangeListener?.(subscription.roomId, subscription.targetParticipantId);
  }

  removeParticipant(participantId: string, reason = 'disconnect'): void {
    const session = this.sessions.get(participantId);
    const wasPublisher = this.streams.has(participantId);
    const hadCamera = this.cameras.has(participantId);
    const hadViewers = Array.from(this.subscriptions.values())
      .some((subscription) => subscription.targetParticipantId === participantId);
    if (DEV && session) console.log('[CLOUDFLARE][SESSION_REGISTRY_DELETE]', {
      participantId,
      roomId: session.roomId,
      sessionId: session.cloudflareSessionId,
      reason,
    });
    this.sessions.delete(participantId);
    this.streams.delete(participantId);
    this.cameras.delete(participantId);
    const ownSubscription = this.subscriptions.get(participantId);
    this.subscriptions.delete(participantId);
    this.pendingSubscriptions.delete(participantId);
    for (const [viewerId, subscription] of this.subscriptions) {
      if (subscription.targetParticipantId === participantId) this.subscriptions.delete(viewerId);
    }
    if (ownSubscription) this.subscriptionChangeListener?.(ownSubscription.roomId, ownSubscription.targetParticipantId);
    if (session && (wasPublisher || hadViewers)) {
      this.subscriptionChangeListener?.(session.roomId, participantId);
    }
    if (session && hadCamera) {
      this.subscriptionChangeListener?.(session.roomId, participantId);
    }
  }

  reset(): void {
    this.sessions.clear();
    this.streams.clear();
    this.cameras.clear();
    this.subscriptions.clear();
    this.pendingSubscriptions.clear();
  }
}

export const cloudflareSessionRegistry = new CloudflareSessionRegistry();
