'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const http = require('node:http');
const ipaddr = require('ipaddr.js');
const express = require('express');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { chromium } = require('playwright');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.BROWSER_TOKEN;
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS || 'https://7smhn6njfv-wq.github.io')
  .split(',').map(value => value.trim()).filter(Boolean));
if (process.env.RAILWAY_PUBLIC_DOMAIN) ALLOWED_ORIGINS.add(`https://${process.env.RAILWAY_PUBLIC_DOMAIN}`);
const JPEG_QUALITY = Math.max(20, Math.min(90, Number(process.env.JPEG_QUALITY) || 55));
const MAX_TABS = 8;
const MAX_IN_FLIGHT = 3;
const AUDIO_RATE = 32000;
const PULSE_SOURCE = process.env.PULSE_SOURCE || 'browser.monitor';

if (!TOKEN || TOKEN.length < 24) {
  console.error('BROWSER_TOKEN is required and must contain at least 24 characters.');
  process.exit(1);
}
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error('PORT must be a valid TCP port.');
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');
app.get('/healthz', (_req, res) => res.json({ ok: true }));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: [...ALLOWED_ORIGINS], methods: ['GET', 'POST'] },
  maxHttpBufferSize: 256 * 1024,
  perMessageDeflate: false,
  httpCompression: false,
  allowRequest: (req, callback) => {
    const origin = req.headers.origin;
    callback(null, typeof origin === 'string' && ALLOWED_ORIGINS.has(origin));
  }
});

let activeSocket = null;
let browser = null;
let context = null;

function tokenMatches(candidate) {
  if (typeof candidate !== 'string') return false;
  const expected = Buffer.from(TOKEN);
  const supplied = Buffer.from(candidate);
  return expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
}

io.use((socket, next) => {
  if (!tokenMatches(socket.handshake.auth && socket.handshake.auth.token)) {
    return next(new Error('Invalid access token'));
  }
  if (activeSocket) return next(new Error('A browser session is already in use'));
  next();
});

function isPublicAddress(address) {
  try {
    const parsed = ipaddr.process(address);
    return parsed.range() === 'unicast';
  } catch {
    return false;
  }
}

async function assertPublicHttpUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('Enter a valid website URL.'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP and HTTPS addresses are allowed.');
  if (url.username || url.password) throw new Error('URLs containing credentials are not allowed.');
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw new Error('Local and private network addresses are blocked.');
  }
  if (ipaddr.isValid(hostname)) {
    if (!isPublicAddress(hostname)) throw new Error('Local and private network addresses are blocked.');
    return url;
  }
  let records;
  try { records = await dns.lookup(hostname, { all: true, verbatim: true }); }
  catch { throw new Error('The website hostname could not be resolved.'); }
  if (!records.length || records.some(record => !isPublicAddress(record.address))) {
    throw new Error('Local and private network addresses are blocked.');
  }
  return url;
}

const XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR || '/tmp/run';

// ---- per-session state (one session at a time) ----
let session = null;

const KEY_NAMES = new Set([
  'Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12'
]);

function normalizeKey(key) {
  if (typeof key !== 'string' || !key.length || key.length > 24) return null;
  if (key === ' ') return 'Space';
  if (KEY_NAMES.has(key)) return key;
  if ([...key].length === 1) return key;
  return null;
}

async function launchBrowser() {
  const args = [
    '--disable-dev-shm-usage',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=Translate,MediaRouter'
  ];
  // New headless Chromium ("chromium" channel) plays audio; the old headless shell is silent.
  const attempts = [
    { channel: 'chromium', args },
    { channel: 'chromium', args: [...args, '--no-sandbox'] },
    { args }
  ];
  let lastError;
  for (const options of attempts) {
    try {
      const launched = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--mute-audio'], ...options });
      if (options.args.includes('--no-sandbox')) console.warn('Chromium started without its sandbox because the sandbox could not start in this container.');
      return launched;
    } catch (error) {
      lastError = error;
      console.warn(`Chromium launch attempt failed (${options.channel || 'headless shell'}): ${error.message.split('\n')[0]}`);
    }
  }
  throw lastError;
}

