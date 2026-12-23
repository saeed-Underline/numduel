'use strict';
// Run with: cd server && npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const WebSocket = require('ws');
const Gullmere = require('../../gullmere/engine.js');
const Silver = require('../../silver/silver.js');

const PORT = 9155;
const V = /net\.js\?v=(\d+)/.exec(require('node:fs').readFileSync(path.join(__dirname, '../../index.html'), 'utf8'))[1];
let srv;
test.before(() => new Promise(done => {
  srv = spawn('node', [path.join(__dirname, '../server.js')], { env: { ...process.env, PORT, STATIC_DIR: '' } });
  srv.stdout.once('data', done);
}));
test.after(() => srv.kill());

async function client(hello) {
  const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws'), c = { ws, view: null, token: null, code: null, error: null, closed: null };
  ws.on('message', d => {
    const m = JSON.parse(d);
    if (m.type === 'room:joined') { c.token = m.token; c.code = m.code; }
    if (m.type === 'room:state') c.view = m.view;
    if (m.type === 'room:error') c.error = m.reason;
  });
  ws.on('close', code => { c.closed = code; });
  await new Promise(r => ws.on('open', r));
  c.send = m => ws.send(typeof m === 'string' ? m : JSON.stringify(m));
  c.act = action => c.send({ type: 'room:action', action });
  c.lead = action => c.send({ type: 'room:lead', action });
  c.send({ v: V, ...hello });
  await until(() => c.view || c.error);
  return c;
}
async function until(fn) {
  for (let i = 0; i < 250; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 20)); }
  throw new Error('timed out: ' + fn);
}
const join = (code, extra) => client({ type: 'room:join', code, name: 'Guest', ...extra });

test('number game: secrets stay private, both players can drop and return', async () => {
  let a = await client({ type: 'room:create', game: 'guess4' });
  let b = await join(a.code);
  await until(() => a.view.game && b.view.game);
  a.act({ type: 'secret', digits: '1234' }); b.act({ type: 'secret', digits: '5678' });
  await until(() => a.view.game.phase === 'play' && b.view.game.phase === 'play');
  assert.ok(!JSON.stringify(a.view).includes('5678'));
  assert.ok(!JSON.stringify(b.view).includes('1234'));
  // The player who opened the game disappears; the game survives.
  a.ws.terminate();
  await until(() => b.view.offline);
  a = await client({ type: 'room:join', code: b.code, token: a.token });
  assert.strictEqual(a.view.game.secret, '1234');
  // Both disappear.
  a.ws.terminate(); b.ws.terminate();
  [a, b] = [await client({ type: 'room:join', code: a.code, token: a.token }), await client({ type: 'room:join', code: a.code, token: b.token })];
  if (!a.view.game.myTurn) { b.act({ type: 'guess', digits: '0000' }); await until(() => a.view.game.myTurn); }
  a.act({ type: 'guess', digits: '5678' });
  await until(() => a.view.game.won === true && b.view.game.won === false);
  b.act({ type: 'rematch' });
  await until(() => a.view.game.phase === 'setup');
  assert.strictEqual((await join(a.code)).error, 'This game already has two players.');
});

test('second tab gets its own seat; duplicated token takes the seat over', async () => {
  const a = await client({ type: 'room:create', game: 'hilo' });
  const tab2 = await join(a.code, { token: a.token, soft: true });
  assert.notStrictEqual(tab2.token, a.token);
  const again = await join(a.code, { token: a.token });
  assert.strictEqual(again.token, a.token);
  await until(() => a.closed === 4001);
});

test('an outdated page is refused before it gets a seat', async () => {
  const old = await client({ type: 'room:create', game: 'silver', v: undefined });
  assert.match(old.error, /out of date/);
  assert.strictEqual(old.code, null);
});

test('bad input never breaks the server', async () => {
  const a = await client({ type: 'room:create', game: 'gullmere', name: '<b>x' });
  ['null', '[]', '{', '{"type":"room:action"}', '{"type":"room:lead","action":{"type":"remove","id":{}}}',
    '{"type":"room:action","action":{"type":"crew","crew":[null,{}]}}'].forEach(m => a.send(m));
  assert.ok((await client({ type: 'room:create', game: '__proto__' })).error);
  assert.ok((await join('ZZZZ')).error);
  a.lead({ type: 'bot' });
  await until(() => a.view.players.length === 2);
});

test('gullmere: only the leader controls the table, and leadership moves on', async () => {
  const a = await client({ type: 'room:create', game: 'gullmere', name: 'Ann' });
  const b = await join(a.code);
  b.lead({ type: 'bot' });
  for (let i = 0; i < 3; i++) a.lead({ type: 'bot' });
  await until(() => b.view.players.length === 5);
  assert.ok(!b.view.lead);
  a.lead({ type: 'start' });
  await until(() => b.view.phase === 'reveal');
  if (b.view.role === 'keeper') assert.strictEqual(b.view.players.filter(p => p.role).length, 1);
  a.send({ type: 'room:leave' });
  await until(() => b.view.lead && b.view.players[0].autopilot);
});

test('silver: card ids do not reveal hidden values', () => {
  let sorted = 0;
  for (let r = 0; r < 200; r++) {
    const e = Silver.createEngine(); e.newGame();
    const g = e._state(), c = g.villages[0].concat(g.villages[1]).sort((x, y) => x.id - y.id);
    if (c.every((x, i) => !i || c[i - 1].v <= x.v)) sorted++;
  }
  assert.ok(sorted < 5);
});

test('gullmere: bot games always finish at every table size', () => {
  for (let n = 5; n <= 10; n++) for (let r = 0; r < 100; r++) {
    const e = Gullmere.createEngine();
    for (let i = 0; i < n; i++) e.addBot();
    e.leadAction({ type: 'start' });
    let steps = 0;
    while (e.botStep()) assert.ok(++steps < 5000);
    assert.strictEqual(e.state.phase, 'over');
  }
});
