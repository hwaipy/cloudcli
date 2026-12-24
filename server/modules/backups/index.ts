export { createBackupManager } from './backup-manager.service.js';

/** Backend entry point loads source collection lazily so Hub never imports backend-only database bindings. */
export async function createBackupSourceRouter() {
  return (await import('./backup-source.routes.js')).backupSourceRoutes;
}
