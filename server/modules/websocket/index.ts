export { WS_OPEN_STATE, connectedClients, clientUserIds } from './services/websocket-state.service.js';
export { createWebSocketServer } from './services/websocket-server.service.js';
export { chatRunRegistry } from './services/chat-run-registry.service.js';
// Consumed by the providers module's sessions watcher, which announces the
// sessions it (re)indexed from disk through the same builder the chat gateway
// uses, so both paths put the identical delta on the wire.
export { broadcastSessionHistoryReverted, broadcastSessionUpserted, broadcastSessionUpsertedBatch, broadcastSessionListStateChanged, broadcastProjectListStateChanged } from './services/session-upsert-broadcast.service.js';
// runDetachedChatTurn: used by the scheduled-messages module to run a turn
// from a timer, with no socket to stream to or report errors on.
export { runDetachedChatTurn } from './services/chat-websocket.service.js';
export type { ProviderRuntimeGateway } from './services/chat-websocket.service.js';

// Providers reads authenticated live tool headers/bodies without involving provider runtimes.
export { liveToolHistory } from './services/live-tool-history.service.js';
