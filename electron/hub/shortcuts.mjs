/** Only this focused window owns the shortcut; no system-wide accelerator is registered. */
export function registerSessionShortcut({ app, window }) {
  let ready = false, pending = false;
  // Retain the EventEmitter before BrowserWindow teardown invalidates its getter.
  const contents = window.webContents;
  const focused = () => !window.isDestroyed() && window.isVisible() && window.isFocused() && !window.isMinimized();
  const navigation = (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) ready = false;
  };
  const blur = () => { pending = false; };
  const keydown = (event, input) => {
    const modifier = process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta;
    if (input.type !== 'keyDown' || !modifier || !input.alt || input.shift || input.code !== 'KeyO' || !focused()) return;
    event.preventDefault();
    if (input.isAutoRepeat) return;
    if (ready) contents.send('cloudcli-hub:new-codex-session');
    else pending = true;
  };
  contents.on('did-start-navigation', navigation);
  contents.on('before-input-event', keydown);
  window.on('blur', blur);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    pending = false;
    contents.removeListener('did-start-navigation', navigation);
    contents.removeListener('before-input-event', keydown);
    window.removeListener('blur', blur);
    window.removeListener('closed', cleanup);
    app.removeListener('before-quit', cleanup);
  };
  // Native updater shutdown can destroy windows before will-quit.
  app.once('before-quit', cleanup);
  window.once('closed', cleanup);
  return { consumePending() { ready = true; const value = pending && focused(); pending = false; return value; } };
}
