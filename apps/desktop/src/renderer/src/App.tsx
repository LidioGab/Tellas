import React, { useEffect, useState, useCallback, useRef } from 'react';
import { socket } from './services/socket';
import {
  cloudflareRealtimeService,
  isRoomNotFoundError,
  type RemoteStreamInfo,
} from './services/cloudflareRealtimeService';
import { audioCaptureManager } from './audio/AudioCaptureManager';
import {
  getActualDisplaySurface,
  resolveWebAudioPolicy,
  sanitizeMediaStreamForPolicy
} from './audio/webCapturePolicy';
import { DesktopSource, VIDEO_QUALITY_PRESETS, WindowsAudioEnvironment, AudioCaptureStrategy, type StreamViewerInfo } from '@stream-app/shared';
import { SourcePickerModal } from './components/SourcePickerModal';
import { WindowControls } from './components/WindowControls';
import { StreamPublisher } from './components/StreamPublisher';
import { TellasLogo } from './components/TellasLogo';
import { AppUpdateControl } from './components/AppUpdateControl';
import {
  Monitor,
  Users,
  Copy,
  Check,
  Tv,
  PlusCircle,
  LogIn,
  LogOut,
  User,
  Settings,
  Crown,
  X,
  AlertTriangle,
  Play,
  Radio,
  Lock,
  Unlock,
  UserX,
  History,
  ArrowRight,
  ClipboardPaste,
  Loader2,
  ChevronDown,
  Video,
  VideoOff,
  MonitorUp,
  Grid
} from 'lucide-react';

import { StageGrid } from './components/StageGrid';
import { CameraCaptureSession } from './video/cameraCaptureSession';
import { cameraUnavailableReason, screenShareUnavailableReason, readMediaCapabilities, cameraCaptureErrorMessage } from './video/mediaCapabilities';

import { useLayoutMode } from './hooks/useLayoutMode';
import { runAtomicPublishLifecycle, type PublishCommandResponse } from './services/publishLifecycle';

interface Member {
  participantId?: string;
  socketId?: string;
  identity: string;
  isHost?: boolean;
  canPublish?: boolean;
  role?: 'host' | 'participant';
}

function generateRandomName(): string {
  const adjectives = ['Player', 'Cyber', 'Shadow', 'Neo', 'Gamer', 'Apex', 'Hyper', 'Sonic'];
  const num = Math.floor(100 + Math.random() * 900);
  return `${adjectives[Math.floor(Math.random() * adjectives.length)]}${num}`;
}

interface RemoteStreamItem {
  stream: MediaStream;
  participantId: string;
  displayName: string;
}

interface ActiveStreamerInfo {
  participantId: string;
  displayName: string;
}

interface ActionModalState {
  type: 'kick' | 'transfer';
  targetParticipantId?: string;
  targetSocketId?: string;
  targetName: string;
}

const LAST_ROOM_KEY = 'tellas_last_room';
const LEGACY_LAST_DESKTOP_ROOM_KEY = 'tellas_desktop_last_room';

function getLastRoom(): string {
  if (typeof window === 'undefined') return '';
  try {
    return localStorage.getItem(LAST_ROOM_KEY)
      || localStorage.getItem(LEGACY_LAST_DESKTOP_ROOM_KEY)
      || '';
  } catch (_) {
    return '';
  }
}

function emitStreamCommand(
  event: 'reserve-stream' | 'confirm-stream' | 'release-stream-reservation',
  roomId: string,
): Promise<PublishCommandResponse> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error(`Tempo limite em ${event}.`)), 10_000);
    socket.emit(event, { roomId }, (response: PublishCommandResponse) => {
      window.clearTimeout(timeout);
      resolve(response || { success: false, error: `Resposta inválida em ${event}.` });
    });
  });
}

function emitStopStreamCommand(roomId: string): Promise<PublishCommandResponse> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error('Tempo limite ao encerrar transmissão.')), 10_000);
    socket.emit('stop-stream', { roomId }, (response: PublishCommandResponse) => {
      window.clearTimeout(timeout);
      resolve(response || { success: false, error: 'Resposta inválida ao encerrar transmissão.' });
    });
  });
}

