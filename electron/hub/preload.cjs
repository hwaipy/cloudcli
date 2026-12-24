const { contextBridge, ipcRenderer } = require('electron');
// The trusted main process pins this URL in BrowserWindow.additionalArguments.
// Synchronous exposure also lets the shared React entry skip PWA registration.
const argument = process.argv.find((value) => value.startsWith('--cloudcli-hub-url='));
let allowed = false;
try {
  const configured = new URL(argument?.slice('--cloudcli-hub-url='.length));
  allowed = window.location.origin === configured.origin && window.location.pathname.startsWith(configured.pathname);
} catch {}
if (allowed) {
  contextBridge.exposeInMainWorld('cloudcliDesktopCommands', {
    consumePending: () => ipcRenderer.invoke('cloudcli-hub:consume-new-codex-session'),
    onNewCodexSession: callback => {
      const listener = () => callback(); ipcRenderer.on('cloudcli-hub:new-codex-session', listener);
      return () => ipcRenderer.removeListener('cloudcli-hub:new-codex-session', listener);
    },
  });
  contextBridge.exposeInMainWorld('cloudcliDesktopPerformance', { snapshot: () => ipcRenderer.invoke('cloudcli-hub:performance') });
  contextBridge.exposeInMainWorld('cloudcliDesktopNotifications', {
    getState: () => ipcRenderer.invoke('cloudcli-hub:notifications-state'),
    scope: account => ipcRenderer.invoke('cloudcli-hub:notifications-scope', account),
    update: settings => ipcRenderer.invoke('cloudcli-hub:notifications-update', settings),
    receive: message => ipcRenderer.invoke('cloudcli-hub:notifications-receive', message),
    active: target => ipcRenderer.invoke('cloudcli-hub:notifications-active', target),
    onStateUpdated: callback => {
      const listener = (_event, value) => callback(value); ipcRenderer.on('cloudcli-hub:notifications-state', listener);
      return () => ipcRenderer.removeListener('cloudcli-hub:notifications-state', listener);
    },
    onNavigate: callback => {
      const listener = (_event, value) => callback(value); ipcRenderer.on('cloudcli-hub:notification-navigate', listener);
      return () => ipcRenderer.removeListener('cloudcli-hub:notification-navigate', listener);
    },
  });
  contextBridge.exposeInMainWorld('cloudcliDesktopUpdates', {
    state: () => ipcRenderer.invoke('cloudcli-hub:update-state'),
    check: () => ipcRenderer.invoke('cloudcli-hub:check-updates'),
    apply: () => ipcRenderer.invoke('cloudcli-hub:apply-update'),
    forceResources: () => ipcRenderer.invoke('cloudcli-hub:force-resources'),
    onState: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('cloudcli-hub:update-state', listener);
      return () => ipcRenderer.removeListener('cloudcli-hub:update-state', listener);
    },
  });
}
