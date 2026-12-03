import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StageGrid } from '../src/renderer/src/components/StageGrid';
import { buildStageTiles } from '../src/renderer/src/video/stageTiles';
import { cameraCaptureErrorMessage, cameraUnavailableReason, screenShareUnavailableReason } from '../src/renderer/src/video/mediaCapabilities';

const mobileBrowser = { secure: true, camera: true, screen: false, desktopCapture: false };
assert.equal(cameraUnavailableReason(mobileBrowser), null);
assert.match(cameraUnavailableReason({ ...mobileBrowser, secure: false, camera: false })!, /HTTPS/);
assert.equal(cameraUnavailableReason({ ...mobileBrowser, secure: false, desktopCapture: true }), null);
assert.equal(cameraUnavailableReason({ ...mobileBrowser, secure: false }), null);
assert.match(cameraUnavailableReason({ ...mobileBrowser, camera: false, secure: false, desktopCapture: true })!, /Tellas/);
assert.match(screenShareUnavailableReason(mobileBrowser)!, /não permite compartilhar/);
assert.equal(screenShareUnavailableReason({ ...mobileBrowser, desktopCapture: true }), null);
assert.equal(screenShareUnavailableReason({ ...mobileBrowser, screen: true }), null);
assert.match(cameraCaptureErrorMessage({ name: 'NotAllowedError' }), /negado/);
assert.match(cameraCaptureErrorMessage({ name: 'NotReadableError' }), /ocupada/);
assert.match(cameraCaptureErrorMessage({ name: 'NotFoundError' }), /Nenhuma câmera/);

const noop = () => { };
const tile = (kind: 'screen' | 'participant', participantId = 'person') => ({ kind, participantId });
assert.deepEqual(buildStageTiles([{ id: 'person', cameraEnabled: false }], []), [tile('participant')]);
assert.deepEqual(buildStageTiles([{ id: 'person', cameraEnabled: false }], ['person']), [tile('screen')]);
assert.deepEqual(buildStageTiles([{ id: 'person', cameraEnabled: true }], []), [tile('participant')]);
assert.deepEqual(buildStageTiles([{ id: 'person', cameraEnabled: true }], ['person']), [tile('screen'), tile('participant')]);
assert.deepEqual(buildStageTiles([{ id: 'a', cameraEnabled: true }, { id: 'b', cameraEnabled: false }], ['b', 'a', 'newcomer']),
  [tile('screen', 'a'), tile('participant', 'a'), tile('screen', 'b'), tile('screen', 'newcomer')], 'cards stay grouped by person, even if a stream arrives before its member');
const props: React.ComponentProps<typeof StageGrid> = {
  mobile: true,
  members: [{ participantId: 'self', identity: 'Teste', isSelf: true }],
  currentUser: { name: 'Teste', participantId: 'self' },
  cameraStream: null, isCameraActive: false, isCameraLoading: false,
  cameraLoadingParticipants: new Set(), localStream: null, isStreaming: false,
  remoteStreams: new Map(), remoteCameraStreams: new Map(), activeStreamers: new Map(), streamViewers: new Map(),
  viewMode: 'grid', focusedStreamId: null, qualityPreset: '720p30',
  onWatchStream: noop, onStopWatch: noop, onToggleCamera: noop, onToggleScreenShare: noop,
  onChangeQuality: noop, onLeaveRoom: noop, onToggleViewMode: noop, onSelectFocus: noop,
};

function render(secure: boolean, overrides: Partial<typeof props> = {}, screen = false, desktop = false) {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    isSecureContext: secure,
    innerWidth: 844, innerHeight: 390, ontouchstart: null,
    matchMedia: () => ({ matches: true }),
    ...(desktop ? { electronAPI: { getSources: noop } } : {}),
  } });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, value: {
    mediaDevices: secure || desktop ? { getUserMedia: noop, ...(screen ? { getDisplayMedia: noop } : {}) } : undefined,
    }
  });
  return renderToStaticMarkup(<StageGrid {...props} {...overrides} />);
}

const http = render(false);
assert.match(http, /HTTPS/);
assert.match(http, /<button[^>]*disabled=""[^>]*aria-label="Ligar câmera"/);
assert.doesNotMatch(http, /aria-label="Compartilhar tela"/);

const https = render(true);
assert.match(https, /aria-label="Ligar câmera"/);
assert.doesNotMatch(https, /<button[^>]*disabled=""/);
assert.doesNotMatch(https, /aria-label="Compartilhar tela"/);
assert.match(https, /Sair da Sala/);

const electron = render(false, { mobile: false }, false, true);
assert.match(electron, /aria-label="Ligar câmera"/);
assert.doesNotMatch(electron, /<button[^>]*disabled=""[^>]*aria-label="Ligar câmera"/);
assert.doesNotMatch(electron, /Abra o Tellas por HTTPS/);
assert.match(electron, /aria-label="Compartilhar tela"/);

const pending = render(true, { isCameraLoading: true });
assert.match(pending, /<button[^>]*disabled=""[^>]*aria-busy="true"/);

const screenPending = render(true, { isScreenShareLoading: true }, true);
assert.match(screenPending, /<button[^>]*disabled=""[^>]*aria-busy="true"[^>]*aria-label="Compartilhar tela"/);

