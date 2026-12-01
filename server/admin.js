// admin.js — v179 운영 도구 (개발자 전용)
//  GET  /api/admin/stats                 서버 상태 (접속자 · 대기열 · 진행 중인 판 · 이벤트 루프 지연 · 요청 수 · 응답 시간 · DB 크기 · 백업)
//                                        개발자 로그인 또는 헤더 x-stats-token: <STATS_TOKEN 환경변수> (봇 대시보드용)
//  GET  /api/admin/gold-alerts           골드 급증 기록
//  GET  /api/admin/ledger/:userId        한 계정의 골드 기록
//  POST /api/admin/bots {count, prefix, nicknames?}   봇 계정 만들기 (가입 제한 없이, is_bot=1). 아이디 · 비밀번호 목록을 돌려준다
//  POST /api/admin/users/:id/bot {bot:true|false}     봇 표시 켜기 · 끄기
//  POST /api/admin/backup                지금 백업
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { monitorEventLoopDelay } = require('perf_hooks');
const db = require('./db');
const { requireAdmin, getSessionUser, hashPassword, proxyWarning } = require('./auth');
const { alertsList, ledgerOf } = require('./wallet');
const backup = require('./backup');

// ---------- 요청 기록 (최근 2분, /api 만) ----------
const REQ_WINDOW = 120 * 1000;
const reqs = [];                                 // [시각, 걸린 ms, 상태]
function requestMeter(req, res, next) {
  const t0 = process.hrtime.bigint();
  res.on('finish', () => {
    if (req.path === '/pvp/stream' || req.path === '/pvp/ws') return;   // 계속 열려 있는 연결은 빼고
    reqs.push([Date.now(), Number(process.hrtime.bigint() - t0) / 1e6, res.statusCode]);
    if (reqs.length > 20000) reqs.splice(0, reqs.length - 20000);
  });
  next();
}
const pct = (arr, p) => { if (!arr.length) return 0; const a = arr.slice().sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(p / 100 * a.length))]; };
function reqStats() {
  const now = Date.now();
  while (reqs.length && now - reqs[0][0] > REQ_WINDOW) reqs.shift();
  const last60 = reqs.filter(r => now - r[0] <= 60000), ms = last60.map(r => r[1]);
  return {
    perSec: +(last60.length / 60).toFixed(2), last60s: last60.length,
    p50ms: +pct(ms, 50).toFixed(1), p95ms: +pct(ms, 95).toFixed(1), p99ms: +pct(ms, 99).toFixed(1),
    errors5xx: last60.filter(r => r[2] >= 500).length, limited429: last60.filter(r => r[2] === 429).length, conflicts409: last60.filter(r => r[2] === 409).length,
  };
}

// ---------- 이벤트 루프 지연 (1분마다 새로) ----------
//  잰 값에는 재는 간격(RES ms)이 들어 있어서 빼고 보여 준다 (한가할 때 0 근처)
const RES = 10, loop = monitorEventLoopDelay({ resolution: RES }); loop.enable();
const lag = ns => +Math.max(0, ns / 1e6 - RES).toFixed(1);
const loopRead = () => ({ p50ms: lag(loop.percentile(50)), p99ms: lag(loop.percentile(99)), maxMs: lag(loop.max) });
let loopLast = { p50ms: 0, p99ms: 0, maxMs: 0 };
setInterval(() => { loopLast = loopRead(); loop.reset(); }, 60000).unref();
const loopNow = () => (loop.count ? loopRead() : loopLast);

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'game.db');
const fsize = f => { try { return fs.statSync(f).size; } catch (_) { return 0; } };
const START = Date.now();

