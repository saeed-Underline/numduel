#!/usr/bin/env node
'use strict';

// Number Duel game server.
// Players connect over wss://<host>/ws (or ws://localhost:9001/ws locally).
// The games themselves run here: see rooms.js (seats, reconnects) and games.js (rules).

const http = require('http');
const fs   = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const rooms = require('./rooms');

const PORT       = parseInt(process.env.PORT || '9001', 10);
const HOST       = process.env.HOST || '127.0.0.1';
// STATIC_DIR controls dev-mode static-file serving on /.
//  - explicit value → use that path
//  - empty string  → disable (production, nginx serves the front-end)
//  - unset         → default to the parent of this file (project root), so
//                    `node server/server.js` from the repo just works locally.
const STATIC_DIR = process.env.STATIC_DIR === ''
  ? null
  : process.env.STATIC_DIR
    ? path.resolve(process.env.STATIC_DIR)
    : path.resolve(__dirname, '..');

// ---- Static file server (dev convenience only) ----
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
};

function serveStatic(req, res) {
  if (!STATIC_DIR) {
    res.writeHead(404);
    res.end('Number Duel server');
    return;
  }
  let url;
  try { url = decodeURI(req.url.split('?')[0]); } catch (_) { res.writeHead(400); res.end('bad request'); return; }
  let rel = url === '/' ? '/index.html' : url;
  const filePath = path.normalize(path.join(STATIC_DIR, rel));
  if (!filePath.startsWith(STATIC_DIR)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end('not found'); return; }
    const ext = path.extname(filePath).toLowerCase();
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
    // Always revalidate code and pages so a deploy reaches every player at once.
    if (ext === '.html' || ext === '.js' || ext === '.css') headers['Cache-Control'] = 'no-cache';
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, mode: 'server-games', rooms: rooms.count() }));
    return;
  }
  serveStatic(req, res);
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

wss.on('connection', (socket) => {
  socket.alive = true;
  socket.on('pong', () => { socket.alive = true; });
  socket.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (_) { return; }
    if (msg && typeof msg === 'object') rooms.message(socket, msg);
  });
  socket.on('close', () => rooms.disconnect(socket));
  socket.on('error', () => rooms.disconnect(socket));
});

// Phones that vanish without closing the connection are noticed within a minute.
setInterval(() => {
  wss.clients.forEach((socket) => {
    if (!socket.alive) return socket.terminate();
    socket.alive = false;
    socket.ping();
  });
}, 25000).unref();

server.listen(PORT, HOST, () => {
  console.log('Number Duel server listening on ' + HOST + ':' + PORT +
    (STATIC_DIR ? ' (also serving static from ' + STATIC_DIR + ')' : ''));
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT',  () => process.exit(0));
