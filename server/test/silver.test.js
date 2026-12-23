'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createEngine } = require('../../silver/silver.js');

// A table with chosen cards. '3u' is a face-up 3. deck[0] is drawn first.
function table({ me = [5, 5, 5, 5], opp = [6, 6, 6, 6], deck = [], discard = [7], near = null }) {
  const e = createEngine(); e.newGame();
  const g = e._state(); let id = 1000;
  const card = (x, up) => ({ id: id++, v: parseInt(x, 10), faceUp: up || String(x).endsWith('u') });
  g.starter = g.turn = 0; g.near = near;
  for (const p of [0, 1]) { g.villages[p].slice(0, 2).forEach(c => e.handle(p, { kind: 'peek', id: c.id })); }
  g.villages = [me.map(x => card(x)), opp.map(x => card(x))];
  g.deck = deck.concat([5, 5, 5, 5, 5, 5]).map(x => card(x)).reverse();
  g.discard = discard.map(x => card(x, true));
  e.handle(0, { kind: 'ready' }); e.handle(1, { kind: 'ready' });
  const t = { e, g, me: g.villages[0], opp: g.villages[1], act: (kind, a) => e.handle(0, { kind, ...a }), view: p => e.viewFor(p || 0) };
  t.play = v => { t.act('draw'); assert.strictEqual(t.view().drawn.v, v); t.act('discard', { use: true }); };
  return t;
}
const vals = g => g.villages.map(v => v.map(c => c.v));

test('Squire: one extra face-up card each, free to ignore, refilled next turn', () => {
  const t = table({ me: ['1u', 4, 4], opp: ['1u', 6], deck: [8, 9, 2, 12] });
  assert.deepStrictEqual(t.view().side.map(c => c.v), [8, 9]);
  t.act('side', { id: t.view().side[1].id });
  assert.strictEqual(t.view(1).drawn.v, 9);
  t.act('exchange', { ids: [t.me[1].id] });
  assert.ok(t.g.villages[0][1].faceUp);
  assert.deepStrictEqual(t.view(1).side.map(c => c.v), [8, 2]);
  t.e.handle(1, { kind: 'draw' });
  assert.strictEqual(t.view(0).drawn.v, null);          // a normal draw stays secret
});

test('Empath: one look per face-up Empath, before or after drawing', () => {
  const t = table({ me: ['2u', '2u', 9, 10], deck: [4] });
  t.act('empath', { id: t.me[2].id });
  assert.strictEqual(t.view().villages[0][2].v, 9);
  t.act('draw'); t.act('empath', { id: t.me[3].id });
  assert.strictEqual(t.view().villages[0][3].v, 10);
  assert.strictEqual(t.view().empath, 0);
  assert.ok(!t.view().canCall);
});

test('Empath taken this turn can be used before the turn ends', () => {
  const t = table({ me: [9, 10], discard: [2] });
  t.act('take', { ids: [t.me[0].id] });
  assert.strictEqual(t.view().stage, 'end');
  t.act('empath', { id: t.me[1].id });
  assert.strictEqual(t.g.turn, 1);
});

test('Bodyguard: guards only the chosen card, can move, ends when it leaves', () => {
  const t = table({ me: ['3u', 9, 10], deck: [4, 8, 4] });
  assert.ok(t.view(1).villages[0].every(c => c.t));
  t.act('guard', { id: t.me[0].id, target: t.me[2].id });
  assert.deepStrictEqual(t.view(1).villages[0].map(c => c.t), [false, true, false]);
  t.act('guard', { id: t.me[0].id, target: t.me[1].id });
  assert.deepStrictEqual(t.view(1).villages[0].map(c => c.t), [false, false, true]);
  t.act('draw'); t.act('exchange', { ids: [t.me[0].id] });
  assert.ok(t.view(1).villages[0].every(c => c.t));
});

test('Rascal: draws extra cards, keeps one, returns the rest in order', () => {
  const t = table({ me: ['4u', '4u', 9], deck: [7, 8, 9, 10] });
  t.act('draw');
  assert.deepStrictEqual(t.view().options.map(c => c.v), [7, 8, 9]);
  assert.strictEqual(t.view(1).options, null);
  t.act('keep', { id: t.view().options[1].id });
  assert.strictEqual(t.view().drawn.v, 8);
  assert.deepStrictEqual(t.g.deck.slice(-3).map(c => c.v), [10, 9, 7]);
});

test('Revealer and Seer work on either village, face-down cards only', () => {
  let t = table({ me: [9, '5u'], deck: [6] });
  t.play(6); t.act('ability', { ids: [t.me[1].id] });
  assert.strictEqual(t.view().stage, 'ability');
  t.act('ability', { ids: [t.me[0].id] });
  assert.ok(t.me[0].faceUp);
  t = table({ opp: [12, 0], deck: [9] });
  t.play(9); t.act('ability', { ids: [t.opp[0].id] });
  assert.strictEqual(t.view().villages[1][0].v, 12);
  assert.strictEqual(t.view(1).villages[1][0].v, null);
  assert.strictEqual(t.g.turn, 1);
});

