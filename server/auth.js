// auth.js — 회원가입 / 로그인 / 로그아웃 / 내 정보
//  - 비밀번호: Node 내장 crypto.scrypt 로 해시 (외부 라이브러리 불필요), 비교는 timingSafeEqual
//  - 세션: 랜덤 토큰을 httpOnly 쿠키로 주고, DB에는 토큰의 sha256 만 저장
//  - 무차별 대입 방지: IP / 아이디 단위 실패 횟수 제한 (v179 DB 의 rate_hits 에 남겨서 서버를 다시 켜도 유지)
//  - v179 비밀번호 바꾸기 (다른 기기 모두 로그아웃) · 다른 기기 모두 로그아웃
const crypto = require('crypto');
const express = require('express');
const db = require('./db');
const { nicknameTaken, checkNickname } = require('./friends-db');   // v136 남의 닉네임과 같은 아이디로는 가입 못 함 (사칭 방지) · v141 가입할 때 닉네임도 정한다

const COOKIE_NAME = 'cd_session';
const SESSION_MS = 30 * 24 * 3600 * 1000;           // 30일
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

// ---------- 입력 검증 ----------
const USERNAME_RE = /^[A-Za-z0-9_가-힣]{3,16}$/;
function validateCredentials(username, password) {
  if (typeof username !== 'string' || !USERNAME_RE.test(username))
    return '아이디는 3~16자의 한글·영문·숫자·밑줄(_)만 쓸 수 있어요.';
  if (typeof password !== 'string' || password.length < 8 || password.length > 72)
    return '비밀번호는 8~72자여야 해요.';
  if (password.toLowerCase() === username.toLowerCase())
    return '비밀번호를 아이디와 다르게 정해 주세요.';
  return null;
}

// ---------- 비밀번호 해시 ----------
function scryptAsync(password, salt, opts) {
  return new Promise((res, rej) => crypto.scrypt(password, salt, opts.keylen,
    { N: opts.N, r: opts.r, p: opts.p, maxmem: 64 * 1024 * 1024 }, (e, k) => e ? rej(e) : res(k)));
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}
async function verifyPassword(password, stored) {
  const [alg, N, r, p, saltB64, keyB64] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const want = Buffer.from(keyB64, 'base64');
  const got = await scryptAsync(password, Buffer.from(saltB64, 'base64'), { N: +N, r: +r, p: +p, keylen: want.length });
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
// 없는 아이디로 로그인해도 같은 시간이 걸리게 하는 더미 해시 (아이디 존재 여부 노출 방지)
let DUMMY_HASH = null;
hashPassword('dummy-password-for-timing').then(h => { DUMMY_HASH = h; });

// ---------- 세션 ----------
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare('INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES (?,?,?,?)')
    .run(sha256(token), userId, now, now + SESSION_MS);
  return token;
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function getSessionUser(req) {
  const token = parseCookies(req)[COOKIE_NAME];
  if (!token) return null;
  const row = db.prepare(`SELECT u.id, u.username, u.nickname, u.is_admin, s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id
                          WHERE s.token_hash=?`).get(sha256(token));
  if (!row || row.expires_at < Date.now()) return null;
  return { id: row.id, username: row.username, nickname: row.nickname || null, name: row.nickname || row.username, isAdmin: !!row.is_admin };   // v136 name = 화면에 보일 이름 (닉네임, 없으면 아이디)
}
function setCookie(req, res, token) {
  const secure = process.env.COOKIE_SECURE === '1' || req.secure;      // https(터널/프록시) 뒤에서는 Secure
  res.cookie(COOKIE_NAME, token, { httpOnly: true, sameSite: 'lax', secure, maxAge: SESSION_MS, path: '/' });
}
function purgeExpiredSessions() {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
}

// ---------- 시도 횟수 제한 (v179 DB 저장) ----------
//  bucket(종류) + key(IP·아이디) 마다 시각을 한 줄씩 남기고, windowMs 안의 줄 수로 막는다
function makeLimiter(bucket, max, windowMs) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM rate_hits WHERE bucket=? AND key=? AND ts>?');
  const ins = db.prepare('INSERT INTO rate_hits(bucket,key,ts) VALUES (?,?,?)');
  const del = db.prepare('DELETE FROM rate_hits WHERE bucket=? AND key=?');
  const old = db.prepare('DELETE FROM rate_hits WHERE bucket=? AND ts<=?');
  return {
    blocked(key) { return count.get(bucket, String(key), Date.now() - windowMs).n >= max; },
    add(key) { ins.run(bucket, String(key), Date.now()); },
    clear(key) { del.run(bucket, String(key)); },
    sweep() { old.run(bucket, Date.now() - windowMs); },
  };
}
const loginFailIp   = makeLimiter('login_ip', 30, 10 * 60 * 1000);   // IP당 10분에 30번 실패까지
const loginFailUser = makeLimiter('login_user', 8, 10 * 60 * 1000);  // 아이디당 10분에 8번 실패까지
const signupByIp    = makeLimiter('signup_ip', 10, 60 * 60 * 1000);  // IP당 1시간에 가입 10번까지
const pwFailUser    = makeLimiter('pw_user', 5, 10 * 60 * 1000);     // 비밀번호 바꾸기: 계정당 10분에 지금 비밀번호 5번 틀리기까지
setInterval(() => { loginFailIp.sweep(); loginFailUser.sweep(); signupByIp.sweep(); pwFailUser.sweep(); purgeExpiredSessions(); }, 10 * 60 * 1000).unref();

