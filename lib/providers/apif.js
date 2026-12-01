'use strict';
// API-Football provider — real La Liga and Serie A data.
// Needs a free key from https://dashboard.api-football.com/register in APIF_KEY.
// Everything stored here comes from the live API: clubs, squads, fixtures, per-match player stats.
const BASE = 'https://v3.football.api-sports.io';
const SEASON = () => Number(process.env.SEASON || new Date().getUTCFullYear());
const POS = { Goalkeeper: 'GK', Defender: 'DEF', Midfielder: 'MID', Attacker: 'FWD' };
const LEAGUES = { PD: 140, SA: 135, PL: 39 };

async function get(key, pathName, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(BASE + pathName, { headers: { 'x-apisports-key': key }, signal: AbortSignal.timeout(25000) });
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + pathName);
      const j = await r.json();
      if (j.errors && Object.keys(j.errors).length) throw new Error('api-football: ' + JSON.stringify(j.errors));
      return j;
    } catch (e) { last = e; await new Promise(s => setTimeout(s, 1200 * (i + 1))); }
  }
  throw last;
}

// The free API has no market prices, so the fantasy price is derived from the player's
// real season output (minutes, goals, assists, average rating). It is a game rule applied
// to real numbers — no invented statistics.
function priceFor(pos, p) {
  const base = { GK: 4.5, DEF: 4.5, MID: 5.0, FWD: 5.5 }[pos] || 5.0;
  const mins = p.minutes || 0, goals = p.goals || 0, assists = p.assists || 0, rating = p.rating || 0;
  const attacking = (pos === 'FWD' ? 0.55 : pos === 'MID' ? 0.45 : 0.7);
  let v = base + goals * attacking + assists * 0.35 + Math.min(mins / 90, 38) * 0.06;
  if (rating) v += Math.max(-0.5, Math.min(2.2, (rating - 6.6) * 1.1));
  v = Math.max(4.0, Math.min(13.5, v));
  return Math.round(v * 2) / 2;
}

async function syncLeague(db, key, league, log = () => {}) {
  const season = SEASON();
  const now = Date.now();

  const t = await get(key, `/teams?league=${LEAGUES[league]}&season=${season}`);
  const upTeam = db.prepare(`INSERT INTO teams(id,league,name,short,badge,updated) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, short=excluded.short, badge=excluded.badge, updated=excluded.updated`);
  for (const row of t.response || []) {
    upTeam.run('apif:' + row.team.id, league, row.team.name, row.team.code || row.team.name.slice(0, 3).toUpperCase(), row.team.logo, now);
  }
  log(`${league}: ${(t.response || []).length} real clubs`);

  // Squads first (one call per club), then season statistics per player.
  const upPlayer = db.prepare(`INSERT INTO players(id,provider,ext,name,full_name,pos,team_id,team_name,team_short,league,price,photo,status,chance,news,form,ownership,total_points,minutes,goals,assists,updated)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, pos=excluded.pos, team_id=excluded.team_id, team_name=excluded.team_name,
      team_short=excluded.team_short, price=excluded.price, photo=excluded.photo, updated=excluded.updated`);
  let count = 0;
  for (const row of t.response || []) {
    const club = row.team;
    try {
      const sq = await get(key, `/players/squads?team=${club.id}`);
      const squad = (sq.response && sq.response[0] && sq.response[0].players) || [];
      for (const p of squad) {
        const pos = POS[p.position] || 'MID';
        const price = { GK: 4.5, DEF: 4.5, MID: 5.0, FWD: 5.5 }[pos];
        upPlayer.run('apif:' + p.id, 'apif', String(p.id), p.name, p.name, pos,
          'apif:' + club.id, club.name, club.code || '', league, price, p.photo, 'a', 100, '',
          0, 0, 0, 0, 0, 0, now);
        count++;
      }
    } catch (e) { log(`${league}: squad failed for ${club.name} — ${e.message}`); }
  }

  // Season statistics, used for the derived price and for the player cards.
  try {
    const pl = await get(key, `/players?league=${LEAGUES[league]}&season=${season}`);
    const upd = db.prepare(`UPDATE players SET price=?, minutes=?, goals=?, assists=?, total_points=?, form=?, updated=? WHERE id=?`);
    for (const row of pl.response || []) {
      const p = row.player, s = (row.statistics && row.statistics[0]) || {};
      const pos = POS[p.position] || POS[s.games && s.games.position] || 'MID';
      const minutes = (s.games && s.games.minutes) || 0;
      const rating = s.games && Number(s.games.rating) || 0;
      const goals = (s.goals && s.goals.total) || 0;
      const assists = (s.goals && s.goals.assists) || 0;
      db.prepare('UPDATE players SET pos=? WHERE id=? AND provider=?').run(pos, 'apif:' + p.id, 'apif');
      upd.run(priceFor(pos, { minutes, goals, assists, rating }), minutes, goals, assists,
        goals * 4 + assists * 3, rating, now, 'apif:' + p.id);
    }
  } catch (e) { log(`${league}: season stats failed — ${e.message}`); }

  // Fixtures for the round window.
  try {
    const fx = await get(key, `/fixtures?league=${LEAGUES[league]}&season=${season}`);
    const upFix = db.prepare(`INSERT INTO fixtures(id,gw,league,kickoff,home_id,home_name,away_id,away_name,home_score,away_score,finished,started)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET kickoff=excluded.kickoff, home_score=excluded.home_score, away_score=excluded.away_score,
        finished=excluded.finished, started=excluded.started, gw=excluded.gw`);
    let n = 0;
    for (const f of fx.response || []) {
      const kick = Date.parse(f.fixture.date);
      upFix.run('apif:' + f.fixture.id, 0, league, kick, 'apif:' + f.teams.home.id, f.teams.home.name,
        'apif:' + f.teams.away.id, f.teams.away.name, f.goals.home, f.goals.away,
        ['FT', 'AET', 'PEN'].includes(f.fixture.status.short) ? 1 : 0, ['1H', '2H', 'HT', 'ET', 'LIVE'].includes(f.fixture.status.short) ? 1 : 0);
      n++;
    }
    log(`${league}: ${n} fixtures`);
  } catch (e) { log(`${league}: fixtures failed — ${e.message}`); }

  log(`${league}: ${count} real players synced`);
  return count;
}

