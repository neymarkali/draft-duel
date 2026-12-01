'use strict';
// Fantasy Duel server — Node 22+, no npm dependencies.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { open } = require('./lib/db');
const fantasy = require('./lib/fantasy');
const sync = require('./lib/sync');
const auth_ = require('./lib/auth');
const webhooks = require('./lib/webhooks');

try { // tiny .env loader
  for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
} catch (_) {}

const PORT = +process.env.PORT || 3000;
const ADMIN = process.env.ADMIN_KEY || '';
const BASE_URL = process.env.BASE_URL || ('http://localhost:' + PORT);
const db = open(process.env.DB_PATH || path.join(__dirname, 'data', 'fantasy.db'));
const log = (m) => console.log(new Date().toISOString() + ' ' + m);

const PUB = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2',
};

const hits = new Map();
function limited(ip) {
  const now = Date.now(), w = (hits.get(ip) || []).filter(t => now - t < 10000);
  w.push(now); hits.set(ip, w);
  return w.length > 120;
}
setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (!v.some(t => n - t < 10000)) hits.delete(k); }, 60000).unref();

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization',
  'Access-Control-Max-Age': '86400',
};

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise((ok, no) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 20000) { no(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { no(e); } });
    req.on('error', no);
  });
}
const bearer = (req) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
const auth = (req) => auth_.userFromToken(db, bearer(req));

const LEAGUES = [
  { code: 'PL', name: 'الدوري الإنجليزي', country: 'إنجلترا', color: '#3D195B' },
  { code: 'PD', name: 'الدوري الإسباني', country: 'إسبانيا', color: '#EE8707' },
  { code: 'SA', name: 'الدوري الإيطالي', country: 'إيطاليا', color: '#0B7A3B' },
];
const liveLeagues = () => LEAGUES.filter(l => l.code === 'PL' || (process.env.APIF_KEY && sync.LEAGUES.includes(l.code)));

const SCORING = [
  ['المشاركة (أقل من ٦٠ دقيقة)', '١'],
  ['المشاركة (٦٠ دقيقة أو أكثر)', '٢'],
  ['هدف — مهاجم', '٤'],
  ['هدف — وسط', '٥'],
  ['هدف — مدافع أو حارس', '٦'],
  ['تمريرة حاسمة', '٣'],
  ['شباك نظيفة — حارس ومدافع', '٤'],
  ['شباك نظيفة — وسط', '١'],
  ['تصدي (كل ٣ تصديات)', '١'],
  ['تصدي ركلة جزاء', '٥'],
  ['إهدار ركلة جزاء', '-٢'],
  ['إنذار', '-١'],
  ['طرد', '-٣'],
  ['هدف في مرماه', '-٢'],
  ['نقاط المكافأة (أفضل لاعب في المباراة)', '١–٣'],
  ['الكابتن', '×٢'],
];

function squadPayload(userId, gw) {
  const sq = fantasy.squadView(db, userId, gw);
  if (!sq) return null;
  return sq;
}

