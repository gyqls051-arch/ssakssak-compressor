'use strict';

// 설치된 앱을 실제로 켜고, 크로미움 개발자 통로로 끌어다 놓기·클릭을 사람처럼 넣는다.
const { spawn, spawnSync } = require('node:child_process');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function powershell(script) {
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8\n${script}`], { encoding: 'utf8', windowsHide: true, timeout: 90000 });
  return { out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim(), code: r.status };
}

async function waitFor(what, fn, timeoutMs = 30000, everyMs = 200) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err?.message; }
    await sleep(everyMs);
  }
  throw new Error(`timeout: ${what} (last: ${JSON.stringify(last)})`);
}

async function startApp(exe, port = 9333) {
  const child = spawn(exe, [`--remote-debugging-port=${port}`, '--remote-allow-origins=*'], { stdio: 'ignore' });
  let exited = false;
  child.once('exit', () => { exited = true; });
  const target = await waitFor('app window', async () => {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return pages.find((p) => p.type === 'page' && p.url.includes('index.html'));
  });
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('no debug socket')); });
  const waiting = new Map();
  let seq = 0;
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    const slot = waiting.get(msg.id);
    if (!slot) return;
    waiting.delete(msg.id);
    if (msg.error) slot.reject(new Error(msg.error.message));
    else slot.resolve(msg.result);
  };
  ws.onclose = () => { for (const slot of waiting.values()) slot.reject(new Error('app closed')); waiting.clear(); };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };

  const center = (selector) => evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { x, y, ready: r.width > 0 && !el.disabled && Boolean(hit && (el.contains(hit) || hit.contains(el))) };
  })()`);

  async function click(selector) {
    const at = await waitFor(`clickable ${selector}`, async () => {
      const c = await center(selector);
      return c?.ready ? c : null;
    }, 15000);
    const mouse = { x: at.x, y: at.y, button: 'left', clickCount: 1 };
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse });
  }

  async function dropFiles(files) {
    const at = await center('#main');
    const data = { items: [], files, dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await send('Input.dispatchDragEvent', { type, x: at.x, y: at.y, data });
      await sleep(100);
    }
  }

  const items = () => evaluate(`queue.map((q) => ({ path: q.path, state: q.state, pct: q.pct, output: q.output, outSize: q.outSize, outMsg: q.outMsg,
    warning: q.warningMsg, error: q.errorInfo && q.errorInfo.title, raw: q.errorInfo && String(q.errorInfo.raw).slice(-900), probed: Boolean(q.info && !q.info.error) }))`);

  return {
    child, send, evaluate, click, dropFiles, items,
    summary: () => evaluate(`document.querySelector('#summaryBanner').hidden ? '' : document.querySelector('#summaryText').textContent`),
    isRunning: () => evaluate('running'),
    hasExited: () => exited,
    pick: async (key) => {
      await click(`#presetTiles .tile:has(input[value="${key}"])`);
      await waitFor(`preset ${key}`, () => evaluate(`presetKey === ${JSON.stringify(key)}`), 5000);
    },
    clear: async () => {
      if (!(await evaluate('queue.length'))) return;
      await click('#clearBtn');
      await sleep(700);
      await click('#modalConfirmBtn');
      await waitFor('empty list', () => evaluate('queue.length === 0'), 5000);
      await sleep(700);
    },
    // 창을 닫아 정상 종료한다.
    close: async () => {
      powershell(`(Get-Process -Id ${child.pid}).CloseMainWindow()`);
      await waitFor('app exit', () => exited, 20000);
      ws.close();
    },
    kill: () => { if (!exited) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); },
  };
}

module.exports = { startApp, sleep, waitFor, powershell };
