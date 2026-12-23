/* Gullmere Light - lobby, networking and table UI (rules live in engine.js).
 *
 * createSession(opts) runs one player's side of a table:
 *   host   owns the engine, hands each guest a seat and a redacted view
 *   guest  sends {type:'gm:hello', name, token} then {type:'gm:action', action}
 * The token stays in localStorage, so a guest whose phone slept gets the same seat back.
 */
(function () {
  'use strict';

  const E = window.GullmereEngine;
  const BOT_DELAY = 900, RETRY_MS = 2500, MAX_RETRIES = 40;
  const esc = s => String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
  const store = {
    get(k) { try { return localStorage.getItem('gullmere:' + k) || ''; } catch (_) { return ''; } },
    set(k, v) { try { localStorage.setItem('gullmere:' + k, v); } catch (_) {} },
  };
  function myToken() {
    let t = store.get('token');
    if (!t) { t = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join(''); store.set('token', t); }
    return t;
  }

  const TOWER = '<svg class="gm-tower" viewBox="0 0 320 120" role="img" aria-label="Lighthouse over the bay">' +
    '<path class="beam" d="M92 34 320 4V74Z"/><circle class="glow" cx="90" cy="34" r="16"/>' +
    '<path class="stone" d="M80 44h20l7 60H73Z"/><path class="band" d="M78 62h24l2 14H76Z"/>' +
    '<path class="stone" d="M77 40h26v5H77ZM80 24 90 14l10 10Z"/><rect class="lamp" x="82" y="25" width="16" height="15" rx="2"/>' +
    '<path class="rock" d="M0 120 20 104 56 98 118 100 150 112 172 120Z"/>' +
    '<path class="sea" d="M130 108q12-7 24 0t24 0 24 0 24 0 24 0 24 0 24 0 24 0V120H130Z"/></svg>';

  const RULES = '<details class="gm-rules"><summary>How to play</summary>' +
    '<p><b>Two sides.</b> Most of you are <b>Keepers</b>, who want ships home safely. A few are <b>Wreckers</b>, who want them on the rocks. Wreckers know each other. Keepers know nothing.</p>' +
    '<p><b>Each night</b> a ship needs a certain amount of light. The captain picks a watch crew and is always on it. Everyone votes on that crew, and more than half must say yes.</p>' +
    '<p><b>Refused?</b> The next captain tries, but fog adds 1 to the light needed. After four refusals the ship is lost.</p>' +
    '<p><b>On watch</b> each crew member secretly burns one of their three oil cards, worth 0 to 3. The cards are shown mixed up, so nobody sees who burned what. Hands are dealt fresh each night, and a bad one is a fair excuse. Or a good lie.</p>' +
    '<p><b>Ship saved:</b> the captain may secretly check what one crew member burned, then say anything about it, true or not.</p>' +
    '<p><b>Ship wrecked:</b> the town votes to keep one person ashore. They cannot be captain or crew next night. Nobody is kept ashore twice in a row.</p>' +
    '<p>The two rows of markers show how many ships each side needs. Talk as much as you like, but never show your screen.</p></details>';

  function createSession(o) {
    const { root } = o;
    const isHost = o.role === 'host';
    let peer = null, conn = null, engine = null, view = null, name = '', myId = null, code = o.code || null;
    let dead = false, joined = false, retries = 0, retryTimer = null, botTimer = null, wake = null;
    let status = '', picks = [], showRole = false, phaseKey = '', sent = false;
    const guests = new Map();   // conn -> seat id
    const seats = new Map();    // token -> seat id

    // ================= networking =================
    function openPeer() {
      if (dead) return;
      clearTimeout(retryTimer);
      if (peer) peer.destroy();
      isHost ? openHost() : openGuest();
    }
    function retry(text) {
      if (dead) return;
      clearTimeout(retryTimer);
      if (++retries > MAX_RETRIES) { status = 'Could not reconnect. Leave the table and join again.'; return draw(); }
      status = text; draw();
      retryTimer = setTimeout(openPeer, RETRY_MS);
    }
    function openHost() {
      const wanted = code || o.genCode();
      const p = peer = o.newPeer(o.prefix + wanted);
      p.on('open', () => {
        if (p !== peer) return;
        code = wanted; retries = 0; status = '';
        o.onCode(code);
        draw();
      });
      p.on('connection', c => c.on('open', () => wireGuest(c)));
      p.on('error', err => {
        if (p !== peer) return;
        // A brand-new table just picks another code; a reconnecting one must keep its own.
        if (err.type === 'unavailable-id' && !joined) { code = null; return retry('Setting up the table…'); }
        retry(joined ? 'Connection lost. Reopening the table…' : 'Cannot reach the game server. Trying again…');
      });
      p.on('close', () => { if (p === peer) retry('Connection lost. Reopening the table…'); });
    }
    function wireGuest(c) {
      c.on('data', m => {
        if (!m || typeof m !== 'object') return;
        if (m.type === 'gm:hello') return seatGuest(c, m);
        if (m.type === 'gm:action' && guests.has(c)) engine.handle(guests.get(c), m.action);
      });
      c.on('close', () => {
        const id = guests.get(c);
        guests.delete(c);
        if (id === undefined || Array.from(guests.values()).includes(id)) return;
        if (engine.state.phase === 'lobby') engine.removePlayer(id);
        else engine.setOnline(id, false);
      });
    }
    function seatGuest(c, m) {
      const token = String(m.token || '').slice(0, 64);
      if (!token || guests.has(c)) return;
      const known = seats.get(token);
      if (known !== undefined && engine.state.players.some(p => p.id === known)) {
        guests.set(c, known);
        return engine.setOnline(known, true);
      }
      const id = engine.addPlayer(m.name, false);
      if (id < 0) return c.send({ type: 'gm:full', reason: engine.state.phase === 'lobby' ? 'This table is full.' : 'This game has already started.' });
      seats.set(token, id);
      guests.set(c, id);
      publish();
    }
    function openGuest() {
      const p = peer = o.newPeer();
      p.on('open', () => {
        if (p !== peer) return;
        conn = p.connect(o.prefix + code);
        conn.on('open', () => { retries = 0; conn.send({ type: 'gm:hello', name, token: myToken() }); });
        conn.on('data', m => {
          if (p !== peer || !m) return;
          if (m.type === 'gm:state') { joined = true; status = ''; receive(m.view); }
          else if (m.type === 'gm:full') stop(m.reason);
        });
        conn.on('close', () => { if (p === peer) retry('Connection lost. Finding the table again…'); });
      });
      p.on('error', err => {
        if (p !== peer) return;
        if (err.type === 'peer-unavailable' && !joined) return stop(o.joinError(code, err.message));
        retry(joined ? 'Waiting for the host to come back…' : 'Cannot reach the game server. Trying again…');
      });
    }
    function stop(reason) {
      const p = peer; peer = null;
      if (p) p.destroy();
      joined = false; view = null; status = reason;
      drawName();
    }

    // ================= state =================
    function publish() {
      if (dead) return;
      guests.forEach((id, c) => c.send({ type: 'gm:state', view: engine.viewFor(id) }));
      receive(engine.viewFor(myId));
      clearTimeout(botTimer);
      botTimer = setTimeout(() => engine.botStep(), BOT_DELAY);
    }
    function receive(v) {
      const key = [v.phase, v.night, v.rejects].join(':');
      if (key !== phaseKey) {
        phaseKey = key; picks = []; sent = false;
        if (v.phase === 'reveal') showRole = false;
        window.scrollTo(0, 0);
      }
      view = v;
      draw();
    }
    function act(action) {
      sent = true;
      if (isHost) { if (!engine.handle(myId, action)) sent = false; }
      else if (conn && conn.open) conn.send({ type: 'gm:action', action });
      else sent = false;
      draw();
    }
    function begin() {
      const v = root.querySelector('#gm-name').value.trim();
      if (!v) { status = 'Enter a name first.'; return drawName(); }
      name = v; store.set('name', v); status = 'Connecting…';
      if (isHost) {
        engine = E.createEngine(publish);
        myId = engine.addPlayer(name, false);
        joined = false;
      } else drawName();
      openPeer();
      keepAwake();
    }
    async function keepAwake() {
      try { if (navigator.wakeLock && !dead) wake = await navigator.wakeLock.request('screen'); } catch (_) {}
    }
    function onVisible() {
      if (document.visibilityState !== 'visible' || dead || !name) return;
      keepAwake();
    }
    document.addEventListener('visibilitychange', onVisible);

    // ================= rendering =================
    const btn = (act, label, cls, extra) => '<button class="' + (cls || 'primary') + '" data-gm="' + act + '" ' + (extra || '') + '>' + label + '</button>';
    const nm = i => esc(view.players[i].name) + (i === view.me ? ' (you)' : '');

    function drawName() {
      const old = root.querySelector('#gm-name');
      const value = old ? old.value : store.get('name');
      root.innerHTML = '<div class="gm">' + TOWER + '<h2>' + (isHost ? 'Open a table' : 'Join table ' + esc(code)) + '</h2>' +
        '<label class="gm-label" for="gm-name">Your name at the table</label>' +
        '<input class="code-input gm-name" id="gm-name" maxlength="14" autocomplete="off" value="' + esc(value) + '">' +
        btn('begin', isHost ? 'Open table' : 'Join table') + '<p class="status" role="status">' + esc(status) + '</p>' + RULES +
        btn('leave', 'Back', 'secondary') + '</div>';
    }

    function draw() {
      if (dead) return;
      if (!view) return drawName();
      const rulesOpen = !!root.querySelector('.gm-rules[open]'), logOpen = !!root.querySelector('.gm-log[open]');
      const note = status ? '<p class="gm-notice" role="status">' + esc(status) + '</p>' : '';
      root.innerHTML = '<div class="gm">' + note + (view.phase === 'lobby' ? lobby() : table()) + '</div>';
      if (rulesOpen) root.querySelector('.gm-rules').open = true;
      const l = root.querySelector('.gm-log');
      if (l && logOpen) l.open = true;
    }

    function lobby() {
      const n = view.players.length, L = view.limits;
      const rows = view.players.map((p, i) => '<li><span>' + nm(i) + (p.bot ? ' <em>bot</em>' : '') + '</span>' +
        (isHost && p.bot ? btn('unbot', 'Remove', 'gm-small', 'data-id="' + p.id + '" aria-label="Remove ' + esc(p.name) + '"') : '') + '</li>').join('');
      return TOWER + '<h2>Table ' + esc(code || '····') + '</h2><p class="hint">' + (isHost
          ? 'Share the code or link. Each player needs their own phone or browser.'
          : 'You have a seat. The host starts the game.') + '</p>' +
        (isHost ? '<div class="code-buttons">' + btn('copy', 'Copy link', 'secondary code-button', code ? '' : 'disabled') + btn('share', 'Share', 'secondary code-button', code ? '' : 'disabled') + '</div>' : '') +
        '<h3>' + n + ' of ' + L.max + ' seats taken</h3><ul class="gm-seats">' + rows + '</ul>' +
        (isHost ? btn('bot', 'Add a bot', 'secondary', n >= L.max ? 'disabled' : '') +
          btn('start', n < L.min ? 'Need ' + (L.min - n) + ' more to start' : 'Start game', 'primary', n < L.min ? 'disabled' : '') : '') +
        RULES + btn('leave', 'Leave table', 'secondary');
    }

    function pips(count, of, cls, label) {
      let s = '';
      for (let i = 0; i < of; i++) s += '<i class="' + (i < count ? 'on' : '') + '"></i>';
      return '<div class="gm-track ' + cls + '" role="img" aria-label="' + label + ' ' + count + ' of ' + of + '"><span>' + label + '</span><b>' + s + '</b></div>';
    }
    const card = v => '<span class="gm-oil v' + v + '">' + v + '</span>';

    function table() {
      const v = view, L = v.limits;
      return '<div class="gm-score">' + pips(v.saved, L.saves, 'saved', 'Saved') + pips(v.wrecked, L.wrecks, 'wrecked', 'Wrecked') + '</div>' +
        (v.phase === 'reveal' || v.phase === 'over' ? '' : shipPanel()) + '<div class="gm-main">' + panel() + '</div>' + people() +
        (v.phase === 'reveal' || v.phase === 'over' ? '' : mine()) +
        '<details class="gm-log"><summary>Harbour log</summary><ol>' + v.log.slice().reverse().map(t => '<li>' + esc(t) + '</li>').join('') + '</ol></details>' +
        RULES + btn('leave', 'Leave table', 'secondary');
    }

    function shipPanel() {
      const v = view;
      if (v.phase === 'spyglass' || v.phase === 'inquiry') {
        const s = v.lastShip;
        return '<section class="gm-ship ' + (s.safe ? 'safe' : 'lost') + '"><h2>' + esc(s.ship) + (s.safe ? ' is safe' : ' is wrecked') + '</h2>' +
          (s.crew.length ? '<div class="gm-cards">' + s.cards.map(card).join('') + '</div><p>Light ' + s.light + ', needed ' + s.need + '</p><p>Crew: ' + s.crew.map(nm).join(', ') + '</p>'
            : '<p>Four crews were refused, so nobody lit the lamp.</p>') + '</section>';
      }
      return '<section class="gm-ship"><p>Night ' + v.night + '</p><h2>The ' + esc(v.ship) + '</h2><p>Needs <strong>' + v.need + '</strong> light from a crew of ' + v.crewSize +
        (v.rejects ? '. Fog +' + v.rejects : '') + '</p></section>';
    }

    function waitingFor() {
      const w = view.players.map((p, i) => i).filter(i => !view.players[i].done && (view.phase !== 'watch' || view.crew.includes(i)));
      return '<p class="hint">Waiting for ' + w.map(nm).join(', ') + '</p>';
    }

    function panel() {
      const v = view, meDone = sent || (v.players[v.me] && v.players[v.me].done), cap = v.captain === v.me;
      switch (v.phase) {
        case 'reveal':
          if (!showRole) return '<h2>Your secret role is ready</h2><p>Make sure nobody can see your screen. There are ' + v.wreckerCount + ' Wreckers among ' + v.players.length + ' players.</p>' + btn('role', 'Show my role');
          return roleCard() + (meDone ? waitingFor() : btn('ack', 'Hide it, I am ready'));
        case 'nominate':
          if (!cap) return voteResult() + '<h2>' + nm(v.captain) + ' is choosing a crew</h2><p>Make your case out loud.</p>';
          return voteResult() + '<h2>You are captain</h2><p>Tap ' + (v.crewSize - 1) + ' people below to join you on watch.</p>' +
            btn('crew', picks.length < v.crewSize - 1 ? 'Pick ' + (v.crewSize - 1 - picks.length) + ' more' : 'Propose this crew', 'primary', picks.length < v.crewSize - 1 || sent ? 'disabled' : '');
        case 'vote':
          return '<h2>Trust this crew?</h2><p>' + v.crew.map(nm).join(', ') + '</p>' + (v.rejects === v.limits.rejects - 1 ? '<p class="gm-warn">Last chance. If this is refused, the ship is lost.</p>' : '') +
            (meDone ? waitingFor() : '<div class="gm-two">' + btn('yes', 'Yes') + btn('no', 'No', 'secondary') + '</div>');
        case 'watch':
          if (!v.crew.includes(v.me)) return voteResult() + '<h2>The crew is in the tower</h2>' + waitingFor();
          return voteResult() + '<h2>' + (meDone ? 'Your oil is burning' : 'Burn one oil card') + '</h2>' +
            (meDone ? waitingFor() : '<p>Tap a card in your hand. Nobody will see which one was yours.</p>');
        case 'spyglass':
          if (!cap) return '<h2>' + nm(v.captain) + ' has the spyglass</h2><p>They may check one crew member, and may lie about it.</p>';
          return '<h2>Use the spyglass</h2><p>See what one crew member burned. Only you will know.</p>' +
            v.lastShip.crew.filter(i => i !== v.me).map(i => btn('look', nm(i), 'secondary', 'data-t="' + i + '"' + (sent ? ' disabled' : ''))).join('') + btn('look', 'Check nobody', 'secondary', 'data-t="-1"' + (sent ? ' disabled' : ''));
        case 'inquiry':
          return '<h2>Who stays ashore?</h2>' + (meDone ? waitingFor() : '<p>Tap a person below. They miss the next night.</p>' +
            btn('accuse', picks.length ? 'Accuse ' + nm(picks[0]) : 'Accuse nobody', picks.length ? 'primary' : 'secondary'));
        case 'over': {
          const won = v.winner === v.role;
          return '<h2 class="' + (won ? 'gm-won' : 'gm-lost') + '">' + (won ? 'Your side won' : 'Your side lost') + '</h2><p>' +
            (v.winner === 'keeper' ? 'The Keepers brought enough ships home.' : 'The Wreckers put enough ships on the rocks.') + '</p>' +
            (isHost ? btn('again', 'Back to the lobby') : '<p class="hint">The host can open another game.</p>') +
            '<h3>What everyone burned</h3><ul class="gm-history">' + v.history.map(h => '<li><b>' + h.night + '. ' + esc(h.ship) + (h.safe ? ' saved' : ' wrecked') + '</b>' +
              (h.crew.length ? h.crew.map(i => '<span class="' + v.players[i].role + '">' + esc(v.players[i].name) + ' ' + h.plays[i] + '</span>').join('') : '<span>No crew</span>') + '</li>').join('') + '</ul>';
        }
      }
      return '';
    }

    function voteResult() {
      const r = view.lastVote;
      if (!r) return '';
      const side = y => view.players.map((_, i) => i).filter(i => r.votes[i] === y).map(nm).join(', ') || 'nobody';
      return '<div class="gm-votes"><b>' + (r.pass ? 'Crew approved' : 'Crew refused') + '</b><span>Yes: ' + side(true) + '</span><span>No: ' + side(false) + '</span></div>';
    }

    function roleCard() {
      const v = view, bad = v.role === 'wrecker';
      const mates = v.players.map((_, i) => i).filter(i => i !== v.me && v.players[i].role === 'wrecker');
      return '<div class="gm-role ' + v.role + '"><h2>You are a ' + (bad ? 'Wrecker' : 'Keeper') + '</h2><p>' +
        (bad ? 'Put ships on the rocks without getting caught. With you: ' + mates.map(nm).join(', ') + '.' : 'Bring ships home, and work out who is lying.') + '</p></div>';
    }

    function selectable(i) {
      const v = view;
      if (sent || i === v.me) return false;
      if (v.phase === 'nominate') return v.captain === v.me && i !== v.ashore;
      if (v.phase === 'inquiry') return !v.players[v.me].done && i !== v.lastAshore;
      return false;
    }
    function people() {
      const v = view, showing = ['reveal', 'vote', 'watch', 'inquiry'].includes(v.phase);
      return '<ul class="gm-people">' + v.players.map((p, i) => {
        const tags = [];
        if (v.phase !== 'over' && v.phase !== 'reveal' && i === v.captain) tags.push('Captain');
        if (['vote', 'watch'].includes(v.phase) && v.crew.includes(i) && i !== v.captain) tags.push('Crew');
        if (i === v.ashore) tags.push('Ashore');
        if (showing && p.done) tags.push('Done');
        if (!p.online) tags.push(p.autopilot ? 'Bot playing' : 'Offline');
        if (v.phase === 'over') tags.push(p.role === 'wrecker' ? 'Wrecker' : 'Keeper');
        const on = picks.includes(i), cls = (on ? 'on ' : '') + (v.phase === 'over' ? p.role : '');
        const inner = '<strong>' + nm(i) + '</strong><small>' + (tags.join(' · ') || '&nbsp;') + '</small>';
        return '<li>' + (selectable(i) ? '<button class="gm-person ' + cls + '" data-gm="pick" data-t="' + i + '" aria-pressed="' + on + '">' + inner + '</button>'
          : '<div class="gm-person ' + cls + '">' + inner + '</div>') +
          (isHost && !p.online && !p.autopilot && v.phase !== 'over' ? btn('autopilot', 'Let a bot play', 'gm-small', 'data-id="' + p.id + '"') : '') + '</li>';
      }).join('') + '</ul>';
    }

    function mine() {
      const v = view, burn = v.phase === 'watch' && v.crew.includes(v.me) && !sent && !v.players[v.me].done;
      const hand = ['nominate', 'vote', 'watch'].includes(v.phase)
        ? '<h3>Your oil tonight</h3><div class="gm-cards">' + v.hand.map(c => burn
            ? '<button class="gm-oil v' + c + '" data-gm="burn" data-v="' + c + '" aria-label="Burn oil worth ' + c + '">' + c + '</button>' : card(c)).join('') + '</div>' : '';
      return hand + (showRole ? roleCard() + (v.notes.length ? '<p class="hint">Spyglass: ' + v.notes.map(n => 'night ' + n.night + ', ' + nm(n.target) + ' burned ' + n.value).join('; ') + '</p>' : '') : '') +
        btn('role', showRole ? 'Hide my role' : 'Show my role and notes', 'secondary');
    }

    // ================= input =================
    function onClick(e) {
      const b = e.target.closest('[data-gm]');
      if (!b || b.disabled) return;
      const t = parseInt(b.dataset.t, 10), id = parseInt(b.dataset.id, 10);
      switch (b.dataset.gm) {
        case 'begin': return begin();
        case 'leave': return o.onLeave();
        case 'copy': return o.onCopy(b);
        case 'share': return o.onShare(b);
        case 'bot': return void engine.addBot();
        case 'unbot': return engine.removePlayer(id);
        case 'start': joined = true; return void engine.hostAction({ type: 'start' });
        case 'again': return void engine.hostAction({ type: 'again' });
        case 'autopilot': return void engine.hostAction({ type: 'autopilot', id });
        case 'role': showRole = !showRole; return draw();
        case 'ack': showRole = false; return act({ type: 'ack' });
        case 'yes': return act({ type: 'vote', yes: true });
        case 'no': return act({ type: 'vote', yes: false });
        case 'crew': return act({ type: 'crew', crew: picks.slice() });
        case 'burn': return act({ type: 'burn', value: parseInt(b.dataset.v, 10) });
        case 'look': return act({ type: 'look', target: t });
        case 'accuse': return act({ type: 'accuse', target: picks.length ? picks[0] : -1 });
        case 'pick': {
          const max = view.phase === 'nominate' ? view.crewSize - 1 : 1;
          if (picks.includes(t)) picks = picks.filter(x => x !== t);
          else picks = picks.concat(t).slice(-max);
          return draw();
        }
      }
    }
    function onKey(e) { if (e.key === 'Enter' && e.target.id === 'gm-name') begin(); }
    root.addEventListener('click', onClick);
    root.addEventListener('keydown', onKey);
    drawName();

    return {
      destroy() {
        dead = true;
        clearTimeout(retryTimer); clearTimeout(botTimer);
        root.removeEventListener('click', onClick);
        root.removeEventListener('keydown', onKey);
        document.removeEventListener('visibilitychange', onVisible);
        if (wake) wake.release().catch(() => {});
        const p = peer; peer = null;
        if (p) p.destroy();
        root.innerHTML = '';
      },
    };
  }

  window.Gullmere = { createSession };
})();
