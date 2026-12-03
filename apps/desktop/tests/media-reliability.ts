import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { MediaOperationQueue } from '../src/renderer/src/services/mediaOperationQueue';
import { CameraCaptureSession } from '../src/renderer/src/video/cameraCaptureSession';
import { attachVideoPlayback } from '../src/renderer/src/video/videoPlayback';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred() { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; }

class Track extends EventTarget {
  readyState = 'live';
  constructor(public id: string, public kind = 'video') { super(); }
  stop() { this.readyState = 'ended'; }
}
class Stream {
  constructor(private tracks: Track[] = []) { this.tracks = [...tracks]; }
  getTracks() { return [...this.tracks]; }
  getVideoTracks() { return this.tracks.filter((track) => track.kind === 'video'); }
  getAudioTracks() { return this.tracks.filter((track) => track.kind === 'audio'); }
  addTrack(track: Track) { this.tracks.push(track); }
  removeTrack(track: Track) { this.tracks = this.tracks.filter((item) => item !== track); }
}

class Video extends EventTarget {
  srcObject: unknown; videoWidth = 0; videoHeight = 0; readyState = 0; muted = true;
  rejection: Error | null = null;
  callback: (() => void) | null = null;
  pause() {}
  load() {}
  play() { return this.rejection ? Promise.reject(this.rejection) : Promise.resolve(); }
  requestVideoFrameCallback(callback: () => void) { this.callback = callback; return 1; }
  cancelVideoFrameCallback() { this.callback = null; }
  frame() { this.videoWidth = 1280; this.videoHeight = 720; this.readyState = 2; this.callback?.(); }
}

class Peer extends EventTarget {
  static all: Peer[] = [];
  connectionState = 'connected'; signalingState = 'stable'; iceGatheringState = 'complete';
  localDescription: any;
  transceivers: any[] = [];
  ontrack?: (event: any) => void;
  onconnectionstatechange?: () => void;
  constructor() { super(); Peer.all.push(this); }
  addTrack(track: Track) {
    const sender = { track, getParameters: () => ({ encodings: [{}] }), setParameters: async () => {}, replaceTrack: async (replacement: Track | null) => { sender.track = replacement as any; } };
    this.transceivers.push({ mid: String(this.transceivers.length), sender, receiver: { track: new Track('unused') } });
    return sender;
  }
  removeTrack(sender: any) { sender.track = null; }
  getTransceivers() { return this.transceivers; }
  getSenders() { return this.transceivers.map((item) => item.sender).filter(Boolean); }
  async createOffer() { assert.equal(this.signalingState, 'stable', 'SDP exchanges must never overlap'); return { type: 'offer', sdp: 'local' }; }
  async createAnswer() { assert.equal(this.signalingState, 'have-remote-offer'); return { type: 'answer', sdp: 'local' }; }
  async setLocalDescription(description: any) {
    this.localDescription = description;
    this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
  }
  async setRemoteDescription(description: any) {
    if (description.type === 'answer') { assert.equal(this.signalingState, 'have-local-offer'); this.signalingState = 'stable'; return; }
    assert.equal(this.signalingState, 'stable');
    this.signalingState = 'have-remote-offer';
    if (description.sdp === 'subscribe' || description.sdp === 'camera-subscribe' || description.sdp === 'refresh' || description.sdp.startsWith('mode:')) {
      const mids = description.sdp.startsWith('mode:') ? description.sdp.slice(5).split(',')
        : description.sdp === 'camera-subscribe' ? ['camera-mid']
        : description.sdp === 'subscribe' ? ['screen-mid', 'camera-mid', 'audio-mid'] : ['screen-new'];
      for (const mid of mids) {
        const track = new Track(`track-${mid}`, mid === 'audio-mid' ? 'audio' : 'video');
        const receiver = { track, getStats: async () => new Map([['inbound', {
          type: 'inbound-rtp', mid, trackIdentifier: track.id, framesDecoded: mid === 'camera-mid' ? 20 : 0,
        }]]) };
        const transceiver = { mid, receiver };
        this.transceivers.push(transceiver);
        this.ontrack?.({ track, transceiver });
      }
    }
  }
  close() { this.connectionState = 'closed'; this.signalingState = 'closed'; this.dispatchEvent(new Event('connectionstatechange')); }
}

