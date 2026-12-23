/* One player's connection to the game server.
 *
 * The server runs every game; this keeps a seat in a room and survives dropped
 * connections. The seat's token is kept per tab (refresh) and per browser (closed page).
 */
(function () {
  'use strict';

  const REPLACED = 4001, KEEP_MS = 12 * 60 * 60 * 1000;

  // Page version: the ?v= number index.html gives this script. The server compares it with its own
  // copy, so a cached or long-open page can never play against a newer server.
  const VERSION = (/[?&]v=(\d+)/.exec((document.currentScript || {}).src || '') || [])[1] || '';
  // Reload once, past the browser cache. Returns false if that was already tried just now.
  function refreshPage(hello) {
    const s = area('sessionStorage');
    try {
      if (Date.now() - (+s.getItem('numduel:refreshed') || 0) < 60000) return false;
      s.setItem('numduel:refreshed', String(Date.now()));
    } catch (_) { return false; }
    const url = new URL(location.href);
    url.search = '';
    url.searchParams.set('r', Date.now());
    if (hello.game && hello.code) { url.searchParams.set('game', hello.game); url.searchParams.set('code', hello.code); }
    location.replace(url);
    return true;
  }

  function wsUrl() {
    const h = location.hostname || 'localhost';
    if (!location.hostname || h === 'localhost' || h === '127.0.0.1') return 'ws://' + h + ':' + (window.NUMDUEL_WS_PORT || 9001) + '/ws';
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
  }

  // ---- saved seat: { game, code, token, at } ----
  const read = s => { try { return JSON.parse(s.getItem('numduel:seat')); } catch (_) { return null; } };
  const write = (s, v) => { try { v ? s.setItem('numduel:seat', JSON.stringify(v)) : s.removeItem('numduel:seat'); } catch (_) {} };
  const area = name => { try { return window[name]; } catch (_) { return null; } };
  const tabSeat = () => read(area('sessionStorage'));
  function browserSeat() {
    const s = read(area('localStorage'));
    return s && Date.now() - s.at < KEEP_MS ? s : null;
  }
  function saveSeat(seat) { write(area('sessionStorage'), seat); write(area('localStorage'), seat); }
  function forgetSeat(code) {
    if ((tabSeat() || {}).code === code) write(area('sessionStorage'), null);
    if ((browserSeat() || {}).code === code) write(area('localStorage'), null);
  }

  /* on: { joined({game, code}), state(view), status(text, connected), fail(reason) } */
  function open(hello, on) {
    let ws = null, dead = false, seat = null, tries = 0, retryTimer = null, pongTimer = null;

    function connect() {
      if (dead) return;
      clearTimeout(retryTimer);
      const sock = ws = new WebSocket(wsUrl());
      sock.onopen = () => sock.send(JSON.stringify(Object.assign({ v: VERSION }, hello)));
      sock.onmessage = e => { if (sock === ws && !dead) receive(JSON.parse(e.data)); };
      sock.onclose = e => {
        if (sock !== ws || dead) return;
        if (e.code === REPLACED) return finish('This game is open in another tab or window.');
        lost();
      };
    }
    function lost() {
      clearTimeout(pongTimer); clearTimeout(retryTimer);
      ws = null;
      on.status(seat ? 'Connection lost. Reconnecting…' : 'Cannot reach the game server. Trying again…', false);
      retryTimer = setTimeout(connect, Math.min(5000, 500 * Math.pow(2, tries++)));
    }
    function receive(m) {
      switch (m.type) {
        case 'pong': clearTimeout(pongTimer); break;
        case 'room:joined':
          tries = 0;
          seat = { game: m.game, code: m.code, token: m.token, at: Date.now() };
          saveSeat(seat);
          hello = { type: 'room:join', code: m.code, token: m.token };
          on.status('', true);
          on.joined(m);
          break;
        case 'room:outdated':
          if (!refreshPage(seat || hello)) finish('This page and the game server are different versions. Refresh with Ctrl+F5. If that does not help, the server needs a restart.');
          else close();
          break;
        case 'room:state': on.state(m.view); break;
        case 'room:error':
          if (m.gone && hello.code) forgetSeat(hello.code);
          if (!seat || m.gone) finish(m.reason);
          break;
        case 'error': finish('The game server is running an older version and needs a restart.'); break;
      }
    }
    function finish(reason) { close(); on.fail(reason); }
    function close() {
      dead = true;
      clearTimeout(retryTimer); clearTimeout(pongTimer);
      window.removeEventListener('online', check);
      document.removeEventListener('visibilitychange', check);
      if (ws) ws.close();
    }
    // A phone waking up often holds a connection that only looks open. Ask, and replace it if silent.
    function check() {
      if (dead || document.visibilityState !== 'visible') return;
      if (!ws) return connect();
      if (ws.readyState !== 1) return;
      ws.send('{"type":"ping"}');
      clearTimeout(pongTimer);
      pongTimer = setTimeout(() => { const old = ws; lost(); if (old) old.close(); }, 4000);
    }
    window.addEventListener('online', check);
    document.addEventListener('visibilitychange', check);
    function send(msg) {
      if (dead || !ws || ws.readyState !== 1) return false;
      ws.send(JSON.stringify(msg));
      return true;
    }
    connect();

    return {
      action: action => send({ type: 'room:action', action }),
      lead: action => send({ type: 'room:lead', action }),
      leave() { send({ type: 'room:leave' }); if (seat) forgetSeat(seat.code); close(); },
      close,
    };
  }

  window.NumNet = {
    create: (game, name, on) => open({ type: 'room:create', game, name }, on),
    join(code, name, on, game) {
      const tab = tabSeat(), saved = browserSeat(), hello = { type: 'room:join', code, name, game };
      if (tab && tab.code === code) hello.token = tab.token;
      else if (saved && saved.code === code) { hello.token = saved.token; hello.soft = true; }
      return open(hello, on);
    },
    tabSeat, browserSeat, forgetSeat,
  };
})();