test('Master: trades any discard for one card or a matching set, not itself', () => {
  const t = table({ me: [9, 9, 3], deck: [10], discard: [0, 12, 7] });
  t.play(10);
  assert.deepStrictEqual(t.view().master.map(c => c.v), [0, 12, 7]);
  t.act('ability', { id: t.g.discard[3].id, ids: [t.me[0].id] });
  assert.strictEqual(t.view().stage, 'ability');
  t.act('ability', { id: t.g.discard[0].id, ids: [t.me[0].id, t.me[1].id] });
  assert.deepStrictEqual(vals(t.g)[0], [0, 3]);
  assert.ok(t.g.villages[0][0].faceUp);
  assert.deepStrictEqual(t.g.discard.map(c => c.v), [12, 7, 10, 9, 9]);
});

test('Witch: looks at the deck, then places the card in either village', () => {
  let t = table({ opp: [2, 6], deck: [11, 12] });
  t.play(11); t.act('ability');
  assert.strictEqual(t.view().drawn.v, 12);
  assert.strictEqual(t.view(1).drawn.v, null);
  t.act('skip'); assert.strictEqual(t.view().stage, 'witch');
  t.act('witch', { ids: [t.opp[0].id] });
  assert.deepStrictEqual(vals(t.g)[1], [12, 6]);
  assert.strictEqual(t.view(1).villages[1][0].v, null);
  assert.strictEqual(t.g.discard.at(-1).v, 2);
  t = table({ me: [9, 9, 3], deck: [11, 0] });
  t.play(11); t.act('ability'); t.act('witch', { ids: [t.me[0].id, t.me[1].id] });
  assert.deepStrictEqual(vals(t.g)[0], [0, 3]);
  assert.ok(!t.g.villages[0][0].faceUp);
});

test('failed match: player picks the end; three or more add a penalty card', () => {
  let t = table({ me: [1, 2, 3], deck: [8, 9] });
  t.act('draw'); t.act('exchange', { ids: t.me.map(c => c.id) });
  assert.strictEqual(t.view().stage, 'place');
  t.act('place', { left: true });
  assert.deepStrictEqual(vals(t.g)[0], [9, 8, 1, 2, 3]);
  t = table({ me: [1, 2, 3], deck: [8, 9] });
  t.act('draw'); t.act('exchange', { ids: t.me.slice(0, 2).map(c => c.id) }); t.act('place', { left: false });
  assert.deepStrictEqual(vals(t.g)[0], [1, 2, 3, 8]);
});

test('tied game goes to the player nearest the amulet', () => {
  const t = table({ me: [5], opp: [5], near: 1 });
  t.g.round = 4; t.g.totals = [0, 0]; t.g.deck = t.g.deck.slice(0, 1);
  t.act('draw'); t.act('discard');
  assert.strictEqual(t.view().phase, 'gameOver');
  assert.strictEqual(t.view().winner, 1);
  assert.ok(t.view().tieBreak);
});

test('2000 random games: always finish, never lose a card, never leak one', () => {
  const pick = a => a[Math.floor(Math.random() * a.length)];
  for (let n = 0; n < 2000; n++) {
    const e = createEngine(); e.newGame(); let steps = 0;
    while (e._state().phase !== 'gameOver') {
      assert.ok(++steps < 20000, 'stuck in ' + e._state().phase + '/' + e._state().stage);
      const g = e._state(), p = g.phase === 'play' ? g.turn : pick([0, 1]);
      const own = g.villages[p], all = own.concat(g.villages[1 - p]), id = () => (all.length ? pick(all).id : 0);
      const some = () => own.filter(() => Math.random() < 0.4).map(c => c.id);
      const v = e.viewFor(p);
      const kinds = { choose: ['keep'], place: ['place'], end: ['done', 'empath', 'guard'], witch: ['witch'], ability: ['ability', 'ability', 'ability', 'skip'], drawn: ['exchange', 'discard', 'empath', 'guard'] }[g.stage] || ['peek', 'ready', 'next', 'draw', 'draw', 'take', 'side', 'call', 'empath', 'guard', 'amulet'];
      const kind = pick(kinds);
      const a = { kind, id: id(), target: id(), ids: pick([some(), [id()], [id(), id()]]), use: true, left: Math.random() < 0.5 };
      if (kind === 'keep') a.id = pick(v.options).id;
      if (kind === 'side' && v.side.length) a.id = pick(v.side).id;
      if (kind === 'guard' && v.guards.length) a.id = pick(v.guards);
      if (v.master) { a.id = pick(v.master).id; a.ids = [pick(own).id]; }
      e.handle(p, a);
      const h = e._state(), held = h.stage === 'choose' ? h.pending.cards : [];
      const cards = [...h.deck, ...h.side, ...h.discard, ...h.villages[0], ...h.villages[1], ...held, ...(h.drawn ? [h.drawn.card] : [])];
      assert.strictEqual(new Set(cards.map(c => c.id)).size, 52); assert.strictEqual(cards.length, 52);
      if (h.phase === 'play') for (const q of [0, 1]) {
        const w = e.viewFor(q);
        w.villages.flat().forEach((c, i) => { const real = h.villages.flat()[i]; if (c.v !== null) assert.ok(real.faceUp || h.flash[q].has(c.id)); });
        if (h.turn !== q) assert.ok(!w.options && !w.master);
      }
    }
  }
});
