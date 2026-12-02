import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StageGrid } from '../src/renderer/src/components/StageGrid';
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
const props: React.ComponentProps<typeof StageGrid> = {
  mobile: true,
  members: [{ participantId: 'self', identity: 'Teste', isSelf: true }],
  currentUser: { name: 'Teste', participantId: 'self' },
  cameraStream: null, isCameraActive: false, isCameraLoading: false,
  cameraLoadingParticipants: new Set(), localStream: null, isStreaming: false,
  remoteStreams: new Map(), remoteCameraStreams: new Map(), activeStreamers: new Map(), streamViewers: new Map(),
  viewMode: 'grid', focusedStreamId: null, qualityPreset: '720p30',
  onWatchStream: noop, onToggleCamera: noop, onToggleScreenShare: noop,
  onChangeQuality: noop, onLeaveRoom: noop, onToggleViewMode: noop, onSelectFocus: noop,
};

function render(secure: boolean, overrides: Partial<typeof props> = {}, screen = false, desktop = false) {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    isSecureContext: secure,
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
console.log('Mobile media controls: capability, permission error, loading, active camera and HTTP/HTTPS checks passed.');
