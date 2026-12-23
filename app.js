(function () {
  'use strict';

  const CODE_LEN = 4;

  // ---------- Game registry ----------
  const GAMES = {
    guess4: {
      title: 'Guess 4 Digit',
      tagline: "Crack your opponent's 4-digit number with color-coded feedback.",
    },
    hilo: {
      title: 'Higher or Lower',
      tagline: 'Each guess gets a higher / lower hint until someone hits the number.',
    },
    silver: {
      title: 'Silver',
      tagline: 'Two players, four rounds. Keep the fewest werewolves in your village.',
    },
    gullmere: {
      title: 'Gullmere Light',
      tagline: 'Hidden roles for 5 to 10 players. Keep the lighthouse burning and find the liars.',
    },
  };

  // ---------- State ----------
  // The server runs the games. This page only keeps its connection and draws the latest view.
  const state = {
    game: null,
    code: null,
    net: null,          // NumNet connection while seated or connecting
    creating: false,
    duelKey: '',        // which screen of which round the number games last drew
    digits: 4,
  };

  // ---------- DOM helpers ----------
  function $(id) { return document.getElementById(id); }
  function setText(id, text) { $(id).textContent = text; }
  function show(name) {
    document.querySelectorAll('.screen').forEach(s => {
      s.hidden = s.dataset.screen !== name;
    });
  }

  // ---------- Share / copy helpers ----------
  function buildShareUrl(game, code) {
    // Reuse the current page URL but replace its query string with game+code so a
    // friend tapping the link lands on the join screen with everything pre-filled.
    const url = new URL(location.href);
    url.search = '';
    url.hash = '';
    url.searchParams.set('game', game);
    url.searchParams.set('code', code);
    return url.toString();
  }

  function copyToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text);
    }
    // Fallback for non-secure contexts (file://, plain http on a LAN).
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) {}
    document.body.removeChild(ta);
    return ok ? Promise.resolve() : Promise.reject(new Error('copy failed'));
  }

  function flashCopyFeedback(btn, label) {
    if (!btn) return;
    if (!btn.dataset.originalText) btn.dataset.originalText = btn.textContent;
    btn.textContent = label;
    btn.classList.add('copy-feedback');
    clearTimeout(btn._feedbackTimer);
    btn._feedbackTimer = setTimeout(() => {
      btn.textContent = btn.dataset.originalText;
      btn.classList.remove('copy-feedback');
    }, 1500);
  }

  function onCopyCode() {
    const code = state.code;
    if (!code || !state.game) return;
    const url = buildShareUrl(state.game, code);
    copyToClipboard(url)
      .then(() => flashCopyFeedback($('btn-copy-code'), 'Copied!'))
      .catch(() => flashCopyFeedback($('btn-copy-code'), 'Copy failed'));
  }

  function onShareCode() {
    const code = state.code;
    if (!code || !state.game) return;
    const url = buildShareUrl(state.game, code);
    const game = GAMES[state.game];
    const shareData = {
      title: 'Join my ' + game.title + ' game',
      text: 'Join my ' + game.title + ' game with code ' + code,
      url: url,
    };
    if (navigator.share) {
      navigator.share(shareData).catch(() => { /* user cancelled or unsupported */ });
    } else {
      // Desktop browsers without Web Share: copy the link instead.
      copyToClipboard(url)
        .then(() => flashCopyFeedback($('btn-share-code'), 'Link copied!'))
        .catch(() => flashCopyFeedback($('btn-share-code'), 'Copy failed'));
    }
  }

  function setCodeButtonsEnabled(enabled) {
    const c = $('btn-copy-code');
    const s = $('btn-share-code');
    if (c) c.disabled = !enabled;
    if (s) s.disabled = !enabled;
  }

  // ---------- Menu navigation ----------
  function selectGame(gameId) {
    state.game = gameId;
    const g = GAMES[gameId];
    setText('game-menu-title', g.title);
    setText('game-menu-tagline', g.tagline);
    show('game-menu');
  }

  function backToMainMenu() {
    leaveRoom();
    state.game = null;
    showMainMenu();
  }

  function backToGameMenu() {
    leaveRoom();
    if (state.game) selectGame(state.game);
    else showMainMenu();
  }

  function showMainMenu() {
    const seat = window.NumNet.browserSeat();
    const btn = $('btn-resume');
    btn.hidden = !(seat && GAMES[seat.game]);
    if (!btn.hidden) btn.textContent = 'Return to ' + GAMES[seat.game].title + ' (' + seat.code + ')';
    show('main-menu');
  }

  // ---------- Connection ----------
  function leaveRoom() {
    const net = state.net;
    state.net = null;
    state.code = null;
    state.duelKey = '';
    if (net) net.leave();
    silverStop();
    gullmereStop();
    setBanner('');
    clearConfetti();
  }

  function setBanner(text) {
    setText('banner-text', text);
    $('disconnect-banner').hidden = !text;
  }

  const handlers = {
    joined(m) {
      state.game = m.game;      // the code decides the game, whichever menu it was typed into
      state.code = m.code;
      if (m.game === 'gullmere') { gullmereEnsure(m.code).setCode(m.code); show('game-gullmere'); }
    },
    state(view) {
      if (state.game === 'gullmere') { gullmereEnsure(state.code).render(view); return; }
      renderPair(view);
    },
    status(text, connected) {
      if (gullmereSession) return gullmereSession.status(text);
      if (state.code) return setBanner(text);
      setText(state.creating ? 'host-status' : 'join-status', connected ? '' : text);
    },
    fail(reason) {
      state.net = null;
      setBanner('');
      if (gullmereSession && !state.code) return gullmereSession.fail(reason);
      state.code = null;
      gullmereStop();
      silverStop();
      show('joining');
      setText('join-status', reason);
    },
  };

  function host() {
    if (!state.game) return;
    leaveRoom();
    state.creating = true;
    if (state.game === 'gullmere') { gullmereEnsure(null); show('game-gullmere'); return; }
    show('hosting');
    $('room-code').textContent = '····';
    setCodeButtonsEnabled(false);
    setText('host-status', 'Connecting…');
    state.net = window.NumNet.create(state.game, '', handlers);
  }

  function joinScreen() {
    if (!state.game) return;
    setText('join-status', '');
    $('join-code').value = '';
    show('joining');
    setTimeout(() => $('join-code').focus(), 50);
  }

  function connectTo(code) {
    leaveRoom();
    state.creating = false;
    const seat = [window.NumNet.tabSeat(), window.NumNet.browserSeat()].find(s => s && s.code === code);
    // Only a new Gullmere player needs to give a name first.
    if (state.game === 'gullmere' && !seat) { gullmereEnsure(code); show('game-gullmere'); return; }
    setText('join-status', 'Connecting…');
    state.net = window.NumNet.join(code, '', handlers, state.game);
  }

  function resume(seat) {
    state.game = seat.game;
    $('join-code').value = seat.code;
    show('joining');
    connectTo(seat.code);
  }

  function act(action) { return !!state.net && state.net.action(action); }

  // ---------- Two-player games: waiting, opponent status ----------
  function renderPair(view) {
    if (view.waiting) {
      $('room-code').textContent = state.code;
      setCodeButtonsEnabled(true);
      setText('host-status', 'Waiting for opponent…');
      show('hosting');
      return;
    }
    setBanner(view.left ? 'Your opponent left the game.'
      : view.offline ? 'Your opponent is disconnected. They can come back.' : '');
    if (state.game === 'silver') {
      show('game-silver');
      silverEnsureClient().render(view.game);
    } else renderDuel(view.game);
  }

  // ---------- Guess 4 Digit / Higher or Lower ----------
  function gameIds() {
    const p = state.game === 'guess4' ? 'g4' : 'hilo';
    return {
      screen: 'game-' + state.game,
      secret: p + '-my-secret',
      indicator: p + '-turn-indicator',
      input: p + '-guess-input',
      btn: 'btn-' + p + '-guess',
      myList: p + '-my-guesses',
      theirList: p + '-their-guesses',
    };
  }

  function prepareInput(id, digits) {
    const input = $(id);
    input.value = '';
    input.setAttribute('maxlength', String(digits));
    input.setAttribute('placeholder', '•'.repeat(digits));
  }

  function renderDuel(v) {
    const key = v.n + ':' + v.phase, entered = key !== state.duelKey, ids = gameIds();
    state.duelKey = key;
    state.digits = v.digits;

    if (v.phase === 'digits') {
      setText('digits-pick-title', v.picker ? 'Choose number length' : 'Connected!');
      setText('digits-pick-hint', v.picker ? 'How many digits should each secret number have?' : 'Waiting for your opponent to choose the number length.');
      $('digits-options').hidden = !v.picker;
      show('digits-pick');
      return;
    }

    if (v.phase === 'setup') {
      if (entered) {
        clearConfetti();
        prepareInput('secret-input', v.digits);
        $(ids.myList).innerHTML = '';
        $(ids.theirList).innerHTML = '';
        setText('setup-hint', v.digits + ' digits. Your opponent will try to guess this.');
        show('setup');
        setTimeout(() => $('secret-input').focus(), 50);
      }
      if (v.secret) $('secret-input').value = v.secret;
      $('secret-input').disabled = !!v.secret;
      $('btn-ready').disabled = !!v.secret;
      setText('setup-status', v.secret ? 'Waiting for opponent…'
        : v.oppReady ? 'Opponent is ready. Waiting for you…' : 'Enter your number and tap Ready.');
      return;
    }

    appendNew(ids.myList, v.mine);
    appendNew(ids.theirList, v.theirs);
    if (v.phase === 'over') {
      if (entered) endGame(v);
      return;
    }
    $(ids.secret).textContent = v.secret;
    if (entered) { prepareInput(ids.input, v.digits); show(ids.screen); }
    const indicator = $(ids.indicator);
    indicator.textContent = v.myTurn ? 'Your turn' : "Opponent's turn";
    indicator.classList.toggle('waiting', !v.myTurn);
    $(ids.input).disabled = !v.myTurn;
    $(ids.btn).disabled = !v.myTurn;
    if (v.myTurn) setTimeout(() => $(ids.input).focus(), 50);
  }

  function appendNew(listId, guesses) {
    const from = $(listId).children.length;
    guesses.slice(from).forEach(g => {
      if (state.game === 'guess4') appendGuess4Row(listId, g.digits, g.feedback);
      else appendHiloRow(listId, g.digits, g.hint);
    });
  }

  const enteredDigits = id => {
    const v = $(id).value.trim();
    return v.length === state.digits && /^[0-9]+$/.test(v) ? v : null;
  };

  function onReady() {
    const v = enteredDigits('secret-input');
    if (!v) return setText('setup-status', 'Enter exactly ' + state.digits + ' digits.');
    act({ type: 'secret', digits: v });
  }

  function onGuess() {
    const ids = gameIds(), v = enteredDigits(ids.input);
    if (!v) return $(ids.input).focus();
    if (act({ type: 'guess', digits: v })) $(ids.input).value = '';
  }

  function appendGuess4Row(listId, digits, feedback) {
    const ul = $(listId);
    const li = document.createElement('li');
    li.className = 'guess-row';
    for (let i = 0; i < digits.length; i++) {
      const cell = document.createElement('span');
      cell.className = 'guess-cell ' + feedback[i];
      cell.textContent = digits[i];
      li.appendChild(cell);
    }
    ul.appendChild(li);
    li.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }

  function appendHiloRow(listId, digits, hint) {
    const ul = $(listId);
    const li = document.createElement('li');
    li.className = 'hilo-row';
    const num = document.createElement('span');
    num.className = 'hilo-digits';
    num.textContent = digits;
    li.appendChild(num);
    const tag = document.createElement('span');
    tag.className = 'hilo-hint ' + hint;
    if (hint === 'higher') tag.innerHTML = '<span class="hilo-arrow">↑</span> Higher';
    else if (hint === 'lower') tag.innerHTML = '<span class="hilo-arrow">↓</span> Lower';
    else tag.textContent = 'Correct!';
    li.appendChild(tag);
    ul.appendChild(li);
    li.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }

  // ---------- Silver (table UI in silver/silver.js) ----------
  let silverClient = null;

  function silverEnsureClient() {
    if (!silverClient) silverClient = window.SilverPvP.createClient($('silver-root'), act, { onLeave: backToGameMenu });
    return silverClient;
  }
  function silverStop() {
    if (silverClient) { silverClient.destroy(); silverClient = null; }
  }

  // ---------- Gullmere Light (lobby and table UI in gullmere/gullmere.js) ----------
  let gullmereSession = null;

  function gullmereEnsure(code) {
    if (!gullmereSession) {
      gullmereSession = window.Gullmere.createSession({
        root: $('gullmere-root'),
        code,
        onBegin(name) {
          if (state.net) state.net.close();
          state.net = code ? window.NumNet.join(code, name, handlers, 'gullmere') : window.NumNet.create('gullmere', name, handlers);
        },
        onAction: act,
        onLead: a => { if (state.net) state.net.lead(a); },
        onCopy: btn => copyToClipboard(buildShareUrl('gullmere', state.code))
          .then(() => flashCopyFeedback(btn, 'Copied!'))
          .catch(() => flashCopyFeedback(btn, 'Copy failed')),
        onShare: onShareCode,
        onLeave: backToGameMenu,
      });
    }
    return gullmereSession;
  }
  function gullmereStop() {
    if (gullmereSession) { gullmereSession.destroy(); gullmereSession = null; }
  }

  // ---------- Game over (number games) ----------
  function endGame(v) {
    show('gameover');
    const stage = $('gameover-stage');
    stage.classList.remove('won', 'lost');
    void stage.offsetWidth;
    stage.classList.add(v.won ? 'won' : 'lost');
    setText('gameover-title', v.won ? 'You won!' : 'You lost');
    setText('gameover-detail', v.won
      ? 'You cracked their number: ' + v.final
      : 'They guessed your number: ' + v.final);
    if (v.won) showConfetti();
    else clearConfetti();
  }

  function showConfetti() {
    const c = $('confetti');
    c.innerHTML = '';
    const colors = ['#22c55e', '#3b82f6', '#eab308', '#ef4444', '#a855f7'];
    const count = 28;
    for (let i = 0; i < count; i++) {
      const dot = document.createElement('span');
      dot.className = 'confetti-dot';
      dot.style.left = (Math.random() * 100) + '%';
      dot.style.background = colors[i % colors.length];
      dot.style.animationDelay = (Math.random() * 0.4).toFixed(2) + 's';
      dot.style.animationDuration = (1.4 + Math.random() * 0.9).toFixed(2) + 's';
      const size = 6 + Math.floor(Math.random() * 6);
      dot.style.width = size + 'px';
      dot.style.height = size + 'px';
      c.appendChild(dot);
    }
  }

  function clearConfetti() {
    $('confetti').innerHTML = '';
  }

  // ---------- Wire up UI ----------
  document.querySelectorAll('.game-card').forEach(b =>
    b.addEventListener('click', () => selectGame(b.dataset.game)));
  document.querySelectorAll('.digits-options [data-digits]').forEach(b =>
    b.addEventListener('click', () => act({ type: 'digits', value: parseInt(b.dataset.digits, 10) })));

  $('btn-resume').addEventListener('click', () => {
    const seat = window.NumNet.browserSeat();
    if (seat) resume(seat); else showMainMenu();
  });
  $('btn-host').addEventListener('click', host);
  $('btn-join').addEventListener('click', joinScreen);
  $('btn-copy-code').addEventListener('click', onCopyCode);
  $('btn-share-code').addEventListener('click', onShareCode);
  $('btn-connect').addEventListener('click', () => {
    const v = $('join-code').value.trim().toUpperCase();
    if (v.length !== CODE_LEN) {
      setText('join-status', 'Enter the ' + CODE_LEN + '-character code.');
      return;
    }
    connectTo(v);
  });
  $('btn-ready').addEventListener('click', onReady);
  $('btn-g4-guess').addEventListener('click', onGuess);
  $('btn-hilo-guess').addEventListener('click', onGuess);
  $('btn-rematch').addEventListener('click', () => act({ type: 'rematch' }));
  $('btn-quit').addEventListener('click', backToGameMenu);

  document.querySelectorAll('[data-action="back-to-game-menu"]').forEach(b =>
    b.addEventListener('click', backToGameMenu));
  document.querySelectorAll('[data-action="back-to-main-menu"]').forEach(b =>
    b.addEventListener('click', backToMainMenu));

  $('join-code').addEventListener('keydown', e => {
    if (e.key === 'Enter') $('btn-connect').click();
  });
  $('secret-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') $('btn-ready').click();
  });
  $('g4-guess-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') $('btn-g4-guess').click();
  });
  $('hilo-guess-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') $('btn-hilo-guess').click();
  });

  ['secret-input', 'g4-guess-input', 'hilo-guess-input'].forEach(id => {
    $(id).addEventListener('input', (e) => {
      const max = state.digits || 4;
      e.target.value = e.target.value.replace(/\D/g, '').slice(0, max);
    });
  });

  $('join-code').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z2-9]/g, '').slice(0, CODE_LEN);
  });

  // ---------- Deep link: ?game=<id>&code=<code> drops the user straight into Join ----------
  function tryAutoJoinFromUrl() {
    const params = new URLSearchParams(location.search);
    const game = params.get('game');
    const codeRaw = params.get('code');
    if (!game || !codeRaw || !GAMES[game]) return false;
    const code = codeRaw.toUpperCase().replace(/[^A-Z2-9]/g, '').slice(0, CODE_LEN);
    if (code.length !== CODE_LEN) return false;
    // Clean the URL so a refresh later doesn't re-trigger the auto-join.
    history.replaceState({}, '', location.pathname);
    state.game = game;
    setText('game-menu-title', GAMES[game].title);
    setText('game-menu-tagline', GAMES[game].tagline);
    show('joining');
    setText('join-status', 'Connecting to ' + GAMES[game].title + ' (' + code + ')…');
    $('join-code').value = code;
    setTimeout(() => connectTo(code), 400);
    return true;
  }

  if (!tryAutoJoinFromUrl()) {
    const seat = window.NumNet.tabSeat();   // this tab was refreshed mid-game
    if (seat && GAMES[seat.game]) resume(seat);
    else showMainMenu();
  }
})();
