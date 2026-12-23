/* Gullmere Light - rules engine.
 *
 * An original hidden-role game for 5-10 players. The server runs this engine and
 * sends every player a redacted view (viewFor), so roles, hands and unrevealed votes never
 * reach another player's device.
 *
 * A night: the captain names a crew -> everyone votes -> the crew secretly burn one card each
 *   -> light >= need: ship saved, the captain may use the spyglass on one crew member
 *   -> otherwise:     ship wrecked, the town votes on who to keep ashore the next night
 */
(function (root) {
  'use strict';

  const MIN = 5, MAX = 10, HAND = 3, MAX_REJECTS = 4;
  // Ships to save / ships to wreck, tuned per table size with thousands of bot games.
  const GOALS = { 5: [4, 6], 6: [4, 5], 7: [5, 4], 8: [4, 5], 9: [5, 5], 10: [4, 5] };
  // value -> copies. The deck is reshuffled and dealt fresh every night.
  const DECK = { 3: 10, 2: 12, 1: 10, 0: 8 };
  const WRECKERS = { 5: 2, 6: 2, 7: 2, 8: 3, 9: 3, 10: 4 };
  const crewSize = n => (n <= 6 ? 3 : 4);
  const baseNeed = n => (n <= 6 ? 7 : 9);
  const SHIPS = ['Marigold', 'Otter', 'Patient Anne', 'Copperwing', 'Second Wind', 'Blue Kettle', 'Harrow', 'Tern'];
  const BOT_NAMES = ['Barnaby', 'Odile', 'Fenn', 'Marta', 'Corvin', 'Isla', 'Pike', 'Wren', 'Tobias'];

  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function createEngine(onChange) {
    const g = { phase: 'lobby', players: [], log: [] };
    let nextId = 1;
    const changed = () => { if (onChange) onChange(); };
    const log = t => { g.log.push(t); if (g.log.length > 80) g.log.shift(); };
    const nm = i => g.players[i].name;
    const auto = p => p.bot || p.autopilot;
    const started = () => g.phase !== 'lobby';
    const goals = () => GOALS[g.players.length] || GOALS[MIN];
    const need = () => g.need + g.rejects;
    const canServe = i => i !== g.ashore;

    // ---- seats ----
    function addPlayer(name, bot) {
      if (started() || g.players.length >= MAX) return -1;
      let base = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 14) || 'Sailor', n = base, k = 2;
      while (g.players.some(p => p.name.toLowerCase() === n.toLowerCase())) n = base.slice(0, 12) + ' ' + k++;
      g.players.push({ id: nextId++, name: n, bot: !!bot, online: true, autopilot: false });
      changed();
      return g.players[g.players.length - 1].id;
    }
    function addBot() {
      const name = BOT_NAMES.find(b => !g.players.some(p => p.name === b));
      return addPlayer(name || 'Deckhand', true);
    }
    function removePlayer(id) {
      const i = g.players.findIndex(p => p.id === id);
      if (i < 0 || started()) return;
      g.players.splice(i, 1);
      changed();
    }
    // Leaving for good: free the seat in the lobby, hand it to a bot during a game.
    function leave(id) {
      if (!started()) return removePlayer(id);
      const p = g.players.find(x => x.id === id);
      if (p) { p.online = false; p.autopilot = true; changed(); }
    }
    function setOnline(id, online) {
      const p = g.players.find(x => x.id === id);
      if (!p) return;
      p.online = online;
      if (online) p.autopilot = false;
      changed();
    }

    // ---- flow ----
    function start() {
      const n = g.players.length;
      if (n < MIN || n > MAX) return false;
      const roles = shuffle(g.players.map((_, i) => (i < WRECKERS[n] ? 'wrecker' : 'keeper')));
      g.players.forEach((p, i) => { p.role = roles[i]; p.notes = []; });
      Object.assign(g, {
        phase: 'reveal', night: 0, saved: 0, wrecked: 0, history: [], log: [], ashore: null, lastAshore: null,
        captain: Math.floor(Math.random() * n), acks: [], lastVote: null, lastShip: null, winner: null,
        ships: shuffle(SHIPS.slice()),
      });
      log('The crew list is signed. Someone in town is lying.');
      return true;
    }
    function advanceCaptain() {
      do { g.captain = (g.captain + 1) % g.players.length; } while (!canServe(g.captain));
    }
    function newNight() {
      g.night++;
      if (g.night > 1 || !canServe(g.captain)) advanceCaptain();
      const deck = [];
      Object.keys(DECK).forEach(v => { for (let i = 0; i < DECK[v]; i++) deck.push(+v); });
      shuffle(deck);
      g.players.forEach(p => { p.hand = deck.splice(0, HAND).sort((a, b) => b - a); });
      Object.assign(g, {
        phase: 'nominate', need: baseNeed(g.players.length), rejects: 0, crew: [], votes: {}, plays: {},
        ship: g.ships[(g.night - 1) % g.ships.length], lastVote: null,
      });
      log('Night ' + g.night + ': the ' + g.ship + ' is sighted. ' + nm(g.captain) + ' is captain.');
    }
    function endVote() {
      const yes = g.players.filter((_, i) => g.votes[i]).length;
      const pass = yes * 2 > g.players.length;
      g.lastVote = { crew: g.crew.slice(), captain: g.captain, votes: Object.assign({}, g.votes), pass };
      log((pass ? 'Crew approved' : 'Crew refused') + ', ' + yes + ' to ' + (g.players.length - yes) + ': ' + g.crew.map(nm).join(', ') + '.');
      if (pass) { g.phase = 'watch'; g.plays = {}; return; }
      g.rejects++;
      if (g.rejects >= MAX_REJECTS) {
        log('Nobody climbs the tower.');
        return finishShip([]);
      }
      advanceCaptain();
      g.phase = 'nominate'; g.crew = []; g.votes = {};
      log('The fog thickens. ' + nm(g.captain) + ' takes over as captain.');
    }
    function finishShip(crew) {
      const cards = crew.map(i => g.plays[i]).sort((a, b) => b - a);
      const light = cards.reduce((a, b) => a + b, 0);
      const safe = crew.length > 0 && light >= need();
      g.lastShip = { night: g.night, ship: g.ship, crew: crew.slice(), captain: g.captain, cards, light, need: need(), safe };
      // plays stay on the server until the game is over
      g.history.push(Object.assign({ plays: Object.assign({}, crew.length ? g.plays : {}) }, g.lastShip));
      g[safe ? 'saved' : 'wrecked']++;
      log('The ' + g.ship + (safe ? ' comes in safely' : ' hits the rocks') + (crew.length ? ' (light ' + light + ', needed ' + need() + ').' : '.'));
      g.lastAshore = g.ashore; g.ashore = null;
      if (g.saved >= goals()[0]) return over('keeper');
      if (g.wrecked >= goals()[1]) return over('wrecker');
      if (safe) g.phase = 'spyglass';
      else { g.phase = 'inquiry'; g.votes = {}; }
    }
    function over(winner) {
      g.phase = 'over'; g.winner = winner;
      log(winner === 'keeper' ? 'The Keepers hold the light.' : 'The Wreckers own the bay.');
    }
    function endInquiry() {
      const tally = {};
      Object.values(g.votes).forEach(t => { if (t !== -1) tally[t] = (tally[t] || 0) + 1; });
      const top = Math.max(0, ...Object.values(tally));
      const names = Object.keys(tally).filter(t => tally[t] === top);
      const silent = Object.values(g.votes).filter(t => t === -1).length;
      if (names.length === 1 && top > silent) {
        g.ashore = +names[0];
        log('The town keeps ' + nm(g.ashore) + ' ashore for the next night.');
      } else log('The town cannot agree on anyone.');
      newNight();
    }

    // ---- actions ----
    const isSeat = i => Number.isInteger(i) && i >= 0 && i < g.players.length;
    function apply(i, a) {
      if (!a || typeof a !== 'object') return false;
      const everyone = map => Object.keys(map).length === g.players.length;
      switch (g.phase + ':' + a.type) {
        case 'reveal:ack':
          if (g.acks.includes(i)) return false;
          g.acks.push(i);
          if (g.acks.length === g.players.length) newNight();
          return true;
        case 'nominate:crew': {
          if (i !== g.captain || !Array.isArray(a.crew)) return false;
          const others = Array.from(new Set(a.crew));
          if (others.length !== crewSize(g.players.length) - 1) return false;
          if (!others.every(t => isSeat(t) && t !== i && canServe(t))) return false;
          g.crew = [i].concat(others); g.votes = {}; g.phase = 'vote';
          return true;
        }
        case 'vote:vote':
          if (i in g.votes || typeof a.yes !== 'boolean') return false;
          g.votes[i] = a.yes;
          if (everyone(g.votes)) endVote();
          return true;
        case 'watch:burn': {
          const p = g.players[i];
          if (!g.crew.includes(i) || i in g.plays || !p.hand.includes(a.value)) return false;
          p.hand.splice(p.hand.indexOf(a.value), 1);
          g.plays[i] = a.value;
          if (Object.keys(g.plays).length === g.crew.length) finishShip(g.crew);
          return true;
        }
        case 'spyglass:look': {
          const s = g.lastShip;
          if (i !== g.captain) return false;
          if (a.target === -1) log(nm(i) + ' leaves the spyglass in its case.');
          else {
            if (!s.crew.includes(a.target) || a.target === i) return false;
            g.players[i].notes.push({ night: g.night, target: a.target, value: g.plays[a.target] });
            log(nm(i) + ' secretly checks what ' + nm(a.target) + ' burned.');
          }
          newNight();
          return true;
        }
        case 'inquiry:accuse':
          if (i in g.votes) return false;
          if (a.target !== -1 && (!isSeat(a.target) || a.target === i || a.target === g.lastAshore)) return false;
          g.votes[i] = a.target;
          if (everyone(g.votes)) endInquiry();
          return true;
      }
      return false;
    }
    const seatOf = id => g.players.findIndex(p => p.id === id);
    function handle(id, action) {
      const i = seatOf(id);
      if (i < 0 || !apply(i, action)) return false;
      changed();
      return true;
    }
    function leadAction(a) {
      let ok = false;
      if (a.type === 'bot') return addBot() >= 0;
      if (a.type === 'remove') { const p = g.players.find(x => x.id === a.id); return !!p && p.bot && (removePlayer(a.id), true); }
      if (a.type === 'start' && g.phase === 'lobby') ok = start();
      else if (a.type === 'again' && g.phase === 'over') {
        // Back to the lobby so people can join, leave or be swapped for bots.
        g.phase = 'lobby';
        g.players = g.players.filter(p => p.online || p.bot);
        ok = true;
      } else if (a.type === 'autopilot') {
        const p = g.players.find(x => x.id === a.id);
        if (p && !p.online && started()) ok = p.autopilot = true;
      }
      if (ok) changed();
      return ok;
    }

    // ---- bots: only use what that seat could legitimately know ----
    function suspicion(viewer) {
      const s = g.players.map(() => 0);
      g.history.forEach(h => h.crew.forEach(t => {
        if (t === viewer) return;
        const others = h.crew.length - (h.crew.includes(viewer) ? 1 : 0);
        s[t] += h.safe ? -0.3 : 1.2 / others;
      }));
      g.players[viewer].notes.forEach(n => { s[n.target] += n.value === 0 ? 0.8 : n.value === 1 ? 0.2 : -0.3; });
      return s;
    }
    function botAction(i) {
      const p = g.players[i], bad = p.role === 'wrecker', n = g.players.length, s = suspicion(i);
      const by = list => list.map(t => [t, s[t] + Math.random() * 0.25]).sort((a, b) => a[1] - b[1]).map(x => x[0]);
      const everyone = g.players.map((_, t) => t).filter(t => t !== i);
      const isBad = t => g.players[t].role === 'wrecker';   // only consulted when `bad`: wreckers know each other
      switch (g.phase) {
        case 'reveal': return g.acks.includes(i) ? null : { type: 'ack' };
        case 'nominate':
          return i !== g.captain ? null : { type: 'crew', crew: by(everyone.filter(canServe)).slice(0, crewSize(n) - 1) };
        case 'vote': {
          if (i in g.votes) return null;
          if (g.rejects === MAX_REJECTS - 1) return { type: 'vote', yes: !bad || Math.random() < 0.6 };
          if (bad) return { type: 'vote', yes: g.crew.some(isBad) ? Math.random() < 0.9 : Math.random() < 0.4 };
          const best = by(everyone.filter(canServe)).slice(0, crewSize(n) - 1);
          const sum = l => l.reduce((a, t) => a + s[t], 0);
          return { type: 'vote', yes: sum(g.crew.filter(t => t !== i)) <= sum(best) + (g.crew.includes(i) ? 0.7 : 0.35) + 0.3 * g.rejects };
        }
        case 'watch': {
          if (!g.crew.includes(i) || i in g.plays) return null;
          const lieLow = bad && g.wrecked < goals()[1] - 1 && g.saved < goals()[0] - 1 && Math.random() < 0.2;
          return { type: 'burn', value: bad && !lieLow ? Math.min(...p.hand) : Math.max(...p.hand) };
        }
        case 'spyglass':
          if (i !== g.captain) return null;
          return { type: 'look', target: by(g.lastShip.crew.filter(t => t !== i)).pop() };
        case 'inquiry': {
          if (i in g.votes) return null;
          let pool = everyone.filter(t => t !== g.lastAshore);
          if (bad) pool = pool.filter(t => !isBad(t));
          const t = by(pool).pop();
          return { type: 'accuse', target: s[t] > 0.2 ? t : -1 };
        }
      }
      return null;
    }
    function botStep() {
      if (!started() || g.phase === 'over') return false;
      for (let i = 0; i < g.players.length; i++) {
        if (!auto(g.players[i])) continue;
        const a = botAction(i);
        if (a && apply(i, a)) { changed(); return true; }
      }
      return false;
    }

    // ---- views ----
    function viewFor(id) {
      const me = seatOf(id), p = g.players[me];
      const v = {
        phase: g.phase, me, limits: { min: MIN, max: MAX, saves: goals()[0], wrecks: goals()[1], rejects: MAX_REJECTS },
        players: g.players.map(x => ({ id: x.id, name: x.name, bot: x.bot, online: x.online, autopilot: x.autopilot })),
        log: g.log.slice(-40),
      };
      if (!started()) return v;
      const over = g.phase === 'over', bad = p && p.role === 'wrecker';
      v.players.forEach((x, i) => {
        if (over || i === me || (bad && g.players[i].role === 'wrecker')) x.role = g.players[i].role;
        x.done = g.phase === 'reveal' ? g.acks.includes(i)
          : g.phase === 'vote' || g.phase === 'inquiry' ? i in g.votes
          : g.phase === 'watch' ? i in g.plays : false;
      });
      Object.assign(v, {
        role: p && p.role, notes: p ? p.notes : [], wreckerCount: WRECKERS[g.players.length], crewSize: crewSize(g.players.length),
        night: g.night, saved: g.saved, wrecked: g.wrecked, captain: g.captain, ashore: g.ashore, lastAshore: g.lastAshore,
        lastShip: g.lastShip, lastVote: g.lastVote, winner: g.winner,
      });
      if (g.night) Object.assign(v, { ship: g.ship, need: need(), rejects: g.rejects, crew: g.crew, hand: p ? p.hand : [] });
      if (over) v.history = g.history;
      return v;
    }

    return { addPlayer, addBot, removePlayer, setOnline, leave, handle, leadAction, botStep, viewFor, state: g };
  }

  const api = { createEngine, MIN, MAX, WRECKERS, DECK, GOALS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GullmereEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