async function api(req, res, url) {
  const p = url.pathname, m = req.method;
  const q = url.searchParams;

  if (m === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

  if (p === '/api/config' && m === 'GET') {
    const players = db.prepare('SELECT COUNT(*) c FROM players').get().c;
    const rounds = db.prepare('SELECT COUNT(*) c FROM rounds').get().c;
    return json(res, 200, {
      name: 'فانتزي دراف',
      budget: fantasy.RULES.budget,
      maxGK: fantasy.RULES.maxGK,
      size: fantasy.RULES.size,
      maxPerClub: fantasy.RULES.maxPerClub,
      captainMultiplier: fantasy.RULES.captainMultiplier,
      scoring: SCORING,
      leagues: LEAGUES,
      liveLeagues: liveLeagues().map(l => l.code),
      data: { players, rounds, apif: !!process.env.APIF_KEY },
      now: Date.now(),
    });
  }

  const send = (r) => { const { code, ...rest } = r; return json(res, code || 200, rest); };
  if (p === '/api/register' && m === 'POST') {
    const r = auth_.register(db, await body(req));
    if (r.code === 200 && r.user) {
      webhooks.emit(webhooks.EVENTS.USER_REGISTERED, {
        userId: r.user.id, name: r.user.name, createdAt: Date.now(),
      }, log);
    }
    return send(r);
  }
  if (p === '/api/login' && m === 'POST') return send(auth_.login(db, await body(req)));
  if (p === '/api/forgot' && m === 'POST') return send(await auth_.forgot(db, await body(req), BASE_URL, log));
  if (p === '/api/reset' && m === 'POST') return send(auth_.reset(db, await body(req)));

  if (p.startsWith('/api/admin/')) {
    if (!ADMIN || q.get('key') !== ADMIN) return json(res, 403, { error: 'forbidden' });
    const out = []; const L = (x) => { out.push(x); log(x); };
    try {
      if (p === '/api/admin/sync') {
        await sync.syncStatic(db, L);
        await sync.refresh(db, L, { force: true });
      } else if (p === '/api/admin/status') {
        const rows = db.prepare('SELECT league, COUNT(*) n FROM players GROUP BY league').all();
        const round = db.prepare('SELECT * FROM rounds ORDER BY gw').all();
        return json(res, 200, { ok: true, players: rows, rounds: round.length, log: out });
      } else if (p === '/api/admin/webhook-test') {
        if (!webhooks.enabled()) return json(res, 400, { error: 'svix_not_configured' });
        const r = await webhooks.send(webhooks.EVENTS.SQUAD_SAVED, { test: true, at: Date.now() }, { eventId: 'test-' + Date.now() });
        L('webhook test sent: ' + r.id);
        return json(res, 200, { ok: true, eventType: r.eventType, id: r.id });
      } else return json(res, 404, { error: 'not_found' });
      return json(res, 200, { ok: true, log: out });
    } catch (e) { return json(res, 500, { error: String(e.message), log: out }); }
  }

  // public football data
  if (p === '/api/rounds' && m === 'GET') {
    const now = Date.now();
    const rounds = db.prepare('SELECT gw,name,deadline,finished FROM rounds ORDER BY gw').all()
      .map(r => ({ ...r, locked: now >= r.deadline }));
    const w = fantasy.windows(db, now);
    return json(res, 200, { rounds, live: w.live, pick: w.pick, now });
  }

  if (p === '/api/fixtures' && m === 'GET') {
    const gw = +q.get('gw') || fantasy.windows(db).live || fantasy.windows(db).pick;
    const rows = db.prepare('SELECT * FROM fixtures WHERE gw=? ORDER BY kickoff').all(gw);
    return json(res, 200, { gw, fixtures: rows });
  }

  if (p === '/api/players' && m === 'GET') {
    const where = []; const args = [];
    const league = q.get('league'); if (league && league !== 'ALL') { where.push('league=?'); args.push(league); }
    const pos = q.get('pos'); if (pos && pos !== 'ALL') { where.push('pos=?'); args.push(pos); }
    const team = q.get('team'); if (team) { where.push('team_id=?'); args.push(team); }
    const search = (q.get('q') || '').trim();
    if (search) { where.push('(name LIKE ? OR team_name LIKE ?)'); args.push('%' + search + '%', '%' + search + '%'); }
    const maxPrice = +q.get('maxPrice'); if (maxPrice) { where.push('price<=?'); args.push(maxPrice); }
    const sort = { price: 'price ASC', priceDesc: 'price DESC', points: 'total_points DESC', form: 'form DESC', name: 'name ASC' }[q.get('sort')] || 'total_points DESC';
    const limit = Math.min(+q.get('limit') || 80, 300);
    const sql = `SELECT id,name,full_name,pos,team_id,team_name,team_short,league,price,photo,status,chance,news,form,ownership,total_points,minutes,goals,assists,
        (SELECT points FROM stats s WHERE s.player_id=players.id AND s.gw=?) gw_points
      FROM players ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${sort} LIMIT ${limit}`;
    const gw = +q.get('gw') || fantasy.windows(db).live || 0;
    return json(res, 200, { players: db.prepare(sql).all(gw, ...args), gw });
  }

  if (p === '/api/teams' && m === 'GET') {
    const league = q.get('league');
    const rows = league && league !== 'ALL'
      ? db.prepare('SELECT * FROM teams WHERE league=? ORDER BY name').all(league)
      : db.prepare('SELECT * FROM teams ORDER BY league, name').all();
    return json(res, 200, { teams: rows });
  }

  if (p === '/api/leaderboard' && m === 'GET') {
    const gw = +q.get('gw') || 0;
    return json(res, 200, { gw: gw || null, rows: fantasy.leaderboard(db, gw || null, 100) });
  }

  // everything below needs a session
  const u = auth(req);
  if (!u) return json(res, 401, { error: 'unauthorized' });
  const now = Date.now();
  const w = fantasy.windows(db, now);

  if (p === '/api/me' && m === 'GET') {
    return json(res, 200, {
      user: auth_.pub(u),
      stats: fantasy.myStats(db, u.id),
      windows: { live: w.live, pick: w.pick, lastFinished: w.lastFinished },
      round: w.live ? fantasy.roundBoard(db, u.id, w.live) : null,
      squad: w.live ? squadPayload(u.id, w.live) : null,
      now,
    });
  }
  if (p === '/api/logout' && m === 'POST') { auth_.logout(db, bearer(req)); return json(res, 200, { ok: true }); }
  if (p === '/api/profile' && m === 'POST') {
    const b = await body(req), nm = auth_.cleanName(b.name);
    if (!nm) return json(res, 400, { error: 'name_required' });
    db.prepare('UPDATE users SET name=? WHERE id=?').run(nm, u.id);
    return json(res, 200, { ok: true, user: auth_.pub(db.prepare('SELECT * FROM users WHERE id=?').get(u.id)) });
  }
  if (p === '/api/squad' && m === 'GET') {
    const gw = +q.get('gw') || w.pick || w.live;
    const sq = squadPayload(u.id, gw);
    const round = fantasy.roundInfo(db, gw);
    return json(res, 200, { gw, round, squad: sq, locked: round ? fantasy.isLocked(round, now) : true });
  }
  if (p === '/api/squad' && m === 'POST') {
    const b = await body(req);
    const gw = +b.gw || w.pick;
    const picks = Array.isArray(b.picks) ? b.picks.map(String) : [];
    const r = fantasy.save(db, u.id, gw, picks, String(b.captain || ''), now);
    if (r.code !== 200) return send(r);
    webhooks.emit(webhooks.EVENTS.SQUAD_SAVED, {
      userId: u.id, name: u.name, gw, spent: r.spent, captain: String(b.captain || ''), players: picks.length,
    }, log);
    return json(res, 200, { ok: true, spent: r.spent, squad: squadPayload(u.id, gw) });
  }
  return json(res, 404, { error: 'not_found' });
}

function staticFile(req, res, url) {
  let f = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  const full = path.normalize(path.join(PUB, f));
  if (!full.startsWith(PUB + path.sep) && full !== PUB) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, buf) => {
    if (err) {
      if (!path.extname(full)) return fs.readFile(path.join(PUB, 'index.html'), (e2, b2) => {
        if (e2) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': MIME['.html'] }); res.end(b2);
      });
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Cache-Control': path.basename(full) === 'index.html' ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) {
      if (limited(ip)) return json(res, 429, { error: 'slow_down' });
      return await api(req, res, url);
    }
    return staticFile(req, res, url);
  } catch (e) {
    log('error ' + (e && e.stack || e));
    if (!res.headersSent) json(res, 500, { error: 'server_error' });
  }
});

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => log(`fantasy on http://0.0.0.0:${PORT}`));
  const tick = async () => {
    try {
      const out = await sync.tick(db, log);
      if (out) log('tick ok');
    } catch (e) { log('sync error: ' + e.message); }
  };
  tick();
  setInterval(tick, 10 * 60 * 1000).unref();
}
module.exports = { server, db };