function createAdminRouter({ core }) {
  const router = express.Router();
  // 개발자 로그인 또는 STATS_TOKEN (읽기 전용 상태만)
  const statsAuth = (req, res, next) => {
    const tok = process.env.STATS_TOKEN, got = req.headers['x-stats-token'];
    if (tok && typeof got === 'string' && got.length === tok.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(tok))) return next();
    const u = getSessionUser(req);
    if (!u) return res.status(401).json({ error: '로그인이 필요해요.' });
    if (!u.isAdmin) return res.status(403).json({ error: '개발자만 쓸 수 있어요.' });
    next();
  };

  router.get('/admin/stats', statsAuth, (req, res) => {
    const users = [...core._users.values()];
    const queue = core._queue().map(uid => core._users.get(uid)).filter(Boolean);
    const matches = [...core._matches.values()].filter(m => !m.over);
    const mem = process.memoryUsage();
    const day = Date.now() - 24 * 3600 * 1000;
    res.set('Cache-Control', 'no-store');
    res.json({
      at: Date.now(), uptimeSec: Math.round((Date.now() - START) / 1000), node: process.version,
      online: users.filter(u => u.conns && u.conns.size > 0).length,
      connections: users.reduce((s, u) => s + (u.conns ? u.conns.size : 0), 0),
      queue: { normal: queue.filter(u => u.qmode !== 'rank').length, rank: queue.filter(u => u.qmode === 'rank').length,
               oldestWaitSec: queue.length ? Math.round((Date.now() - Math.min(...queue.map(u => u.queuedAt || Date.now()))) / 1000) : 0 },
      matches: { live: matches.length, ranked: matches.filter(m => m.ranked).length, friendly: matches.filter(m => m.friendly).length,
                 aiOpen: db.prepare("SELECT COUNT(*) AS n FROM ai_matches WHERE status='open' AND started_at>?").get(Date.now() - 6 * 3600 * 1000).n },
      requests: reqStats(),
      eventLoop: loopNow(),
      memory: { rssMB: +(mem.rss / 1048576).toFixed(1), heapMB: +(mem.heapUsed / 1048576).toFixed(1) },
      db: { file: path.basename(DB_PATH), sizeMB: +(fsize(DB_PATH) / 1048576).toFixed(2), walMB: +(fsize(DB_PATH + '-wal') / 1048576).toFixed(2),
            users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n, bots: db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_bot=1').get().n },
      today: { aiGames: db.prepare("SELECT COUNT(*) AS n FROM ai_matches WHERE status='done' AND finished_at>?").get(day).n,
               pvpGames: db.prepare('SELECT COUNT(*) AS n FROM pvp_matches WHERE ended_at>?').get(day).n,
               goldAlerts: db.prepare('SELECT COUNT(*) AS n FROM gold_alerts WHERE at>?').get(day).n },
      backup: backup.status(),
      warnings: proxyWarning() ? ['TRUST_PROXY 가 꺼져 있는데 프록시 헤더가 들어왔어요'] : [],
    });
  });

  router.get('/admin/gold-alerts', requireAdmin, (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ list: alertsList(Number(req.query.limit) || 100) }); });
  router.get('/admin/ledger/:id', requireAdmin, (req, res) => {
    const uid = Number(req.params.id);
    if (!Number.isInteger(uid)) return res.status(400).json({ error: '잘못된 요청이에요.' });
    res.set('Cache-Control', 'no-store'); res.json({ list: ledgerOf(uid, Number(req.query.limit) || 100) });
  });
  router.post('/admin/backup', requireAdmin, (req, res) => { const r = backup.backupNow(); res.status(r.ok ? 200 : 500).json(r); });

  router.post('/admin/users/:id/bot', requireAdmin, (req, res) => {
    const uid = Number(req.params.id), on = !!(req.body || {}).bot;
    if (!Number.isInteger(uid) || !db.prepare('SELECT 1 FROM users WHERE id=?').get(uid)) return res.status(404).json({ error: '없는 유저예요.' });
    db.prepare('UPDATE users SET is_bot=? WHERE id=?').run(on ? 1 : 0, uid);
    require('./pvp-db').invalidateBoard();
    res.json({ ok: true, userId: uid, bot: on });
  });

  router.post('/admin/bots', requireAdmin, async (req, res, next) => {
    try {
      const b = req.body || {};
      const r = await createBots({ count: b.count, prefix: b.prefix, nicknames: b.nicknames });
      if (r.error) return res.status(400).json(r);
      res.status(201).json(r);
    } catch (e) { next(e); }
  });
  return router;
}

// ---------- 봇 계정 만들기 (API · 명령 make-bots.js 가 같이 쓴다) ----------
//  아이디 = prefix + 번호(3자리, 안 쓴 것부터), 닉네임 = nicknames[i] (없으면 봇_<아이디>), 비밀번호 = 무작위 16자
const PREFIX_RE = /^[A-Za-z][A-Za-z0-9_]{0,9}$/;
async function createBots({ count, prefix = 'bot', nicknames } = {}) {
  const n = Math.floor(Number(count));
  if (!(n >= 1 && n <= 200)) return { error: '개수는 1~200 이에요.' };
  if (!PREFIX_RE.test(String(prefix))) return { error: '접두어는 영문으로 시작하는 1~10자 (영문 · 숫자 · _) 예요.' };
  const { checkNickname } = require('./friends-db');
  const names = Array.isArray(nicknames) ? nicknames.map(x => String(x || '').trim()) : [];
  const taken = db.prepare('SELECT 1 FROM users WHERE username=? COLLATE NOCASE');
  const nickTaken = db.prepare('SELECT 1 FROM users WHERE nickname=? COLLATE NOCASE OR username=? COLLATE NOCASE');
  const ins = db.prepare('INSERT INTO users(username,pw_hash,created_at,last_login,nickname,is_bot) VALUES (?,?,?,NULL,?,1)');
  const out = [];
  let num = 1;
  for (let i = 0; i < n; i++) {
    let username;
    do { username = `${prefix}${String(num++).padStart(3, '0')}`; } while (taken.get(username) && num < 100000);
    if (username.length > 16) return { error: '아이디가 너무 길어져요. 접두어를 짧게 해 주세요.', accounts: out };
    let nickname = names[i] || `봇_${username}`;
    if (checkNickname(-1, nickname) || nickTaken.get(nickname, nickname)) {   // 쓸 수 없거나 겹치면 번호를 붙여 본다
      let k = 2, base = nickname.slice(0, 10); while ((checkNickname(-1, `${base}${k}`) || nickTaken.get(`${base}${k}`, `${base}${k}`)) && k < 999) k++;
      nickname = `${base}${k}`;
    }
    const password = crypto.randomBytes(12).toString('base64url').slice(0, 16);
    const id = Number(ins.run(username, await hashPassword(password), Date.now(), nickname).lastInsertRowid);
    out.push({ id, username, nickname, password });
  }
  require('./pvp-db').invalidateBoard();
  return { ok: true, accounts: out };
}

module.exports = { createAdminRouter, requestMeter, createBots };