// v179 터널 · 프록시 뒤인데 TRUST_PROXY 가 없으면 모든 사람이 프록시 IP 하나로 보여 가입 · 로그인 제한을 같이 받는다 → 한 번 경고
let proxyWarned = false;
function proxyCheck(req, res, next) {
  if (!proxyWarned && req.headers['x-forwarded-for'] && !req.app.get('trust proxy')) {
    proxyWarned = true;
    console.warn('⚠ [server] X-Forwarded-For 헤더가 들어왔는데 TRUST_PROXY 가 꺼져 있어요. 터널 · 프록시 뒤라면 TRUST_PROXY=1 로 켜 주세요.'
      + ' (꺼져 있으면 모든 사람이 같은 IP 로 보여 가입 · 로그인 제한을 같이 받아요)');
  }
  next();
}
const proxyWarning = () => proxyWarned;

// ---------- 라우터 ----------
const router = express.Router();

// CSRF 1차 방어: 상태를 바꾸는 요청은 JSON 이어야 하고, Origin 이 있으면 같은 호스트여야 한다
router.use((req, res, next) => {
  if (req.method === 'GET') return next();
  const origin = req.headers.origin;
  if (origin) { try { if (new URL(origin).host !== req.headers.host) return res.status(403).json({ error: '허용되지 않은 요청이에요.' }); } catch { return res.status(403).json({ error: '허용되지 않은 요청이에요.' }); } }
  if (!req.is('application/json')) return res.status(415).json({ error: 'JSON 요청만 받아요.' });
  next();
});

router.post('/signup', async (req, res, next) => {
  try {
    const { username, password } = req.body || {};
    const nickname = typeof (req.body || {}).nickname === 'string' ? req.body.nickname.trim() : '';
    const bad = validateCredentials(username, password);
    if (bad) return res.status(400).json({ error: bad });
    if (!nickname) return res.status(400).json({ error: '닉네임을 정해 주세요. (한 번 정하면 바꿀 수 없어요)' });
    const badNick = checkNickname(-1, nickname);                // 남의 닉네임·아이디와 겹치면 안 됨 (내 아이디와 같은 건 괜찮다)
    if (badNick) return res.status(badNick.includes('이미') || badNick.includes('같은') ? 409 : 400).json({ error: badNick });
    if (signupByIp.blocked(req.ip)) return res.status(429).json({ error: '가입 시도가 너무 많아요. 잠시 후 다시 해 주세요.' });
    signupByIp.add(req.ip);
    if (db.prepare('SELECT 1 FROM users WHERE username=? COLLATE NOCASE').get(username) || nicknameTaken(username))
      return res.status(409).json({ error: '이미 사용 중인 아이디예요.' });
    if (nickname.toLowerCase() !== username.toLowerCase() && db.prepare('SELECT 1 FROM users WHERE username=? COLLATE NOCASE').get(nickname))
      return res.status(409).json({ error: '다른 사람의 아이디와 같은 닉네임은 쓸 수 없어요.' });
    const pw_hash = await hashPassword(password);
    let id;
    try {
      id = db.prepare('INSERT INTO users(username,pw_hash,created_at,last_login,nickname) VALUES (?,?,?,?,?)')
        .run(username, pw_hash, Date.now(), Date.now(), nickname).lastInsertRowid;
    } catch (e) {                                          // 동시에 같은 아이디·닉네임으로 가입한 경우
      if (/UNIQUE constraint|constraint failed/i.test(String(e.message)))
        return res.status(409).json({ error: /nickname/i.test(String(e.message)) ? '이미 다른 사람이 쓰는 닉네임이에요.' : '이미 사용 중인 아이디예요.' });
      throw e;
    }
    setCookie(req, res, createSession(Number(id)));
    res.status(201).json({ user: { id: Number(id), username, nickname, name: nickname } });
  } catch (e) { next(e); }
});

