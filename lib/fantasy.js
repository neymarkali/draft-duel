'use strict';
// The rules of the game: one squad of 11 per gameweek, a shared budget, a captain,
// scoring from real match statistics and one global leaderboard.
const RULES = {
  budget: 80,                        // same budget for every user, in millions
  maxGK: 1,                          // any outfield mix is allowed, but never two goalkeepers
  size: 11,
  maxPerClub: 3,
  captainMultiplier: 2,
};

const POS_ORDER = ['GK', 'DEF', 'MID', 'FWD'];

// Points for a finished match, built only from real statistics.
// (Premier League rows keep the official total supplied by the FPL API.)
function pointsFromStats(s, pos) {
  if (!s) return 0;
  let p = 0;
  const min = s.minutes || 0;
  if (min > 0) p += min >= 60 ? 2 : 1;
  const goalPts = pos === 'MID' ? 5 : pos === 'FWD' ? 4 : 6;
  p += (s.goals || 0) * goalPts;
  p += (s.assists || 0) * 3;
  if (s.clean_sheet && (pos === 'GK' || pos === 'DEF')) p += 4;
  if (s.clean_sheet && pos === 'MID') p += 1;
  p += Math.floor((s.saves || 0) / 3);
  p += (s.pen_saved || 0) * 5;
  p -= (s.pen_missed || 0) * 2;
  p -= (s.yellow || 0) * 1;
  p -= (s.red || 0) * 3;
  p -= (s.own_goal || 0) * 2;
  p += (s.bonus || 0);
  if ((s.defensive || 0) >= 10 && pos !== 'GK') p += 2;
  return p;
}

// Fill points for API-Football rows (their feed has no fantasy points column).
// Premier League rows are left alone: they carry the official FPL points.
function recomputePoints(db, gw) {
  const rows = db.prepare(`SELECT s.*, p.pos FROM stats s JOIN players p ON p.id=s.player_id
    WHERE s.gw=? AND p.provider<>'fpl'`).all(gw);
  const upd = db.prepare('UPDATE stats SET points=? WHERE player_id=? AND gw=?');
  for (const r of rows) upd.run(pointsFromStats(r, r.pos), r.player_id, gw);
  return rows.length;
}

function roundInfo(db, gw) {
  return db.prepare('SELECT * FROM rounds WHERE gw=?').get(gw) || null;
}

// Which round is being played now, and which one can still be picked.
function windows(db, now = Date.now()) {
  const rows = db.prepare('SELECT * FROM rounds ORDER BY gw').all();
  const live = rows.find(r => r.deadline <= now && !r.finished) || null;
  const pick = rows.find(r => r.deadline > now) || null;
  const lastFinished = [...rows].reverse().find(r => r.finished) || null;
  return { live: live ? live.gw : null, pick: pick ? pick.gw : null, lastFinished: lastFinished ? lastFinished.gw : null, rounds: rows };
}

function isLocked(round, now = Date.now()) { return !round || now >= round.deadline; }

function playerRows(db, ids) {
  if (!ids.length) return [];
  const q = `SELECT * FROM players WHERE id IN (${ids.map(() => '?').join(',')})`;
  return db.prepare(q).all(...ids);
}

// Validate a proposed squad against the real player list.
function validate(db, picks, captain, now = Date.now()) {
  const errors = [];
  const ids = [...new Set(picks.filter(Boolean))];
  if (ids.length !== picks.length) errors.push('duplicate_player');
  if (ids.length !== RULES.size) errors.push('need_11');

  const players = playerRows(db, ids);
  if (players.length !== ids.length) errors.push('unknown_player');

  const byPos = { GK: 0, DEF: 0, MID: 0, FWD: 0 };
  const byClub = {};
  let spent = 0;
  for (const p of players) {
    byPos[p.pos] = (byPos[p.pos] || 0) + 1;
    byClub[p.team_id] = (byClub[p.team_id] || 0) + 1;
    spent += p.price;
    if (p.status === 'u' || p.status === 'n') errors.push('unavailable:' + p.name);
  }
  if (byPos.GK > RULES.maxGK) errors.push('two_keepers');

  const over = Object.entries(byClub).filter(([, n]) => n > RULES.maxPerClub);
  if (over.length) errors.push('too_many_from_club');

  spent = Math.round(spent * 10) / 10;
  if (spent > RULES.budget + 1e-9) errors.push('over_budget');

  if (!captain || !ids.includes(captain)) errors.push('captain_required');

  const formation = `${byPos.DEF}-${byPos.MID}-${byPos.FWD}`;
  return { ok: errors.length === 0, errors: [...new Set(errors)], spent, players, formation };
}

