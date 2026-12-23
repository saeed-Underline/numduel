'use strict';

// Server-side games. Every game is an object the room talks to:
//   seat(name)            -> player id, or { error }
//   online(pid, bool)     connection came or went
//   leave(pid)            player gave up the seat for good
//   act(pid, action)      a player's move (validated here, never trusted)
//   lead(pid, action)     table controls (start, add bot...), only for the current leader
//   view(pid, isLead)     what this one player may see
//   has(pid)              does the seat still exist
//   tick()                optional: one bot step; true if something happened
//   graceMs()             optional: drop a disconnected seat after this long

const Silver = require('../silver/silver.js');
const Gullmere = require('../gullmere/engine.js');

// ---------- Two-player shell shared by Silver and the number games ----------
function pair(notify, begin) {
  const seats = [];              // index = player id
  let left = false, game = null;
  return {
    seat() {
      if (seats.length >= 2) return { error: 'This game already has two players.' };
      seats.push({ online: true });
      if (seats.length === 2) game = begin(notify);
      return seats.length - 1;
    },
    has: p => !!seats[p],
    online(p, on) { seats[p].online = on; notify(); },
    leave() { left = true; notify(); },
    act(p, a) { if (game && !left) game.act(p, a); },
    lead() {},
    view(p) {
      if (!game) return { waiting: true };
      return { left, offline: !seats[1 - p].online, game: game.view(p) };
    },
  };
}

// ---------- Guess 4 Digit / Higher or Lower ----------
function scoreGuess(guess, secret) {
  const out = new Array(guess.length).fill('red'), used = out.map(() => false);
  for (let i = 0; i < guess.length; i++) if (guess[i] === secret[i]) { out[i] = 'green'; used[i] = true; }
  for (let i = 0; i < guess.length; i++) {
    if (out[i] === 'green') continue;
    const j = secret.split('').findIndex((d, k) => !used[k] && d === guess[i]);
    if (j >= 0) { out[i] = 'yellow'; used[j] = true; }
  }
  return out;
}

function duel(kind) {
  return notify => {
    const g = { n: 0, phase: 'digits', digits: 4 };
    function setup() {
      Object.assign(g, { n: g.n + 1, phase: 'setup', secrets: [null, null], guesses: [[], []], winner: null, final: null, turn: null });
    }
    if (kind === 'guess4') setup();
    const valid = d => typeof d === 'string' && d.length === g.digits && /^[0-9]+$/.test(d);
    function apply(p, a) {
      switch (g.phase + ':' + a.type) {
        case 'digits:digits':
          if (p !== 0 || ![2, 3, 4].includes(a.value)) return false;
          g.digits = a.value; setup(); return true;
        case 'setup:secret':
          if (g.secrets[p] || !valid(a.digits)) return false;
          g.secrets[p] = a.digits;
          if (g.secrets[0] && g.secrets[1]) { g.phase = 'play'; g.turn = Math.random() < 0.5 ? 0 : 1; }
          return true;
        case 'play:guess': {
          if (g.turn !== p || !valid(a.digits)) return false;
          const secret = g.secrets[1 - p], won = a.digits === secret;
          g.guesses[p].push(kind === 'guess4'
            ? { digits: a.digits, feedback: scoreGuess(a.digits, secret) }
            : { digits: a.digits, hint: won ? 'correct' : +secret > +a.digits ? 'higher' : 'lower' });
          if (won) { g.phase = 'over'; g.winner = p; g.final = a.digits; } else g.turn = 1 - p;
          return true;
        }
        case 'over:rematch': setup(); return true;
      }
      return false;
    }
    return {
      act(p, a) { if (apply(p, a)) notify(); },
      view(p) {
        const v = { n: g.n, phase: g.phase, digits: g.digits, picker: p === 0 };
        if (g.phase === 'digits') return v;
        return Object.assign(v, {
          secret: g.secrets[p], oppReady: !!g.secrets[1 - p], myTurn: g.turn === p,
          mine: g.guesses[p], theirs: g.guesses[1 - p],
          won: g.phase === 'over' ? g.winner === p : null, final: g.final,
        });
      },
    };
  };
}

// ---------- Silver ----------
function silver(notify) {
  const engine = Silver.createEngine(notify);
  engine.newGame();
  return { act: (p, a) => engine.handle(p, a), view: p => engine.viewFor(p) };
}

// ---------- Gullmere Light ----------
function gullmere(notify) {
  const e = Gullmere.createEngine(notify);
  return {
    seat(name) {
      const id = e.addPlayer(name, false);
      if (id >= 0) return id;
      return { error: e.state.phase === 'lobby' ? 'This table is full.' : 'This game has already started.' };
    },
    has: id => e.state.players.some(p => p.id === id),
    online: (id, on) => e.setOnline(id, on),
    leave: id => e.leave(id),
    act: (id, a) => e.handle(id, a),
    lead: (id, a) => e.leadAction(a),
    view: (id, isLead) => Object.assign(e.viewFor(id), { lead: isLead }),
    tick: () => e.botStep(),
    graceMs: () => (e.state.phase === 'lobby' ? 90000 : 0),
  };
}

module.exports = {
  guess4: n => pair(n, duel('guess4')),
  hilo: n => pair(n, duel('hilo')),
  silver: n => pair(n, silver),
  gullmere,
};