const active = render(true, { isCameraActive: true, cameraStream: {} as MediaStream });
assert.match(active, /aria-pressed="true"[^>]*aria-busy="false"[^>]*aria-label="Desligar câmera"/);
assert.match(active, /playsinline=""/);
assert.match(active, /muted=""/);
assert.doesNotMatch(active, /scale-x/);

const availableStreamers = new Map([['publisher', { participantId: 'publisher', displayName: 'Publisher' }]]);
const idleStream = render(true, { activeStreamers: availableStreamers });
assert.match(idleStream, />Assistir</);
assert.doesNotMatch(idleStream, /aria-label="Ampliar transmissão"/);
const connectingStream = render(true, { activeStreamers: availableStreamers, watchingParticipantId: 'publisher', isWatchLoading: true });
assert.match(connectingStream, /Conectando à transmissão/);
assert.match(connectingStream, /disabled="" aria-busy="true"/);
assert.match(connectingStream, />Cancelar</);
const failedStream = render(true, { activeStreamers: availableStreamers, watchingParticipantId: 'publisher', watchError: 'Falha de conexão' });
assert.match(failedStream, /role="alert"/);
assert.match(failedStream, /Tentar novamente/);
const remoteStream = { getAudioTracks: () => [] } as unknown as MediaStream;
const watchingStream = render(true, {
  activeStreamers: availableStreamers,
  remoteStreams: new Map([['publisher', { stream: remoteStream, participantId: 'publisher', displayName: 'Publisher' }]]),
  watchingParticipantId: 'publisher',
});
assert.match(watchingStream, /aria-label="Ampliar transmissão"/);
assert.match(watchingStream, /aria-label="Parar de assistir"/);
assert.doesNotMatch(watchingStream, />Assistir</);
assert.doesNotMatch(watchingStream, /fixed inset-0/, 'inline player must remain in its tile even on a landscape phone');
assert.match(watchingStream, /grid-template-columns:minmax\(0, 1fr\)/, 'phone keeps a single column in landscape too');
const switchingStream = render(true, { activeStreamers: availableStreamers, watchingParticipantId: 'another-publisher' });
assert.match(switchingStream, />Trocar transmissão</);
const expandedStream = render(true, {
  activeStreamers: availableStreamers,
  remoteStreams: new Map([['publisher', { stream: remoteStream, participantId: 'publisher', displayName: 'Publisher' }]]),
  viewMode: 'focus', focusedStreamId: 'publisher', watchingParticipantId: 'publisher',
});
assert.match(expandedStream, /aria-label="Recolher transmissão"/);
assert.match(expandedStream, /aria-label="Parar de assistir"/);
assert.match(expandedStream, />Recolher</);
assert.match(expandedStream, />Parar</);
assert.equal((expandedStream.match(/<video /g) || []).length, 1, 'expanded screen has one player, not a duplicate');
const publisherMembers = [...props.members, { participantId: 'publisher', identity: 'Publisher' }];
const screenOnly = render(true, { members: publisherMembers, activeStreamers: availableStreamers });
assert.match(screenOnly, /aria-label="Tela de Publisher"/);
assert.doesNotMatch(screenOnly, /aria-label="Participante Publisher"/, 'screen replaces the person avatar instead of duplicating it');
assert.doesNotMatch(screenOnly, /aria-label="Câmera de Publisher"/);
const bothBeforeFrames = render(true, { members: publisherMembers, activeStreamers: availableStreamers, activeCameraParticipants: new Set(['publisher']) });
assert.match(bothBeforeFrames, /aria-label="Tela de Publisher"/);
assert.match(bothBeforeFrames, /aria-label="Câmera de Publisher"/, 'camera state from signaling creates the second card before frames arrive');
const cameraOnly = render(true, { members: publisherMembers, remoteCameraStreams: new Map([['publisher', remoteStream]]) });
assert.match(cameraOnly, /aria-label="Câmera de Publisher"/);
assert.doesNotMatch(cameraOnly, /aria-label="Tela de Publisher"/);
const localScreen = render(true, { isStreaming: true, localStream: remoteStream });
assert.match(localScreen, /aria-label="Tela de Teste"/);
assert.doesNotMatch(localScreen, /aria-label="Participante Teste"/);
const localBoth = render(true, { isStreaming: true, localStream: remoteStream, isCameraActive: true, cameraStream: remoteStream });
assert.match(localBoth, /aria-label="Tela de Teste"/);
assert.match(localBoth, /aria-label="Câmera de Teste"/);
console.log('Mobile media controls: capabilities, playback states and grouped screen/camera cards passed.');

const rotating = render(true, { isCameraActive: true, onRotateCamera: () => {}, cameraStream: {} as MediaStream });
assert.match(rotating, /aria-label="Alternar c\u00e2mera frontal e traseira"/);
const desktopRotation = render(true, { mobile: false, isCameraActive: true, onRotateCamera: () => {}, cameraStream: {} as MediaStream });
assert.doesNotMatch(desktopRotation, /aria-label="Alternar c\u00e2mera frontal e traseira"/);
