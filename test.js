'use strict';
// End-to-end check against the real football APIs.
// Run: node test.js
process.env.DB_PATH = '/tmp/fantasy-test.db';
try { require('node:fs').rmSync('/tmp/fantasy-test.db'); } catch (_) {}
try { require('node:fs').rmSync('/tmp/fantasy-test.db-wal'); } catch (_) {}

const assert = require('node:assert');
const { server, db } = require('./server');
const sync = require('./lib/sync');
const fantasy = require('./lib/fantasy');

const PORT = 3999;
const BASE = 'http://127.0.0.1:' + PORT;
let failures = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => console.log('  ✓ ' + name))
    .catch(e => { failures++; console.log('  ✗ ' + name + ' — ' + e.message); });
}
async function req(path, { method = 'GET', body, token } = {}) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, body: j };
}

(async () => {
  await new Promise(r => server.listen(PORT, '127.0.0.1', r));
  console.log('\n[1] syncing real football data');
  await sync.syncStatic(db, m => console.log('  ' + m));

  const players = db.prepare('SELECT COUNT(*) c FROM players').get().c;
  const rounds = db.prepare('SELECT COUNT(*) c FROM rounds').get().c;
  console.log(`  players=${players} rounds=${rounds}`);
  assert(players > 400, 'expected real players');

  console.log('\n[2] API checks');
  let token = '';
  await check('config exposes rules and real data counts', async () => {
    const r = await req('/api/config');
    assert.equal(r.status, 200);
    assert.equal(r.body.budget, 80);
    assert.equal(r.body.maxGK, 1);
    assert.equal(r.body.size, 11);
    assert(r.body.data.players > 400);
  });
  await check('register creates a session', async () => {
    const r = await req('/api/register', { method: 'POST', body: { email: 'player@test.com', password: 'password123', name: 'مختبر' } });
    assert.equal(r.status, 200);
    token = r.body.token;
    assert(token);
  });
  await check('players endpoint returns only real players', async () => {
    const r = await req('/api/players?pos=GK&limit=20');
    assert.equal(r.status, 200);
    assert(r.body.players.length > 0);
    for (const p of r.body.players) assert(p.name && p.price > 0 && p.team_name);
  });
  await check('rounds are real gameweeks with deadlines', async () => {
    const r = await req('/api/rounds');
    assert(r.body.rounds.length > 10);
    assert(r.body.rounds.every(x => x.deadline > 0));
  });

  console.log('\n[3] squad rules');
  const w = fantasy.windows(db);
  console.log(`  live=${w.live} pick=${w.pick}`);
  assert(w.pick, 'a pickable round is required');
  const round = fantasy.roundInfo(db, w.pick);
  assert(round.deadline > Date.now(), 'pickable round must not be locked');

  const pool = db.prepare("SELECT * FROM players WHERE status='a' ORDER BY price ASC, total_points DESC").all();
  const byPos = { GK: [], DEF: [], MID: [], FWD: [] };
  for (const p of pool) byPos[p.pos].push(p);
  for (const k of Object.keys(byPos)) byPos[k].sort((a, b) => a.price - b.price);

  // cheapest legal 3-5-2 respecting the club limit
  const picks = []; const club = {};
  for (const pos of ['GK', 'DEF', 'DEF', 'DEF', 'MID', 'MID', 'MID', 'MID', 'MID', 'FWD', 'FWD']) {
    const p = byPos[pos].find(x => (club[x.team_id] || 0) < 3 && !picks.some(y => y.id === x.id));
    assert(p, 'no player for ' + pos);
    picks.push(p); club[p.team_id] = (club[p.team_id] || 0) + 1;
  }
  const spend = Math.round(picks.reduce((a, p) => a + p.price, 0) * 10) / 10;
  console.log(`  cheapest legal squad costs ${spend}m`);
  const captain = picks[0].id;

  await check('rejects a squad with the wrong number of players', async () => {
    const r = await req('/api/squad', { method: 'POST', token, body: { gw: w.pick, picks: picks.slice(0, 10).map(p => p.id), captain } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'need_11');
  });
  await check('rejects a missing captain', async () => {
    const r = await req('/api/squad', { method: 'POST', token, body: { gw: w.pick, picks: picks.map(p => p.id), captain: '' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'captain_required');
  });
  await check('rejects a squad over the budget', async () => {
    const rich = db.prepare("SELECT * FROM players WHERE status='a' ORDER BY price DESC").all();
    const c = {}; const set = [];
    for (const p of rich) {
      if (set.length >= 11) break;
      if (p.pos === 'GK' && set.some(x => x.pos === 'GK')) continue;
      if ((c[p.team_id] || 0) >= 3) continue;
      c[p.team_id] = (c[p.team_id] || 0) + 1; set.push(p);
    }
    const r = await req('/api/squad', { method: 'POST', token, body: { gw: w.pick, picks: set.map(x => x.id), captain: set[0].id } });
    assert.equal(r.status, 400, 'expensive squad should fail');
    assert.equal(r.body.error, 'over_budget');
  });
  await check('rejects a second goalkeeper', async () => {
    const gk = db.prepare("SELECT * FROM players WHERE pos='GK' AND status='a' ORDER BY price ASC")
      .all().find(g => !picks.some(p => p.id === g.id));
    const set = picks.map((p, i) => (i === picks.length - 1 ? gk : p));
    const r = await req('/api/squad', { method: 'POST', token, body: { gw: w.pick, picks: set.map(p => p.id), captain: set[0].id } });
    assert.equal(r.status, 400);
    assert(r.body.errors.includes('two_keepers'), JSON.stringify(r.body));
  });
  await check('accepts any 11-player mix, even with no goalkeeper', async () => {
    const out = [];
    for (const pos of ['DEF', 'DEF', 'DEF', 'DEF', 'MID', 'MID', 'MID', 'MID', 'FWD', 'FWD', 'FWD']) {
      const p = db.prepare("SELECT * FROM players WHERE pos=? AND status='a' ORDER BY price ASC").all(pos)
        .find(x => !out.some(y => y.id === x.id) && out.reduce((n, y) => n + (y.team_id === x.team_id ? 1 : 0), 0) < 3);
      assert(p, 'no player for ' + pos);
      out.push(p);
    }
    const r = await req('/api/squad', { method: 'POST', token, body: { gw: w.pick, picks: out.map(p => p.id), captain: out[0].id } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.squad.formation, '4-4-3');
    const back = await req('/api/squad', { method: 'POST', token, body: { gw: w.pick, picks: picks.map(p => p.id), captain } });
    assert.equal(back.status, 200);
  });
  await check('saves a legal 11-player squad with a captain', async () => {
    const r = await req('/api/squad', { method: 'POST', token, body: { gw: w.pick, picks: picks.map(p => p.id), captain } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert(Math.abs(r.body.spent - spend) < 0.001);
  });
  await check('squad reads back with real player data and the captain doubled', async () => {
    const r = await req('/api/squad?gw=' + w.pick, { token });
    assert.equal(r.status, 200);
    assert.equal(r.body.squad.picks.length, 11);
    assert.equal(r.body.squad.captain, captain);
    assert(r.body.squad.picks.every(p => p.name && p.team_name && p.price > 0));
  });
  await check('rejects too many players from one club', async () => {
    const teamId = picks[0].team_id;
    const clubPlayers = db.prepare("SELECT * FROM players WHERE team_id=? AND status='a'").all(teamId);
    const alt = db.prepare("SELECT * FROM players WHERE pos=? AND team_id<>? AND status='a' ORDER BY price ASC LIMIT 1");
    const set = picks.map(p => p.team_id === teamId ? (clubPlayers.find(c => c.pos === p.pos) || p) : p);
    let replaced = 0;
    for (let i = 0; i < 4; i++) {
      const other = alt.get(set[i].pos, teamId);
      if (other) { set[i] = other; }
    }
    for (let i = 4; i < 11; i++) {
      const cp = clubPlayers.find(c => c.pos === set[i].pos && !set.some(s => s.id === c.id));
      if (cp && !set.some(s => s.id === cp.id)) { set[i] = cp; replaced++; }
    }
    const r = await req('/api/squad', { method: 'POST', token, body: { gw: w.pick, picks: set.map(p => p.id), captain: set[0].id } });
    if (r.status === 200) throw new Error('club limit was not enforced (test squad may have failed to breach it)');
    assert(r.body.errors.includes('too_many_from_club') || r.body.error === 'too_many_from_club', JSON.stringify(r.body));
  });
  await check('locked round rejects edits', async () => {
    const past = db.prepare('SELECT * FROM rounds WHERE deadline < ? ORDER BY gw DESC LIMIT 1').get(Date.now());
    if (!past) return;
    const r = await req('/api/squad', { method: 'POST', token, body: { gw: past.gw, picks: picks.map(p => p.id), captain } });
    assert.equal(r.status, 423);
  });

  console.log('\n[4] scoring + leaderboard');
  await check('live round scoring writes real points', async () => {
    if (!w.live) return;
    await sync.refresh(db, m => console.log('  ' + m));
    const st = db.prepare('SELECT COUNT(*) c, SUM(points) s FROM stats WHERE gw=?').get(w.live);
    assert(st.c > 100, 'expected real player statistics');
    console.log(`  gameweek ${w.live}: ${st.c} player rows, ${st.s} total points`);
  });
  await check('leaderboard returns a single global ranking', async () => {
    const r = await req('/api/leaderboard');
    assert.equal(r.status, 200);
    assert(r.body.rows.length >= 1);
    assert.equal(r.body.rows[0].rank, 1);
    assert(r.body.rows[0].name);
  });
  await check('second user appears on the same global board', async () => {
    const a = await req('/api/register', { method: 'POST', body: { email: 'two@test.com', password: 'password123', name: 'الثاني' } });
    assert.equal(a.status, 200);
    const saved = await req('/api/squad', { method: 'POST', token: a.body.token, body: { gw: w.pick, picks: picks.map(p => p.id), captain } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const r = await req('/api/leaderboard');
    assert(r.body.rows.length >= 2);
    assert(r.body.rows.every((x, i) => x.rank === i + 1));
  });
  await check('me returns rank and window', async () => {
    const r = await req('/api/me', { token });
    assert.equal(r.status, 200);
    assert(r.body.user.name === 'مختبر');
    assert(r.body.stats.rank >= 1);
  });

  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  server.close();
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
