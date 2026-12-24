import { useCallback,useEffect,useMemo,useRef,useState } from 'react';

import { expireAuthSession,isAuthTokenExpired } from '@/shared/authToken';
import type { ConnectionStatus,ServerEventListener,WebSocketContextType } from '@/shared/context/WebSocketContext';
import { useAuth } from '@/modules/auth';
import { receiveSessionInputEvent,scopeSessionInputStatus } from '@/shared/context/SessionInputStatus';
import { WebSocketContext } from "@/shared/context/WebSocketContext";
import type { ServerEvent } from '@/shared/types';
import { recordWebSocketTraffic,IS_PLATFORM,getHubBackendId,getHubRequestBackend,isHubRuntime,registerHubResourceBackend,withHubBackendUrl } from '@/shared/utils';


const buildWebSocketUrl = (token: string | null) => {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (IS_PLATFORM) return withHubBackendUrl(`${protocol}//${window.location.host}/ws`); // Platform mode: Use same domain as the page (goes through proxy)
  if (!token) return null;
  if (isAuthTokenExpired(token)) {
    expireAuthSession();
    return null;
  }
  return withHubBackendUrl(`${protocol}//${window.location.host}/ws?token=${encodeURIComponent(token)}`); // OSS mode: Use same host:port that served the page
};


