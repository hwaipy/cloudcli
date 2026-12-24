// Real Electron/preload/UI smoke test using only a disposable profile and loopback fixture.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import WebSocket from 'ws';
import { writeDesktopManifest } from './desktop-web-manifest.mjs';

const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-performance-'));
const site = path.join(directory, 'site');
await fs.mkdir(path.join(site, 'assets'), { recursive: true });
await build({ stdin: { contents: `import React from 'react';import{createRoot}from'react-dom/client';import PerformanceSettingsTab from './src/modules/settings/tabs/PerformanceSettingsTab';import{startPerformanceDiagnostics}from'./src/shared/performanceDiagnostics';window.cloudcliPerformance=startPerformanceDiagnostics();createRoot(document.getElementById('root')).render(<PerformanceSettingsTab/>);`, loader: 'tsx', resolveDir: process.cwd() }, bundle: true, format: 'iife', outfile: path.join(site, 'assets/test.js'), define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' } });
await fs.writeFile(path.join(site, 'index.html'), '<html><head><meta charset="utf-8"><style>body{font:14px system-ui;margin:24px}table{width:100%}td,th{padding:8px;text-align:left}svg{max-height:90px;max-width:100%}</style></head><body><div id="root"></div><script src="assets/test.js"></script></body></html>');
await writeDesktopManifest(site);
const server = http.createServer(async (request, response) => {
  const relative = new URL(request.url, 'http://localhost').pathname.replace(/^\/cloudcli\//, '') || 'index.html';
  try {
    if (relative.includes('..')) throw Error('invalid path');
    const body = await fs.readFile(path.join(site, relative));
    response.setHeader('Content-Type', relative.endsWith('.html') ? 'text/html' : relative.endsWith('.json') ? 'application/json' : 'text/javascript');response.end(body);
  } catch { response.writeHead(404);response.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const reserve = net.createServer();await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
const port = reserve.address().port;await new Promise(resolve => reserve.close(resolve));
const base = `http://127.0.0.1:${server.address().port}/cloudcli/`;
const binary = process.env.CLOUDCLI_TEST_DESKTOP_BINARY || 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
const child = spawn(binary, [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', ...(process.env.CLOUDCLI_TEST_DESKTOP_BINARY ? [] : ['electron/hub/main.mjs'])], { env: { ...process.env, CLOUDCLI_DESKTOP_URL: base, CLOUDCLI_DESKTOP_USER_DATA: path.join(directory, 'profile'), CLOUDCLI_DESKTOP_DISABLE_SHELL_UPDATES: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = '';child.stdout.on('data', data => logs += data);child.stderr.on('data', data => logs += data);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let socket;let sequence = 0;
async function evaluate(expression) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { socket.off('message', listener);reject(Error('Evaluation timeout')); }, 10000);
    const listener = data => { const result = JSON.parse(data);if(result.id!==id)return;clearTimeout(timeout);socket.off('message', listener);if(result.error || result.result?.exceptionDetails)reject(Error(JSON.stringify(result)));else resolve(result.result.result?.value); };
    socket.on('message', listener);socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  });
}
try {
  for(let attempt=0;attempt<120;attempt++) {
    try { const pages=await(await fetch(`http://127.0.0.1:${port}/json`)).json();const page=pages.find(item=>item.type==='page'&&item.url.startsWith(base));if(page){socket=new WebSocket(page.webSocketDebuggerUrl);await new Promise(resolve=>socket.once('open',resolve));break;} } catch {}
    await delay(250);
  }
  assert.ok(socket, logs.slice(-2000));
  await delay(2500);
  const first = await evaluate('window.cloudcliDesktopPerformance.snapshot()');
  assert.ok(first.current.processes.some(row=>row.type==='Browser'));
  assert.ok(first.current.processes.some(row=>row.type==='Tab'));
  assert.ok(first.current.residentMiB>0, 'native memory must be measurable');
  await evaluate('(()=>{const end=performance.now()+650;while(performance.now()<end){}return true})()');
  let second;
  for (let attempt = 0; attempt < 24; attempt++) {
    await delay(250);
    second = await evaluate('window.cloudcliDesktopPerformance.snapshot()');
    if (second.current.processes.some(row => row.type === 'Tab' && row.cpuPercent > 5)) break;
  }
  assert.ok(second.current.processes.some(row=>row.type==='Tab'&&row.cpuPercent>1), 'renderer load must be attributed to the renderer');
  const body = await evaluate('document.body.innerText');assert.match(body,/进程明细/);assert.match(body,/PID/);assert.match(body,/含共享/);
  await evaluate("[...document.querySelectorAll('button')].find(button=>button.textContent.includes('暂停刷新')).click()");
  assert.match(await evaluate('document.body.innerText'),/继续刷新/);
  assert.deepEqual(await evaluate('Object.keys(window.cloudcliDesktopPerformance)'), ['snapshot']);
  assert.equal(await evaluate('typeof window.require'), 'undefined');
  console.log(JSON.stringify({ pass: true, processes: second.current.processes, historySamples: second.history.length, pageVisible: true }));
} catch (error) { console.error(logs.slice(-3000));throw error; }
finally { socket?.close();child.kill('SIGTERM');await new Promise(resolve=>server.close(resolve));await fs.rm(directory,{recursive:true,force:true}); }