function save(db, userId, gw, picks, captain, now = Date.now()) {
  const round = roundInfo(db, gw);
  if (!round) return { code: 404, error: 'round_not_found' };
  if (isLocked(round, now)) return { code: 423, error: 'round_locked' };
  const v = validate(db, picks, captain, now);
  if (!v.ok) return { code: 400, error: v.errors[0], errors: v.errors, spent: v.spent };

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO squads(user_id,gw,captain,formation,spent,points,created,updated)
      VALUES(?,?,?,?,?,0,?,?) ON CONFLICT(user_id,gw) DO UPDATE SET captain=excluded.captain,
      formation=excluded.formation, spent=excluded.spent, updated=excluded.updated`)
      .run(userId, gw, captain, v.formation, v.spent, now, now);
    db.prepare('DELETE FROM squad_players WHERE user_id=? AND gw=?').run(userId, gw);
    const ins = db.prepare('INSERT INTO squad_players(user_id,gw,player_id,pos,price,points,captain) VALUES(?,?,?,?,?,0,?)');
    for (const p of v.players) ins.run(userId, gw, p.id, p.pos, p.price, p.id === captain ? 1 : 0);
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }

  scoreSquad(db, userId, gw);
  return { code: 200, ok: true, spent: v.spent };
}

// Points of one squad, from the real statistics stored for that round.
function scoreSquad(db, userId, gw) {
  const picks = db.prepare('SELECT * FROM squad_players WHERE user_id=? AND gw=?').all(userId, gw);
  if (!picks.length) return null;
  const sq = db.prepare('SELECT * FROM squads WHERE user_id=? AND gw=?').get(userId, gw);
  const captain = sq ? sq.captain : null;
  let total = 0;
  for (const p of picks) {
    const st = db.prepare('SELECT points FROM stats WHERE player_id=? AND gw=?').get(p.player_id, gw);
    const base = st ? st.points : 0;
    const pts = p.player_id === captain ? base * RULES.captainMultiplier : base;
    db.prepare('UPDATE squad_players SET points=? WHERE user_id=? AND gw=? AND player_id=?').run(pts, userId, gw, p.player_id);
    total += pts;
  }
  db.prepare('UPDATE squads SET points=? WHERE user_id=? AND gw=?').run(total, userId, gw);
  return total;
}

function scoreRound(db, gw) {
  const users = db.prepare('SELECT user_id FROM squads WHERE gw=?').all(gw);
  for (const u of users) scoreSquad(db, u.user_id, gw);
  return users.length;
}

// A squad as the client needs it: real player info, price, live points and the captain flag.
function squadView(db, userId, gw) {
  const sq = db.prepare('SELECT * FROM squads WHERE user_id=? AND gw=?').get(userId, gw);
  if (!sq) return null;
  const picks = db.prepare(`SELECT sp.player_id, sp.pos, sp.price, sp.points, sp.captain,
      p.name, p.full_name, p.team_name, p.team_short, p.league, p.photo, p.status, p.news, p.ownership, p.form
    FROM squad_players sp JOIN players p ON p.id=sp.player_id
    WHERE sp.user_id=? AND sp.gw=?`).all(userId, gw);
  picks.sort((a, b) => POS_ORDER.indexOf(a.pos) - POS_ORDER.indexOf(b.pos));
  const round = roundInfo(db, gw);
  const isCaptain = (p) => p.player_id === sq.captain;
  return {
    gw, captain: sq.captain, formation: sq.formation, spent: sq.spent, points: sq.points,
    locked: isLocked(round), picks: picks.map(p => ({ ...p, id: p.player_id, captain: isCaptain(p) })),
  };
}

function leaderboard(db, gw, limit = 100) {
  if (gw) {
    const rows = db.prepare(`SELECT s.user_id, s.points, s.updated, u.name,
        (SELECT COUNT(*) FROM squads x WHERE x.user_id=s.user_id AND x.gw<=s.gw) rounds
      FROM squads s JOIN users u ON u.id=s.user_id WHERE s.gw=?
      ORDER BY s.points DESC, s.updated ASC LIMIT ?`).all(gw, limit);
    return rows.map((r, i) => ({ rank: i + 1, userId: r.user_id, name: r.name, points: r.points, rounds: r.rounds }));
  }
  const rows = db.prepare(`SELECT s.user_id, SUM(s.points) points, COUNT(*) rounds,
      MAX(s.updated) updated, u.name
    FROM squads s JOIN users u ON u.id=s.user_id
    GROUP BY s.user_id ORDER BY points DESC, rounds DESC, updated ASC LIMIT ?`).all(limit);
  return rows.map((r, i) => ({ rank: i + 1, userId: r.user_id, name: r.name, points: r.points, rounds: r.rounds }));
}

function myStats(db, userId) {
  const total = db.prepare('SELECT IFNULL(SUM(points),0) p, COUNT(*) n, IFNULL(MAX(points),0) best FROM squads WHERE user_id=?').get(userId);
  const better = db.prepare(`SELECT COUNT(*) c FROM (
      SELECT user_id, SUM(points) p FROM squads GROUP BY user_id) WHERE p > ?`).get(total.p).c;
  return { points: total.p, rounds: total.n, best: total.best, rank: better + 1 };
}

function roundBoard(db, userId, gw) {
  const total = db.prepare('SELECT COUNT(*) c FROM squads WHERE gw=?').get(gw).c;
  const mine = db.prepare('SELECT points FROM squads WHERE user_id=? AND gw=?').get(userId, gw);
  if (!mine) return { rank: null, of: total, points: 0 };
  const better = db.prepare('SELECT COUNT(*) c FROM squads WHERE gw=? AND (points > ? OR (points = ? AND updated < ?))')
    .get(gw, mine.points, mine.points, db.prepare('SELECT updated FROM squads WHERE user_id=? AND gw=?').get(userId, gw).updated).c;
  return { rank: better + 1, of: total, points: mine.points };
}

module.exports = {
  RULES, POS_ORDER, pointsFromStats, recomputePoints, windows, roundInfo, isLocked,
  validate, save, scoreSquad, scoreRound, squadView, leaderboard, myStats, roundBoard,
};
