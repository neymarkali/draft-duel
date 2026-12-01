'use strict';
// Premier League provider — the official Fantasy Premier League API.
// Real clubs, real squads, real market prices, real per-gameweek player points.
// No API key required. https://fantasy.premierleague.com/api
const BASE = 'https://fantasy.premierleague.com/api';
const UA = 'Mozilla/5.0 (Linux; Android 14) DraftDuel/1.0';
const LEAGUE = 'PL';
const POS = { 1: 'GK', 2: 'DEF', 3: 'MID', 4: 'FWD' };

async function get(pathName, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(BASE + pathName, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(25000),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + pathName);
      return await r.json();
    } catch (e) { last = e; await new Promise(s => setTimeout(s, 700 * (i + 1))); }
  }
  throw last;
}

const photoUrl = (p) => p ? 'https://resources.premierleague.com/premierleague/photos/players/110x140/p' + String(p).replace(/\.jpg$/, '.png') : null;
const badgeUrl = (code) => 'https://resources.premierleague.com/premierleague/badges/70/t' + code + '.png';

// Full static snapshot: clubs, players, the real gameweek calendar and fixtures.
async function syncStatic(db, log = () => {}) {
  const bs = await get('/bootstrap-static/');
  const now = Date.now();
  const teams = new Map(bs.teams.map(t => [t.id, t]));

  const upTeam = db.prepare(`INSERT INTO teams(id,league,name,short,badge,updated) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, short=excluded.short, badge=excluded.badge, updated=excluded.updated`);
  for (const t of bs.teams) upTeam.run('fpl:' + t.id, LEAGUE, t.name, t.short_name, badgeUrl(t.code), now);

  const upPlayer = db.prepare(`INSERT INTO players(
      id,provider,ext,name,full_name,pos,team_id,team_name,team_short,league,price,photo,status,chance,news,form,ownership,total_points,minutes,goals,assists,updated)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, full_name=excluded.full_name, pos=excluded.pos, team_id=excluded.team_id,
      team_name=excluded.team_name, team_short=excluded.team_short, price=excluded.price, photo=excluded.photo,
      status=excluded.status, chance=excluded.chance, news=excluded.news, form=excluded.form,
      ownership=excluded.ownership, total_points=excluded.total_points, minutes=excluded.minutes,
      goals=excluded.goals, assists=excluded.assists, updated=excluded.updated`);

  let n = 0;
  for (const e of bs.elements) {
    const t = teams.get(e.team) || {};
    upPlayer.run('fpl:' + e.id, 'fpl', String(e.id), e.web_name,
      [e.first_name, e.second_name].filter(Boolean).join(' '), POS[e.element_type],
      'fpl:' + e.team, t.name || '', t.short_name || '', LEAGUE,
      e.now_cost / 10, photoUrl(e.photo), e.status || 'a',
      e.chance_of_playing_next_round == null ? 100 : e.chance_of_playing_next_round,
      e.news || '', Number(e.form) || 0, Number(e.selected_by_percent) || 0,
      e.total_points || 0, e.minutes || 0, e.goals_scored || 0, e.assists || 0, now);
    n++;
  }

  const upRound = db.prepare(`INSERT INTO rounds(gw,name,deadline,finished,updated) VALUES(?,?,?,?,?)
    ON CONFLICT(gw) DO UPDATE SET name=excluded.name, deadline=excluded.deadline, finished=excluded.finished, updated=excluded.updated`);
  for (const ev of bs.events) {
    upRound.run(ev.id, ev.name, ev.deadline_time_epoch * 1000 || Date.parse(ev.deadline_time), ev.finished ? 1 : 0, now);
  }

  const fixtures = await get('/fixtures/');
  const upFix = db.prepare(`INSERT INTO fixtures(id,gw,league,kickoff,home_id,home_name,away_id,away_name,home_score,away_score,finished,started)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET kickoff=excluded.kickoff, home_score=excluded.home_score, away_score=excluded.away_score,
      finished=excluded.finished, started=excluded.started`);
  for (const f of fixtures) {
    if (!f.event) continue;
    const h = teams.get(f.team_h) || {}, a = teams.get(f.team_a) || {};
    upFix.run('fpl:' + f.id, f.event, LEAGUE, f.kickoff_time ? Date.parse(f.kickoff_time) : 0,
      'fpl:' + f.team_h, h.name || '', 'fpl:' + f.team_a, a.name || '',
      f.team_h_score, f.team_a_score, f.finished ? 1 : 0, f.started ? 1 : 0);
  }

  log(`fpl: synced ${n} real players, ${bs.teams.length} clubs, ${bs.events.length} gameweeks, ${fixtures.length} fixtures`);
  return { players: n, teams: bs.teams.length, rounds: bs.events.length, fixtures: fixtures.length, events: bs.events, teamsById: teams };
}