router.post('/login', async (req, res, next) => {
  try {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || password.length > 200)
      return res.status(400).json({ error: '아이디와 비밀번호를 입력해 주세요.' });
    const uKey = username.toLowerCase();
    if (loginFailIp.blocked(req.ip) || loginFailUser.blocked(uKey))
      return res.status(429).json({ error: '로그인 실패가 너무 많아요. 10분 뒤에 다시 시도해 주세요.' });
    const row = db.prepare('SELECT id, username, pw_hash FROM users WHERE username=?').get(username);
    const ok = await verifyPassword(password, row ? row.pw_hash : (DUMMY_HASH || 'x$x$x$x$x$x'));
    if (!row || !ok) {
      loginFailIp.add(req.ip); loginFailUser.add(uKey);
      return res.status(401).json({ error: '아이디 또는 비밀번호가 올바르지 않아요.' });
    }
    loginFailUser.clear(uKey);
    db.prepare('UPDATE users SET last_login=? WHERE id=?').run(Date.now(), row.id);
    setCookie(req, res, createSession(row.id));
    res.json({ user: { id: row.id, username: row.username } });
  } catch (e) { next(e); }
});

router.post('/logout', (req, res) => {
  const token = parseCookies(req)[COOKIE_NAME];
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(token));
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ ok: true });
});

// v179 비밀번호 바꾸기 {current, next} → 이 기기만 남기고 다른 기기 세션은 모두 지운다
router.post('/password', async (req, res, next) => {
  try {
    const user = getSessionUser(req);
    if (!user) return res.status(401).json({ error: '로그인이 필요해요.' });
    const { current, next: pw } = req.body || {};
    if (typeof current !== 'string' || typeof pw !== 'string' || current.length > 200) return res.status(400).json({ error: '지금 비밀번호와 새 비밀번호를 입력해 주세요.' });
    if (pwFailUser.blocked(user.id)) return res.status(429).json({ error: '비밀번호를 너무 많이 틀렸어요. 10분 뒤에 다시 해 주세요.' });
    const row = db.prepare('SELECT pw_hash FROM users WHERE id=?').get(user.id);
    if (!row || !(await verifyPassword(current, row.pw_hash))) { pwFailUser.add(user.id); return res.status(400).json({ error: '지금 비밀번호가 올바르지 않아요.' }); }
    const bad = validateCredentials(user.username, pw);
    if (bad) return res.status(400).json({ error: bad });
    if (pw === current) return res.status(400).json({ error: '새 비밀번호를 지금과 다르게 정해 주세요.' });
    const hash = await hashPassword(pw);
    const keep = sha256(parseCookies(req)[COOKIE_NAME] || '');
    db.prepare('UPDATE users SET pw_hash=? WHERE id=?').run(hash, user.id);
    const n = db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(user.id, keep).changes;
    pwFailUser.clear(user.id);
    res.json({ ok: true, loggedOut: Number(n) });
  } catch (e) { next(e); }
});
// v179 다른 기기 모두 로그아웃 (이 기기는 그대로)
router.post('/logout-others', (req, res) => {
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ error: '로그인이 필요해요.' });
  const keep = sha256(parseCookies(req)[COOKIE_NAME] || '');
  const n = db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(user.id, keep).changes;
  res.json({ ok: true, loggedOut: Number(n) });
});
// v179 내 로그인 기기 수 (계정 창에 보여 준다)
router.get('/sessions', (req, res) => {
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ error: '로그인이 필요해요.' });
  res.json({ count: db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=? AND expires_at>?').get(user.id, Date.now()).n });
});

router.get('/me', (req, res) => {
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ error: '로그인이 필요해요.' });
  res.json({ user });
});

// 다른 라우트에서 로그인 필수로 쓰는 미들웨어 (3단계부터 사용)
function requireAuth(req, res, next) {
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ error: '로그인이 필요해요.' });
  req.user = user; next();
}
// 개발자 전용 라우트용 (v116): 로그인 + is_admin=1
function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (!req.user.isAdmin) return res.status(403).json({ error: '개발자만 쓸 수 있어요.' });
    next();
  });
}

module.exports = { router, requireAuth, requireAdmin, getSessionUser, validateCredentials, hashPassword, verifyPassword, proxyCheck, proxyWarning, USERNAME_RE };
