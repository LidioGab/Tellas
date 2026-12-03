import * as crypto from 'crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { verifySessionToken, type SessionPayload } from '../auth/session';
import { abandonActivePublication, getRoom, notifyCameraTrackChanged, restoreActivePublication } from '../socket/signaling';
import { checkRateLimit } from '../security/rateLimiter';
import {
  CloudflareRealtimeError,
  type CloudflareRealtimeApi,
  type CloudflareSessionDescription,
  type CloudflareTracksResponse,
} from '../media/cloudflareRealtimeClient';
import { cloudflareSessionRegistry } from '../media/cloudflareSessionRegistry';
import { logInstanceEvent } from '../observability/instance';
import { resolvePublishAuthorization } from '../media/publishAuthorization';

interface AuthenticatedMediaRequest {
  session: SessionPayload;
  room: NonNullable<ReturnType<typeof getRoom>>;
}

interface LocalTrackInput {
  mid: string;
  kind: 'video' | 'audio';
}
export const REALTIME_SDP_BODY_LIMIT = 128 * 1024;
export const REALTIME_SDP_MAX_LENGTH = 120 * 1024;
const DEV = process.env.NODE_ENV !== 'production';
const devLog = (event: string, fields: Record<string, unknown>): void => {
  if (DEV) console.log(`[CLOUDFLARE][${event}]`, fields);
};

const isSessionDescription = (value: unknown): value is CloudflareSessionDescription => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<CloudflareSessionDescription>;
  return (candidate.type === 'offer' || candidate.type === 'answer')
    && typeof candidate.sdp === 'string'
    && candidate.sdp.length > 0
    && candidate.sdp.length <= REALTIME_SDP_MAX_LENGTH;
};

async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<AuthenticatedMediaRequest | null> {
  const authHeader = request.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    devLog('AUTHORIZATION_REJECTED', { reason: 'NOT_AUTHENTICATED', operation: request.url });
    reply.status(401).send({ error: 'Token de sessão ausente.', code: 'UNAUTHORIZED_MISSING_SESSION' });
    return null;
  }
  const session = await verifySessionToken(authHeader.slice(7).trim());
  if (!session) {
    devLog('AUTHORIZATION_REJECTED', { reason: 'INVALID_SESSION', operation: request.url });
    reply.status(401).send({ error: 'Token de sessão inválido ou expirado.', code: 'UNAUTHORIZED_INVALID_SESSION' });
    return null;
  }
  const room = getRoom(session.roomId);
  if (!room) {
    logInstanceEvent('ROOM_LOOKUP_FAILED', {
      operation: request.url,
      roomId: session.roomId,
      participantId: session.participantId,
    });
    devLog('AUTHORIZATION_REJECTED', { reason: 'NOT_IN_ROOM', participantId: session.participantId, roomId: session.roomId });
    reply.status(404).send({ error: 'Sala não encontrada.', code: 'ROOM_NOT_FOUND' });
    return null;
  }
  const member = room.members.get(session.participantId);
  if (!member) {
    devLog('AUTHORIZATION_REJECTED', { reason: 'NOT_IN_ROOM', participantId: session.participantId, roomId: session.roomId });
    reply.status(403).send({ error: 'Participante não pertence à sala.', code: 'PARTICIPANT_NOT_IN_ROOM' });
    return null;
  }
  const rate = checkRateLimit(`participant:${session.participantId}:realtime`, 50, 60_000);
  if (!rate.allowed) {
    devLog('RATE_LIMIT_BLOCKED', { participantId: session.participantId, operation: request.url });
    reply.header('Retry-After', String(rate.retryAfterSec || 1));
    reply.status(429).send({ error: 'Muitas operações de mídia.', code: 'RATE_LIMITED' });
    return null;
  }
  return { session, room };
}

function sendCloudflareError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof CloudflareRealtimeError) {
    return reply.status(error.status).send({ error: error.message, code: error.code });
  }
  return reply.status(500).send({ error: 'Falha interna no transporte de mídia.', code: 'REALTIME_INTERNAL_ERROR' });
}

function ownedSession(participantId: string, roomId: string) {
  const mediaSession = cloudflareSessionRegistry.getSession(participantId);
  return mediaSession?.roomId === roomId ? mediaSession : undefined;
}

