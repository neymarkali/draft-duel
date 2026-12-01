'use strict';
// SQLite schema. Everything here stores REAL football data pulled from the providers.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    PRAGMA foreign_keys=ON;

    CREATE TABLE IF NOT EXISTS users(
      id TEXT PRIMARY KEY, name TEXT NOT NULL,
      email TEXT UNIQUE, pass_hash TEXT, google_sub TEXT UNIQUE, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS resets(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL);

    -- real clubs from the three leagues
    CREATE TABLE IF NOT EXISTS teams(
      id TEXT PRIMARY KEY, league TEXT NOT NULL, name TEXT NOT NULL, short TEXT,
      badge TEXT, updated INTEGER);
    CREATE INDEX IF NOT EXISTS teams_league ON teams(league);

    -- real players, with the real market value used as their fantasy price
    CREATE TABLE IF NOT EXISTS players(
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, ext TEXT NOT NULL,
      name TEXT NOT NULL, full_name TEXT, pos TEXT NOT NULL,
      team_id TEXT NOT NULL, team_name TEXT, team_short TEXT, league TEXT NOT NULL,
      price REAL NOT NULL DEFAULT 0, photo TEXT, status TEXT DEFAULT 'a',
      chance INTEGER, news TEXT DEFAULT '', form REAL DEFAULT 0, ownership REAL DEFAULT 0,
      total_points INTEGER DEFAULT 0, minutes INTEGER DEFAULT 0,
      goals INTEGER DEFAULT 0, assists INTEGER DEFAULT 0, updated INTEGER);
    CREATE INDEX IF NOT EXISTS players_league ON players(league);
    CREATE INDEX IF NOT EXISTS players_pos ON players(league, pos);
    CREATE INDEX IF NOT EXISTS players_team ON players(team_id);
    CREATE INDEX IF NOT EXISTS players_price ON players(price);

    -- gameweeks. The round timeline follows the real Premier League gameweek calendar,
    -- which is the round used by every league in the game.
    CREATE TABLE IF NOT EXISTS rounds(
      gw INTEGER PRIMARY KEY, name TEXT, deadline INTEGER, finished INTEGER DEFAULT 0, updated INTEGER);

    CREATE TABLE IF NOT EXISTS fixtures(
      id TEXT PRIMARY KEY, gw INTEGER, league TEXT, kickoff INTEGER,
      home_id TEXT, home_name TEXT, away_id TEXT, away_name TEXT,
      home_score INTEGER, away_score INTEGER, finished INTEGER DEFAULT 0, started INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS fixtures_gw ON fixtures(gw, league);

    -- real per-player, per-round statistics
    CREATE TABLE IF NOT EXISTS stats(
      player_id TEXT NOT NULL, gw INTEGER NOT NULL,
      minutes INTEGER DEFAULT 0, goals INTEGER DEFAULT 0, assists INTEGER DEFAULT 0,
      clean_sheet INTEGER DEFAULT 0, goals_conceded INTEGER DEFAULT 0, saves INTEGER DEFAULT 0,
      pen_saved INTEGER DEFAULT 0, pen_missed INTEGER DEFAULT 0, yellow INTEGER DEFAULT 0,
      red INTEGER DEFAULT 0, own_goal INTEGER DEFAULT 0, bonus INTEGER DEFAULT 0,
      defensive INTEGER DEFAULT 0, points INTEGER DEFAULT 0, source TEXT, updated INTEGER,
      PRIMARY KEY(player_id, gw));

    -- one squad of 11 per user per round
    CREATE TABLE IF NOT EXISTS squads(
      user_id TEXT NOT NULL, gw INTEGER NOT NULL, captain TEXT,
      formation TEXT, spent REAL DEFAULT 0, points INTEGER DEFAULT 0,
      created INTEGER NOT NULL, updated INTEGER NOT NULL,
      PRIMARY KEY(user_id, gw));
    CREATE INDEX IF NOT EXISTS squads_gw ON squads(gw, points);

    CREATE TABLE IF NOT EXISTS squad_players(
      user_id TEXT NOT NULL, gw INTEGER NOT NULL, player_id TEXT NOT NULL,
      pos TEXT NOT NULL, price REAL NOT NULL DEFAULT 0, points INTEGER DEFAULT 0, captain INTEGER DEFAULT 0,
      PRIMARY KEY(user_id, gw, player_id));
    CREATE INDEX IF NOT EXISTS squad_players_gw ON squad_players(gw);

    CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
  `);
  return db;
}

function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
}

const meta = {
  get: (db, k) => { const r = db.prepare('SELECT v FROM meta WHERE k=?').get(k); return r ? r.v : null; },
  set: (db, k, v) => db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v)),
};

module.exports = { open, tx, meta };
