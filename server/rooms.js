'use strict';

// Rooms: who sits where, and which socket currently speaks for each seat.
// The server owns every game. A seat belongs to a secret token, not to a connection,
// so a player can refresh, lose signal or close the page and still come back.
//
// client -> room:create {game, name} | room:join {code, name, token?, soft?}
//           room:action {action} | room:lead {action} | room:leave | ping
// server -> room:joined {game, code, token} | room:state {view} | room:error {reason} | pong

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const GAMES = require('./games');

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no 0/1/I/L/O
const EMPTY_ROOM_MS = 30 * 60 * 1000;   // everyone gone: keep the game this long
const BOT_MS = 900;
const MAX_ROOMS = 2000;
const REPLACED = 4001;                  // close code: the seat was opened elsewhere

// The page version this server belongs to, read from the ?v= numbers in index.html at startup.
const VERSION = (() => {
  try { return /net\.js\?v=(\d+)/.exec(fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8'))[1]; } catch (_) { return null; }
})();

const rooms = new Map();      // code -> room
const sessions = new Map();   // socket -> { room, token }

const send = (sock, obj) => {
  if (sock && sock.readyState === 1) { try { sock.send(JSON.stringify(obj)); } catch (_) {} }
};
const fail = (sock, reason, gone) => send(sock, { type: 'room:error', reason, gone: !!gone });

function newCode() {
  let code;
  do { code = Array.from({ length: 4 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join(''); } while (rooms.has(code));
  return code;
}

function createRoom(gameId) {
  const room = { code: newCode(), gameId, seats: new Map(), queued: false, botTimer: null, emptyTimer: null };
  room.game = GAMES[gameId](() => publish(room));
  rooms.set(room.code, room);
  return room;
}
function destroyRoom(room) {
  clearTimeout(room.botTimer); clearTimeout(room.emptyTimer);
  room.seats.forEach(s => clearTimeout(s.grace));
  rooms.delete(room.code);
}

// The table leader is simply the longest-seated player who is connected right now.
function leader(room) {
  for (const [token, s] of room.seats) if (s.sock && room.game.has(s.pid)) return token;
  return null;
}

// Several changes in one tick become one update.
function publish(room) {
  if (room.queued) return;
  room.queued = true;
  setImmediate(() => {
    room.queued = false;
    if (rooms.get(room.code) !== room) return;
    const lead = leader(room);
    for (const [token, s] of room.seats) {
      if (s.sock && room.game.has(s.pid)) send(s.sock, { type: 'room:state', view: room.game.view(s.pid, token === lead) });
    }
    clearTimeout(room.botTimer);
    // Bots wait while nobody is watching.
    if (room.game.tick && lead) room.botTimer = setTimeout(() => guard(null, () => room.game.tick()), BOT_MS);
  });
}

function attach(room, token, sock) {
  const s = room.seats.get(token);
  const old = s.sock;
  if (old && old !== sock) { sessions.delete(old); try { old.close(REPLACED, 'replaced'); } catch (_) {} }
  clearTimeout(s.grace); clearTimeout(room.emptyTimer);
  s.sock = sock;
  sessions.set(sock, { room, token });
  send(sock, { type: 'room:joined', game: room.gameId, code: room.code, token });
  room.game.online(s.pid, true);
  publish(room);
}
function takeNewSeat(room, name, sock) {
  const pid = room.game.seat(name);
  if (pid && pid.error) return fail(sock, pid.error);
  const token = crypto.randomBytes(16).toString('hex');
  room.seats.set(token, { pid, sock: null, grace: null });
  attach(room, token, sock);
}
function removeSeat(room, token) {
  const s = room.seats.get(token);
  if (!s) return;
  clearTimeout(s.grace);
  room.seats.delete(token);
  if (room.game.has(s.pid)) room.game.leave(s.pid);
  if (!room.seats.size) destroyRoom(room); else publish(room);
}

function disconnect(sock) {
  const ses = sessions.get(sock);
  if (!ses) return;
  sessions.delete(sock);
  const { room, token } = ses, s = room.seats.get(token);
  if (!s || s.sock !== sock) return;
  s.sock = null;
  if (room.game.has(s.pid)) room.game.online(s.pid, false);
  const grace = room.game.graceMs ? room.game.graceMs() : 0;
  if (grace) s.grace = setTimeout(() => { if (room.game.graceMs()) removeSeat(room, token); }, grace);
  if (!Array.from(room.seats.values()).some(x => x.sock)) {
    clearTimeout(room.emptyTimer);
    room.emptyTimer = setTimeout(() => destroyRoom(room), EMPTY_ROOM_MS);
  }
  publish(room);
}

function join(sock, msg) {
  const code = String(msg.code || '').toUpperCase().slice(0, 8);
  const room = rooms.get(code);
  if (!room) return fail(sock, 'No game found with code ' + code.replace(/[^A-Z0-9]/g, '') + '. It may have ended.', true);
  const token = typeof msg.token === 'string' ? msg.token : '';
  const seat = room.seats.get(token);
  if (!seat || !room.game.has(seat.pid)) {
    room.seats.delete(token);
    return takeNewSeat(room, msg.name, sock);
  }
  const live = seat.sock && seat.sock.readyState === 1;
  if (!msg.soft || !live) return attach(room, token, sock);
  // "soft": the token came from shared browser storage. If the seat is really in use this is a
  // second tab and gets its own seat; if the old connection is dead, this is the same player.
  const old = seat.sock;
  let done = false;
  const settle = alive => {
    if (done) return;
    done = true; clearTimeout(timer); old.off('pong', onPong);
    if (sock.readyState !== 1 || sessions.has(sock) || rooms.get(code) !== room) return;
    if (alive || !room.seats.has(token)) takeNewSeat(room, msg.name, sock); else attach(room, token, sock);
  };
  const onPong = () => settle(true);
  const timer = setTimeout(() => guard(sock, () => settle(false)), 2000);
  old.on('pong', onPong);
  old.ping();
}

function handle(sock, msg) {
  if (msg.type === 'ping') return send(sock, { type: 'pong' });
  // Pages cached from before the server ran the games.
  if (msg.type === 'host' || msg.type === 'join') {
    return send(sock, { type: 'error', errorType: 'this page is out of date. Please refresh it.', reason: 'outdated' });
  }
  const ses = sessions.get(sock);
  if (msg.type === 'room:create' || msg.type === 'room:join') {
    if (ses) return;
    if (VERSION && msg.v !== VERSION) {
      send(sock, { type: 'room:outdated' });
      // Pages too old to know that message show this one instead.
      if (msg.v === undefined) fail(sock, 'This page is out of date. Refresh it with Ctrl+F5.', true);
      return;
    }
    if (msg.type === 'room:join') return join(sock, msg);
    if (!Object.prototype.hasOwnProperty.call(GAMES, msg.game)) return fail(sock, 'Unknown game. Please refresh the page.');
    if (rooms.size >= MAX_ROOMS) return fail(sock, 'The server is full. Try again later.');
    return takeNewSeat(createRoom(msg.game), msg.name, sock);
  }
  if (!ses) return;
  const { room, token } = ses, s = room.seats.get(token);
  if (!s) return;
  if (msg.type === 'room:leave') { sessions.delete(sock); return removeSeat(room, token); }
  if (!msg.action || typeof msg.action !== 'object' || !room.game.has(s.pid)) return;
  if (msg.type === 'room:action') room.game.act(s.pid, msg.action);
  else if (msg.type === 'room:lead' && leader(room) === token) room.game.lead(s.pid, msg.action);
}

// One bad message or game bug must never take the server down for everyone else.
function guard(sock, fn) {
  try { fn(); } catch (err) {
    console.error('game error:', err);
    if (sock) fail(sock, 'Something went wrong on the server.');
  }
}

module.exports = {
  message: (sock, msg) => guard(sock, () => handle(sock, msg)),
  disconnect: sock => guard(null, () => disconnect(sock)),
  count: () => rooms.size,
};
