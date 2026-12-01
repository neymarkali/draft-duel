'use strict';
// Keeps the database in sync with the real football data sources.
// Premier League: official FPL API (players, prices, gameweeks, official points).
// La Liga / Serie A: API-Football, active as soon as APIF_KEY is set.
const fpl = require('./providers/fpl');
const apif = require('./providers/apif');
const fantasy = require('./fantasy');
const webhooks = require('./webhooks');
const { meta } = require('./db');

const LEAGUES = (process.env.LEAGUES || 'PL,PD,SA').split(',').map(s => s.trim()).filter(Boolean);

async function syncStatic(db, log = () => {}) {
  const key = process.env.APIF_KEY || '';
  const out = [];
  if (LEAGUES.includes('PL')) {
    const r = await fpl.syncStatic(db, log);
    out.push(`PL: ${r.players} players`);
  }
  if (key) {
    for (const lg of LEAGUES.filter(l => l !== 'PL')) {
      try { await apif.syncLeague(db, key, lg, log); out.push(`${lg}: synced`); }
      catch (e) { log(`${lg}: sync failed — ${e.message}`); }
    }
    apif.assignFixturesToRounds(db);
  }
  meta.set(db, 'static_at', Date.now());
  return out;
}

// Live scores while matches are being played, official points once the round is over.
async function refresh(db, log = () => {}, { force = false } = {}) {
  const key = process.env.APIF_KEY || '';
  const w = fantasy.windows(db);
  const result = { live: w.live, pick: w.pick, settled: [] };
  if (!w.live) return result;

  const round = fantasy.roundInfo(db, w.live);
  if (!round) return result;

  if (!round.finished && LEAGUES.includes('PL')) {
    try { await fpl.syncLive(db, w.live, log); } catch (e) { log('live sync failed: ' + e.message); }
  }

  if (key && LEAGUES.some(l => l !== 'PL')) {
    const done = meta.get(db, 'apif_round:' + w.live);
    if (!done || force) {
      try { await apif.syncRoundStats(db, key, w.live, log); meta.set(db, 'apif_round:' + w.live, Date.now()); }
      catch (e) { log('apif round failed: ' + e.message); }
    }
  }

  fantasy.recomputePoints(db, w.live);

  if (round.finished && LEAGUES.includes('PL')) {
    const picked = db.prepare(`SELECT DISTINCT sp.player_id FROM squad_players sp
      JOIN players p ON p.id=sp.player_id WHERE sp.gw=? AND p.provider='fpl'`).all(w.live).map(r => r.player_id);
    if (picked.length) {
      try { await fpl.syncPlayerHistory(db, picked, w.live, log); meta.set(db, 'settled:' + w.live, Date.now()); }
      catch (e) { log('final points failed: ' + e.message); }
    }
  }

  const scored = fantasy.scoreRound(db, w.live);
  result.settled.push(w.live);

  // Tell customer endpoints once per round, the first time its real points are final:
  // the round is closed, or every one of its matches has finished.
  const fx = db.prepare('SELECT COUNT(*) c, SUM(finished) f FROM fixtures WHERE gw=?').get(w.live);
  const final = round.finished || (fx.c > 0 && fx.f === fx.c);
  if (final && !meta.get(db, 'hook_round:' + w.live)) {
    meta.set(db, 'hook_round:' + w.live, Date.now());
    webhooks.emit(webhooks.EVENTS.ROUND_SCORED, {
      gw: w.live, squads: scored, settledAt: Date.now(), top: fantasy.leaderboard(db, w.live, 3),
    }, log);
  }
  meta.set(db, 'refresh_at', Date.now());
  return result;
}

async function tick(db, log = () => {}) {
  const hasRounds = db.prepare('SELECT COUNT(*) c FROM rounds').get().c > 0;
  const staticAt = Number(meta.get(db, 'static_at') || 0);
  if (!hasRounds || Date.now() - staticAt > 12 * 3600 * 1000) await syncStatic(db, log);
  await refresh(db, log);
}

module.exports = { syncStatic, refresh, tick, LEAGUES };