async function main() {
  const capture = new CameraCaptureSession();
  const oldTrack = new Track('old-capture');
  const oldVersion = capture.begin();
  let ended = 0;
  capture.attach(new Stream([oldTrack]) as unknown as MediaStream, oldVersion, () => ended++);
  const newVersion = capture.begin();
  const newTrack = new Track('new-capture');
  capture.attach(new Stream([newTrack]) as unknown as MediaStream, newVersion, () => ended++);
  oldTrack.dispatchEvent(new Event('ended'));
  assert.equal(ended, 0, 'old capture events cannot stop a newer camera');
  assert.equal(newTrack.readyState, 'live');
  const lateTrack = new Track('late-permission');
  assert.equal(capture.attach(new Stream([lateTrack]) as unknown as MediaStream, oldVersion, () => ended++), false);
  assert.equal(lateTrack.readyState, 'ended', 'stale permission result is released');
  newTrack.dispatchEvent(new Event('ended')); assert.equal(ended, 1); assert.equal(capture.stream, null);
  const legacyPreviewTrack = new Track('preview-before-hot-update');
  capture.stop(new Stream([legacyPreviewTrack]) as unknown as MediaStream);
  assert.equal(legacyPreviewTrack.readyState, 'ended', 'stop releases preview preserved from an older controller');
  const controllerTrack = new Track('controller');
  const otherPreviewTrack = new Track('other-preview');
  const controllerVersion = capture.begin();
  capture.attach(new Stream([controllerTrack]) as unknown as MediaStream, controllerVersion, () => {});
  capture.stop(new Stream([otherPreviewTrack]) as unknown as MediaStream);
  assert.equal(controllerTrack.readyState, 'ended');
  assert.equal(otherPreviewTrack.readyState, 'ended', 'both capture references must be released');
  const queue = new MediaOperationQueue();
  const gate = deferred();
  const order: string[] = [];
  const first = queue.run(async () => { order.push('camera'); await gate.promise; });
  const second = queue.run(async () => { order.push('screen'); throw new Error('failed screen'); });
  const secondFailure = assert.rejects(second, /failed screen/);
  const third = queue.run(async () => { order.push('subscribe'); });
  await tick(); assert.deepEqual(order, ['camera']);
  gate.resolve(); await first; await secondFailure; await third;
  assert.deepEqual(order, ['camera', 'screen', 'subscribe']);
  const cancelled = queue.run(async () => { throw new Error('must not run'); });
  queue.invalidate(); await assert.rejects(cancelled, { name: 'AbortError' });
  await queue.run(async () => {});

  const stream = new Stream([new Track('video')]) as unknown as MediaStream;
  const video = new Video();
  const states: string[] = [];
  let frames = 0;
  const playback = attachVideoPlayback(video as unknown as HTMLVideoElement, stream, (state) => states.push(state), () => frames++, 25);
  await tick(); assert.equal(states.at(-1), 'loading', 'play() success alone is not a decoded frame');
  video.frame(); assert.equal(states.at(-1), 'playing'); assert.equal(frames, 1);
  playback.dispose(); assert.equal(video.srcObject, null); assert.equal(video.callback, null);

  video.rejection = Object.assign(new Error('autoplay'), { name: 'NotAllowedError' });
  const blocked = attachVideoPlayback(video as unknown as HTMLVideoElement, stream, (state) => states.push(state), undefined, 25);
  await tick(); assert.equal(states.at(-1), 'blocked');
  video.rejection = null; blocked.retry(); video.frame(); assert.equal(states.at(-1), 'playing'); blocked.dispose();
  const stalled = attachVideoPlayback(video as unknown as HTMLVideoElement, stream, (state) => states.push(state), undefined, 5);
  await new Promise((resolve) => setTimeout(resolve, 15)); assert.equal(states.at(-1), 'failed'); video.frame(); assert.equal(states.at(-1), 'playing', 'late frame clears timeout error');
  video.dispatchEvent(new Event('waiting')); assert.equal(states.at(-1), 'loading'); video.frame(); assert.equal(states.at(-1), 'playing'); stalled.dispose();
  const hiddenVideo = new Video();
  const hiddenPlayback = attachVideoPlayback(hiddenVideo as unknown as HTMLVideoElement, stream, (state) => states.push(state), undefined, 5);
  hiddenPlayback.setVisible(false);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(states.at(-1), 'loading', 'hidden player must not report a false frame timeout while another tile is expanded');
  assert.equal(hiddenVideo.srcObject, stream, 'hiding the player preserves the same media source');
  hiddenPlayback.setVisible(true); hiddenVideo.frame();
  assert.equal(states.at(-1), 'playing');
  hiddenPlayback.setVisible(false); hiddenPlayback.setVisible(true);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(states.at(-1), 'playing', 'returning to a static screen with a valid frame must not introduce a new timeout');
  hiddenPlayback.dispose();
  const audioVideo = new Video(); audioVideo.muted = false;
  audioVideo.play = () => audioVideo.muted ? Promise.resolve() : Promise.reject(Object.assign(new Error('autoplay audio'), { name: 'NotAllowedError' }));
  let mutedFallbacks = 0;
  const fallback = attachVideoPlayback(audioVideo as unknown as HTMLVideoElement, stream, (state) => states.push(state), undefined, 25, () => mutedFallbacks++);
  await tick(); assert.equal(mutedFallbacks, 1); assert.equal(audioVideo.muted, true);
  audioVideo.frame(); assert.equal(states.at(-1), 'playing'); fallback.dispose();

  const result = buildSync({ entryPoints: [fileURLToPath(new URL('../src/renderer/src/services/cloudflareRealtimeService.ts', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, define: { 'import.meta.env': JSON.stringify({ DEV: false }) } });
  const module = { exports: {} as any };
  new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
  const { CloudflareRealtimeService } = module.exports;
  Object.assign(globalThis, { window: globalThis, RTCPeerConnection: Peer, MediaStream: Stream });
  const calls: string[] = [];
  const sources = { 'screen-mid': 'screen', 'camera-mid': 'camera', 'audio-mid': 'audio' };
  let failCamera = false;
  let cameraAlreadyPublished = false;
  let pendingSession: ReturnType<typeof deferred> | null = null;
  let modeSources: Record<string, string> = {};
  let remoteCameraActive = true;
  let failModeUpgrade = false;
  let lostSubscription = false;
  globalThis.fetch = (async (url: string, init: any) => {
    const path = String(url).split('/').at(-1)!;
    calls.push(path);
    if (path === 'session' && pendingSession) {
      await Promise.race([pendingSession.promise, new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))]);
    }
    await tick();
    if (path === 'subscription-mode' && lostSubscription) {
      lostSubscription = false;
      return { ok: false, status: 409, json: async () => ({ error: 'removed subscription', code: 'SUBSCRIPTION_CHANGED' }) };
    }
    if (path === 'session') assert.equal(JSON.parse(init.body).forceNew, true, 'new browser PC needs a new SFU session');
    if (path === 'publish-camera' && cameraAlreadyPublished) {
      cameraAlreadyPublished = false;
      return { ok: false, status: 409, json: async () => ({ error: 'old camera', code: 'CAMERA_ALREADY_PUBLISHED' }) };
    }
    if (path === 'publish-camera' && failCamera) return { ok: false, status: 500, json: async () => ({ error: 'camera failed' }) };
    let payload: any = {};
    if (path === 'session') payload = { sessionId: 'fake-session' };
    if (path === 'publish' || path === 'publish-camera') payload = { sessionDescription: { type: 'answer', sdp: 'answer' } };
    if (path === 'subscribe') {
      const body = JSON.parse(init.body);
      modeSources = body.cameraOnly ? { 'camera-mid': 'camera' } : { ...sources };
      payload = { sessionDescription: { type: 'offer', sdp: body.cameraOnly ? 'camera-subscribe' : 'subscribe' }, remoteMids: Object.keys(modeSources), remoteTrackSources: { ...modeSources } };
    }
    if (path === 'subscription-mode') {
      const body = JSON.parse(init.body);
      if (failModeUpgrade && body.phase === 'subscribe' && !body.cameraOnly) {
        failModeUpgrade = false;
        return { ok: false, status: 500, json: async () => ({ error: 'mode failed' }) };
      }
      const desired: Record<string, string> = body.cameraOnly ? { 'camera-mid': 'camera' }
        : { 'screen-mid': 'screen', 'audio-mid': 'audio', ...(remoteCameraActive ? { 'camera-mid': 'camera' } : {}) };
      let sdp: string | undefined;
      if (body.phase === 'close') {
        const removed = Object.keys(modeSources).filter((mid) => !(mid in desired));
        removed.forEach((mid) => { delete modeSources[mid]; });
        if (removed.length) sdp = 'close-mode';
      } else {
        const missing = Object.keys(desired).filter((mid) => !(mid in modeSources));
        modeSources = { ...modeSources, ...desired };
        if (missing.length) sdp = `mode:${missing.join(',')}`;
      }
      payload = { ...(sdp ? { sessionDescription: { type: 'offer', sdp } } : {}), remoteMids: Object.keys(modeSources), remoteTrackSources: { ...modeSources } };
    }
    if (path === 'refresh-video') {
      const body = JSON.parse(init.body);
      assert.equal(body.source, 'screen');
      payload = body.phase === 'close'
        ? { remoteMids: ['camera-mid', 'audio-mid'], remoteTrackSources: { 'camera-mid': 'camera', 'audio-mid': 'audio' } }
        : { sessionDescription: { type: 'offer', sdp: 'refresh' }, remoteMids: ['camera-mid', 'audio-mid', 'screen-new'], remoteTrackSources: { 'camera-mid': 'camera', 'audio-mid': 'audio', 'screen-new': 'screen' } };
    }
    return { ok: true, json: async () => payload };
  }) as any;
  const service = new CloudflareRealtimeService();
  service.setSessionToken('test-token');
  const received: any[] = [];
  service.setCallbacks({ onRemoteTrackSubscribed: (item: any) => received.push(item), onRemoteTrackUnsubscribed() {}, onConnectionStateChanged() {}, onError(error: Error) { throw error; } });
  const camera = new Track('local-camera');
  await Promise.all([service.setCameraTrack(camera), service.publishStream(new Stream([new Track('local-screen')])), service.subscribeToParticipant('peer')]);
  assert.deepEqual(calls.slice(0, 6), ['session', 'publish-camera', 'camera-ready', 'publish', 'subscribe', 'renegotiate']);
  assert.equal(await service.remoteVideoHasFrames('camera'), true);
  assert.equal(await service.remoteVideoHasFrames('screen'), false, 'camera frames must not mask a stalled screen');
  const activeGeneration = service.subscriptionGeneration;
  await service.unsubscribeFromParticipant('old-selection');
  assert.equal(service.subscribedParticipantId, 'peer');
  assert.equal(service.subscriptionGeneration, activeGeneration, 'cancelling a stale selection must not invalidate the current player');
  assert.equal(await service.remoteVideoHasFrames('camera'), true);
  const realSetTimeout = globalThis.setTimeout;
  let startupCheck: (() => void) | undefined;
  globalThis.setTimeout = ((callback: () => void, delay: number, ...args: unknown[]) => {
    if (delay === 8_000) { startupCheck = callback; return 0; }
    return realSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout;
  const beforeAutomaticRetry = calls.length;
  const startupFailures: string[] = [];
  service.callbacks.onSubscriptionFailed = (_id: string, _error: Error, cameraOnly: boolean) => startupFailures.push(cameraOnly ? 'camera' : 'screen');
  try {
    service.watchRemoteVideoStartup('peer', service.subscriptionGeneration);
    startupCheck!(); await service.mediaOperations.run(async () => {});
    assert.equal(calls.slice(beforeAutomaticRetry).filter((path) => path === 'refresh-video').length, 2, 'only stalled screen receives a close/subscribe retry');
    startupCheck!(); await service.mediaOperations.run(async () => {});
    assert.equal(calls.slice(beforeAutomaticRetry).filter((path) => path === 'refresh-video').length, 2, 'automatic retry must be bounded to one attempt per source');
    assert.deepEqual(startupFailures, ['screen']);
  } finally { globalThis.setTimeout = realSetTimeout; }
  const remoteCamera = received.find((item) => item.source === 'camera').stream.getVideoTracks()[0];
  const audio = received.filter((item) => item.source === 'screen').at(-1).stream.getAudioTracks()[0];
  await service.retryRemoteVideo('peer', 'screen');
  assert.equal(remoteCamera.readyState, 'live'); assert.equal(audio.readyState, 'live');
  await service.unpublishAllTracks();
  assert.equal(service.publishedCameraTrack, camera, 'stopping the screen must preserve the camera');
  await service.disconnect();

  const staleCamera = new CloudflareRealtimeService(); staleCamera.setSessionToken('test-token');
  await staleCamera.publishStream(new Stream([new Track('preserved-screen')]));
  cameraAlreadyPublished = true;
  const retriedCamera = new Track('retried-camera');
  const callCount = calls.length;
  await staleCamera.setCameraTrack(retriedCamera);
  assert.deepEqual(calls.slice(callCount), ['publish-camera', 'unpublish-camera', 'publish-camera', 'camera-ready']);
  assert.equal(staleCamera.publishedCameraTrack, retriedCamera);
  assert.deepEqual(Peer.all.at(-1)!.getSenders().filter((sender: any) => sender.track).map((sender: any) => sender.track.id), ['preserved-screen', 'retried-camera']);
  await staleCamera.disconnect();

  const modeService = new CloudflareRealtimeService(); modeService.setSessionToken('test-token');
  const ownCamera = new Track('own-camera');
  await modeService.setCameraTrack(ownCamera);
  const ownSender = Peer.all.at(-1)!.getSenders().find((sender: any) => sender.track === ownCamera);
  const rearCamera = new Track('rear-camera');
  const beforeRotate = calls.length;
  await modeService.setCameraTrack(rearCamera);
  assert.equal(ownSender.track, rearCamera, 'rotation replaces track on the same sender');
  assert.equal(calls.length, beforeRotate, 'rotation does not republish or recreate subscriptions');
  await modeService.setCameraTrack(ownCamera);
  const modeReceived: any[] = []; const modeRemoved: string[] = [];
  modeService.setCallbacks({ onRemoteTrackSubscribed: (item: any) => modeReceived.push(item),
    onRemoteTrackUnsubscribed: (_id: string, source: string) => { if (source) modeRemoved.push(source); }, onConnectionStateChanged() {}, onError() {} });
  await modeService.subscribeToParticipant('peer', true);
  const originalCameraStream = modeService.remoteCameraStreams.get('peer');
  const originalCameraTrack = originalCameraStream.getVideoTracks()[0];
  const beforeModeChange = calls.length;
  failModeUpgrade = true;
  await assert.rejects(() => modeService.subscribeToParticipant('peer', false), /mode failed/);
  assert.equal(modeService.remoteCameraStreams.get('peer'), originalCameraStream, 'failed screen upgrade preserves camera');
  assert.equal(originalCameraTrack.readyState, 'live');
  assert.equal(modeService.cameraOnlySubscription, true);
  await modeService.subscribeToParticipant('peer', false);
  assert.equal(modeService.remoteCameraStreams.get('peer'), originalCameraStream);
  assert.equal(originalCameraTrack.readyState, 'live');
  assert.equal(ownSender.track, ownCamera, 'watching another screen must preserve the locally published camera sender');
  assert.equal(ownCamera.readyState, 'live');
  assert.equal(modeReceived.filter((item) => item.source === 'camera').length, 1, 'upgrade does not recreate the camera stream');
  assert.equal(modeService.remoteStreams.get('peer').getVideoTracks().length, 1, 'new screen track must not be classified as camera');
  assert.equal(modeService.remoteStreams.get('peer').getAudioTracks().length, 1);
  assert.ok(!calls.slice(beforeModeChange).includes('unsubscribe'));
  const duplicateCamera = Peer.all.at(-1)!.getTransceivers().find((item: any) => item.mid === 'camera-mid');
  Peer.all.at(-1)!.ontrack!({ track: originalCameraTrack, transceiver: duplicateCamera });
  assert.equal(modeReceived.filter((item) => item.source === 'camera').length, 1, 'duplicate camera events must not reattach the player');
  await modeService.subscribeToParticipant('peer', true);
  assert.equal(modeService.remoteCameraStreams.get('peer'), originalCameraStream);
  assert.equal(originalCameraTrack.readyState, 'live');
  assert.deepEqual(modeRemoved, ['screen']);
  assert.equal(ownSender.track, ownCamera);
  await modeService.subscribeToParticipant('peer', false);
  const preservedScreen = modeService.remoteStreams.get('peer');
  remoteCameraActive = false;
  await modeService.refreshSubscription('peer');
  assert.equal(modeService.remoteStreams.get('peer'), preservedScreen, 'camera-off notification preserves the screen player');
  assert.equal(preservedScreen.getVideoTracks()[0].readyState, 'live');
  assert.equal(preservedScreen.getAudioTracks()[0].readyState, 'live');
  remoteCameraActive = true;
  await modeService.refreshSubscription('peer');
  assert.equal(modeService.remoteStreams.get('peer'), preservedScreen, 'camera-on notification preserves screen and audio');
  lostSubscription = true;
  const beforeRestore = calls.length;
  await modeService.refreshSubscription('peer');
  assert.ok(calls.slice(beforeRestore).includes('subscribe'), 'publisher reconnect restores a removed server subscription');
  assert.equal(ownCamera.readyState, 'live');
  const audioBeforeStop = modeService.remoteStreams.get('peer').getAudioTracks()[0];
  const orphanCamera = new Track('orphan-camera-sender');
  const orphanSender = Peer.all.at(-1)!.addTrack(orphanCamera);
  const stopGate = deferred();
  const blockedSignaling = modeService.mediaOperations.run(async () => { await stopGate.promise; });
  const stopCamera = modeService.setCameraTrack(null);
  assert.equal(ownCamera.readyState, 'ended', 'camera off releases hardware before queued signaling');
  assert.equal(ownSender.track, null, 'camera sender is detached immediately');
  assert.equal(orphanCamera.readyState, 'ended', 'older camera senders cannot retain hardware');
  assert.equal(orphanSender.track, null);
  assert.equal(audioBeforeStop.readyState, 'live', 'camera off preserves remote audio');
  stopGate.resolve(); await blockedSignaling; await stopCamera;
  await modeService.disconnect();

  const failedService = new CloudflareRealtimeService(); failedService.setSessionToken('test-token');
  failCamera = true;
  const failedPublish = failedService.setCameraTrack(new Track('broken-camera'));
  const failure = assert.rejects(failedPublish, /camera failed/);
  const publishAfterFailure = failedService.publishStream(new Stream([new Track('screen-after-failure')]));
  await failure; await publishAfterFailure; await failedService.disconnect(); failCamera = false;

  const leaving = new CloudflareRealtimeService(); leaving.setSessionToken('test-token');
  pendingSession = deferred();
  const opening = leaving.setCameraTrack(new Track('cancelled-camera'));
  const openingFailure = assert.rejects(opening, { name: 'AbortError' });
  await tick(); const exit = leaving.disconnect();
  await openingFailure; await exit;
  assert.equal(leaving.peerConnection, null, 'leaving must not resurrect the peer connection');
  console.log('PASS media reliability: shared SDP queue, failure recovery, cancellation, first-frame detection, autoplay retry, separate camera/screen stats and isolated video recovery.');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
