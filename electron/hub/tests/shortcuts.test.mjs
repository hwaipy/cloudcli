import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerSessionShortcut } from '../shortcuts.mjs';

function fixture() {
  const app = new EventEmitter(), wc = new EventEmitter(), window = new EventEmitter(), sent = [];
  let focused = true, visible = true, minimized = false;
  Object.assign(window, { webContents: wc, isDestroyed: () => false, isVisible: () => visible, isFocused: () => focused, isMinimized: () => minimized });
  wc.send = value => sent.push(value);
  const shortcut = registerSessionShortcut({ app, window });
  const key = (extra = {}) => {
    let prevented = false;
    wc.emit('before-input-event', { preventDefault() { prevented = true; } }, { type: 'keyDown', code: 'KeyO', meta: process.platform === 'darwin', control: process.platform !== 'darwin', alt: true, shift: false, ...extra });
    return prevented;
  };
  return { app, wc, window, sent, shortcut, key, focus(value) { focused = value; if (!value) window.emit('blur'); }, visible(value) { visible = value; }, minimize(value) { minimized = value; } };
}
test('only focused visible window handles the shortcut, never restoring or stealing focus', () => {
  const f = fixture(); f.shortcut.consumePending();
  assert.equal(f.key(), true); assert.equal(f.sent.length, 1);
  f.focus(false); assert.equal(f.key(), false);
  f.focus(true); f.visible(false); assert.equal(f.key(), false);
  f.visible(true); f.minimize(true); assert.equal(f.key(), false);
  assert.equal(f.sent.length, 1);
});
test('pending intent survives loading only while focused; repeats and key-up never duplicate it', () => {
  const f = fixture(); f.key(); assert.equal(f.shortcut.consumePending(), true);
  f.key({ isAutoRepeat: true }); f.key({ type: 'keyUp' }); assert.equal(f.sent.length, 0);
  f.wc.emit('did-start-navigation', {}, '/', false, true); f.key(); f.focus(false); f.focus(true);
  assert.equal(f.shortcut.consumePending(), false);
});
test('background loads and in-place navigation preserve readiness and listeners clean up', () => {
  const f = fixture(); f.shortcut.consumePending();
  f.wc.emit('did-start-loading'); f.key();
  f.wc.emit('did-start-navigation', {}, '/frame', false, false); f.key();
  f.wc.emit('did-start-navigation', {}, '/session/2', true, true); f.key();
  assert.equal(f.sent.length, 3);
  f.app.emit('before-quit'); assert.equal(f.wc.listenerCount('before-input-event'), 0); assert.equal(f.window.listenerCount('blur'), 0);
});

test('native update teardown never accesses a destroyed BrowserWindow getter', () => {
  const f = fixture();
  const wc = f.wc;
  Object.defineProperty(f.window, 'webContents', { get() { throw new TypeError('Object has been destroyed'); } });
  assert.doesNotThrow(() => f.window.emit('closed'));
  assert.doesNotThrow(() => f.app.emit('before-quit'));
  assert.doesNotThrow(() => f.app.emit('will-quit'));
  assert.equal(wc.listenerCount('before-input-event'), 0);
  assert.equal(wc.listenerCount('did-start-navigation'), 0);
});