const useWebSocketProviderState = (): WebSocketContextType => {
  const wsRef = useRef<WebSocket | null>(null);
  // Context consumers render the committed socket; the ref remains for imperative sends.
  const [socket, setSocket] = useState<WebSocket | null>(null);
  const backendSocketsRef = useRef(new Map<string, WebSocket>());
  // Rolling deployment: older backends must not receive unsupported unsubscribe frames.
  const unsubscribeSupported = useRef(new WeakSet<WebSocket>());
  const defaultBackendRef = useRef<string | null>(getHubBackendId());
  const unmountedRef = useRef(false); // Track if component is unmounted
  const hasConnectedRef = useRef(false); // Track if we've ever connected (to detect reconnects)
  /**
   * Listener registry for the subscribe API. A ref (not state) because the
   * set must be readable synchronously inside `onmessage` and never trigger
   * re-renders of the provider tree.
   */
  const listenersRef = useRef(new Set<ServerEventListener>());
  // Drives `isConnected` and the workspace header's "Reconnecting" indicator.
  // Three values rather than a boolean: a first handshake still in flight must
  // not read as a lost connection, or every page load would flash the indicator.
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  // Invalidates transport effects after suspension or a network change, when
  // WebKit can still report OPEN for a connection that no longer reaches its server.
  const [transportGeneration, setTransportGeneration] = useState(0);
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const { isLoading: isAuthLoading, token, user } = useAuth();

  useEffect(() => { scopeSessionInputStatus(user ? String(user.id ?? user.username) : ""); }, [user]);

  useEffect(() => {
    let wasHidden = document.visibilityState === 'hidden';
    let resumeTimer: ReturnType<typeof setTimeout> | null = null;
    const resumeTransports = () => {
      if (document.visibilityState === 'hidden' || resumeTimer !== null) return;
      // Native resume, online and visibility events can arrive together. Replace
      // sockets once, after auth's synchronous foreground handlers have run.
      resumeTimer = setTimeout(() => {
        resumeTimer = null;
        setTransportGeneration((generation) => generation + 1);
      }, 0);
    };
    const handleVisibilityChange = () => {
      const isHidden = document.visibilityState === 'hidden';
      if (wasHidden && !isHidden) resumeTransports();
      wasHidden = isHidden;
    };

    window.addEventListener('cloudcli:resume', resumeTransports);
    window.addEventListener('online', resumeTransports);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('cloudcli:resume', resumeTransports);
      window.removeEventListener('online', resumeTransports);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (resumeTimer !== null) clearTimeout(resumeTimer);
    };
  }, []);

  const dispatch = useCallback((event: ServerEvent) => {
    receiveSessionInputEvent(event as unknown as Record<string, unknown>);
    for (const listener of listenersRef.current) {
      try {
        listener(event);
      } catch (error) {
        console.error('WebSocket listener error:', error);
      }
    }
  }, []);

  // Keep backend transports alive independently; selecting projects never
  // tears down another backend's streaming turn or the workspace itself.
  useEffect(() => {
    if (!isHubRuntime() || isAuthLoading || !user || !token) return;
    let disposed = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const connectBackend = (backendId: string) => {
      if (disposed || backendSocketsRef.current.has(backendId)) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(withHubBackendUrl(
        `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(token)}`, backendId,
      ));
      backendSocketsRef.current.set(backendId, socket);
      socket.onopen = () => {
        if (!wsRef.current || backendId === defaultBackendRef.current) { wsRef.current = socket; setSocket(socket); }
        setConnectionStatus('connected');
        dispatch({ kind: 'websocket_reconnected', timestamp: Date.now() });
      };
      socket.onmessage = (frame) => {
        if (typeof frame.data === 'string') recordWebSocketTraffic('down', frame.data,Boolean(socket.extensions));
        try {
          const event = JSON.parse(frame.data) as ServerEvent;
          if (event.kind === 'chat_subscribed' && event.supportsUnsubscribe === true) unsubscribeSupported.current.add(socket);
          if (typeof event.sessionId === 'string') registerHubResourceBackend('session', event.sessionId, backendId);
          dispatch({ ...event, __hubBackendId: backendId } as ServerEvent);
        } catch (error) { console.error('Backend WebSocket event failed:', error); }
      };
      socket.onclose = () => {
        if (backendSocketsRef.current.get(backendId) !== socket) return;
        backendSocketsRef.current.delete(backendId);
        if (wsRef.current === socket) { wsRef.current = [...backendSocketsRef.current.values()].find((other) => other.readyState === WebSocket.OPEN) ?? null; setSocket(wsRef.current); }
        setConnectionStatus([...backendSocketsRef.current.values()].some((other) => other.readyState === WebSocket.OPEN) ? 'connected' : 'disconnected');
        if (disposed) return;
        const timer = setTimeout(() => { timers.delete(timer); connectBackend(backendId); }, 3000);
        timers.add(timer);
      };
      socket.onerror = () => { /* onclose owns reconnect and retry timing. */ };
    };
    const backendSockets = backendSocketsRef.current;
    const discover = async () => {
      try {
        const response = await fetch('/hub/backends', { cache: 'no-store' });
        if (!response.ok || disposed) return;
        const payload = await response.json() as { defaultBackendId?: string; selectedBackendId?: string; backends?: Array<{ id: string; online?: boolean }> };
        if (disposed) return;
        defaultBackendRef.current ??= payload.defaultBackendId ?? payload.selectedBackendId ?? null;
        for (const backend of payload.backends ?? []) {
          if (backend.online !== false) connectBackend(backend.id);
        }
      } catch (error) { console.warn('Hub backend connection discovery failed:', error); }
    };
    void discover();
    const interval = setInterval(() => { void discover(); }, 30000);
    return () => {
      disposed = true;
      clearInterval(interval);
      for (const timer of timers) clearTimeout(timer);
      for (const socket of backendSockets.values()) {
        socket.onclose = null; socket.onmessage = null; socket.onopen = null; socket.onerror = null;
        socket.close();
      }
      backendSockets.clear();
      wsRef.current = null;
      setSocket(null);
      setConnectionStatus('connecting');
    };
  }, [dispatch, isAuthLoading, token, transportGeneration, user]);

  // Named function expression so the reconnect timer below can call itself
  // without reading the `connect` binding while it is still initializing.
  const connect = useCallback(function connect() {
    if (isHubRuntime()) return; // Every Hub socket is explicitly owned by a backend.
    if (unmountedRef.current) return; // Prevent connection if unmounted
    if (!IS_PLATFORM && (isAuthLoading || !user)) return;
    try {
      // Construct WebSocket URL
      const wsUrl = buildWebSocketUrl(token);

      if (!wsUrl) return console.warn('No authentication token found for WebSocket connection');

      const websocket = new WebSocket(wsUrl);
      // Store connecting sockets too, so a token refresh can close them before
      // their handshake completes with stale credentials.
      wsRef.current = websocket;
      setSocket(websocket);

      websocket.onopen = () => {
        setConnectionStatus('connected');
        if (hasConnectedRef.current) {
          // This is a reconnect — signal so components can catch up on missed messages
          dispatch({ kind: 'websocket_reconnected', timestamp: Date.now() });
        }
        hasConnectedRef.current = true;
      };

      websocket.onmessage = (event) => {
        if (typeof event.data === 'string') recordWebSocketTraffic('down', event.data,Boolean(websocket.extensions));
        try {
          const data = JSON.parse(event.data) as ServerEvent;
          if (data.kind === 'chat_subscribed' && data.supportsUnsubscribe === true) unsubscribeSupported.current.add(websocket);
          dispatch({ ...data, __hubBackendId: defaultBackendRef.current ?? undefined } as ServerEvent);
        } catch (error) {
          console.error('Error parsing WebSocket message:', error);
        }
      };

      websocket.onclose = () => {
        if (wsRef.current !== websocket) {
          return;
        }
        // Also reached when the very first attempt fails, which is a lost
        // connection too. The effect cleanup detaches this handler before
        // closing a socket on purpose, so a token refresh never gets here.
        setConnectionStatus('disconnected');
        wsRef.current = null;
      setSocket(null);

        // Attempt to reconnect after 3 seconds
        reconnectTimeoutRef.current = setTimeout(() => {
          if (unmountedRef.current) return; // Prevent reconnection if unmounted
          connect();
        }, 3000);
      };

      websocket.onerror = (error) => {
        console.error('WebSocket error:', error);
      };

    } catch (error) {
      console.error('Error creating WebSocket connection:', error);
    }
  }, [dispatch, isAuthLoading, token, user]); // reconnect with current authentication state

  // Authentication changes replace the callback; foreground recovery explicitly
  // invalidates the transport even when WebKit still reports its socket as OPEN.
  useEffect(() => {
    if (isHubRuntime()) return undefined;
    // The cleanup below sets unmountedRef = true. Without this reset, every
    // re-run of the effect (e.g. on token refresh) would short-circuit connect()
    // at its unmounted guard and leave the socket permanently disconnected.
    unmountedRef.current = false;
    if (!IS_PLATFORM && (isAuthLoading || !user)) {
      return undefined;
    }
    // eslint-disable-next-line react/set-state-in-effect -- The committed transport effect owns connection status and socket cleanup.
    connect();

    return () => {
      unmountedRef.current = true;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      const activeSocket = wsRef.current;
      if (activeSocket) {
        // Prevent the intentionally closed, old-token socket from scheduling
        // a reconnect after the refreshed-token effect has already started.
        activeSocket.onopen = null;
        activeSocket.onmessage = null;
        activeSocket.onclose = null;
        activeSocket.onerror = null;
        activeSocket.close();
        wsRef.current = null;
      setSocket(null);
      }
      // What comes next is a socket with a refreshed token, or none after a
      // sign-out or session expiry. Either way it starts from a fresh
      // handshake: the socket closed here is no longer live, and a drop seen
      // before must not show as "Reconnecting" after the next sign-in.
      setConnectionStatus('connecting');
    };
  }, [connect, isAuthLoading, transportGeneration, user]); // reconnect after authentication, token refresh or foreground recovery

  const sendMessage = useCallback((message: unknown) => {
    const frame = message as { type?: string; sessions?: Array<{ sessionId?: string }> };
    if (isHubRuntime() && (frame.type === 'chat.subscribe' || frame.type === 'chat.unsubscribe') && Array.isArray(frame.sessions)) {
      const groups = new Map<string, Array<{ sessionId?: string }>>();
      for (const session of frame.sessions) {
        const owner = getHubRequestBackend('/ws', JSON.stringify({ sessionId: session.sessionId }));
        if (!owner) return false;
        groups.set(owner, [...(groups.get(owner) ?? []), session]);
      }
      for (const owner of groups.keys()) {
        if (backendSocketsRef.current.get(owner)?.readyState !== WebSocket.OPEN) return false;
      }
      try {
        for (const [owner, sessions] of groups) { if (frame.type === 'chat.unsubscribe' && !unsubscribeSupported.current.has(backendSocketsRef.current.get(owner)!)) continue; const payload = JSON.stringify({ ...frame, sessions }); backendSocketsRef.current.get(owner)!.send(payload); recordWebSocketTraffic('up', payload,Boolean(backendSocketsRef.current.get(owner)?.extensions)); }
        return groups.size > 0;
      } catch { return false; }
    }

    const backendId = getHubRequestBackend('/ws', JSON.stringify(message));
    const socket = isHubRuntime()
      ? (backendId ? backendSocketsRef.current.get(backendId) : undefined)
      : wsRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      if (frame.type === 'chat.unsubscribe' && !unsubscribeSupported.current.has(socket)) return true;
      try {
        const payload = JSON.stringify(message);
        socket.send(payload);
        recordWebSocketTraffic('up', payload,Boolean(socket.extensions));
        return true;
      } catch (error) {
        console.error('WebSocket send failed:', error);
      }
    }
    console.warn('WebSocket not connected');
    return false;
  }, []);

  const subscribe = useCallback((listener: ServerEventListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const value: WebSocketContextType = useMemo(() =>
  ({
    ws: socket,
    sendMessage,
    subscribe,
    isConnected: connectionStatus === 'connected',
    connectionStatus,
  }), [sendMessage, subscribe, connectionStatus, socket]);

  return value;
};



/** Mounted once by App; owns the single chat websocket that the chat, project-workspace and task-master modules subscribe to. */
export const WebSocketProvider = ({ children }: { children: React.ReactNode }) => {
  const webSocketData = useWebSocketProviderState();

  return (
    <WebSocketContext.Provider value={webSocketData}>
      {children}
    </WebSocketContext.Provider>
  );
};