async function startSession(socket) {
  const s = {
    socket, browser: null, context: null,
    tabs: new Map(), nextTabId: 1, activeId: null,
    viewport: { width: 1280, height: 800 },
    inFlight: 0, pendingAck: null,
    tabsTimer: null, closed: false,
    audio: null, tabPromises: new WeakMap()
  };
  session = s;
  s.browser = await launchBrowser();
  const userAgent = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${s.browser.version()} Safari/537.36`;
  s.context = await s.browser.newContext({ viewport: s.viewport, deviceScaleFactor: 1, userAgent, acceptDownloads: false });
  await s.context.route('**/*', async route => {
    const requestUrl = route.request().url();
    if (requestUrl === 'about:blank' || requestUrl.startsWith('data:') || requestUrl.startsWith('blob:')) return route.continue();
    try {
      await assertPublicHttpUrl(requestUrl);
      return route.continue();
    } catch {
      return route.abort('blockedbyclient');
    }
  });
  s.context.on('page', pg => {
    if (s.closed) return;
    if (s.tabs.size >= MAX_TABS) { pg.close().catch(() => {}); return; }
    s.tabPromises.set(pg, addTab(s, pg).catch(error => console.error('Tab setup failed:', error.message)));
  });
  const first = await s.context.newPage();
  await s.tabPromises.get(first);
  socket.emit('session-ready', { width: s.viewport.width, height: s.viewport.height });
}

async function addTab(s, pg) {
  const id = s.nextTabId++;
  const cdp = await s.context.newCDPSession(pg);
  const tab = { id, page: pg, cdp, title: '', url: 'about:blank' };
  s.tabs.set(id, tab);
  cdp.on('Page.screencastFrame', frame => onFrame(s, tab, frame));
  const touch = () => { tab.url = pg.url(); queueTabs(s); };
  pg.on('framenavigated', frame => {
    if (frame !== pg.mainFrame()) return;
    touch();
    if (s.activeId === id) s.socket.emit('navigated', pg.url());
  });
  pg.on('crash', () => {
    console.error(`Tab ${id} crashed (usually out of memory or /dev/shm). Last URL: ${pg.url()}`);
    if (s.activeId === id) s.socket.emit('navigation-error', 'This tab crashed. Press reload.');
  });
  pg.on('pageerror', error => console.warn(`Tab ${id} page error: ${String(error.message).slice(0, 160)}`));
  pg.on('domcontentloaded', touch);
  pg.on('load', touch);
  pg.on('close', () => removeTab(s, id));
  await pg.setViewportSize(s.viewport).catch(() => {});
  await activateTab(s, id);
}

async function activateTab(s, id) {
  const tab = s.tabs.get(id);
  if (!tab || s.closed) return;
  const previous = s.tabs.get(s.activeId);
  if (previous && previous !== tab) await previous.cdp.send('Page.stopScreencast').catch(() => {});
  s.activeId = id;
  s.inFlight = 0;
  s.pendingAck = null;
  await tab.page.bringToFront().catch(() => {});
  await startScreencast(s, tab);
  s.socket.emit('navigated', tab.page.url());
  queueTabs(s);
}

async function startScreencast(s, tab) {
  await tab.cdp.send('Page.stopScreencast').catch(() => {});
  s.inFlight = 0;
  s.pendingAck = null;
  await tab.cdp.send('Page.startScreencast', {
    format: 'jpeg', quality: JPEG_QUALITY,
    maxWidth: s.viewport.width, maxHeight: s.viewport.height, everyNthFrame: 1
  }).catch(() => {});
}

function onFrame(s, tab, frame) {
  const ack = () => tab.cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
  if (s.closed || s.activeId !== tab.id || !s.socket.connected) { ack(); return; }
  if (!tab.firstFrame) { tab.firstFrame = true; console.log(`Tab ${tab.id}: first frame (${frame.data.length} base64 chars)`); }
  s.socket.emit('frame', Buffer.from(frame.data, 'base64'));
  s.inFlight++;
  // Chrome sends the next frame only after this ack; holding it when the client is behind drops stale frames instead of queueing them.
  if (s.inFlight < MAX_IN_FLIGHT) ack(); else s.pendingAck = ack;
}

function frameAcked(s) {
  s.inFlight = Math.max(0, s.inFlight - 1);
  if (s.pendingAck && s.inFlight < MAX_IN_FLIGHT) { const ack = s.pendingAck; s.pendingAck = null; ack(); }
}

function queueTabs(s) {
  if (s.tabsTimer || s.closed) return;
  s.tabsTimer = setTimeout(async () => {
    s.tabsTimer = null;
    if (s.closed) return;
    const list = await Promise.all([...s.tabs.values()].map(async tab => {
      const title = await Promise.race([tab.page.title().catch(() => ''), new Promise(resolve => setTimeout(() => resolve(''), 400))]);
      return { id: tab.id, title: title || tab.url, url: tab.url, active: tab.id === s.activeId };
    }));
    s.socket.emit('tabs', list);
  }, 80);
}

async function removeTab(s, id) {
  if (!s.tabs.has(id)) return;
  s.tabs.delete(id);
  if (s.closed) return;
  if (s.activeId === id) {
    s.activeId = null;
    const remaining = [...s.tabs.keys()];
    if (remaining.length) await activateTab(s, remaining[remaining.length - 1]);
    else s.context.newPage().catch(() => {});
  }
  queueTabs(s);
}

function activeTab(s) { return s && s.tabs.get(s.activeId); }

// ---- audio: PulseAudio monitor -> ffmpeg -> raw PCM chunks ----
function startAudio(s) {
  if (s.audio || s.closed) return;
  let ffmpeg;
  try {
    ffmpeg = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-fflags', 'nobuffer', '-flags', 'low_delay',
      '-probesize', '32', '-analyzeduration', '0',
      '-f', 'pulse', '-fragment_size', '1280', '-i', PULSE_SOURCE,
      '-ac', '1', '-ar', String(AUDIO_RATE), '-f', 's16le', 'pipe:1'
    ], { env: { ...process.env, XDG_RUNTIME_DIR }, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    s.socket.emit('audio-unavailable');
    return;
  }
  s.audio = ffmpeg;
  let leftover = null;
  let pending = null;
  ffmpeg.stdout.on('data', chunk => {
    let data = leftover ? Buffer.concat([leftover, chunk]) : chunk;
    leftover = null;
    if (data.length % 2) { leftover = data.subarray(data.length - 1); data = data.subarray(0, data.length - 1); }
    if (!data.length) return;
    pending = pending ? Buffer.concat([pending, data]) : Buffer.from(data);
    // ~30 ms per message keeps latency low without sending thousands of tiny packets.
    if (pending.length >= 1920) { if (s.socket.connected) s.socket.volatile.emit('audio', pending); pending = null; }
  });
  ffmpeg.stderr.on('data', data => { const line = String(data).trim().split('\n')[0]; if (!/non monotonically/.test(line)) console.warn('ffmpeg:', line); });
  ffmpeg.on('error', () => { if (s.audio === ffmpeg) s.audio = null; s.socket.emit('audio-unavailable'); });
  ffmpeg.on('exit', code => {
    if (s.audio === ffmpeg) { s.audio = null; if (!s.closed && code) s.socket.emit('audio-unavailable'); }
  });
}

function stopAudio(s) {
  if (!s.audio) return;
  const ffmpeg = s.audio;
  s.audio = null;
  ffmpeg.kill('SIGKILL');
}

async function closeSession() {
  const s = session;
  session = null;
  if (!s) return;
  s.closed = true;
  if (s.tabsTimer) clearTimeout(s.tabsTimer);
  stopAudio(s);
  if (s.context) await s.context.close().catch(() => {});
  if (s.browser && s.browser.isConnected()) await s.browser.close().catch(() => {});
}

function num(value) { return typeof value === 'number' && Number.isFinite(value); }

io.on('connection', socket => {
  if (activeSocket) {
    socket.disconnect(true);
    return;
  }
  activeSocket = socket;
  if (socket.conn && socket.conn.transport && socket.conn.transport.socket && socket.conn.transport.socket._socket) {
    socket.conn.transport.socket._socket.setNoDelay(true);
  }
  startSession(socket).catch(async error => {
    socket.emit('session-error', 'Could not start Chromium. Check the backend logs and container resources.');
    console.error('Could not start browser session:', error.message);
    await closeSession();
    if (activeSocket === socket) activeSocket = null;
    socket.disconnect(true);
  });

  const guard = handler => async (...args) => {
    const s = session;
    if (!s || s.socket !== socket || s.closed) return;
    try { await handler(s, ...args); } catch { /* page may be navigating or closed */ }
  };

  socket.on('navigate', guard(async (s, rawUrl) => {
    const tab = activeTab(s);
    if (typeof rawUrl !== 'string' || rawUrl.length > 2048 || !tab) return;
    let target = rawUrl.trim();
    if (target && !/^[a-z][a-z0-9+.-]*:/i.test(target)) target = 'https://' + target;
    try {
      const url = await assertPublicHttpUrl(target);
      await tab.page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
    } catch (error) {
      socket.emit('navigation-error', /^(Navigation|page\.goto)/.test(error.message) ? 'The website could not be loaded.' : error.message);
    }
  }));

  socket.on('nav', guard(async (s, action) => {
    const tab = activeTab(s);
    if (!tab) return;
    if (action === 'back') await tab.page.goBack({ timeout: 10000, waitUntil: 'commit' }).catch(() => {});
    else if (action === 'forward') await tab.page.goForward({ timeout: 10000, waitUntil: 'commit' }).catch(() => {});
    else if (action === 'reload') await tab.page.reload({ timeout: 20000, waitUntil: 'commit' }).catch(() => {});
  }));

  socket.on('tab-new', guard(async (s, rawUrl) => {
    if (s.tabs.size >= MAX_TABS) { socket.emit('navigation-error', `Tab limit reached (${MAX_TABS}).`); return; }
    const pg = await s.context.newPage();
    await s.tabPromises.get(pg);
    if (typeof rawUrl === 'string' && rawUrl.trim()) {
      try {
        const url = await assertPublicHttpUrl(/^[a-z][a-z0-9+.-]*:/i.test(rawUrl.trim()) ? rawUrl.trim() : 'https://' + rawUrl.trim());
        await pg.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
      } catch (error) { socket.emit('navigation-error', error.message); }
    }
  }));
  socket.on('tab-switch', guard(async (s, id) => { if (num(id)) await activateTab(s, id); }));
  socket.on('tab-close', guard(async (s, id) => {
    const tab = num(id) && s.tabs.get(id);
    if (!tab) return;
    if (s.tabs.size === 1) { await tab.page.goto('about:blank').catch(() => {}); return; }
    await tab.page.close().catch(() => {});
  }));

  socket.on('viewport', guard(async (s, size) => {
    if (!size || !num(size.width) || !num(size.height)) return;
    const width = Math.max(320, Math.min(1920, Math.round(size.width)));
    const height = Math.max(240, Math.min(1200, Math.round(size.height)));
    if (width === s.viewport.width && height === s.viewport.height) return;
    s.viewport = { width, height };
    await Promise.all([...s.tabs.values()].map(tab => tab.page.setViewportSize(s.viewport).catch(() => {})));
    const tab = activeTab(s);
    if (tab) await startScreencast(s, tab);
  }));

  // Pointer coordinates arrive as fractions of the frame (0..1), so they stay correct whatever size the client draws at.
  socket.on('pointer', guard(async (s, event) => {
    const tab = activeTab(s);
    if (!tab || !event || !num(event.x) || !num(event.y)) return;
    const x = Math.max(0, Math.min(s.viewport.width - 1, event.x * s.viewport.width));
    const y = Math.max(0, Math.min(s.viewport.height - 1, event.y * s.viewport.height));
    if (event.action === 'move') await tab.page.mouse.move(x, y);
    else if ((event.action === 'down' || event.action === 'up') && [0, 1, 2].includes(event.button)) {
      const button = ['left', 'middle', 'right'][event.button];
      if (event.action === 'down') { await tab.page.mouse.move(x, y); await tab.page.mouse.down({ button, clickCount: Math.max(1, Math.min(3, event.clicks | 0 || 1)) }); }
      else await tab.page.mouse.up({ button, clickCount: Math.max(1, Math.min(3, event.clicks | 0 || 1)) });
    }
  }));

  socket.on('wheel', guard(async (s, event) => {
    const tab = activeTab(s);
    if (!tab || !event || !num(event.deltaX) || !num(event.deltaY)) return;
    if (num(event.x) && num(event.y)) await tab.page.mouse.move(event.x * s.viewport.width, event.y * s.viewport.height);
    await tab.page.mouse.wheel(Math.max(-2000, Math.min(2000, event.deltaX)), Math.max(-2000, Math.min(2000, event.deltaY)));
  }));

  socket.on('key', guard(async (s, event) => {
    const tab = activeTab(s);
    if (!tab || !event) return;
    const key = normalizeKey(event.key);
    if (!key) return;
    if (event.type === 'down') await tab.page.keyboard.down(key);
    else if (event.type === 'up') await tab.page.keyboard.up(key);
    else await tab.page.keyboard.press(key);
  }));

  socket.on('text', guard(async (s, text) => {
    const tab = activeTab(s);
    if (!tab || typeof text !== 'string' || !text.length || text.length > 4000) return;
    await tab.page.keyboard.insertText(text);
  }));

  socket.on('frame-ack', () => { if (session && session.socket === socket) frameAcked(session); });
  socket.on('audio', guard(async (s, on) => { if (on) startAudio(s); else stopAudio(s); }));

  socket.on('disconnect', async () => {
    if (activeSocket !== socket) return;
    await closeSession();
    activeSocket = null;
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Remote browser backend listening on ${HOST}:${PORT}`);
  console.log(`Allowed page origins: ${[...ALLOWED_ORIGINS].join(', ')}`);
});

async function shutdown() {
  await closeSession();
  io.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
