'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const http = require('node:http');
const ipaddr = require('ipaddr.js');
const express = require('express');
const { chromium } = require('playwright');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.BROWSER_TOKEN;
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS || 'https://7smhn6njfv-wq.github.io')
  .split(',').map(value => value.trim()).filter(Boolean));
if (process.env.RAILWAY_PUBLIC_DOMAIN) ALLOWED_ORIGINS.add(`https://${process.env.RAILWAY_PUBLIC_DOMAIN}`);
const VIEWPORT = { width: 1280, height: 800 };
const FRAME_INTERVAL_MS = 200;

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
app.get('/', (_req, res) => res.sendFile(require('node:path').join(__dirname, 'index.html')));
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: [...ALLOWED_ORIGINS], methods: ['GET', 'POST'] },
  maxHttpBufferSize: 64 * 1024,
  allowRequest: (req, callback) => {
    const origin = req.headers.origin;
    callback(null, typeof origin === 'string' && ALLOWED_ORIGINS.has(origin));
  }
});

let activeSocket = null;
let browser = null;
let context = null;
let page = null;
let frameTimer = null;
let frameBusy = false;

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

async function closeSession() {
  if (frameTimer) clearInterval(frameTimer);
  frameTimer = null;
  const oldContext = context;
  const oldBrowser = browser;
  page = null;
  context = null;
  browser = null;
  if (oldContext) await oldContext.close().catch(() => {});
  if (oldBrowser && oldBrowser.isConnected()) await oldBrowser.close().catch(() => {});
}

async function startSession(socket) {
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  page = await context.newPage();
  await page.route('**/*', async route => {
    const requestUrl = route.request().url();
    if (requestUrl === 'about:blank' || requestUrl.startsWith('data:') || requestUrl.startsWith('blob:')) return route.continue();
    try {
      await assertPublicHttpUrl(requestUrl);
      return route.continue();
    } catch {
      return route.abort('blockedbyclient');
    }
  });
  await page.goto('about:blank');

  frameTimer = setInterval(async () => {
    if (frameBusy || !page || page.isClosed() || !socket.connected) return;
    frameBusy = true;
    try {
      const image = await page.screenshot({ type: 'jpeg', quality: 62, timeout: 1500 });
      socket.volatile.emit('frame', image.toString('base64'));
    } catch { /* A transient navigation can interrupt a frame. */ }
    finally { frameBusy = false; }
  }, FRAME_INTERVAL_MS);

  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) socket.emit('navigated', page.url());
  });
  socket.emit('session-ready', { width: VIEWPORT.width, height: VIEWPORT.height });
}

io.on('connection', socket => {
  if (activeSocket) {
    socket.disconnect(true);
    return;
  }
  activeSocket = socket;
  startSession(socket).catch(async error => {
    socket.emit('session-error', 'Could not start Chromium. Check the backend logs and container resources.');
    console.error('Could not start browser session:', error.message);
    await closeSession();
    if (activeSocket === socket) activeSocket = null;
    socket.disconnect(true);
  });

  socket.on('navigate', async rawUrl => {
    if (typeof rawUrl !== 'string' || rawUrl.length > 2048 || !page) return;
    try {
      const url = await assertPublicHttpUrl(rawUrl);
      await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
      socket.emit('navigated', page.url());
    } catch (error) {
      socket.emit('navigation-error', error.message.startsWith('Navigation') ? 'The website could not be loaded.' : error.message);
    }
  });

  socket.on('pointer', async event => {
    if (!page || !event || !Number.isFinite(event.x) || !Number.isFinite(event.y)) return;
    const x = Math.max(0, Math.min(VIEWPORT.width - 1, Math.round(event.x)));
    const y = Math.max(0, Math.min(VIEWPORT.height - 1, Math.round(event.y)));
    try {
      if (event.action === 'move') await page.mouse.move(x, y);
      else if ((event.action === 'down' || event.action === 'up') && [0, 1, 2].includes(event.button)) {
        await page.mouse[event.action](x, y, { button: ['left', 'middle', 'right'][event.button] });
      }
    } catch { /* The page may be navigating. */ }
  });

  socket.on('wheel', async event => {
    if (!page || !event || !Number.isFinite(event.deltaX) || !Number.isFinite(event.deltaY)) return;
    try { await page.mouse.wheel(event.deltaX, event.deltaY); } catch { /* transient navigation */ }
  });

  socket.on('key', async event => {
    if (!page || !event || typeof event.key !== 'string' || event.key.length > 24) return;
    const allowed = /^[a-zA-Z0-9]$/.test(event.key) || [
      ' ', 'Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowUp', 'ArrowDown',
      'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Shift',
      'CapsLock', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12'
    ].includes(event.key);
    if (!allowed) return;
    try { await page.keyboard.press(event.key === ' ' ? 'Space' : event.key); } catch { /* transient navigation */ }
  });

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