export function registerRealtimeRoutes(app: FastifyInstance, client: CloudflareRealtimeApi): void {
  const sessionOperations = new Map<string, Promise<void>>();
  const runSessionOperation = async <T>(sessionId: string, operation: () => Promise<T>): Promise<T> => {
    const previous = sessionOperations.get(sessionId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    sessionOperations.set(sessionId, current);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (sessionOperations.get(sessionId) === current) sessionOperations.delete(sessionId);
    }
  };

  app.post<{ Body?: { forceNew?: boolean } }>('/api/realtime/session', async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const previous = ownedSession(auth.session.participantId, auth.session.roomId);
    const forceNew = request.body?.forceNew === true;
    const registryRoomId = cloudflareSessionRegistry.getSession(auth.session.participantId)?.roomId || null;
    const roomAffinityMatches = !registryRoomId || registryRoomId === auth.session.roomId;
    devLog('ROOM_AFFINITY', {
      participantId: auth.session.participantId,
      tellasRoomId: auth.session.roomId,
      registryRoomId,
      appCurrentRoomId: auth.room.roomId,
      matches: roomAffinityMatches,
    });
    if (!roomAffinityMatches) devLog('ROOM_AFFINITY_MISMATCH', { participantId: auth.session.participantId, tellasRoomId: auth.session.roomId, registryRoomId });
    if (previous && !forceNew) return reply.send({ sessionId: previous.cloudflareSessionId });

    if (previous && forceNew) {
      const stream = cloudflareSessionRegistry.getStream(auth.session.participantId);
      const camera = cloudflareSessionRegistry.getCamera(auth.session.participantId);
      const subscription = cloudflareSessionRegistry.getSubscription(auth.session.participantId);
      const staleMids = [
        ...(stream ? [stream.videoMid, ...(stream.audioMid ? [stream.audioMid] : [])] : []),
        ...(camera ? [camera.mid] : []),
        ...(subscription?.remoteMids || []),
      ];
      if (staleMids.length > 0) {
        await runSessionOperation(previous.cloudflareSessionId, () => client.closeTracks(previous.cloudflareSessionId, staleMids)).catch((error) => {
          devLog('STALE_SESSION_CLEANUP_FAILED', {
            participantId: auth.session.participantId,
            sessionId: previous.cloudflareSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      cloudflareSessionRegistry.removeParticipant(auth.session.participantId, 'force-new-session');
      devLog('STALE_SESSION_REPLACED', {
        participantId: auth.session.participantId,
        sessionId: previous.cloudflareSessionId,
      });
    }

    const startedAt = performance.now();
    try {
      devLog('SESSION_CREATE_REQUEST', {
        roomId: auth.session.roomId,
        participantId: auth.session.participantId,
        hasSessionDescription: false,
        hasExistingSession: false,
        peerConnectionState: 'not-created-backend',
      });
      const result = await client.createSession(`${auth.session.roomId}:${auth.session.participantId}`);
      cloudflareSessionRegistry.setSession({
        participantId: auth.session.participantId,
        roomId: auth.session.roomId,
        cloudflareSessionId: result.sessionId,
        createdAt: Date.now(),
      });
      devLog('SESSION_CREATED', {
        sessionId: result.sessionId,
        roomId: auth.session.roomId,
        participantId: auth.session.participantId,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      return reply.status(201).send({ sessionId: result.sessionId });
    } catch (error) {
      devLog('SESSION_CREATE_FAILED', {
        participantId: auth.session.participantId,
        roomId: auth.session.roomId,
        status: error instanceof CloudflareRealtimeError ? error.status : 500,
        errorCode: error instanceof CloudflareRealtimeError ? error.code : 'REALTIME_INTERNAL_ERROR',
        operation: error instanceof CloudflareRealtimeError ? error.operation : 'SESSION_CREATE_FAILED',
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      request.log.error({ err: error }, 'Cloudflare session creation failed');
      return sendCloudflareError(reply, error);
    }
  });

  app.post<{ Body: { sessionDescription?: unknown; tracks?: LocalTrackInput[] } }>('/api/realtime/publish', {
    bodyLimit: REALTIME_SDP_BODY_LIMIT,
  }, async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const mediaSession = ownedSession(auth.session.participantId, auth.session.roomId);
    if (!mediaSession) return reply.status(409).send({ error: 'Sessão de mídia ausente.', code: 'MEDIA_SESSION_REQUIRED' });
    if (!auth.session.canPublish) return reply.status(403).send({ error: 'Publicação não autorizada.', code: 'PUBLISH_FORBIDDEN' });
    const registeredStream = cloudflareSessionRegistry.getStream(auth.session.participantId);
    const publishMode = resolvePublishAuthorization({
      hasReservation: auth.room.reservedPublishers.has(auth.session.participantId),
      isActiveStreamer: auth.room.activeStreamers.has(auth.session.participantId),
      hasRegisteredStream: Boolean(registeredStream),
    });
    if (!publishMode) {
      return reply.status(409).send({ error: 'Reserva de transmissão ausente ou expirada.', code: 'STREAM_RESERVATION_REQUIRED' });
    }
    devLog('PUBLISH_AUTHORIZED', {
      participantId: auth.session.participantId,
      roomId: auth.session.roomId,
      mode: publishMode,
    });
    if (!isSessionDescription(request.body?.sessionDescription)) {
      return reply.status(400).send({ error: 'SDP inválido.', code: 'INVALID_SESSION_DESCRIPTION' });
    }
    const tracks = Array.isArray(request.body?.tracks) ? request.body.tracks : [];
    const video = tracks.filter((track) => track?.kind === 'video' && typeof track.mid === 'string');
    const audio = tracks.filter((track) => track?.kind === 'audio' && typeof track.mid === 'string');
    if (video.length !== 1 || audio.length > 1 || tracks.length !== video.length + audio.length) {
      return reply.status(400).send({ error: 'Apenas uma tela e um áudio de sistema são permitidos.', code: 'INVALID_LOCAL_TRACKS' });
    }

    const trackNames = new Map<string, string>();
    for (const track of tracks) trackNames.set(track.mid, crypto.randomUUID());
    try {
      const result = await runSessionOperation(mediaSession.cloudflareSessionId, () => client.addTracks(mediaSession.cloudflareSessionId, {
        sessionDescription: request.body.sessionDescription as CloudflareSessionDescription,
        tracks: tracks.map((track) => ({ location: 'local', mid: track.mid, trackName: trackNames.get(track.mid), kind: track.kind })),
      }));
      if (!result.sessionDescription) throw new CloudflareRealtimeError('Resposta SDP ausente.', 502, 'CLOUDFLARE_SDP_MISSING');
      const failed = result.tracks?.find((track) => track.errorCode);
      if (failed) throw new CloudflareRealtimeError(failed.errorDescription || 'Falha ao publicar track.', 502, failed.errorCode || 'TRACK_PUBLISH_FAILED');

      cloudflareSessionRegistry.setStream({
        participantId: auth.session.participantId,
        roomId: auth.session.roomId,
        cloudflareSessionId: mediaSession.cloudflareSessionId,
        videoTrackId: trackNames.get(video[0].mid)!,
        videoMid: video[0].mid,
        audioTrackId: audio[0] ? trackNames.get(audio[0].mid)! : null,
        audioMid: audio[0]?.mid || null,
      });
      for (const track of tracks) devLog('TRACK_PUBLISHED', {
        participantId: auth.session.participantId,
        roomId: auth.session.roomId,
        sessionId: mediaSession.cloudflareSessionId,
        kind: track.kind,
        trackId: trackNames.get(track.mid),
        mid: track.mid,
        location: 'local',
      });
      return reply.send({ sessionDescription: result.sessionDescription });
    } catch (error) {
      request.log.error({ err: error }, 'Cloudflare publish failed');
      return sendCloudflareError(reply, error);
    }
  });

  app.post<{ Body?: { announce?: boolean } }>('/api/realtime/restore-publication', async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const restored = restoreActivePublication(auth.session.roomId, auth.session.participantId, request.body?.announce !== false);
    if (!restored) return reply.status(403).send({ error: 'Publicação não pode ser recuperada nesta sala.', code: 'RECOVERY_NOT_AUTHORIZED' });
    return reply.send({ success: true });
  });

  app.post('/api/realtime/announce-recovered-publication', async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const announced = restoreActivePublication(auth.session.roomId, auth.session.participantId, true);
    if (!announced) return reply.status(403).send({ error: 'Publicação não pode ser anunciada nesta sala.', code: 'RECOVERY_NOT_AUTHORIZED' });
    return reply.send({ success: true });
  });

  app.post<{ Body: { sessionDescription?: unknown; mid?: string } }>('/api/realtime/publish-camera', {
    bodyLimit: REALTIME_SDP_BODY_LIMIT,
  }, async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const mediaSession = ownedSession(auth.session.participantId, auth.session.roomId);
    if (!mediaSession) return reply.status(409).send({ error: 'Sessão de mídia ausente.', code: 'MEDIA_SESSION_REQUIRED' });
    if (!auth.session.canPublish) {
      return reply.status(403).send({ error: 'Publicação da câmera não autorizada.', code: 'PUBLISH_FORBIDDEN' });
    }
    if (!isSessionDescription(request.body?.sessionDescription) || typeof request.body.mid !== 'string' || !request.body.mid) {
      return reply.status(400).send({ error: 'Oferta ou MID da câmera inválido.', code: 'INVALID_CAMERA_TRACK' });
    }

    // A failed or duplicated request must never tear down a healthy camera.
    if (cloudflareSessionRegistry.getCamera(auth.session.participantId)) {
      return reply.status(409).send({ error: 'J? existe uma c?mera publicada.', code: 'CAMERA_ALREADY_PUBLISHED' });
    }

    const trackId = crypto.randomUUID();
    try {
      const result = await runSessionOperation(mediaSession.cloudflareSessionId, () => client.addTracks(mediaSession.cloudflareSessionId, {
        sessionDescription: request.body.sessionDescription as CloudflareSessionDescription,
        tracks: [{ location: 'local', mid: request.body.mid, trackName: trackId, kind: 'video' }],
      }));
      if (!result.sessionDescription) throw new CloudflareRealtimeError('Resposta SDP da câmera ausente.', 502, 'CLOUDFLARE_SDP_MISSING');
      const failed = result.tracks?.find((track) => track.errorCode);
      if (failed) throw new CloudflareRealtimeError(failed.errorDescription || 'Falha ao publicar câmera.', 502, failed.errorCode || 'CAMERA_PUBLISH_FAILED');
      cloudflareSessionRegistry.setCamera({
        participantId: auth.session.participantId,
        roomId: auth.session.roomId,
        cloudflareSessionId: mediaSession.cloudflareSessionId,
        trackId,
        ready: false,
        mid: request.body.mid,
      });
      devLog('CAMERA_TRACK_PUBLISHED', { participantId: auth.session.participantId, roomId: auth.session.roomId, trackId, mid: request.body.mid });
      return reply.send({ sessionDescription: result.sessionDescription });
    } catch (error) {
      request.log.error({ err: error }, 'Cloudflare camera publish failed');
      return sendCloudflareError(reply, error);
    }
  });

  app.post<{ Body: { mid?: string } }>('/api/realtime/camera-ready', async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const session = ownedSession(auth.session.participantId, auth.session.roomId);
    const camera = cloudflareSessionRegistry.getCamera(auth.session.participantId);
    if (!camera || !session || camera.cloudflareSessionId !== session.cloudflareSessionId || camera.mid !== request.body?.mid) {
      return reply.status(409).send({ error: 'Camera publication changed.', code: 'CAMERA_PUBLICATION_CHANGED' });
    }
    if (camera.ready === false) {
      camera.ready = true;
      notifyCameraTrackChanged(auth.session.roomId, auth.session.participantId, true);
    }
    return reply.send({ success: true });
  });

  app.post('/api/realtime/unpublish-camera', async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const mediaSession = ownedSession(auth.session.participantId, auth.session.roomId);
    const camera = cloudflareSessionRegistry.getCamera(auth.session.participantId);
    if (!mediaSession || !camera) return reply.send({ success: true });
    try {
      const result = await runSessionOperation(mediaSession.cloudflareSessionId, () => client.closeTracks(mediaSession.cloudflareSessionId, [camera.mid]));
      cloudflareSessionRegistry.removeCamera(auth.session.participantId);
      notifyCameraTrackChanged(auth.session.roomId, auth.session.participantId, false);
      devLog('CAMERA_TRACK_CLOSED', { participantId: auth.session.participantId, roomId: auth.session.roomId, trackId: camera.trackId, mid: camera.mid });
      return reply.send({ success: true, sessionDescription: result.sessionDescription });
    } catch (error) {
      return sendCloudflareError(reply, error);
    }
  });

  app.post<{ Body: { targetParticipantId?: string; cameraOnly?: boolean } }>('/api/realtime/subscribe', async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const targetParticipantId = request.body?.targetParticipantId;
    if (!targetParticipantId || targetParticipantId === auth.session.participantId) {
      devLog('AUTHORIZATION_REJECTED', { reason: 'SELF_SUBSCRIBE', participantId: auth.session.participantId, targetParticipantId });
      return reply.status(403).send({ error: 'Self-subscribe não permitido.', code: 'SELF_SUBSCRIBE_FORBIDDEN' });
    }
    const viewerSession = ownedSession(auth.session.participantId, auth.session.roomId);
    if (!viewerSession) return reply.status(409).send({ error: 'Sessão de mídia ausente.', code: 'MEDIA_SESSION_REQUIRED' });
    const targetMember = auth.room.members.get(targetParticipantId);
    const targetStream = cloudflareSessionRegistry.getStream(targetParticipantId);
    const candidateCamera = cloudflareSessionRegistry.getCamera(targetParticipantId);
    const targetCamera = candidateCamera?.ready === false ? undefined : candidateCamera;
    const cameraOnly = request.body?.cameraOnly === true;
    const targetStreaming = Boolean(targetStream && auth.room.activeStreamers.has(targetParticipantId));
    const sameRoom = cameraOnly
      ? targetCamera?.roomId === auth.session.roomId
      : targetStream?.roomId === auth.session.roomId;
    devLog('SUBSCRIBE_AUTHORIZATION', {
      callerParticipantId: auth.session.participantId,
      targetParticipantId,
      callerRoomId: auth.session.roomId,
      targetRoomId: targetStream?.roomId || null,
      sameRoom,
      targetStreaming,
      authorized: Boolean(targetMember && sameRoom && (cameraOnly ? targetCamera : targetStreaming)),
    });
    if (!cameraOnly && targetMember && !targetStream && auth.room.activeStreamers.has(targetParticipantId)) {
      return reply.status(409).send({
        error: 'A transmissão alvo está reconectando. Tente novamente em instantes.',
        code: 'TARGET_STREAM_RECOVERING',
      });
    }
    if (!targetMember || (cameraOnly && !targetCamera) || (!cameraOnly && (!targetStream || !auth.room.activeStreamers.has(targetParticipantId))) || !sameRoom) {
      devLog('AUTHORIZATION_REJECTED', { reason: targetStream && !sameRoom ? 'CROSS_ROOM' : 'TARGET_NOT_STREAMING', participantId: auth.session.participantId, targetParticipantId });
      return cameraOnly
        ? reply.status(409).send({ error: 'A câmera deste participante não está ativa.', code: 'CAMERA_NOT_PUBLISHED' })
        : reply.status(403).send({ error: 'Transmissão alvo indisponível nesta sala.', code: 'TARGET_STREAM_FORBIDDEN' });
    }
    if (!cloudflareSessionRegistry.beginSubscription(auth.session.participantId)) {
      return reply.status(409).send({ error: 'Já existe uma subscription ativa ou em andamento.', code: 'SUBSCRIPTION_ALREADY_ACTIVE' });
    }

    const remoteTrackRequests = cameraOnly
      ? [{ source: 'camera' as const, location: 'remote' as const, sessionId: targetCamera!.cloudflareSessionId, trackName: targetCamera!.trackId, kind: 'video' as const }]
      : [
          { source: 'screen' as const, location: 'remote' as const, sessionId: targetStream!.cloudflareSessionId, trackName: targetStream!.videoTrackId, kind: 'video' as const },
          ...(targetCamera ? [{ source: 'camera' as const, location: 'remote' as const, sessionId: targetCamera.cloudflareSessionId, trackName: targetCamera.trackId, kind: 'video' as const }] : []),
          ...(targetStream!.audioTrackId ? [{ source: 'audio' as const, location: 'remote' as const, sessionId: targetStream!.cloudflareSessionId, trackName: targetStream!.audioTrackId, kind: 'audio' as const }] : []),
        ];
    const remoteTracks = remoteTrackRequests.map(({ source: _source, ...track }) => track);
    try {
      devLog('SUBSCRIBE_TRACK_RESOLUTION', {
        targetParticipantId,
        publisherSessionId: cameraOnly ? targetCamera!.cloudflareSessionId : targetStream!.cloudflareSessionId,
        videoTrackId: cameraOnly ? targetCamera!.trackId : targetStream!.videoTrackId,
        audioTrackId: cameraOnly ? null : targetStream!.audioTrackId,
        hasVideo: true,
        hasAudio: !cameraOnly && Boolean(targetStream!.audioTrackId),
      });
      for (const track of remoteTracks) devLog('REMOTE_TRACK_REQUESTED', {
        viewerParticipantId: auth.session.participantId,
        targetParticipantId,
        kind: track.kind,
        trackId: track.trackName,
      });
      const result = await runSessionOperation(viewerSession.cloudflareSessionId, () => client.addTracks(viewerSession.cloudflareSessionId, { tracks: remoteTracks }));
      const createdMids = (result.tracks || []).map((track) => track.mid).filter((mid): mid is string => Boolean(mid));
      if (!result.sessionDescription) {
        if (createdMids.length > 0) {
          await runSessionOperation(viewerSession.cloudflareSessionId, () => client.closeTracks(viewerSession.cloudflareSessionId, createdMids)).catch(() => undefined);
        }
        throw new CloudflareRealtimeError('Oferta SDP ausente.', 502, 'CLOUDFLARE_SDP_MISSING');
      }
      const failed = result.tracks?.find((track) => track.errorCode);
      if (failed) {
        if (createdMids.length > 0) {
          await runSessionOperation(viewerSession.cloudflareSessionId, () => client.closeTracks(viewerSession.cloudflareSessionId, createdMids)).catch(() => undefined);
        }
        throw new CloudflareRealtimeError(failed.errorDescription || 'Falha ao receber track.', 502, failed.errorCode || 'TRACK_SUBSCRIBE_FAILED');
      }
      const remoteMids = createdMids;
      const remoteTrackSources: Record<string, 'screen' | 'camera' | 'audio'> = {};
      remoteMids.forEach((mid, index) => {
        const requestedTrack = remoteTrackRequests[index];
        if (requestedTrack) remoteTrackSources[mid] = requestedTrack.source;
      });
      cloudflareSessionRegistry.setSubscription({
        viewerParticipantId: auth.session.participantId,
        targetParticipantId,
        roomId: auth.session.roomId,
        remoteMids,
        remoteTrackSources,
        cameraOnly,
      });
      return reply.send({ sessionDescription: result.sessionDescription, remoteMids, remoteTrackSources });
    } catch (error) {
      request.log.error({ err: error }, 'Cloudflare subscribe failed');
      return sendCloudflareError(reply, error);
    } finally {
      cloudflareSessionRegistry.endPendingSubscription(auth.session.participantId);
    }
  });

  app.post<{ Body: { targetParticipantId?: string; cameraOnly?: boolean; phase?: string } }>('/api/realtime/subscription-mode', async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const { targetParticipantId, cameraOnly, phase } = request.body || {};
    if (typeof cameraOnly !== 'boolean' || (phase !== 'close' && phase !== 'subscribe')) {
      return reply.status(400).send({ error: 'Modo de recepção inválido.', code: 'INVALID_SUBSCRIPTION_MODE' });
    }
    const mediaSession = ownedSession(auth.session.participantId, auth.session.roomId);
    const subscription = cloudflareSessionRegistry.getSubscription(auth.session.participantId);
    if (!mediaSession || !subscription || subscription.targetParticipantId !== targetParticipantId || subscription.roomId !== auth.session.roomId) {
      return reply.status(409).send({ error: 'A transmissão selecionada mudou.', code: 'SUBSCRIPTION_CHANGED' });
    }
    try {
      const result = await runSessionOperation(mediaSession.cloudflareSessionId, async (): Promise<CloudflareTracksResponse> => {
        const stream = cloudflareSessionRegistry.getStream(subscription.targetParticipantId);
        const candidateCamera = cloudflareSessionRegistry.getCamera(subscription.targetParticipantId);
        const camera = candidateCamera?.ready === false ? undefined : candidateCamera;
        if (!auth.room.members.has(subscription.targetParticipantId)
          || (cameraOnly && (!camera || camera.roomId !== auth.session.roomId))
          || (!cameraOnly && (!stream || stream.roomId !== auth.session.roomId || !auth.room.activeStreamers.has(subscription.targetParticipantId)))) {
          throw new CloudflareRealtimeError('A mídia deste participante não está disponível.', 409, 'TARGET_STREAM_RECOVERING');
        }
        const desired = [
          ...(!cameraOnly ? [{ source: 'screen' as const, sessionId: stream!.cloudflareSessionId, trackName: stream!.videoTrackId, kind: 'video' as const },
            ...(stream!.audioTrackId ? [{ source: 'audio' as const, sessionId: stream!.cloudflareSessionId, trackName: stream!.audioTrackId, kind: 'audio' as const }] : [])] : []),
          ...(camera?.roomId === auth.session.roomId ? [{ source: 'camera' as const, sessionId: camera.cloudflareSessionId, trackName: camera.trackId, kind: 'video' as const }] : []),
        ];
        if (phase === 'close') {
          const desiredSources = new Set<string>(desired.map((track) => track.source));
          const removedMids = subscription.remoteMids.filter((mid) => !desiredSources.has(subscription.remoteTrackSources[mid]));
          const closed = removedMids.length ? await client.closeTracks(mediaSession.cloudflareSessionId, removedMids) : {};
          subscription.remoteMids = subscription.remoteMids.filter((mid) => !removedMids.includes(mid));
          removedMids.forEach((mid) => { delete subscription.remoteTrackSources[mid]; });
          return closed;
        }
        const existingSources = new Set(Object.values(subscription.remoteTrackSources));
        const missing = desired.filter((track) => !existingSources.has(track.source));
        let added: CloudflareTracksResponse = {};
        if (missing.length) {
          added = await client.addTracks(mediaSession.cloudflareSessionId, {
            tracks: missing.map(({ source: _source, ...track }) => ({ location: 'remote', ...track })),
          });
          const mids = (added.tracks || []).flatMap((track) => track.mid ? [track.mid] : []);
          const failed = added.tracks?.find((track) => track.errorCode);
          if (failed || !added.sessionDescription || mids.length !== missing.length) {
            if (mids.length) await client.closeTracks(mediaSession.cloudflareSessionId, mids).catch(() => undefined);
            throw new CloudflareRealtimeError('Não foi possível atualizar a recepção.', 502, failed?.errorCode || 'SUBSCRIPTION_UPDATE_FAILED');
          }
          mids.forEach((mid, index) => { subscription.remoteTrackSources[mid] = missing[index].source; });
          subscription.remoteMids.push(...mids);
        }
        subscription.cameraOnly = cameraOnly;
        cloudflareSessionRegistry.setSubscription(subscription);
        return added;
      });
      return reply.send({ sessionDescription: result.sessionDescription, remoteMids: subscription.remoteMids, remoteTrackSources: subscription.remoteTrackSources });
    } catch (error) {
      return sendCloudflareError(reply, error);
    }
  });

  // Refresh one video source without closing the other video or audio mids.
  // Each phase is answered by /renegotiate before the next phase begins.
  app.post<{ Body: { source?: unknown; phase?: unknown; targetParticipantId?: unknown } }>('/api/realtime/refresh-video', async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const { source, phase, targetParticipantId } = request.body || {};
    if ((source !== 'camera' && source !== 'screen') || (phase !== 'close' && phase !== 'subscribe')) {
      return reply.status(400).send({ error: 'Operação de vídeo inválida.', code: 'INVALID_VIDEO_REFRESH' });
    }
    const mediaSession = ownedSession(auth.session.participantId, auth.session.roomId);
    const subscription = cloudflareSessionRegistry.getSubscription(auth.session.participantId);
    if (!mediaSession || !subscription || subscription.targetParticipantId !== targetParticipantId) {
      return reply.status(409).send({ error: 'A transmissão selecionada mudou.', code: 'SUBSCRIPTION_CHANGED' });
    }
    const target = source === 'camera'
      ? cloudflareSessionRegistry.getCamera(subscription.targetParticipantId)
      : cloudflareSessionRegistry.getStream(subscription.targetParticipantId);
    if (!target || target.roomId !== auth.session.roomId || !auth.room.members.has(subscription.targetParticipantId)
      || (source === 'screen' && (subscription.cameraOnly || !auth.room.activeStreamers.has(subscription.targetParticipantId)))) {
      return reply.status(409).send({ error: 'Este vídeo não está mais disponível.', code: 'VIDEO_NOT_PUBLISHED' });
    }
    try {
      const result = await runSessionOperation(mediaSession.cloudflareSessionId, async () => {
        const mids = subscription.remoteMids.filter((mid) => subscription.remoteTrackSources[mid] === source);
        if (phase === 'close') {
          const closed = mids.length ? await client.closeTracks(mediaSession.cloudflareSessionId, mids) : {};
          subscription.remoteMids = subscription.remoteMids.filter((mid) => !mids.includes(mid));
          mids.forEach((mid) => { delete subscription.remoteTrackSources[mid]; });
          return closed;
        }
        if (mids.length) throw new CloudflareRealtimeError('Encerre o vídeo anterior antes de reconectar.', 409, 'VIDEO_ALREADY_SUBSCRIBED');
        const added = await client.addTracks(mediaSession.cloudflareSessionId, { tracks: [{
          location: 'remote', sessionId: target.cloudflareSessionId,
          trackName: 'trackId' in target ? target.trackId : target.videoTrackId, kind: 'video',
        }] });
        const createdMids = (added.tracks || []).flatMap((track) => track.mid ? [track.mid] : []);
        const failed = added.tracks?.find((track) => track.errorCode);
        if (failed || !added.sessionDescription || createdMids.length !== 1) {
          if (createdMids.length) await client.closeTracks(mediaSession.cloudflareSessionId, createdMids).catch(() => undefined);
          throw new CloudflareRealtimeError('Não foi possível reconectar o vídeo.', 502, failed?.errorCode || 'VIDEO_REFRESH_FAILED');
        }
        subscription.remoteMids.push(...createdMids);
        createdMids.forEach((mid) => { subscription.remoteTrackSources[mid] = source; });
        return added;
      });
      return reply.send({ sessionDescription: result.sessionDescription, remoteMids: subscription.remoteMids, remoteTrackSources: subscription.remoteTrackSources });
    } catch (error) {
      return sendCloudflareError(reply, error);
    }
  });

  app.post<{ Body: { sessionDescription?: unknown } }>('/api/realtime/renegotiate', {
    bodyLimit: REALTIME_SDP_BODY_LIMIT,
  }, async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const mediaSession = ownedSession(auth.session.participantId, auth.session.roomId);
    if (!mediaSession) return reply.status(409).send({ error: 'Sessão de mídia ausente.', code: 'MEDIA_SESSION_REQUIRED' });
    if (!isSessionDescription(request.body?.sessionDescription) || request.body.sessionDescription.type !== 'answer') {
      return reply.status(400).send({ error: 'Resposta SDP inválida.', code: 'INVALID_SESSION_DESCRIPTION' });
    }
    try {
      await runSessionOperation(mediaSession.cloudflareSessionId, () => client.renegotiate(mediaSession.cloudflareSessionId, request.body.sessionDescription as CloudflareSessionDescription));
      return reply.send({ success: true });
    } catch (error) {
      return sendCloudflareError(reply, error);
    }
  });

  app.post('/api/realtime/unsubscribe', async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const mediaSession = ownedSession(auth.session.participantId, auth.session.roomId);
    const subscription = cloudflareSessionRegistry.getSubscription(auth.session.participantId);
    if (!mediaSession || !subscription) return reply.send({ success: true });
    try {
      const targetStream = cloudflareSessionRegistry.getStream(subscription.targetParticipantId);
      const startedAt = performance.now();
      subscription.remoteMids.forEach((mid, index) => devLog('REMOTE_TRACK_CLOSE_REQUEST', {
        targetParticipantId: subscription.targetParticipantId,
        trackId: targetStream?.videoTrackId,
        source: subscription.remoteTrackSources[mid] || 'unknown',
        mid,
      }));
      const result = await runSessionOperation(mediaSession.cloudflareSessionId, () => client.closeTracks(mediaSession.cloudflareSessionId, subscription.remoteMids));
      subscription.remoteMids.forEach((mid, index) => devLog('REMOTE_TRACK_CLOSED', {
        targetParticipantId: subscription.targetParticipantId,
        source: subscription.remoteTrackSources[mid] || 'unknown',
        trackId: targetStream?.videoTrackId,
        mid,
        elapsedMs: Math.round(performance.now() - startedAt),
      }));
      cloudflareSessionRegistry.removeSubscription(auth.session.participantId);
      return reply.send({ success: true, sessionDescription: result.sessionDescription });
    } catch (error) {
      return sendCloudflareError(reply, error);
    }
  });

  app.post('/api/realtime/unpublish', async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const mediaSession = ownedSession(auth.session.participantId, auth.session.roomId);
    const stream = cloudflareSessionRegistry.getStream(auth.session.participantId);
    if (!mediaSession || !stream) return reply.send({ success: true });
    try {
      devLog('LOCAL_TRACK_CLOSE_REQUEST', { kind: 'video', trackId: stream.videoTrackId, mid: stream.videoMid });
      if (stream.audioMid) devLog('LOCAL_TRACK_CLOSE_REQUEST', { kind: 'audio', trackId: stream.audioTrackId, mid: stream.audioMid });
      const result = await runSessionOperation(mediaSession.cloudflareSessionId, () => client.closeTracks(mediaSession.cloudflareSessionId, [stream.videoMid, ...(stream.audioMid ? [stream.audioMid] : [])]));
      devLog('LOCAL_TRACK_CLOSED', { kind: 'video', trackId: stream.videoTrackId, mid: stream.videoMid });
      if (stream.audioMid) devLog('LOCAL_TRACK_CLOSED', { kind: 'audio', trackId: stream.audioTrackId, mid: stream.audioMid });
      cloudflareSessionRegistry.removeStream(auth.session.participantId, 'explicit-cleanup');
      return reply.send({ success: true, sessionDescription: result.sessionDescription });
    } catch (error) {
      return sendCloudflareError(reply, error);
    }
  });

  app.post('/api/realtime/disconnect', async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const mediaSession = ownedSession(auth.session.participantId, auth.session.roomId);
    if (mediaSession) {
      const stream = cloudflareSessionRegistry.getStream(auth.session.participantId);
      const camera = cloudflareSessionRegistry.getCamera(auth.session.participantId);
      const subscription = cloudflareSessionRegistry.getSubscription(auth.session.participantId);
      const mids = [...(stream ? [stream.videoMid, ...(stream.audioMid ? [stream.audioMid] : [])] : []), ...(camera ? [camera.mid] : []), ...(subscription?.remoteMids || [])];
      try {
        await runSessionOperation(mediaSession.cloudflareSessionId, () => client.closeTracks(mediaSession.cloudflareSessionId, mids));
      } catch (error) {
        request.log.warn({ err: error }, 'Cloudflare disconnect cleanup failed');
      }
    }
    cloudflareSessionRegistry.removeParticipant(auth.session.participantId, 'explicit-cleanup');
    return reply.send({ success: true });
  });

  app.post('/api/realtime/abandon-publication', async (request, reply) => {
    const auth = await authenticate(request, reply);
    if (!auth) return;
    const mediaSession = ownedSession(auth.session.participantId, auth.session.roomId);
    if (mediaSession) {
      const stream = cloudflareSessionRegistry.getStream(auth.session.participantId);
      const camera = cloudflareSessionRegistry.getCamera(auth.session.participantId);
      const mids = [...(stream ? [stream.videoMid, ...(stream.audioMid ? [stream.audioMid] : [])] : []), ...(camera ? [camera.mid] : [])];
      try {
        await runSessionOperation(mediaSession.cloudflareSessionId, () => client.closeTracks(mediaSession.cloudflareSessionId, mids));
      } catch (error) {
        request.log.warn({ err: error }, 'Cloudflare recovery-abandon cleanup failed');
      }
    }
    cloudflareSessionRegistry.removeParticipant(auth.session.participantId, 'recovery-failed');
    const abandoned = abandonActivePublication(auth.session.roomId, auth.session.participantId, 'recovery-failed');
    return reply.send({ success: true, abandoned });
  });
}