// Attach non-Premier League fixtures to the round window they fall in.
function assignFixturesToRounds(db) {
  const rounds = db.prepare('SELECT gw, deadline FROM rounds ORDER BY gw').all();
  const fixes = db.prepare("SELECT id, kickoff FROM fixtures WHERE league<>'PL' AND gw=0").all();
  const upd = db.prepare('UPDATE fixtures SET gw=? WHERE id=?');
  for (const f of fixes) {
    let gw = 0;
    for (const r of rounds) if (f.kickoff >= r.deadline) gw = r.gw;
    if (gw) upd.run(gw, f.id);
  }
}

// Real per-player stats for every match that finished inside a round window.
async function syncRoundStats(db, key, gw, log = () => {}) {
  const round = db.prepare('SELECT * FROM rounds WHERE gw=?').get(gw);
  if (!round) return 0;
  const next = db.prepare('SELECT deadline FROM rounds WHERE gw>? ORDER BY gw LIMIT 1').get(gw);
  const from = round.deadline, to = next ? next.deadline : Date.now() + 864e5;
  const fixes = db.prepare("SELECT id,league,kickoff FROM fixtures WHERE league<>'PL' AND kickoff>=? AND kickoff<?").all(from, to);
  // a player can play more than one match inside a round, so the rows are summed
  const up = db.prepare(`INSERT INTO stats(player_id,gw,minutes,goals,assists,clean_sheet,goals_conceded,saves,pen_saved,pen_missed,yellow,red,own_goal,points,source,updated)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(player_id,gw) DO UPDATE SET minutes=minutes+excluded.minutes, goals=goals+excluded.goals,
      assists=assists+excluded.assists, clean_sheet=clean_sheet+excluded.clean_sheet,
      goals_conceded=goals_conceded+excluded.goals_conceded, saves=saves+excluded.saves,
      pen_saved=pen_saved+excluded.pen_saved, pen_missed=pen_missed+excluded.pen_missed,
      yellow=yellow+excluded.yellow, red=red+excluded.red, own_goal=own_goal+excluded.own_goal,
      points=excluded.points, source=excluded.source, updated=excluded.updated`);
  let n = 0;
  db.prepare("DELETE FROM stats WHERE gw=? AND player_id IN (SELECT id FROM players WHERE provider='apif')").run(gw);
  for (const f of fixes) {
    const ext = String(f.id).replace(/^apif:/, '');
    try {
      const r = await get(key, `/fixtures/players?fixture=${ext}`);
      for (const team of r.response || []) {
        for (const entry of team.players || []) {
          const s = (entry.statistics && entry.statistics[0]) || {};
          const g = s.games || {}, goals = s.goals || {}, cards = s.cards || {}, pen = s.penalty || {};
          const minutes = g.minutes || 0;
          const pos = POS[g.position] || 'MID';
          const conceded = goals.conceded == null ? 0 : goals.conceded;
          const stat = {
            minutes, goals: goals.total || 0, assists: goals.assists || 0,
            clean_sheet: minutes >= 60 && conceded === 0 ? 1 : 0, goals_conceded: conceded,
            saves: s.goals && s.goals.saves || 0, pen_saved: pen.saved || 0, pen_missed: pen.missed || 0,
            yellow: cards.yellow || 0, red: cards.red || 0,
            own_goal: goals.total === null ? 0 : 0, bonus: 0,
          };
          up.run('apif:' + entry.player.id, gw, stat.minutes, stat.goals, stat.assists, stat.clean_sheet,
            stat.goals_conceded, stat.saves, stat.pen_saved, stat.pen_missed, stat.yellow, stat.red, 0,
            0, 'live', Date.now());
          n++;
        }
      }
    } catch (e) { log(`apif: match ${f.id} stats failed — ${e.message}`); }
    await new Promise(s => setTimeout(s, 400));
  }
  log(`apif: stored stats for ${n} players in gameweek ${gw}`);
  return n;
}

module.exports = { syncLeague, syncRoundStats, assignFixturesToRounds, priceFor, LEAGUES, get };