export const App: React.FC = () => {
  const [userName, setUserName] = useState<string>(() => {
    return localStorage.getItem('stream_username') || generateRandomName();
  });
  const [roomId, setRoomId] = useState<string>(() => sessionStorage.getItem('tellas_session_room') || '');
  const [inputRoomId, setInputRoomId] = useState<string>('');
  const [lastRoomId, setLastRoomId] = useState<string>(getLastRoom);
  const [isJoiningRoom, setIsJoiningRoom] = useState<boolean>(false);
  const [isInRoom, setIsInRoom] = useState<boolean>(() => Boolean(
    sessionStorage.getItem('tellas_session_room') && sessionStorage.getItem('tellas_session_token')
  ));
  const [isHost, setIsHost] = useState<boolean>(false);
  const [isRoomLocked, setIsRoomLocked] = useState<boolean>(false);
  const [actionModal, setActionModal] = useState<ActionModalState | null>(null);
  const [myParticipantId, setMyParticipantId] = useState<string>(() => {
    return sessionStorage.getItem('tellas_participant_id') || '';
  });
  const [members, setMembers] = useState<Member[]>([]);
  const [copied, setCopied] = useState<boolean>(false);



  // Audio environment & strategy
  const [audioEnv, setAudioEnv] = useState<WindowsAudioEnvironment | null>(null);
  const [audioWarningMessage, setAudioWarningMessage] = useState<string | null>(null);
  const [diagnosticLogPath, setDiagnosticLogPath] = useState<string | null>(null);

  // Stream state
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [selectedStreamParticipantId, setSelectedStreamParticipantId] = useState<string | null>(null);
  const [selectedSource, setSelectedSource] = useState<DesktopSource | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<Map<string, RemoteStreamItem>>(new Map());
  const [remoteCameraStreams, setRemoteCameraStreams] = useState<Map<string, MediaStream>>(new Map());
  const [activeCameraParticipants, setActiveCameraParticipants] = useState<Set<string>>(() => new Set());
  const [activeStreamers, setActiveStreamers] = useState<Map<string, ActiveStreamerInfo>>(new Map());
  const [streamViewers, setStreamViewers] = useState<Map<string, StreamViewerInfo[]>>(new Map());
  const [isStreamLoading, setIsStreamLoading] = useState<boolean>(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [isStreaming, setIsStreaming] = useState<boolean>(false);
  const [isStartingStream, setIsStartingStream] = useState<boolean>(false);

  // Who is streaming (display name string)
  const [streamingIdentity, setStreamingIdentity] = useState<string | null>(null);

  // Quality preset
  const [qualityPreset, setQualityPreset] = useState<string>('1080p30');

  // Camera & Grid View Mode (Discord-style stage)
  const [isCameraActive, setIsCameraActive] = useState<boolean>(false);
  const [isCameraLoading, setIsCameraLoading] = useState<boolean>(false);
  const [cameraErrorMessage, setCameraErrorMessage] = useState<string | null>(null);
  const [cameraLoadingParticipants, setCameraLoadingParticipants] = useState<Set<string>>(() => new Set());
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  cameraStreamRef.current = cameraStream;
  const cameraOperationRef = useRef(false);
  const cameraFacingRef = useRef<'user' | 'environment'>('user');
  const cameraCaptureRef = useRef(new CameraCaptureSession());
  const [isCameraPublished, setIsCameraPublished] = useState(false);
  const [cameraPublishError, setCameraPublishError] = useState<string | null>(null);
  const [stageViewMode, setStageViewMode] = useState<'grid' | 'focus'>('grid');
  const [focusedStreamId, setFocusedStreamId] = useState<string | null>(null);

  useEffect(() => () => {
    cameraCaptureRef.current.stop(cameraStreamRef.current);
    cameraStreamRef.current = null;
  }, [roomId]);

  // Device & layout classification (DESKTOP, MOBILE_PORTRAIT, MOBILE_LANDSCAPE)
  const { layoutMode, isFullscreen } = useLayoutMode();

  // Query audio environment on mount
  useEffect(() => {
    if (typeof window !== 'undefined' && window.electronAPI?.getAudioEnvironment) {
      window.electronAPI.getAudioEnvironment()
        .then((env) => {
          setAudioEnv(env);
        })
        .catch((err) => {
          console.warn('[App] Failed to fetch audio environment:', err);
        });
    }
  }, []);

  const hasAnyRemoteStream = remoteStreams.size > 0;
  const hasAnyActiveStreamer = activeStreamers.size > 0;
  const selectedStreamParticipantIdRef = useRef<string | null>(null);
  const watchRequestRef = useRef(0);
  const localStreamRef = useRef<MediaStream | null>(null);
  const stoppingPublicationRef = useRef(false);
  const roomMembershipReadyRef = useRef(false);
  const roomRecoveryPromiseRef = useRef<Promise<void> | null>(null);
  const roomLossHandledRef = useRef(false);

  useEffect(() => {
    selectedStreamParticipantIdRef.current = selectedStreamParticipantId;
  }, [selectedStreamParticipantId]);

  // Handle nickname persistence
  const handleNameChange = (name: string) => {
    setUserName(name);
    localStorage.setItem('stream_username', name);
  };

  const getEffectiveIdentity = useCallback(() => {
    const trimmed = userName.trim();
    return trimmed.length > 0 ? trimmed : `User-${Math.random().toString(36).substring(2, 6)}`;
  }, [userName]);

  // Resolves a user-friendly display name for a given participantId
  const resolveDisplayName = useCallback(
    (participantId: string, liveKitName?: string): string => {
      const member = members.find((m) => m.participantId === participantId);
      if (member?.identity && member.identity.trim().length > 0) {
        return member.identity;
      }
      if (liveKitName && liveKitName.trim().length > 0) {
        return liveKitName;
      }
      return 'Participante';
    },
    [members]
  );

  const resetLostRoom = useCallback(async (message: string) => {
    cameraCaptureRef.current.stop();
    setCameraStream(null); setIsCameraPublished(false); setCameraPublishError(null);
    cameraOperationRef.current = false;
    setActiveCameraParticipants(new Set());
    if (roomLossHandledRef.current) return;
    roomLossHandledRef.current = true;
    roomMembershipReadyRef.current = false;
    audioCaptureManager.stop();
    localStreamRef.current?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    localStreamRef.current = null;
    try {
      sessionStorage.removeItem('tellas_session_token');
      sessionStorage.removeItem('tellas_session_room');
      sessionStorage.removeItem('tellas_participant_id');
    } catch (_) { }
    setMyParticipantId('');
    setIsInRoom(false);
    setIsHost(false);
    setIsRoomLocked(false);
    setRoomId('');
    setMembers([]);
    setLocalStream(null);
    setIsStreaming(false);
    setIsStartingStream(false);
    setSelectedSource(null);
    setStreamingIdentity(null);
    setIsCameraLoading(false);
    setIsCameraActive(false);
    localStreamRef.current = null;
    setLocalStream(null);
    setRemoteStreams(new Map());
    setRemoteCameraStreams(new Map());
    setActiveStreamers(new Map());
    setStreamViewers(new Map());
    setSelectedStreamParticipantId(null);
    setSelectedSource(null);
    setIsStreamLoading(false);
    setStreamError(null);
    setIsStreaming(false);
    setStreamingIdentity(null);
    await cloudflareRealtimeService.disconnect();
    cloudflareRealtimeService.setSessionToken(null);
    cloudflareRealtimeService.setDiagnosticContext(null, null);
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    alert(message);
  }, []);

  const recoverRoomMembership = useCallback((): Promise<void> => {
    if (!isInRoom || !roomId) return Promise.resolve();
    if (roomRecoveryPromiseRef.current) return roomRecoveryPromiseRef.current;

    const savedRoom = sessionStorage.getItem('tellas_session_room');
    const savedToken = sessionStorage.getItem('tellas_session_token');
    if (!savedToken || savedRoom !== roomId) {
      return resetLostRoom('Sua sessão da sala não está mais disponível. Entre novamente.');
    }

    roomMembershipReadyRef.current = false;
    const recovery = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeout = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Tempo limite ao recuperar a sala.'));
      }, 10_000);
      socket.emit('join-room', {
        roomId,
        identity: getEffectiveIdentity(),
        sessionToken: savedToken,
      }, (res: any) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeout);
        if (!res?.success) {
          reject(Object.assign(new Error(res?.error || 'Não foi possível recuperar a sala.'), { code: res?.code }));
          return;
        }

        cloudflareRealtimeService.setSessionToken(res.sessionToken || savedToken);
        cloudflareRealtimeService.setDiagnosticContext(res.roomId, res.participantId);
        setMyParticipantId(res.participantId || '');
        setRoomId(res.roomId);
        setIsInRoom(true);
        setIsHost(Boolean(res.isHost));
        setIsRoomLocked(Boolean(res.isLocked));
        const recoveredMembers: Member[] = res.members || [];
        setMembers(recoveredMembers);
        setActiveStreamers(new Map((res.activeStreamers || []).map((participantId: string) => {
          const member = recoveredMembers.find((item) => item.participantId === participantId);
          return [participantId, { participantId, displayName: member?.identity || 'Participante' }];
        })));
        setStreamViewers(new Map(Object.entries(res.streamViewers || {}) as [string, StreamViewerInfo[]][]));
        roomLossHandledRef.current = false;
        roomMembershipReadyRef.current = true;
        resolve();
      });
    }).catch(async (error: Error & { code?: string }) => {
      if (error.code === 'ROOM_NOT_FOUND') {
        await resetLostRoom('A sala foi encerrada no servidor. Crie ou entre em uma nova sala.');
      }
      throw error;
    });

    roomRecoveryPromiseRef.current = recovery.finally(() => {
      roomRecoveryPromiseRef.current = null;
    });
    return roomRecoveryPromiseRef.current;
  }, [getEffectiveIdentity, isInRoom, resetLostRoom, roomId]);

  const ensureRoomMembershipReady = useCallback(async (): Promise<void> => {
    if (!isInRoom || !roomId) throw new Error('Entre em uma sala antes de usar mídia.');
    if (roomMembershipReadyRef.current && socket.connected) return;
    if (!socket.connected) throw new Error('Reconectando à sala. Aguarde alguns segundos.');
    await recoverRoomMembership();
    if (!roomMembershipReadyRef.current) throw new Error('A sala ainda não foi recuperada.');
  }, [isInRoom, recoverRoomMembership, roomId]);

  useEffect(() => {
    const savedToken = sessionStorage.getItem('tellas_session_token');
    if (savedToken) cloudflareRealtimeService.setSessionToken(savedToken);

    const handleConnect = () => {
      if (!isInRoom || !roomId) return;
      void recoverRoomMembership().catch((error) => {
        if ((error as { code?: string })?.code !== 'ROOM_NOT_FOUND') {
          console.error('[App] Failed to recover room membership:', error);
        }
      });
    };
    const handleDisconnect = () => {
      if (isInRoom && roomId) roomMembershipReadyRef.current = false;
    };

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    if (socket.connected) handleConnect();
    return () => {
      socket.off('connect', handleConnect);
      socket.off('disconnect', handleDisconnect);
    };
  }, [isInRoom, recoverRoomMembership, roomId]);

  useEffect(() => {
    cloudflareRealtimeService.setDiagnosticContext(roomId, myParticipantId);
  }, [roomId, myParticipantId]);

  // ─── LiveKit Callbacks ──────────────────────────────────────────────

  useEffect(() => {
    cloudflareRealtimeService.setCallbacks({
      onRemoteTrackSubscribed: (info: RemoteStreamInfo) => {
        const resolvedName = resolveDisplayName(info.participantId, info.displayName);
        if (info.source === 'camera') {
          setRemoteCameraStreams((prev) => new Map(prev).set(info.participantId, info.stream));
          setCameraLoadingParticipants((prev) => {
            if (!prev.has(info.participantId)) return prev;
            const next = new Set(prev);
            next.delete(info.participantId);
            return next;
          });
          return;
        }
        if (info.participantId !== selectedStreamParticipantIdRef.current) return;
        setRemoteStreams((prev) =>
          new Map(prev).set(info.participantId, {
            stream: info.stream,
            participantId: info.participantId,
            displayName: resolvedName,
          })
        );
        setStreamingIdentity(resolvedName);
      },
      onRemoteTrackUnsubscribed: (participantId: string, source?: 'screen' | 'camera') => {
        if (source === 'camera' || !source) {
          setRemoteCameraStreams((prev) => {
            const next = new Map(prev);
            next.delete(participantId);
            return next;
          });
        }
        if (source === 'screen' || !source) {
          setRemoteStreams((prev) => {
            const next = new Map(prev);
            next.delete(participantId);
            return next;
          });
        }
        if (remoteStreams.size <= 1) setStreamingIdentity(null);
      },
      onConnectionStateChanged: () => undefined,
      onError: (error: Error) => {
        console.error('[App] Cloudflare Realtime error:', error);
      },
      onCameraPublicationChanged: (published: boolean) => {
        if (cameraCaptureRef.current.stream) setIsCameraPublished(published);
      },
      onPublicationRecoveryFailed: (error: Error, sources?: { screen: boolean; camera: boolean }) => {
        if (sources?.camera) {
          setIsCameraPublished(false);
          setCameraPublishError("Falha ao reconectar a camera. Tente enviar novamente.");
          setIsCameraLoading(false);
          cameraOperationRef.current = false;
        }
        if (sources && !sources.screen) return;
        console.error('[App] Cloudflare publication recovery failed:', error);
        const stream = localStreamRef.current;
        stream?.getVideoTracks().forEach((track) => { track.onended = null; });
        stream?.getTracks().forEach((track) => track.stop());
        audioCaptureManager.stop();
        localStreamRef.current = null;
        setLocalStream(null);
        setIsStreaming(false);
        setSelectedSource(null);
      },
      onSubscriptionFailed: (participantId: string, error: Error, cameraOnly = false) => {
        if (cameraOnly) {
          setCameraLoadingParticipants((prev) => {
            const next = new Set(prev);
            next.delete(participantId);
            return next;
          });
          setCameraErrorMessage('Não foi possível receber a câmera deste participante. Tente novamente.');
          return;
        }
        if (participantId !== selectedStreamParticipantIdRef.current) return;
        setIsStreamLoading(false);
        setStreamError(error.message || 'Não foi possível conectar à transmissão.');
      },
      onParticipantDisconnected: (participantId: string) => {
        setActiveStreamers((prev) => {
          const next = new Map(prev);
          next.delete(participantId);
          return next;
        });
        if (participantId === selectedStreamParticipantIdRef.current) {
          setSelectedStreamParticipantId(null);
          setIsStreamLoading(false);
        }
      },
    });
  }, [resolveDisplayName, remoteStreams.size]);

  useEffect(() => {
    if (!isInRoom || activeStreamers.size === 0) return;
    void cloudflareRealtimeService.connect().catch((error) => {
      console.warn('[App] Failed to prepare Cloudflare viewer session:', error);
    });
  }, [activeStreamers.size, isInRoom]);

  // ─── Socket.IO Room Events ──────────────────────────────────────────

  useEffect(() => {
    socket.on('user-joined', ({ socketId, participantId, identity, isHost: joinedHost }: any) => {
      console.log('[App] user-joined received:', { socketId, participantId, identity, joinedHost });
      setMembers((prev) => {
        const filtered = prev.filter((m) =>
          participantId && m.participantId ? m.participantId !== participantId : m.socketId !== socketId
        );
        return [
          ...filtered,
          {
            socketId,
            participantId,
            identity: identity || 'Convidado',
            isHost: !!joinedHost,
          },
        ];
      });
    });

    socket.on('user-left', ({ socketId, participantId }: any) => {
      if (participantId) setActiveCameraParticipants((previous) => {
        const next = new Set(previous);
        next.delete(participantId);
        return next;
      });
      console.log('[App] user-left received:', { socketId, participantId });
      setMembers((prev) =>
        prev.filter((m) => {
          if (participantId && m.participantId) return m.participantId !== participantId;
          return m.socketId !== socketId;
        })
      );
      if (participantId) {
        setCameraLoadingParticipants((prev) => {
          if (!prev.has(participantId)) return prev;
          const next = new Set(prev);
          next.delete(participantId);
          return next;
        });
        setRemoteStreams((prev) => {
          if (!prev.has(participantId)) return prev;
          const next = new Map(prev);
          next.delete(participantId);
          return next;
        });
        setRemoteCameraStreams((prev) => {
          if (!prev.has(participantId)) return prev;
          const next = new Map(prev);
          next.delete(participantId);
          return next;
        });
        setActiveStreamers((prev) => {
          const next = new Map(prev);
          next.delete(participantId);
          return next;
        });
        if (participantId === selectedStreamParticipantIdRef.current
          || cloudflareRealtimeService.subscribedParticipantId === participantId) {
          void cloudflareRealtimeService.unsubscribeFromParticipant(participantId, true, 'user-left');
        }
        if (participantId === selectedStreamParticipantIdRef.current) {
          setSelectedStreamParticipantId(null);
          setIsStreamLoading(false);
        }
      }
    });

    socket.on('room-members-updated', (updatedMembers: Member[]) => {
      console.log('[App] room-members-updated received:', updatedMembers);
      if (Array.isArray(updatedMembers)) {
        setMembers(updatedMembers);
        const me = updatedMembers.find((m) =>
          myParticipantId && m.participantId ? m.participantId === myParticipantId : m.socketId === socket.id
        );
        if (me && typeof me.isHost === 'boolean') {
          setIsHost(me.isHost);
        }
        setRemoteStreams((prev) => {
          if (prev.size === 0) return prev;
          let changed = false;
          const next = new Map(prev);
          for (const [pid, item] of next.entries()) {
            const member = updatedMembers.find((m) => m.participantId === pid);
            if (member?.identity && member.identity !== item.displayName) {
              next.set(pid, { ...item, displayName: member.identity });
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    });

    socket.on('stream-started', ({ participantId, identity }: { streamerSocketId?: string; participantId?: string; identity?: string } = {}) => {
      if (identity) setStreamingIdentity(identity);
      if (participantId) {
        if (import.meta.env.DEV) console.log('[CLOUDFLARE][STREAM_DISCOVERED]', { participantId, roomId, displayName: identity || resolveDisplayName(participantId) });
        setActiveStreamers((prev) => new Map(prev).set(participantId, {
          participantId,
          displayName: identity || resolveDisplayName(participantId),
        }));
      }
    });

    socket.on('stream-stopped', ({ participantId }: { participantId?: string } = {}) => {
      if (participantId) {
        if (import.meta.env.DEV) console.log('[CLOUDFLARE][TARGET_STREAM_STOPPED]', { participantId, wasCurrentTarget: participantId === selectedStreamParticipantIdRef.current });
        setRemoteStreams((prev) => {
          if (!prev.has(participantId)) return prev;
          const next = new Map(prev);
          next.delete(participantId);
          return next;
        });
        // Screen publication and camera capture have independent lifetimes.
        // Keep the camera stream and its mounted player during the downgrade.
        setActiveStreamers((prev) => {
          const next = new Map(prev);
          next.delete(participantId);
          return next;
        });
        setStreamViewers((prev) => {
          const next = new Map(prev);
          next.delete(participantId);
          return next;
        });
        if (cloudflareRealtimeService.subscribedParticipantId === participantId
          && !cloudflareRealtimeService.cameraOnlySubscription) {
          const cameraWasActive = cloudflareRealtimeService.hasRemoteCamera(participantId);
          void (cameraWasActive
            ? cloudflareRealtimeService.subscribeToParticipant(participantId, true)
            : cloudflareRealtimeService.unsubscribeFromParticipant(participantId, true, 'stream-stopped'))
            .catch((error) => console.warn('[App] Failed to retain camera subscription after screen stopped:', error));
        }
        if (participantId === selectedStreamParticipantIdRef.current) {
          setSelectedStreamParticipantId(null);
          setIsStreamLoading(false);
        }
      } else {
        setCameraLoadingParticipants(new Set());
        setActiveStreamers(new Map());
        setStreamViewers(new Map());
        setStreamViewers(new Map());
        void cloudflareRealtimeService.unsubscribeAll();
        setRemoteStreams(new Map());
        setRemoteCameraStreams(new Map());
        setStreamingIdentity(null);
      }
    });

    socket.on('camera-loading', ({ participantId, loading }: { participantId?: string; loading?: boolean } = {}) => {
      if (!participantId || participantId === myParticipantId) return;
      setCameraLoadingParticipants((prev) => {
        const next = new Set(prev);
        if (loading) next.add(participantId);
        else next.delete(participantId);
        return next;
      });
    });

    socket.on('camera-track-updated', ({ participantId, active }: { participantId?: string; active?: boolean } = {}) => {
      if (!participantId || participantId === myParticipantId) return;
      setActiveCameraParticipants((previous) => {
        const next = new Set(previous);
        if (active) next.add(participantId);
        else next.delete(participantId);
        return next;
      });
      if (!active) {
        setRemoteCameraStreams((previous) => {
          const next = new Map(previous);
          next.delete(participantId);
          return next;
        });
        setCameraLoadingParticipants((previous) => {
          const next = new Set(previous);
          next.delete(participantId);
          return next;
        });
      }
      const subscribedParticipantId = cloudflareRealtimeService.subscribedParticipantId;
      if (active && subscribedParticipantId === participantId) {
        void cloudflareRealtimeService.refreshSubscription(participantId)
          .catch((error) => console.warn('[App] Failed to refresh camera subscription:', error));
      } else if (active && !subscribedParticipantId) {
        void ensureRoomMembershipReady()
          .then(() => cloudflareRealtimeService.subscribeToParticipant(participantId, true))
          .catch((error) => console.warn('[App] Failed to subscribe to remote camera:', error));
      } else if (!active && subscribedParticipantId === participantId) {
        setCameraLoadingParticipants((prev) => {
          if (!prev.has(participantId)) return prev;
          const next = new Set(prev);
          next.delete(participantId);
          return next;
        });
        if (cloudflareRealtimeService.cameraOnlySubscription) {
          void cloudflareRealtimeService.unsubscribeFromParticipant(participantId);
          setRemoteCameraStreams((prev) => {
            const next = new Map(prev);
            next.delete(participantId);
            return next;
          });
        } else {
          void cloudflareRealtimeService.refreshSubscription(participantId)
            .catch((error) => console.warn('[App] Failed to refresh screen subscription:', error));
        }
      }
    });

    socket.on('stream-viewers-updated', ({ streamerParticipantId, viewers }: { streamerParticipantId: string; viewers: StreamViewerInfo[] }) => {
      setStreamViewers((prev) => new Map(prev).set(streamerParticipantId, viewers));
    });

    // ─── Host Administrative Events ──────────────────────────────────
    socket.on('kicked-from-room', ({ reason }: { reason?: string } = {}) => {
      void resetLostRoom(reason || 'Você foi expulso da sala pelo host.');
    });

    socket.on('room-lock-status-changed', ({ isLocked }: { isLocked: boolean }) => {
      setIsRoomLocked(isLocked);
    });

    socket.on('role-updated', ({ role, isHost: newIsHost, sessionToken }: any) => {
      console.log('[App] role-updated received:', { role, newIsHost });
      if (typeof newIsHost === 'boolean') {
        setIsHost(newIsHost);
      }
      if (sessionToken) {
        cloudflareRealtimeService.setSessionToken(sessionToken);
        try {
          sessionStorage.setItem('tellas_session_token', sessionToken);
        } catch (_) { }
      }
    });

    socket.on('host-transferred', ({ newHostParticipantId }: any) => {
      console.log('[App] host-transferred received:', newHostParticipantId);
      if (myParticipantId && newHostParticipantId === myParticipantId) {
        setIsHost(true);
      }
    });


    return () => {
      socket.off('user-joined');
      socket.off('user-left');
      socket.off('room-members-updated');
      socket.off('stream-started');
      socket.off('stream-stopped');
      socket.off('camera-loading');
      socket.off('camera-track-updated');
      socket.off('stream-viewers-updated');
      socket.off('kicked-from-room');
      socket.off('room-lock-status-changed');
      socket.off('role-updated');
      socket.off('host-transferred');
    };
  }, [roomId, isHost, getEffectiveIdentity, myParticipantId, resetLostRoom, resolveDisplayName]);

  // ─── Host Administrative Actions ───────────────────────────────────

  const handleToggleRoomLock = useCallback(() => {
    if (!roomId || !isHost) return;
    const targetLocked = !isRoomLocked;
    socket.emit('set-room-locked', { roomId, locked: targetLocked }, (res: any) => {
      if (res.success) {
        setIsRoomLocked(res.isLocked);
      } else {
        alert(res.error || 'Erro ao alterar estado da sala');
      }
    });
  }, [roomId, isHost, isRoomLocked]);

  const handleOpenKickModal = useCallback((targetParticipantId?: string, targetSocketId?: string, targetName?: string) => {
    if (!roomId || !isHost) return;
    setActionModal({
      type: 'kick',
      targetParticipantId,
      targetSocketId,
      targetName: targetName || 'o participante',
    });
  }, [roomId, isHost]);

  const handleOpenTransferModal = useCallback((targetParticipantId?: string, targetSocketId?: string, targetName?: string) => {
    if (!roomId || !isHost) return;
    setActionModal({
      type: 'transfer',
      targetParticipantId,
      targetSocketId,
      targetName: targetName || 'o participante',
    });
  }, [roomId, isHost]);

  const handleConfirmModalAction = useCallback(() => {
    if (!actionModal || !roomId || !isHost) return;
    const { type, targetParticipantId, targetSocketId } = actionModal;

    if (type === 'kick') {
      socket.emit('kick-participant', { roomId, targetParticipantId, targetSocketId }, (res: any) => {
        if (res.success) {
          if (res.members && Array.isArray(res.members)) {
            setMembers(res.members);
          } else {
            setMembers((prev) =>
              prev.filter((m) =>
                targetParticipantId && m.participantId
                  ? m.participantId !== targetParticipantId
                  : m.socketId !== targetSocketId
              )
            );
          }
        }
      });
    } else if (type === 'transfer') {
      socket.emit('transfer-host', { roomId, targetParticipantId, targetSocketId }, (res: any) => {
        if (res.success) {
          setIsHost(false);
          if (res.members && Array.isArray(res.members)) {
            setMembers(res.members);
          }
        }
      });
    }

    setActionModal(null);
  }, [actionModal, roomId, isHost]);

  const handleCloseModalAction = useCallback(() => {
    setActionModal(null);
  }, []);




  // ─── Room Actions ───────────────────────────────────────────────────

  const rememberRoom = useCallback((nextRoomId: string) => {
    const normalizedRoomId = nextRoomId.trim().toUpperCase();
    try {
      localStorage.setItem(LAST_ROOM_KEY, normalizedRoomId);
      localStorage.removeItem(LEGACY_LAST_DESKTOP_ROOM_KEY);
    } catch (_) { }
    setLastRoomId(normalizedRoomId);
  }, []);

  const forgetRoom = useCallback((staleRoomId: string) => {
    if (lastRoomId !== staleRoomId) return;
    try {
      localStorage.removeItem(LAST_ROOM_KEY);
      localStorage.removeItem(LEGACY_LAST_DESKTOP_ROOM_KEY);
    } catch (_) { }
    setLastRoomId('');
  }, [lastRoomId]);

  const handleCreateRoom = useCallback(() => {
    setActiveCameraParticipants(new Set());
    const identity = getEffectiveIdentity();
    try {
      sessionStorage.removeItem('tellas_session_token');
      sessionStorage.removeItem('tellas_session_room');
      sessionStorage.removeItem('tellas_participant_id');
    } catch (_) { }

    socket.emit('create-room', { identity }, (res: any) => {
      if (res.success) {
        roomMembershipReadyRef.current = true;
        roomLossHandledRef.current = false;
        if (res.sessionToken) {
          cloudflareRealtimeService.setSessionToken(res.sessionToken);
          cloudflareRealtimeService.setDiagnosticContext(res.roomId, res.participantId);
          try {
            sessionStorage.setItem('tellas_session_token', res.sessionToken);
            sessionStorage.setItem('tellas_session_room', res.roomId);
            sessionStorage.setItem('tellas_participant_id', res.participantId || '');
          } catch (_) { }
        }
        setMyParticipantId(res.participantId || '');
        setRoomId(res.roomId);
        rememberRoom(res.roomId);
        setIsInRoom(true);
        setIsHost(true);
        setIsRoomLocked(false);
        setMembers(res.members || [{ socketId: socket.id, participantId: res.participantId, identity, isHost: true }]);
        setActiveStreamers(new Map());
      } else {
        alert(res.error || 'Erro ao criar sala');
      }
    });
  }, [getEffectiveIdentity, rememberRoom]);

  const joinRoom = useCallback((requestedRoomId: string, fromLastRoomShortcut = false) => {
    const cleanRoomId = requestedRoomId.trim().toUpperCase();
    if (!cleanRoomId || isJoiningRoom) return;
    setActiveCameraParticipants(new Set());

    setIsJoiningRoom(true);
    const identity = getEffectiveIdentity();
    const savedRoom = sessionStorage.getItem('tellas_session_room');
    const savedToken = (savedRoom === cleanRoomId ? sessionStorage.getItem('tellas_session_token') : null) || undefined;

    socket.emit('join-room', { roomId: cleanRoomId, identity, sessionToken: savedToken }, (res: any) => {
      setIsJoiningRoom(false);
      if (res.success) {
        roomMembershipReadyRef.current = true;
        roomLossHandledRef.current = false;
        if (res.sessionToken) {
          cloudflareRealtimeService.setSessionToken(res.sessionToken);
          cloudflareRealtimeService.setDiagnosticContext(res.roomId, res.participantId);
          try {
            sessionStorage.setItem('tellas_session_token', res.sessionToken);
            sessionStorage.setItem('tellas_session_room', res.roomId);
            sessionStorage.setItem('tellas_participant_id', res.participantId || '');
          } catch (_) { }
        }
        setMyParticipantId(res.participantId || '');
        setRoomId(res.roomId);
        rememberRoom(res.roomId);
        setIsInRoom(true);
        setIsHost(res.isHost);
        setIsRoomLocked(res.isLocked || false);
        setMembers(res.members || [{ socketId: socket.id, participantId: res.participantId, identity, isHost: res.isHost }]);
        const joinedMembers: Member[] = res.members || [];
        setActiveStreamers(new Map((res.activeStreamers || []).map((participantId: string) => {
          const member = joinedMembers.find((item) => item.participantId === participantId);
          return [participantId, { participantId, displayName: member?.identity || 'Participante' }];
        })));
        setStreamViewers(new Map(Object.entries(res.streamViewers || {}) as [string, StreamViewerInfo[]][]));
      } else {
        if (fromLastRoomShortcut && res.code === 'ROOM_NOT_FOUND') {
          forgetRoom(cleanRoomId);
        }
        alert(res.error || 'Erro ao entrar na sala');
      }
    });
  }, [forgetRoom, getEffectiveIdentity, isJoiningRoom, rememberRoom]);

  const handleJoinRoom = useCallback((e: React.FormEvent) => {
    e.preventDefault();
    joinRoom(inputRoomId);
  }, [inputRoomId, joinRoom]);

  const handleJoinLastRoom = useCallback(() => {
    joinRoom(lastRoomId, true);
  }, [joinRoom, lastRoomId]);

  const handlePasteAndJoin = useCallback(async () => {
    if (isJoiningRoom) return;

    try {
      const clipboardText = await navigator.clipboard.readText();
      const pastedRoomId = clipboardText.trim().toUpperCase();
      if (!/^[A-Z0-9]{4,8}$/.test(pastedRoomId)) {
        alert('O conteúdo copiado não parece ser um código de sala válido.');
        return;
      }

      setInputRoomId(pastedRoomId);
      joinRoom(pastedRoomId);
    } catch (_) {
      alert('Não foi possível acessar a área de transferência. Cole o código manualmente.');
    }
  }, [isJoiningRoom, joinRoom]);

  const handleLeaveRoom = useCallback(() => {
    cameraCaptureRef.current.stop();
    setIsCameraPublished(false); setCameraPublishError(null);
    cameraOperationRef.current = false;
    setActiveCameraParticipants(new Set());
    roomMembershipReadyRef.current = false;
    const stream = localStreamRef.current;
    stream?.getTracks().forEach((track) => { track.onended = null; track.stop(); });
    localStreamRef.current = null;
    cameraStream?.getTracks().forEach((track) => track.stop());
    audioCaptureManager.stop();
    stoppingPublicationRef.current = false;

    const disconnectPromise = cloudflareRealtimeService.disconnect();
    if (roomId) socket.emit('leave-room', { roomId });
    cloudflareRealtimeService.setSessionToken(null);
    cloudflareRealtimeService.setDiagnosticContext(null, null);
    void disconnectPromise.catch((error) => {
      console.warn('[App] Media cleanup completed with an error after leaving:', error);
    });
    try {
      sessionStorage.removeItem('tellas_session_token');
      sessionStorage.removeItem('tellas_session_room');
      sessionStorage.removeItem('tellas_participant_id');
    } catch (_) { }
    setMyParticipantId('');
    setIsInRoom(false);
    setIsHost(false);
    setIsRoomLocked(false);
    setRoomId('');
    setMembers([]);
    if (cameraStream) {
      cameraStream.getTracks().forEach((track) => track.stop());
    }
    setCameraStream(null);
    setIsCameraActive(false);
    setIsCameraLoading(false);
    setCameraLoadingParticipants(new Set());
    setRemoteStreams(new Map());
    setRemoteCameraStreams(new Map());
    setActiveStreamers(new Map());
    setStreamViewers(new Map());
    setSelectedStreamParticipantId(null);
    setIsStreamLoading(false);
    setStreamError(null);
    setStreamingIdentity(null);
  }, [roomId, cameraStream]);

  const publishCurrentCamera = useCallback(async () => {
    const capture = cameraCaptureRef.current;
    const stream = capture.stream;
    const version = capture.version;
    const track = stream?.getVideoTracks()[0];
    if (!stream || !track || track.readyState !== 'live') return;
    cameraOperationRef.current = true;
    setIsCameraLoading(true); setCameraPublishError(null);
    try {
      await ensureRoomMembershipReady();
      if (!capture.isCurrent(version, stream)) return;
      socket.emit('camera-loading', { roomId, loading: true });
      await cloudflareRealtimeService.setCameraTrack(track);
      if (capture.isCurrent(version, stream)) setIsCameraPublished(true);
    } catch (error) {
      if (!capture.isCurrent(version, stream)) return;
      console.error('[Camera][PUBLICATION_FAILED]', { name: error instanceof Error ? error.name : 'Error', message: error instanceof Error ? error.message : String(error) });
      setIsCameraPublished(false);
      setCameraPublishError('A c\u00e2mera est\u00e1 ligada s\u00f3 para voc\u00ea. N\u00e3o foi poss\u00edvel enviar o v\u00eddeo. Tente novamente.');
    } finally {
      if (capture.isCurrent(version, stream)) {
        cameraOperationRef.current = false;
        setIsCameraLoading(false);
        socket.emit('camera-loading', { roomId, loading: false });
      }
    }
  }, [ensureRoomMembershipReady, roomId]);

  const startCamera = useCallback(async (facing: 'user' | 'environment', requireFacing = false) => {
    const capture = cameraCaptureRef.current;
    if (cameraOperationRef.current || !roomId) return;
    const unavailableReason = cameraUnavailableReason(readMediaCapabilities());
    if (unavailableReason) { setCameraErrorMessage(unavailableReason); return; }
    const version = capture.begin();
    cameraOperationRef.current = true;
    setIsCameraLoading(true); setCameraErrorMessage(null); setCameraPublishError(null);
    try {
      await ensureRoomMembershipReady();
      if (!capture.isCurrent(version)) return;
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: requireFacing ? { exact: facing } : { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false,
      });
      if (!capture.attach(stream, version, () => {
        console.warn('[Camera][CAPTURE_ENDED]', { version });
        cameraOperationRef.current = false;
        setCameraStream(null); setIsCameraActive(false); setIsCameraPublished(false); setIsCameraLoading(false); setCameraPublishError(null);
        setCameraErrorMessage('A captura da c\u00e2mera foi encerrada pelo dispositivo ou navegador. Verifique as permiss\u00f5es e tente ligar novamente.');
        socket.emit('camera-loading', { roomId, loading: false });
        void cloudflareRealtimeService.setCameraTrack(null).catch((error) => console.warn('[Camera][ENDED_CLEANUP_FAILED]', error));
      })) return;
      cameraFacingRef.current = (stream.getVideoTracks()[0].getSettings().facingMode as 'user' | 'environment') || facing;
      cameraStreamRef.current = stream;
      setCameraStream(stream); setIsCameraActive(true); setIsCameraPublished(false);
      await publishCurrentCamera();
    } catch (error) {
      if (capture.isCurrent(version)) {
        setIsCameraActive(false); setIsCameraPublished(false);
        setCameraErrorMessage(cameraCaptureErrorMessage(error));
        void cloudflareRealtimeService.setCameraTrack(null).catch(() => undefined);
      }
    } finally {
      if (capture.isCurrent(version) && !capture.stream) {
        cameraOperationRef.current = false; setIsCameraLoading(false);
      }
    }
  }, [ensureRoomMembershipReady, publishCurrentCamera, roomId]);

  const handleToggleCamera = useCallback(async () => {
    const capture = cameraCaptureRef.current;
    if (capture.stream || cameraStreamRef.current || isCameraActive) {
      capture.stop(cameraStreamRef.current);
      cameraStreamRef.current = null;
      cameraOperationRef.current = false;
      setCameraStream(null); setIsCameraActive(false); setIsCameraPublished(false);
      setIsCameraLoading(false); setCameraPublishError(null);
      socket.emit('camera-loading', { roomId, loading: false });
      void cloudflareRealtimeService.setCameraTrack(null).catch((error) => console.warn('[Camera][UNPUBLISH_FAILED]', error));
      return;
    }
    await startCamera(cameraFacingRef.current);
  }, [isCameraActive, roomId, startCamera]);

  const handleRotateCamera = useCallback(async () => {
    if (cameraOperationRef.current || !cameraCaptureRef.current.stream) return;
    const facing = cameraFacingRef.current === 'user' ? 'environment' : 'user';
    // Mobile devices often cannot open front and rear capture simultaneously.
    cameraCaptureRef.current.stop(cameraStreamRef.current);
    cameraStreamRef.current = null;
    setCameraStream(null);
    await startCamera(facing, true);
  }, [startCamera]);

  const copyRoomCode = useCallback(() => {
    navigator.clipboard.writeText(roomId);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [roomId]);

  // ─── Streaming Actions ───────────────────────────────────────

  const stopCurrentPublication = async (): Promise<boolean> => {
    const stream = localStreamRef.current;
    if (!stream || stoppingPublicationRef.current) return true;
    stoppingPublicationRef.current = true;

    // Release browser capture immediately; network cleanup can finish afterward.
    stream.getVideoTracks().forEach((track) => { track.onended = null; });
    stream.getTracks().forEach((track) => track.stop());
    audioCaptureManager.stop();
    localStreamRef.current = null;
    setLocalStream(null);
    setIsStreaming(false);
    setSelectedSource(null);

    let unpublishError: unknown = null;
    try {
      await cloudflareRealtimeService.unpublishAllTracks();
    } catch (error) {
      unpublishError = error;
      console.error('[App] Failed to unpublish Cloudflare tracks; signaling stop anyway:', error);
    }

    try {
      if (roomId) {
        const response = await emitStopStreamCommand(roomId);
        if (!response.success) throw new Error(response.error || 'Não foi possível encerrar a transmissão atual.');
      }
      if (unpublishError) {
        console.warn('[App] Screen publication state cleared; remote media cleanup may finish asynchronously.');
      }
      return true;
    } catch (error) {
      console.error('[App] Failed to announce stopped stream:', error);
      alert(error instanceof Error ? error.message : 'Não foi possível atualizar o estado da transmissão.');
      return false;
    } finally {
      stoppingPublicationRef.current = false;
    }
  };

  const startStreamingViaCloudflare = async (videoStream: MediaStream) => {
    try {
      await ensureRoomMembershipReady();
    } catch (error) {
      videoStream.getTracks().forEach((track) => track.stop());
      if (!isRoomNotFoundError(error)) {
        const message = error instanceof Error ? error.message : 'Não foi possível recuperar a sala.';
        alert(message);
      }
      throw error;
    }

    if (isStreaming && localStream) {
      const newVideoTrack = videoStream.getVideoTracks()[0];
      if (!newVideoTrack) {
        videoStream.getTracks().forEach((track) => track.stop());
        throw new Error('A nova fonte não forneceu vídeo.');
      }
      try {
        const preset = VIDEO_QUALITY_PRESETS[qualityPreset] || VIDEO_QUALITY_PRESETS['1080p30'];
        const previousVideoTrack = await cloudflareRealtimeService.replacePublishedVideoTrack(newVideoTrack, preset);
        previousVideoTrack.onended = null;
        previousVideoTrack.stop();
        const replacementStream = new MediaStream([newVideoTrack, ...localStream.getAudioTracks()]);
        localStreamRef.current = replacementStream;
        setLocalStream(replacementStream);
        return;
      } catch (error) {
        videoStream.getTracks().forEach((track) => track.stop());
        console.error('[App] Failed to replace published video track:', error);
        alert(error instanceof Error ? error.message : 'Não foi possível alterar a fonte da transmissão.');
        throw error;
      }
    }

    let finalStream = videoStream;
    const identity = getEffectiveIdentity();

    if (window.electronAPI?.startAudioCapture) {
      try {
        const audioRes = await audioCaptureManager.start(48000);
        if (audioRes.diagnosticLogPath) {
          setDiagnosticLogPath(audioRes.diagnosticLogPath);
        }

        if (!audioRes.success) {
          if (audioRes.code === 'VIRTUAL_AUDIO_REQUIRED') {
            setAudioWarningMessage('O áudio do sistema requer Windows 10 build 19041+ ou Windows 11. A transmissão continuará apenas com vídeo.');
          } else if (audioRes.code === 'WASAPI_START_FAILED' || audioRes.code === 'PROCESS_LOOPBACK_UNAVAILABLE') {
            setAudioWarningMessage('O Process Loopback não pôde ser ativado neste sistema. A transmissão continuará apenas com vídeo.');
          } else if (audioRes.code === 'DISCORD_PROCESS_TREE_AMBIGUOUS') {
            setAudioWarningMessage('Não foi possível isolar com segurança o áudio do Discord. A transmissão continuará sem áudio.');
          }
        } else {
          setAudioWarningMessage(null);
        }

        const audioTrack = audioCaptureManager.getAudioTrack();
        if (audioTrack) {
          const videoTracks = videoStream.getVideoTracks();
          finalStream = new MediaStream([...videoTracks, audioTrack]);
        }
      } catch (audioErr) {
        console.warn('[App] WASAPI audio capture failed:', audioErr);
      }
    }

    try {
      const audioTrack = finalStream.getAudioTracks()[0];
      const videoTrack = finalStream.getVideoTracks()[0];

      window.electronAPI?.sendAudioDiagnosticEvent?.('PUBLISH_STREAM_INIT', {
        hasAudioTrack: Boolean(audioTrack),
        audioTrackId: audioTrack?.id || 'NONE',
        audioTrackState: audioTrack?.readyState || 'NONE',
        videoTrackId: videoTrack?.id || 'NONE'
      }, 'CLOUDFLARE');

      await runAtomicPublishLifecycle({
        reserve: () => emitStreamCommand('reserve-stream', roomId),
        publish: () => cloudflareRealtimeService.publishStream(
          finalStream,
          VIDEO_QUALITY_PRESETS[qualityPreset] || VIDEO_QUALITY_PRESETS['1080p30'],
        ),
        confirm: () => emitStreamCommand('confirm-stream', roomId),
        rollbackPublish: () => cloudflareRealtimeService.unpublishAllTracks(),
        releaseReservation: () => emitStreamCommand('release-stream-reservation', roomId),
        onCleanupError: (operation, cleanupError) => {
          console.error(`[App] Failed atomic publish cleanup (${operation}):`, cleanupError);
        },
      });
      cloudflareRealtimeService.markPublicationConfirmed();

      window.electronAPI?.sendAudioDiagnosticEvent?.('PUBLISH_STREAM_SUCCESS', {
        status: 'STREAM_PUBLISHED',
        hasAudioTrack: Boolean(audioTrack),
        finalAudioResult: audioTrack ? 'AUDIO_PUBLISHED' : 'VIDEO_ONLY'
      }, 'CLOUDFLARE');

      localStreamRef.current = finalStream;
      setLocalStream(finalStream);
      setIsStreaming(true);
      setStreamingIdentity(identity);

    } catch (err: any) {
      console.error('[App] Failed to publish stream:', err);
      window.electronAPI?.sendAudioDiagnosticEvent?.('PUBLISH_STREAM_ERROR', {
        error: err.message
      }, 'CLOUDFLARE');
      if (isRoomNotFoundError(err)) {
        await resetLostRoom('A sala foi encerrada no servidor. Crie ou entre em uma nova sala.');
      } else {
        alert(`Erro ao iniciar transmissão: ${err.message}`);
      }
      setIsStreaming(false);
      localStreamRef.current = null;
      setLocalStream(null);
      if (finalStream) finalStream.getTracks().forEach((t) => t.stop());
    }
  };

  const handleStartCapture = async (source: DesktopSource) => {
    setIsStartingStream(true);
    const preset = VIDEO_QUALITY_PRESETS[qualityPreset] || VIDEO_QUALITY_PRESETS['1080p30'];

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          // @ts-ignore
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: source.id,
            minWidth: preset.width, maxWidth: preset.width,
            minHeight: preset.height, maxHeight: preset.height,
            maxFrameRate: preset.frameRate
          }
        }
      });

      setIsModalOpen(false);
      await startStreamingViaCloudflare(stream);
      setSelectedSource(source);
      stream.getVideoTracks()[0].onended = () => handleStopStream();
    } catch (err: any) {
      console.error('[App] Failed to capture screen source:', err);
    } finally {
      setIsStartingStream(false);
    }
  };

  const handleStartWebCapture = async () => {
    setIsStartingStream(true);
    const preset = VIDEO_QUALITY_PRESETS[qualityPreset] || VIDEO_QUALITY_PRESETS['1080p30'];

    const videoConstraints: any = {
      width: { ideal: preset.width },
      height: { ideal: preset.height },
      frameRate: { ideal: preset.frameRate },
    };

    const displayMediaOptions: any = {
      video: videoConstraints,
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      systemAudio: 'include',
    };

    try {
      const captureStream = await navigator.mediaDevices.getDisplayMedia(displayMediaOptions);
      const actualSurface = getActualDisplaySurface(captureStream);
      const hasAudio = captureStream.getAudioTracks().length > 0;
      const selectedMode = actualSurface === 'unknown' ? 'browser' : actualSurface;
      const policyResult = resolveWebAudioPolicy(selectedMode, actualSurface, hasAudio);

      // Sanitize stream: stops audio tracks if policy decision is FORCE_VIDEO_ONLY
      const finalStream = sanitizeMediaStreamForPolicy(captureStream, policyResult.decision);

      if (policyResult.warningMessage) {
        setAudioWarningMessage(policyResult.warningMessage);
      } else {
        setAudioWarningMessage(null);
      }

      const sourceName = actualSurface === 'browser'
        ? 'Guia do Navegador'
        : actualSurface === 'window'
          ? 'Janela'
          : 'Tela Inteira';

      setIsModalOpen(false);
      await startStreamingViaCloudflare(finalStream);
      setSelectedSource({ id: `web:${actualSurface}`, name: sourceName, thumbnail: '' });
      finalStream.getVideoTracks()[0].onended = () => handleStopStream();
    } catch (err: any) {
      if (err.name !== 'NotAllowedError') {
        console.error('[App] Failed to getDisplayMedia on Web:', err);
      }
    } finally {
      setIsStartingStream(false);
    }
  };

  const handleOpenSharePicker = () => {
    if (isStartingStream) return;
    const unavailableReason = screenShareUnavailableReason(readMediaCapabilities());
    if (unavailableReason) {
      setCameraErrorMessage(unavailableReason);
      return;
    }
    if (window.electronAPI?.getSources) {
      setIsModalOpen(true);
      return;
    }
    void handleStartWebCapture();
  };

  const handleStopStream = async () => {
    await stopCurrentPublication();
  };



  const handleQualityChange = (presetKey: string) => {
    setQualityPreset(presetKey);
  };

  const handleFirstVideoFrame = useCallback(() => {
    setIsStreamLoading(false);
    setStreamError(null);
  }, []);

  const handleRetryRemoteVideo = useCallback((participantId: string, source: 'screen' | 'camera') => {
    if (source === 'screen') setStreamError(null);
    void cloudflareRealtimeService.retryRemoteVideo(participantId, source).catch((error) => {
      const message = error instanceof Error ? error.message : 'Não foi possível reconectar o vídeo.';
      if (source === 'camera') setCameraErrorMessage(message);
      else { setIsStreamLoading(false); setStreamError(message); }
    });
  }, []);

  const handleWatchStream = useCallback(async (participantId: string) => {
    if (participantId === selectedStreamParticipantIdRef.current
      && cloudflareRealtimeService.subscribedParticipantId === participantId
      && !cloudflareRealtimeService.cameraOnlySubscription) return;
    const request = ++watchRequestRef.current;
    setRemoteStreams(new Map());
    selectedStreamParticipantIdRef.current = participantId;
    setSelectedStreamParticipantId(participantId);
    setStageViewMode('grid');
    setFocusedStreamId(null);
    setIsStreamLoading(true);
    setStreamError(null);
    try {
      await ensureRoomMembershipReady();
      if (request !== watchRequestRef.current || selectedStreamParticipantIdRef.current !== participantId) return;
      await cloudflareRealtimeService.subscribeToParticipant(participantId);
    } catch (error) {
      if (request !== watchRequestRef.current || selectedStreamParticipantIdRef.current !== participantId) return;
      if (isRoomNotFoundError(error)) {
        await resetLostRoom('A sala foi encerrada no servidor. Crie ou entre em uma nova sala.');
        return;
      }
      const message = error instanceof Error ? error.message : 'Não foi possível conectar à transmissão.';
      setIsStreamLoading(false);
      setStreamError(message);
    }
  }, [ensureRoomMembershipReady, resetLostRoom]);

  const handleStopWatch = useCallback(async () => {
    setStageViewMode('grid');
    setFocusedStreamId(null);
    const target = selectedStreamParticipantIdRef.current;
    const request = ++watchRequestRef.current;
    selectedStreamParticipantIdRef.current = null;
    setSelectedStreamParticipantId(null);
    setIsStreamLoading(false);
    setStreamError(null);
    const subscribedTarget = cloudflareRealtimeService.subscribedParticipantId;
    const cameraTarget = target && (remoteCameraStreams.has(target) || activeCameraParticipants.has(target)) ? target
      : subscribedTarget && (remoteCameraStreams.has(subscribedTarget) || activeCameraParticipants.has(subscribedTarget)) ? subscribedTarget : null;
    if (target) {
      setRemoteStreams(new Map());
      const targets = new Set([target, subscribedTarget].filter((id): id is string => Boolean(id)));
      await Promise.all([...targets].map((id) => cameraTarget === id && request === watchRequestRef.current
        ? cloudflareRealtimeService.subscribeToParticipant(id, true)
        : cloudflareRealtimeService.unsubscribeFromParticipant(id))).catch((error) => {
        console.warn('[App] Failed to clean up stopped inline player:', error);
      });
    }
  }, [remoteCameraStreams, activeCameraParticipants]);

  const currentPreset = VIDEO_QUALITY_PRESETS[qualityPreset];

  const displayStreamersList = React.useMemo(() => {
    const list: Array<{ id: string; displayName: string }> = [];
    if (isStreaming) {
      list.push({ id: 'local', displayName: userName });
    }
    activeStreamers.forEach((item, pid) => {
      list.push({ id: pid, displayName: item.displayName });
    });
    return list;
  }, [isStreaming, userName, activeStreamers]);

  return (
    <div className="flex flex-col h-[100dvh] bg-[#0A0A0A] text-[#FAFAFA] select-none font-sans overflow-hidden">

      {/* ── Topbar (Height: 44px, matching reference) ────────────────────── */}
      <header className="h-11 pl-4 pr-0 bg-[#111111] flex items-center justify-between z-30 shrink-0 border-b border-[#1A1A1A] select-none" style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}>
        {/* Left: Tellas / {RoomId} */}
        <div className="flex items-center gap-2 no-drag" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
          <span className="font-semibold text-sm text-[#FAFAFA] tracking-tight">Tellas</span>
          {isInRoom && (
            <div className="flex items-center gap-1.5 ml-0.5">
              <span className="text-[#8A8A8A] text-xs">/</span>
              <button
                onClick={copyRoomCode}
                className="flex items-center gap-1 text-xs text-[#D4D4D4] hover:text-white transition font-mono tracking-wider"
                title="Clique para copiar o código da sala"
              >
                {roomId}
                {copied ? <Check className="w-3 h-3 text-[#23A55A]" /> : <Copy className="w-3 h-3 text-[#8A8A8A]" />}
              </button>
              {isHost ? (
                <button
                  onClick={handleToggleRoomLock}
                  title={isRoomLocked ? 'Sala trancada' : 'Sala aberta'}
                  className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold transition ${
                    isRoomLocked
                      ? 'bg-[#EF4444]/15 text-[#EF4444] border border-[#EF4444]/30'
                      : 'bg-[#23A55A]/15 text-[#23A55A] border border-[#23A55A]/30'
                  }`}
                >
                  {isRoomLocked ? <Lock className="w-2.5 h-2.5" /> : <Unlock className="w-2.5 h-2.5" />}
                  {isRoomLocked ? 'Trancada' : 'Aberta'}
                </button>
              ) : isRoomLocked ? (
                <span className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[#EF4444]/15 text-[#EF4444] border border-[#EF4444]/30">
                  <Lock className="w-2.5 h-2.5" /> Trancada
                </span>
              ) : null}
            </div>
          )}
        </div>

        {/* Right: Version & Profile with dropdown */}
        <div className="flex items-center gap-2 sm:gap-3 shrink-0 h-full no-drag" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
          <AppUpdateControl mediaActive={isStreaming || Boolean(selectedStreamParticipantId)} />

          <div className="flex items-center gap-1.5 px-2 py-1 rounded-md">
            <div className="relative shrink-0">
              <div className="w-6 h-6 rounded-full bg-[#1C1C1C] flex items-center justify-center text-[11px] font-bold text-[#FAFAFA] border border-[#262626] uppercase shadow-sm">
                {isCameraLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : userName ? userName.charAt(0) : 'G'}
              </div>
              <span className="absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full bg-[#23A55A] ring-2 ring-[#111111]" />
            </div>
            <span className="hidden sm:inline text-xs font-medium text-[#FAFAFA] max-w-[120px] truncate">{userName}</span>
          </div>
          <WindowControls />
        </div>
      </header>

      {/* ── Main Workspace ───────────────────────────────────────────── */}
      <main className="flex-1 overflow-hidden relative bg-[#0A0A0A]">
        {!isInRoom ? (
          /* ── Landing / Login Screen ─────────────────────────────────── */
          <div className="h-full flex items-center justify-center p-4">
            <div className="w-full max-w-sm bg-[#111111] p-7 rounded-2xl border border-[#262626] shadow-2xl space-y-5">

              {/* Header Icon & Title */}
              <div className="text-center space-y-2">
                <div className="flex justify-center mb-1">
                  <TellasLogo className="w-14 h-14" glow />
                </div>
                <h1 className="text-xl font-bold text-[#FAFAFA] tracking-tight">Tellas</h1>
              </div>

              {/* Display Name Input */}
              <div className="space-y-1.5">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-[#8A8A8A]">
                  Seu nome de exibição
                </label>
                <div className="relative flex items-center">
                  <User className="absolute left-3 w-3.5 h-3.5 text-[#8A8A8A]" />
                  <input
                    type="text"
                    placeholder="Ex: Gabriel"
                    value={userName}
                    onChange={(e) => handleNameChange(e.target.value)}
                    maxLength={25}
                    className="w-full pl-8 pr-3 py-2.5 rounded-lg bg-[#171717] text-[#FAFAFA] text-xs placeholder:text-[#5C5C5C] focus:outline-none focus:border-[#FFFFFF] border border-[#262626] transition"
                  />
                </div>
              </div>

              {/* Create Room Button */}
              <button
                onClick={handleCreateRoom}
                className="w-full py-2.5 px-4 rounded-lg bg-[#FFFFFF] hover:bg-[#E5E5E5] active:bg-[#CCCCCC] font-semibold text-[#0A0A0A] text-xs shadow-md flex items-center justify-center gap-1.5 transition transform active:scale-95"
              >
                <PlusCircle className="w-3.5 h-3.5" />
                Criar Nova Sala
              </button>

              {/* Subtle Divider */}
              <div className="relative flex items-center justify-center my-2">
                <div className="border-t border-[#262626] w-full"></div>
                <span className="bg-[#111111] px-2.5 text-[10px] text-[#8A8A8A] uppercase tracking-wider font-semibold absolute">
                  ou entrar com código
                </span>
              </div>

              {/* Join Room Form */}
              <form onSubmit={handleJoinRoom} className="space-y-2.5">
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-[#8A8A8A]">
                  Código da sala
                </label>
                <div className="flex gap-2">
                  <div className="relative min-w-0 flex-1">
                    <span className="absolute inset-y-0 left-3 flex items-center font-mono text-sm text-[#8A8A8A]">#</span>
                    <input
                      type="text"
                      placeholder="Digite o código da sala"
                      value={inputRoomId}
                      onChange={(e) => setInputRoomId(e.target.value.toUpperCase())}
                      maxLength={8}
                      className="w-full rounded-lg border border-[#262626] bg-[#111111] py-2 pl-8 pr-3 font-mono text-xs uppercase tracking-widest text-[#FAFAFA] placeholder:font-sans placeholder:normal-case placeholder:tracking-normal placeholder:text-[#5C5C5C] transition focus:border-[#FFFFFF] focus:outline-none"
                    />
                  </div>
                  {window.electronAPI && (
                    <button
                      type="button"
                      onClick={handlePasteAndJoin}
                      disabled={isJoiningRoom}
                      className="flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[#262626] bg-[#171717] px-3 text-xs font-medium text-[#FAFAFA] transition hover:border-[#FFFFFF] hover:bg-[#1F1F1F] disabled:cursor-wait disabled:opacity-50"
                    >
                      <ClipboardPaste className="h-3.5 w-3.5" />
                      Colar
                    </button>
                  )}
                </div>
                <button
                  type="submit"
                  disabled={!inputRoomId.trim() || isJoiningRoom}
                  className="w-full py-2.5 px-4 rounded-lg bg-[#171717] hover:bg-[#1F1F1F] border border-[#262626] hover:border-[#3A3A3A] disabled:opacity-40 disabled:cursor-not-allowed font-medium text-[#FAFAFA] text-xs flex items-center justify-center gap-1.5 transition shadow-subtle"
                >
                  <LogIn className="w-3.5 h-3.5 text-[#8A8A8A]" />
                  {isJoiningRoom ? 'Entrando...' : 'Entrar na Sala'}
                </button>
              </form>

              {lastRoomId && (
                <button
                  type="button"
                  onClick={handleJoinLastRoom}
                  disabled={isJoiningRoom}
                  className="group w-full rounded-lg border border-[#262626] bg-[#171717] px-3.5 py-3 text-left transition hover:border-[#FFFFFF] hover:bg-[#1F1F1F] disabled:cursor-wait disabled:opacity-60"
                >
                  <span className="flex items-center gap-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#5B7CFA]/10 text-[#7D97FF]">
                      <History className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[10px] font-semibold uppercase tracking-wider text-[#8A8A8A]">
                        Última sala
                      </span>
                      <span className="mt-0.5 block font-mono text-sm font-semibold tracking-widest text-[#FAFAFA]">
                        {lastRoomId}
                      </span>
                    </span>
                    <span className="flex items-center gap-1 text-[11px] font-medium text-[#7D97FF]">
                      {isJoiningRoom ? 'Entrando...' : 'Entrar'}
                      {!isJoiningRoom && <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />}
                    </span>
                  </span>
                </button>
              )}

            </div>
          </div>
        ) : layoutMode !== 'DESKTOP' ? (
          <div className="h-full min-h-0 flex flex-col overflow-hidden">
            {isHost && (
              <details className="shrink-0 border-b border-[#262626] bg-[#111111] text-xs text-white">
                <summary className="min-h-11 flex items-center px-3 cursor-pointer">Gerenciar participantes ({members.length})</summary>
                <div className="max-h-40 overflow-y-auto px-3 pb-2">
                  {members.filter((member) => myParticipantId && member.participantId
                    ? member.participantId !== myParticipantId
                    : member.socketId !== socket.id).map((member) => (
                    <div key={member.participantId || member.socketId} className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate">{member.identity}</span>
                      <button
                        aria-label={`Tornar ${member.identity} host`}
                        onClick={() => handleOpenTransferModal(member.participantId, member.socketId, member.identity)}
                        className="min-h-11 min-w-11 flex items-center justify-center text-[#FBBF24]"
                      ><Crown className="w-4 h-4" /></button>
                      <button
                        aria-label={`Expulsar ${member.identity} da sala`}
                        onClick={() => handleOpenKickModal(member.participantId, member.socketId, member.identity)}
                        className="min-h-11 min-w-11 flex items-center justify-center text-[#EF4444]"
                      ><UserX className="w-4 h-4" /></button>
                    </div>
                  ))}
                </div>
              </details>
            )}
              <StageGrid
                mobile
                onRetryRemoteVideo={handleRetryRemoteVideo}
                isScreenShareLoading={isStartingStream}
                members={members}
                currentUser={{
                  name: userName,
                  isHost: isHost,
                  participantId: myParticipantId,
                }}
                cameraStream={cameraStream}
                isCameraActive={isCameraActive}
                isCameraPublished={isCameraPublished}
                cameraPublishError={cameraPublishError}
                onRetryCamera={() => { if (!cameraOperationRef.current) void publishCurrentCamera(); }}
                isCameraLoading={isCameraLoading}
                cameraLoadingParticipants={cameraLoadingParticipants}
                localStream={localStream}
                isStreaming={isStreaming}
                remoteStreams={remoteStreams}
                remoteCameraStreams={remoteCameraStreams}
                activeCameraParticipants={activeCameraParticipants}
                activeStreamers={activeStreamers}
                streamViewers={streamViewers}
                viewMode={stageViewMode}
                focusedStreamId={focusedStreamId}
                qualityPreset={qualityPreset}
                watchingParticipantId={selectedStreamParticipantId}
                isWatchLoading={isStreamLoading}
                watchError={streamError}
                onFirstVideoFrame={handleFirstVideoFrame}
                onStopWatch={() => void handleStopWatch()}
                onWatchStream={(pid) => void handleWatchStream(pid)}
                onToggleCamera={handleToggleCamera}
                onRotateCamera={handleRotateCamera}
                onToggleScreenShare={isStreaming ? handleStopStream : handleOpenSharePicker}
                onChangeQuality={handleQualityChange}
                onLeaveRoom={handleLeaveRoom}
                onToggleViewMode={setStageViewMode}
                onSelectFocus={setFocusedStreamId}
              />
          </div>
        ) : (
          <div className="h-full flex overflow-hidden">
            {/* ── Left Sidebar (Width: 230px, Fundo #2B2D31) ─────────────── */}
            <aside className="w-56 shrink-0 bg-[#111111] flex flex-col justify-between overflow-hidden select-none border-r border-[#1A1A1A]">
              <div className="flex-1 overflow-y-auto px-3 py-3 space-y-4">
                {/* 1. PARTICIPANTES Section */}
                <div>
                  <p className="text-[11px] font-bold uppercase tracking-wider text-[#8A8A8A] px-1 mb-2">
                    PARTICIPANTES
                  </p>

                  <div className="space-y-1">
                    {members.length === 0 && (
                      <p className="px-2 py-1.5 text-xs text-[#8A8A8A]">Nenhum participante conectado</p>
                    )}
                    {members.map((member, idx) => {
                      const isSelf = member.identity === userName;
                      return (
                        <div
                          key={member.participantId || member.socketId || `${member.identity}-${idx}`}
                          className="group flex items-center gap-2.5 px-2 py-1.5 rounded-lg hover:bg-[#1F1F1F] transition cursor-pointer"
                        >
                          <div className="relative shrink-0">
                            <div className="w-7 h-7 rounded-full bg-[#171717] flex items-center justify-center text-[11px] font-bold text-white uppercase overflow-hidden border border-white/10">
                                {member.participantId && cameraLoadingParticipants.has(member.participantId)
                                  ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  : member.identity ? member.identity.charAt(0) : 'U'}
                            </div>
                            <span className="absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full bg-[#23A55A] ring-2 ring-[#2B2D31]" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="text-xs font-medium text-[#D4D4D4] truncate leading-tight">
                              {member.identity} {isSelf && <span className="text-[#8A8A8A] font-normal">(você)</span>}
                            </p>
                            {member.isHost && (
                              <p className="text-[10px] text-[#8A8A8A] font-medium leading-tight">Host</p>
                            )}
                          </div>

                          {/* Host Controls for Remote Member */}
                          {isHost && !isSelf && (
                            <div className="opacity-0 group-hover:opacity-100 flex items-center gap-1 shrink-0 transition">
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleOpenTransferModal(member.participantId, member.socketId, member.identity);
                                }}
                                title="Tornar Host"
                                className="p-1 rounded hover:bg-[#2A2A2A] text-[#FBBF24]"
                              >
                                <Crown className="w-3 h-3" />
                              </button>
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleOpenKickModal(member.participantId, member.socketId, member.identity);
                                }}
                                title="Expulsar"
                                className="p-1 rounded hover:bg-[#2A2A2A] text-[#EF4444]"
                              >
                                <UserX className="w-3 h-3" />
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* 2. TRANSMISSÕES Section */}
                <div>
                  <p className="text-[11px] font-bold uppercase tracking-wider text-[#8A8A8A] px-1 mb-2">
                    TRANSMISSÕES
                  </p>

                  <div className="space-y-1">
                    {displayStreamersList.length === 0 && (
                      <p className="px-2 py-1.5 text-xs text-[#8A8A8A]">Nenhuma transmissão ativa</p>
                    )}
                    {displayStreamersList.map((streamer, idx) => {
                      const isSelected =
                        (selectedStreamParticipantId === streamer.id) ||
                        (focusedStreamId === streamer.id) ||
                        (idx === 0 && !selectedStreamParticipantId && !focusedStreamId);

                      return (
                        <div
                          key={streamer.id}
                          onClick={() => {
                            if (streamer.id !== 'local') {
                              void handleWatchStream(streamer.id);
                            }
                            setFocusedStreamId(streamer.id);
                          }}
                          className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg transition cursor-pointer ${
                            isSelected
                              ? 'bg-[#1F1F1F] text-white shadow-sm'
                              : 'text-[#D4D4D4] hover:bg-[#1F1F1F]/60 hover:text-white'
                          }`}
                        >
                          <div className="w-6 h-6 rounded-full bg-[#171717] flex items-center justify-center text-[10px] font-bold text-white shrink-0 overflow-hidden border border-white/10">
                            {streamer.displayName.charAt(0)}
                          </div>
                          <span className="text-xs font-medium truncate flex-1">
                            {streamer.displayName} <span className="text-[11px] text-[#8A8A8A] font-normal">(Ao vivo)</span>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

            </aside>

            {/* ── Main Stage Area: StageGrid ──────────────────────────── */}
            <div className="flex-1 flex flex-col overflow-hidden bg-[#0A0A0A] relative">
              {/* Audio warning banner */}
              {audioWarningMessage && (
                <div className="mx-4 mt-3 flex flex-col gap-1.5 bg-[#FEE75C]/15 border border-[#FEE75C]/30 rounded-lg px-3.5 py-2 text-xs text-[#FBBF24] z-20">
                  <div className="flex items-center gap-2.5">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span className="flex-1">{audioWarningMessage}</span>
                    <button onClick={() => setAudioWarningMessage(null)} className="text-[#FBBF24]/60 hover:text-[#FBBF24]">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}

              <StageGrid
                onRetryRemoteVideo={handleRetryRemoteVideo}
                isScreenShareLoading={isStartingStream}
                members={members}
                currentUser={{
                  name: userName,
                  isHost: isHost,
                  participantId: myParticipantId,
                }}
                cameraStream={cameraStream}
                isCameraActive={isCameraActive}
                isCameraPublished={isCameraPublished}
                cameraPublishError={cameraPublishError}
                onRetryCamera={() => { if (!cameraOperationRef.current) void publishCurrentCamera(); }}
                isCameraLoading={isCameraLoading}
                cameraLoadingParticipants={cameraLoadingParticipants}
                localStream={localStream}
                isStreaming={isStreaming}
                remoteStreams={remoteStreams}
                remoteCameraStreams={remoteCameraStreams}
                activeCameraParticipants={activeCameraParticipants}
                activeStreamers={activeStreamers}
                streamViewers={streamViewers}
                viewMode={stageViewMode}
                focusedStreamId={focusedStreamId}
                qualityPreset={qualityPreset}
                watchingParticipantId={selectedStreamParticipantId}
                isWatchLoading={isStreamLoading}
                watchError={streamError}
                onFirstVideoFrame={handleFirstVideoFrame}
                onStopWatch={() => void handleStopWatch()}
                onWatchStream={(pid) => void handleWatchStream(pid)}
                onToggleCamera={handleToggleCamera}
                onRotateCamera={handleRotateCamera}
                onToggleScreenShare={isStreaming ? handleStopStream : handleOpenSharePicker}
                onChangeQuality={handleQualityChange}
                onLeaveRoom={handleLeaveRoom}
                onToggleViewMode={setStageViewMode}
                onSelectFocus={setFocusedStreamId}
              />
            </div>
          </div>
        )}
      </main>


      {/* ── Action Confirmation Modal (Kick / Transfer Host) ── */}
      {actionModal && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150"
          onClick={(e) => { if (e.target === e.currentTarget) handleCloseModalAction(); }}
        >
          <div className="relative w-full max-w-sm rounded-xl bg-[#171717] border border-[#262626] shadow-2xl p-5 space-y-4 animate-in zoom-in-95 duration-150">
            <div className="flex items-start gap-3.5">
              <div
                className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${actionModal.type === 'kick'
                    ? 'bg-[#F87171]/15 text-[#EF4444] border border-[#F87171]/30'
                    : 'bg-[#FBBF24]/15 text-[#FBBF24] border border-[#FBBF24]/30'
                  }`}
              >
                {actionModal.type === 'kick' ? <UserX className="w-5 h-5" /> : <Crown className="w-5 h-5" />}
              </div>
              <div className="flex-1 min-w-0">
                <h3 className="text-sm font-semibold text-[#FAFAFA]">
                  {actionModal.type === 'kick' ? 'Expulsar Participante' : 'Transferir Host'}
                </h3>
                <p className="text-xs text-[#8A8A8A] mt-1 leading-relaxed">
                  {actionModal.type === 'kick' ? (
                    <>
                      Tem certeza de que deseja expulsar <strong className="text-[#FAFAFA]">"{actionModal.targetName}"</strong> da sala? O usuário será desconectado imediatamente.
                    </>
                  ) : (
                    <>
                      Deseja transferir a liderança da sala para <strong className="text-[#FAFAFA]">"{actionModal.targetName}"</strong>? Você deixará de ser Host e passará os poderes administrativos.
                    </>
                  )}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[#1D2129]">
              <button
                onClick={handleCloseModalAction}
                className="px-3.5 py-1.5 rounded-lg bg-[#1F1F1F] hover:bg-[#252A34] text-[#8A8A8A] hover:text-[#FAFAFA] text-xs font-medium transition"
              >
                Cancelar
              </button>
              <button
                onClick={handleConfirmModalAction}
                className={`px-4 py-1.5 rounded-lg text-xs font-semibold shadow-cta transition ${actionModal.type === 'kick'
                    ? 'bg-[#F87171] hover:bg-[#EF4444] text-white'
                    : 'bg-[#FBBF24] hover:bg-[#F59E0B] text-[#101217]'
                  }`}
              >
                {actionModal.type === 'kick' ? 'Expulsar' : 'Transferir'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Source Selection Modal */}
      <SourcePickerModal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        onSelectSource={handleStartCapture}
      />

      {isStartingStream && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 backdrop-blur-sm">
          <div className="flex min-w-64 items-center gap-3 rounded-lg border border-[#262626] bg-[#111111] px-5 py-4 shadow-card">
            <Loader2 className="h-5 w-5 animate-spin text-[#5B7CFA]" />
            <div>
              <p className="text-sm font-semibold text-[#FAFAFA]">Preparando transmissão...</p>
              <p className="mt-0.5 text-xs text-[#8A8A8A]">Conectando áudio e vídeo.</p>
            </div>
          </div>
        </div>
      )}

      {cameraErrorMessage && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm animate-in fade-in duration-150"
          onClick={(event) => { if (event.target === event.currentTarget) setCameraErrorMessage(null); }}
        >
          <div className="w-full max-w-sm rounded-xl border border-[#F87171]/30 bg-[#171717] p-5 shadow-2xl animate-in zoom-in-95 duration-150">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#F87171]/30 bg-[#F87171]/15 text-[#EF4444]">
                <VideoOff className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-semibold text-[#FAFAFA]">Câmera indisponível</h3>
                <p className="mt-1 text-xs leading-relaxed text-[#8A8A8A]">{cameraErrorMessage}</p>
              </div>
              <button
                onClick={() => setCameraErrorMessage(null)}
                title="Fechar"
                className="rounded-md p-1 text-[#8A8A8A] transition hover:bg-[#252A34] hover:text-[#FAFAFA]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 flex justify-end border-t border-[#262626] pt-3">
              <button
                onClick={() => setCameraErrorMessage(null)}
                className="rounded-lg bg-[#5865F2] px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-[#4752C4]"
              >
                Entendi
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};


export default App;