const upsertStat = (db) => db.prepare(`INSERT INTO stats(player_id,gw,points,source,updated) VALUES(?,?,?,?,?)
  ON CONFLICT(player_id,gw) DO UPDATE SET points=excluded.points, source=excluded.source, updated=excluded.updated`);

// Live points for the gameweek currently being played: one call returns every player's points.
async function syncLive(db, gw, log = () => {}) {
  const bs = await get('/bootstrap-static/');
  const up = upsertStat(db);
  const now = Date.now();
  let n = 0;
  for (const e of bs.elements) {
    if (!e.event_points && !e.minutes) continue;
    up.run('fpl:' + e.id, gw, e.event_points || 0, 'live', now);
    n++;
  }
  log(`fpl: live points for gameweek ${gw} (${n} players)`);
  return n;
}

// Final, official points for a finished gameweek, fetched per player from the official API.
async function syncPlayerHistory(db, playerIds, gw, log = () => {}) {
  const final = db.prepare('SELECT player_id FROM stats WHERE gw=? AND source=?');
  const have = new Set(final.all(gw, 'final').map(r => r.player_id));
  const up = db.prepare(`INSERT INTO stats(player_id,gw,minutes,goals,assists,clean_sheet,goals_conceded,saves,
      pen_saved,pen_missed,yellow,red,own_goal,bonus,defensive,points,source,updated)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(player_id,gw) DO UPDATE SET minutes=excluded.minutes, goals=excluded.goals, assists=excluded.assists,
      clean_sheet=excluded.clean_sheet, goals_conceded=excluded.goals_conceded, saves=excluded.saves,
      pen_saved=excluded.pen_saved, pen_missed=excluded.pen_missed, yellow=excluded.yellow, red=excluded.red,
      own_goal=excluded.own_goal, bonus=excluded.bonus, defensive=excluded.defensive,
      points=excluded.points, source=excluded.source, updated=excluded.updated`);
  let n = 0;
  for (const pid of playerIds) {
    if (have.has(pid)) continue;
    const ext = String(pid).replace(/^fpl:/, '');
    try {
      const s = await get('/element-summary/' + ext + '/');
      const row = (s.history || []).find(h => h.round === gw);
      const now = Date.now();
      if (!row) { up.run(pid, gw, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 'final', now); n++; continue; }
      up.run(pid, gw, row.minutes || 0, row.goals_scored || 0, row.assists || 0, row.clean_sheets || 0,
        row.goals_conceded || 0, row.saves || 0, row.penalties_saved || 0, row.penalties_missed || 0,
        row.yellow_cards || 0, row.red_cards || 0, row.own_goals || 0, row.bonus || 0,
        row.defensive_contribution || 0, row.total_points || 0, 'final', now);
      n++;
    } catch (e) { log('fpl: history failed for ' + pid + ' — ' + e.message); }
    await new Promise(s => setTimeout(s, 120)); // be polite to the public API
  }
  if (n) log(`fpl: final points stored for ${n} players in gameweek ${gw}`);
  return n;
}

module.exports = { syncStatic, syncLive, syncPlayerHistory, POS, LEAGUE, get };
