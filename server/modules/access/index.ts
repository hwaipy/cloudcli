// Resource ownership checks used by authenticated HTTP and WebSocket routes.
export { requireUserId, requireAdmin, requireOwnedProject, requireOwnedProjectPath, requireAccessibleSession, canAccessSession, sessionOwnerScope } from './ownership.service.js';
