export interface MediaCapabilities {
  secure: boolean;
  camera: boolean;
  screen: boolean;
  desktopCapture: boolean;
}

export function readMediaCapabilities(): MediaCapabilities {
  return {
    secure: window.isSecureContext,
    camera: typeof navigator.mediaDevices?.getUserMedia === 'function',
    screen: typeof navigator.mediaDevices?.getDisplayMedia === 'function',
    desktopCapture: Boolean(window.electronAPI?.getSources),
  };
}

export function cameraUnavailableReason(capabilities: MediaCapabilities): string | null {
  // The capture API is authoritative: Electron may expose it on a development
  // origin even when isSecureContext is false. Let capture report permissions.
  if (capabilities.camera) return null;
  if (capabilities.desktopCapture) return 'O acesso à câmera não está disponível nesta janela do Tellas. Reinicie o aplicativo e verifique as permissões da câmera no sistema.';
  if (!capabilities.secure) return 'Abra o Tellas por HTTPS para ligar a câmera. O endereço HTTP da rede local permite assistir, mas não ativar a câmera.';
  return 'Este navegador não oferece acesso à câmera. Abra o Tellas em um navegador compatível.';
}

export function screenShareUnavailableReason(capabilities: MediaCapabilities): string | null {
  if (capabilities.desktopCapture) return null;
  if (!capabilities.secure) return 'O compartilhamento de tela precisa de HTTPS.';
  if (!capabilities.screen) return 'Este navegador não permite compartilhar a tela. Você pode continuar assistindo às transmissões e câmeras.';
  return null;
}

export function cameraCaptureErrorMessage(error: unknown): string {
  const name = error && typeof error === 'object' && 'name' in error ? error.name : '';
  switch (name) {
    case 'NotAllowedError': return 'O acesso à câmera foi negado. Permita a câmera nas configurações deste site e nas permissões do navegador no dispositivo.';
    case 'NotFoundError': return 'Nenhuma câmera foi encontrada neste dispositivo.';
    case 'NotReadableError': return 'A câmera está ocupada ou indisponível. Feche outros aplicativos que usam a câmera e tente novamente.';
    case 'OverconstrainedError': return 'A câmera não aceita as configurações solicitadas. Tente outra câmera ou navegador.';
    default: return 'Não foi possível iniciar a câmera. Verifique as permissões e tente novamente.';
  }
}
