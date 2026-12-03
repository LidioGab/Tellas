import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import Fastify from 'fastify';
import { Server } from 'socket.io';
import { io, type Socket } from 'socket.io-client';
import { setupSignaling, getRoom, resetRoomStore } from '../src/socket/signaling';
import { cloudflareSessionRegistry as registry } from '../src/media/cloudflareSessionRegistry';
import { registerRealtimeRoutes } from '../src/routes/realtime';
import type { CloudflareRealtimeApi } from '../src/media/cloudflareRealtimeClient';

async function main() {
  const http = createServer();
  const signaling = new Server(http);
  setupSignaling(signaling);
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const address = http.address() as { port: number };
  const sockets: Socket[] = [];
  const app = Fastify();
  const closed: string[][] = [];
  const requested: string[] = [];
  let failAdd = false;
  let testModes = false;
  const fake: CloudflareRealtimeApi = {
    createSession: async () => ({ sessionId: 'viewer-session' }),
    closeTracks: async (_session, mids) => { closed.push(mids); return { sessionDescription: { type: 'offer', sdp: 'close' } }; },
    addTracks: async (_session, body) => {
      requested.push(body.tracks[0].trackName!);
      return failAdd ? { tracks: [{ mid: 'failed-mid', errorCode: 'failed' }] }
        : { sessionDescription: { type: 'offer', sdp: 'refresh' }, tracks: testModes
          ? body.tracks.map((track) => ({ mid: `${track.trackName!.replace('published-', '')}-mode` }))
          : [{ mid: 'replacement-mid' }] };
    },
    renegotiate: async () => {},
  };
  registerRealtimeRoutes(app, fake);
  const connect = async () => {
    const socket = io(`http://127.0.0.1:${address.port}`, { transports: ['websocket'], reconnection: false });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
    return socket;
  };
  const ack = (socket: Socket, event: string, body: unknown) => new Promise<any>((resolve) => socket.emit(event, body, resolve));
  try {
    const host = await connect();
    const created = await ack(host, 'create-room', { identity: 'Host' });
    assert.equal(created.success, true);
    const viewer = await connect();
    const joined = await ack(viewer, 'join-room', { roomId: created.roomId, identity: 'Viewer' });
    assert.equal(joined.success, true);
    const room = getRoom(created.roomId)!;
    room.activeStreamers.add(created.participantId);
    registry.setSession({ participantId: joined.participantId, roomId: created.roomId, cloudflareSessionId: 'viewer-session', createdAt: Date.now() });
    registry.setStream({ participantId: created.participantId, roomId: created.roomId, cloudflareSessionId: 'publisher', videoTrackId: 'published-screen', videoMid: 'local-screen', audioTrackId: 'published-audio', audioMid: 'local-audio' });
    registry.setCamera({ participantId: created.participantId, roomId: created.roomId, cloudflareSessionId: 'publisher', trackId: 'published-camera', mid: 'local-camera' });
    registry.setSubscription({ viewerParticipantId: joined.participantId, targetParticipantId: created.participantId, roomId: created.roomId,
      remoteMids: ['screen-mid', 'camera-mid', 'audio-mid'], remoteTrackSources: { 'screen-mid': 'screen', 'camera-mid': 'camera', 'audio-mid': 'audio' }, cameraOnly: false });
    const request = (source: unknown, phase: unknown, targetParticipantId = created.participantId, token = joined.sessionToken) => app.inject({
      method: 'POST', url: '/api/realtime/refresh-video', headers: { authorization: `Bearer ${token}` }, payload: { source, phase, targetParticipantId },
    });
    assert.equal((await request('audio', 'close')).statusCode, 400);
    assert.equal((await request('screen', 'close', 'another-user')).statusCode, 409);
    assert.equal((await request('screen', 'close', created.participantId, 'invalid')).statusCode, 401);
    assert.equal((await request('screen', 'subscribe')).statusCode, 409, 'cannot duplicate a live source');
    const close = await request('screen', 'close');
    assert.equal(close.statusCode, 200);
    assert.deepEqual(closed, [['screen-mid']]);
    assert.deepEqual(close.json().remoteMids, ['camera-mid', 'audio-mid']);
    assert.equal((await request('screen', 'subscribe')).statusCode, 200);
    assert.deepEqual(requested, ['published-screen']);
    const sub = registry.getSubscription(joined.participantId)!;
    assert.deepEqual(sub.remoteMids, ['camera-mid', 'audio-mid', 'replacement-mid']);
    assert.deepEqual(sub.remoteTrackSources, { 'camera-mid': 'camera', 'audio-mid': 'audio', 'replacement-mid': 'screen' });

    assert.equal((await request('camera', 'close')).statusCode, 200);
    assert.deepEqual(closed.at(-1), ['camera-mid']);
    failAdd = true;
    assert.equal((await request('camera', 'subscribe')).statusCode, 502);
    assert.deepEqual(closed.at(-1), ['failed-mid'], 'failed remote track is cleaned up');
    assert.deepEqual(sub.remoteMids, ['audio-mid', 'replacement-mid'], 'healthy screen and audio remain registered');
    failAdd = false; testModes = true; closed.length = 0; requested.length = 0;
    registry.setSubscription({ viewerParticipantId: joined.participantId, targetParticipantId: created.participantId, roomId: created.roomId,
      remoteMids: ['camera-mid'], remoteTrackSources: { 'camera-mid': 'camera' }, cameraOnly: true });
    const modeRequest = (cameraOnly: boolean, phase: 'close' | 'subscribe') => app.inject({ method: 'POST', url: '/api/realtime/subscription-mode',
      headers: { authorization: `Bearer ${joined.sessionToken}` }, payload: { targetParticipantId: created.participantId, cameraOnly, phase } });
    assert.equal((await app.inject({ method: 'POST', url: '/api/realtime/subscription-mode', payload: { cameraOnly: false, phase: 'close' } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/api/realtime/subscription-mode', headers: { authorization: `Bearer ${joined.sessionToken}` },
      payload: { targetParticipantId: 'another-user', cameraOnly: false, phase: 'close' } })).statusCode, 409);
    assert.equal((await modeRequest(false, 'close')).statusCode, 200);
    assert.deepEqual(closed, [], 'upgrade must not close the camera');
    assert.equal((await modeRequest(false, 'subscribe')).statusCode, 200);
    const modeSub = registry.getSubscription(joined.participantId)!;
    assert.deepEqual(modeSub.remoteTrackSources, { 'camera-mid': 'camera', 'screen-mode': 'screen', 'audio-mode': 'audio' });
    assert.equal(modeSub.cameraOnly, false);
    const additions = requested.length;
    await modeRequest(false, 'close'); await modeRequest(false, 'subscribe');
    assert.equal(requested.length, additions, 'repeat requests must not duplicate tracks');
    assert.equal((await modeRequest(true, 'close')).statusCode, 200);
    assert.deepEqual(closed.at(-1), ['screen-mode', 'audio-mode']);
    assert.equal((await modeRequest(true, 'subscribe')).statusCode, 200);
    assert.deepEqual(modeSub.remoteMids, ['camera-mid']);
    assert.equal(modeSub.cameraOnly, true);

    await modeRequest(false, 'close'); await modeRequest(false, 'subscribe');
    registry.removeCamera(created.participantId);
    await modeRequest(false, 'close'); await modeRequest(false, 'subscribe');
    assert.deepEqual(closed.at(-1), ['camera-mid'], 'camera off must not close screen/audio');
    assert.deepEqual(modeSub.remoteMids, ['screen-mode', 'audio-mode']);
    registry.setCamera({ participantId: created.participantId, roomId: created.roomId, cloudflareSessionId: 'publisher', trackId: 'published-camera', mid: 'local-camera' });
    await modeRequest(false, 'close'); await modeRequest(false, 'subscribe');
    assert.deepEqual(modeSub.remoteTrackSources, { 'screen-mode': 'screen', 'audio-mode': 'audio', 'camera-mode': 'camera' });
    await modeRequest(true, 'close'); await modeRequest(true, 'subscribe');
    const screenBeforeStop = registry.getStream(created.participantId)!;
    registry.removeStream(created.participantId, 'test-screen-stopped');
    room.activeStreamers.delete(created.participantId);
    const cameraBeforeStop = registry.getCamera(created.participantId);
    const cameraMidsBeforeStop = [...modeSub.remoteMids];
    const closesBeforeStop = closed.length;
    assert.equal((await modeRequest(true, 'close')).statusCode, 200);
    assert.equal((await modeRequest(true, 'subscribe')).statusCode, 200);
    assert.equal(registry.getCamera(created.participantId), cameraBeforeStop, 'screen stop preserves camera publication');
    assert.deepEqual(modeSub.remoteMids, cameraMidsBeforeStop, 'camera receiver survives after publisher screen is removed');
    assert.equal(closed.length, closesBeforeStop, 'camera-only transition never closes camera MID');
    registry.setStream(screenBeforeStop);
    room.activeStreamers.add(created.participantId);
    failAdd = true;
    await modeRequest(false, 'close');
    assert.equal((await modeRequest(false, 'subscribe')).statusCode, 502);
    assert.deepEqual(modeSub.remoteMids, ['camera-mode'], 'failed screen upgrade keeps the camera subscribed');
    assert.equal(modeSub.cameraOnly, true);
    failAdd = false;
    registry.setSession({ participantId: created.participantId, roomId: created.roomId, cloudflareSessionId: 'publisher', createdAt: Date.now() });
    const cameraRequest = (path: string, payload: unknown) => app.inject({ method: 'POST', url: `/api/realtime/${path}`,
      headers: { authorization: `Bearer ${created.sessionToken}` }, payload });
    const beforeInvalid = closed.length;
    const healthyCamera = registry.getCamera(created.participantId);
    assert.equal((await cameraRequest('publish-camera', { mid: 'new' })).statusCode, 400);
    assert.equal(registry.getCamera(created.participantId), healthyCamera, 'invalid publish must not close healthy camera');
    assert.equal((await cameraRequest('publish-camera', { mid: 'new', sessionDescription: { type: 'offer', sdp: 'offer' } })).statusCode, 409);
    assert.equal(closed.length, beforeInvalid, 'duplicate publication does not close existing track');
    registry.removeCamera(created.participantId);
    assert.equal((await cameraRequest('publish-camera', { mid: 'new', sessionDescription: { type: 'offer', sdp: 'offer' } })).statusCode, 200);
    assert.equal(registry.getCameraParticipantIds(created.roomId).includes(created.participantId), false, 'unconfirmed camera is not advertised');
    assert.equal((await cameraRequest('camera-ready', { mid: 'old' })).statusCode, 409);
    assert.equal((await cameraRequest('camera-ready', { mid: 'new' })).statusCode, 200);
    assert.equal(registry.getCameraParticipantIds(created.roomId).includes(created.participantId), true);
    console.log('PASS isolated video refresh: authorization, selected source only, healthy audio/video preserved and failed track cleanup.');
  } finally {
    sockets.forEach((socket) => socket.disconnect());
    await app.close();
    await new Promise<void>((resolve) => signaling.close(() => resolve()));
    resetRoomStore();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
