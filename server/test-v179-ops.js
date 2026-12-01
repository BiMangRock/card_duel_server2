// test-v179-ops.js — v179 운영: 비밀번호 바꾸기 · 다른 기기 로그아웃 · 요청 제한 DB 저장 · 백업 · 서버 상태 · 봇 표시(is_bot) · 봇 계정 만들기 · 랭크전 매칭
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cd179o-'));
const DB = path.join(TMP, 'game.db');
const BK = path.join(TMP, 'backups');
const PORT = 3800 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'stats-token-for-test-123';
const env = { ...process.env, PORT: String(PORT), DB_PATH: DB, BACKUP_DIR: BK, BACKUP_HOURS: '24', BACKUP_KEEP: '3', STATS_TOKEN: TOKEN, AI_MIN_WIN_MS: '0', NODE_NO_WARNINGS: '1' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (sql, ...a) => { const d = new DatabaseSync(DB); try { return d.prepare(sql).all(...a); } finally { d.close(); } };
const run = (sql, ...a) => { const d = new DatabaseSync(DB); try { return d.prepare(sql).run(...a); } finally { d.close(); } };

function client(extra = {}) {
  let cookie = '';
  const f = async (method, url, body) => {
    const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  f.cookie = () => cookie; f.setCookie = c => { cookie = c; };
  return f;
}
let srv = null, out = '';
async function startServer() {
  srv = spawn(process.execPath, [path.join(__dirname, 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(BASE + '/api/health')).ok) return; } catch (_) {} await sleep(100); }
  throw new Error('서버가 안 켜짐');
}
async function stopServer() { if (!srv) return; const p = new Promise(r => srv.once('exit', r)); srv.kill(); await p; srv = null; }

(async () => {
  try {
    // ---------- 6. is_bot 옮기기: 예전 DB (is_bot 칸 없음) ----------
    { const d = new DatabaseSync(DB);
      d.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE, pw_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_login INTEGER, is_admin INTEGER NOT NULL DEFAULT 0, nickname TEXT)`);
      const ins = d.prepare('INSERT INTO users(username,pw_hash,created_at,nickname) VALUES (?,?,?,?)');
      ins.run('aibot01', 'x', 1, '봇_졸린두부'); ins.run('sample7', 'x', 1, null); ins.run('human1', 'x', 1, '봇이아님'); ins.run('human2', 'x', 1, '봇07_xx');
      d.close(); }
    await startServer();
    assert.deepStrictEqual(q('SELECT username FROM users WHERE is_bot=1 ORDER BY id').map(r => r.username), ['aibot01', 'sample7', 'human2'], '예전 규칙에 맞는 계정만 봇 표시로 옮김');
    console.log('✔ is_bot 칸 추가 · 예전 봇 계정 옮기기');

    // ---------- 2. 백업: 켤 때 한 번 ----------
    const bks = () => (fs.existsSync(BK) ? fs.readdirSync(BK).filter(f => /^game-\d{8}-\d{6}\.db$/.test(f)) : []);
    for (let i = 0; i < 60 && !bks().length; i++) await sleep(100);
    await sleep(300);
    const files0 = bks(); assert.strictEqual(files0.length, 1, '켤 때 백업 1개'); assert.match(files0[0], /^game-\d{8}-\d{6}\.db$/);
    { const d = new DatabaseSync(path.join(BK, files0[0])); assert.ok(d.prepare('SELECT COUNT(*) n FROM users').get().n >= 4, '사본에 데이터가 들어 있음'); d.close(); }
    console.log('✔ 시작 백업');

    // ---------- 3. 비밀번호 바꾸기 · 다른 기기 로그아웃 ----------
    const A1 = client(), A2 = client(), A3 = client();
    let r = await A1('POST', '/api/signup', { username: 'pwuser1', nickname: 'pwuser1', password: 'password123' }); assert.strictEqual(r.status, 201);
    r = await A2('POST', '/api/login', { username: 'pwuser1', password: 'password123' }); assert.strictEqual(r.status, 200);
    r = await A3('POST', '/api/login', { username: 'pwuser1', password: 'password123' }); assert.strictEqual(r.status, 200);
    r = await A1('GET', '/api/sessions'); assert.strictEqual(r.data.count, 3);
    r = await A1('POST', '/api/password', { current: 'wrongpass1', next: 'newpassword1' }); assert.strictEqual(r.status, 400, '지금 비밀번호 틀림');
    r = await A1('POST', '/api/password', { current: 'password123', next: 'short' }); assert.strictEqual(r.status, 400, '새 비밀번호 규칙');
    r = await A1('POST', '/api/password', { current: 'password123', next: 'password123' }); assert.strictEqual(r.status, 400, '같은 비밀번호');
    r = await A1('POST', '/api/password', { current: 'password123', next: 'newpassword1' }); assert.strictEqual(r.status, 200); assert.strictEqual(r.data.loggedOut, 2);
    r = await A1('GET', '/api/me'); assert.strictEqual(r.status, 200, '바꾼 기기는 그대로');
    r = await A2('GET', '/api/me'); assert.strictEqual(r.status, 401, '다른 기기는 로그아웃');
    r = await A2('POST', '/api/login', { username: 'pwuser1', password: 'password123' }); assert.strictEqual(r.status, 401, '옛 비밀번호 불가');
    r = await A2('POST', '/api/login', { username: 'pwuser1', password: 'newpassword1' }); assert.strictEqual(r.status, 200, '새 비밀번호로 로그인');
    r = await A1('POST', '/api/logout-others'); assert.strictEqual(r.status, 200); assert.strictEqual(r.data.loggedOut, 1);
    r = await A2('GET', '/api/me'); assert.strictEqual(r.status, 401); r = await A1('GET', '/api/me'); assert.strictEqual(r.status, 200);
    r = await client()('POST', '/api/logout-others'); assert.strictEqual(r.status, 401);
    // 지금 비밀번호를 5번 틀리면 잠깐 막힘
    for (let i = 0; i < 5; i++) await A1('POST', '/api/password', { current: 'nope' + i + 'xxxx', next: 'whatever123' });
    r = await A1('POST', '/api/password', { current: 'newpassword1', next: 'whatever123' }); assert.strictEqual(r.status, 429, '많이 틀리면 막힘');
    console.log('✔ 비밀번호 바꾸기 · 다른 기기 로그아웃');

    // ---------- 4. 요청 제한이 DB 에 남아 서버를 다시 켜도 유지 ----------
    const L = client();
    for (let i = 0; i < 8; i++) { r = await L('POST', '/api/login', { username: 'pwuser1', password: 'bad' + i + 'xxxxx' }); assert.strictEqual(r.status, 401); }
    r = await L('POST', '/api/login', { username: 'pwuser1', password: 'newpassword1' }); assert.strictEqual(r.status, 429, '아이디당 8번 실패 → 막힘');
    assert.ok(q("SELECT COUNT(*) n FROM rate_hits WHERE bucket='login_user'")[0].n >= 8, 'DB 에 기록');
    await stopServer(); await startServer();
    r = await L('POST', '/api/login', { username: 'pwuser1', password: 'newpassword1' }); assert.strictEqual(r.status, 429, '다시 켜도 그대로 막힘');
    run("DELETE FROM rate_hits WHERE bucket='login_user'");
    r = await L('POST', '/api/login', { username: 'pwuser1', password: 'newpassword1' }); assert.strictEqual(r.status, 200);
    console.log('✔ 요청 제한 DB 저장 (재시작 후에도 유지)');

    // TRUST_PROXY 경고: 프록시 헤더가 오면 한 번 경고하고 상태에도 보인다
    await fetch(BASE + '/api/health', { headers: { 'X-Forwarded-For': '1.2.3.4' } });
    await sleep(100); assert.ok(/TRUST_PROXY/.test(out), '콘솔 경고');

    // ---------- 5. 서버 상태 ----------
    r = await client()('GET', '/api/admin/stats'); assert.strictEqual(r.status, 401, '로그인 없이 불가');
    r = await A1('GET', '/api/admin/stats'); assert.strictEqual(r.status, 403, '개발자만');
    r = await client({ 'x-stats-token': 'wrong-token-xxxxxxxxxx' })('GET', '/api/admin/stats'); assert.strictEqual(r.status, 401);
    const S = client({ 'x-stats-token': TOKEN });
    r = await S('GET', '/api/admin/stats'); assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    for (const k of ['online', 'connections', 'queue', 'matches', 'requests', 'eventLoop', 'memory', 'db', 'backup', 'today', 'warnings']) assert.ok(k in r.data, k);
    assert.ok(r.data.requests.last60s > 5); assert.ok(r.data.db.sizeMB > 0); assert.strictEqual(r.data.db.bots, 3);
    assert.ok(r.data.backup.last && r.data.backup.last.file, '마지막 백업'); assert.strictEqual(r.data.backup.keep, 3);
    assert.ok(r.data.warnings.length >= 1, 'TRUST_PROXY 경고가 상태에도');
    r = await S('POST', '/api/admin/backup'); assert.strictEqual(r.status, 401, '토큰은 읽기 전용 상태만');
    console.log('✔ 서버 상태 (토큰 · 개발자)');

    // ---------- 7. 봇 계정 만들기 (개발자) ----------
    execFileSync(process.execPath, [path.join(__dirname, 'make-admin.js'), 'pwuser1'], { env });
    r = await A1('POST', '/api/admin/bots', { count: 0 }); assert.strictEqual(r.status, 400);
    r = await A1('POST', '/api/admin/bots', { count: 3, prefix: '1bad' }); assert.strictEqual(r.status, 400);
    r = await A1('POST', '/api/admin/bots', { count: 12, prefix: 'tbot', nicknames: ['봇_첫째', '봇_첫째'] }); assert.strictEqual(r.status, 201, JSON.stringify(r.data));
    const accs = r.data.accounts; assert.strictEqual(accs.length, 12, '가입 제한(1시간 10번)과 상관없이');
    assert.strictEqual(accs[0].username, 'tbot001'); assert.strictEqual(accs[0].nickname, '봇_첫째'); assert.notStrictEqual(accs[1].nickname, '봇_첫째', '겹치는 닉네임은 번호를 붙임');
    assert.strictEqual(accs[2].nickname, '봇_tbot003');
    r = await client()('POST', '/api/login', { username: accs[5].username, password: accs[5].password }); assert.strictEqual(r.status, 200, '만든 계정으로 로그인');
    assert.strictEqual(q("SELECT COUNT(*) n FROM users WHERE username LIKE 'tbot%' AND is_bot=1")[0].n, 12);
    r = await A1('POST', '/api/admin/bots', { count: 2, prefix: 'tbot' }); assert.strictEqual(r.data.accounts[0].username, 'tbot013', '안 쓴 번호부터');
    // 명령으로도
    const outFile = path.join(TMP, 'bots.json');
    execFileSync(process.execPath, [path.join(__dirname, 'make-bots.js'), '2', '--prefix=cli', `--out=${outFile}`], { env });
    const cli = JSON.parse(fs.readFileSync(outFile, 'utf8')); assert.strictEqual(cli.length, 2); assert.ok(cli[0].password.length >= 12);
    console.log('✔ 봇 계정 만들기 (API · 명령)');

    // ---------- 6. 봇 표시 켜고 끄기 → 순위 ----------
    const hid = q("SELECT id FROM users WHERE username='human2'")[0].id;
    r = await A2('POST', '/api/login', { username: 'pwuser1', password: 'newpassword1' });
    r = await A1('POST', `/api/admin/users/${hid}/bot`, { bot: false }); assert.strictEqual(r.status, 200);
    assert.strictEqual(q('SELECT is_bot FROM users WHERE id=?', hid)[0].is_bot, 0);
    r = await client()('GET', '/api/public/ranking?bots=1'); assert.strictEqual(r.status, 200); assert.strictEqual(r.data.bots, 2 + 12 + 2 + 2, 'aibot01 · sample7 + 만든 봇 16');
    r = await A1('POST', '/api/admin/users/999999/bot', { bot: true }); assert.strictEqual(r.status, 404);
    console.log('✔ 봇 표시 켜기 · 끄기');

    // 개발자 기능: 골드 급증 · 골드 기록 · 지금 백업 (보관 3개)
    r = await A1('GET', '/api/admin/gold-alerts'); assert.strictEqual(r.status, 200); assert.ok(Array.isArray(r.data.list));
    r = await A1('GET', `/api/admin/ledger/${hid}`); assert.strictEqual(r.status, 200);
    for (let i = 0; i < 4; i++) { r = await A1('POST', '/api/admin/backup'); assert.strictEqual(r.status, 200); await sleep(1100); }
    assert.strictEqual(bks().length, 3, '최근 3개만 남김');
    console.log('✔ 지금 백업 · 오래된 사본 정리');
    await stopServer();

    // npm run backup (서버 없이)
    execFileSync(process.execPath, [path.join(__dirname, 'backup.js')], { env });
    assert.strictEqual(bks().length, 3);

    // ---------- 8. 랭크전 매칭 ----------
    const { createPvp } = require('./pvp-core');
    const E = require('../public/js/engine.js');
    const core = createPvp({ cfg: { tickMs: 1e9, rankBase: 3, rankStep: 2, rankStepMs: 10000, rankAnyMs: 60000 }, loadDeck: () => E.defaultDeckList(), settle: g => g.uids.map(() => ({ reward: 0 })), rankScore: uid => ({ 1: 0, 2: 20, 3: 2, 4: 40, 5: 27 }[uid] || 0) });
    const t0 = Date.now(), mk = (uid, score, ago) => ({ uid, qscore: score, queuedAt: t0 - ago });
    assert.deepStrictEqual(core._rankPair([mk(1, 0, 0), mk(2, 20, 0), mk(3, 2, 0)], t0), [1, 3], '점수가 가까운 상대 (0 ↔ 2)');
    assert.strictEqual(core._rankPair([mk(1, 0, 0), mk(2, 20, 0)], t0), null, '차이 20 은 처음에는 안 됨');
    assert.strictEqual(core._rankPair([mk(1, 0, 35000), mk(2, 20, 0)], t0), null, '35초: 허용 3+2×3=9');
    assert.deepStrictEqual(core._rankPair([mk(1, 0, 61000), mk(2, 20, 0)], t0), [1, 2], '60초가 지나면 아무나');
    assert.deepStrictEqual(core._rankPair([mk(2, 20, 30000), mk(4, 40, 0), mk(5, 27, 0)], t0), [2, 5], '30초: 허용 9 → 7 차이 상대');
    // 실제 대기열: 점수가 먼 둘은 바로 안 붙고, 가까운 사람이 오면 그쪽과
    const conn = () => ({ send() {} });
    for (const uid of [1, 2, 3]) core.connect(uid, 'u' + uid, conn());
    assert.ok(core.queueJoin(1, 'rank').ok); assert.ok(core.queueJoin(2, 'rank').ok);
    assert.strictEqual(core.stateOf(1), 'queue'); assert.strictEqual(core.stateOf(2), 'queue', '0 과 20 은 대기');
    assert.ok(core.queueJoin(3, 'rank').ok);
    assert.strictEqual(core.stateOf(1), 'match'); assert.strictEqual(core.stateOf(3), 'match'); assert.strictEqual(core.stateOf(2), 'queue', '1 은 가까운 3 과');
    // 일반전은 그대로 먼저 온 순서
    for (const uid of [4, 5]) core.connect(uid, 'u' + uid, conn());
    assert.ok(core.queueJoin(4, 'normal').ok); assert.ok(core.queueJoin(5, 'normal').ok); assert.strictEqual(core.stateOf(4), 'match');
    core.shutdown && core.shutdown();
    // 랭크 점수
    process.env.DB_PATH = ':memory:';
    const pvpdb = require('./pvp-db'), dbm = require('./db');
    const id = Number(dbm.prepare("INSERT INTO users(username,pw_hash,created_at) VALUES ('rk','x',1)").run().lastInsertRowid);
    assert.strictEqual(pvpdb.rankScore(id), 0, '브론즈 3단계 0별');
    dbm.prepare('INSERT INTO rank_state(user_id,tier,div,stars,updated_at) VALUES (?,?,?,?,1)').run(id, 1, 2, 1);
    assert.strictEqual(pvpdb.rankScore(id), 9 + 3 + 1, '실버 2단계 1별 = 13');
    console.log('✔ 랭크전 매칭 (점수 차 · 기다릴수록 넓게) · 일반전은 그대로');

    console.log('\ntest-v179-ops: 모두 통과');
  } catch (e) { console.error(e); console.error(out.slice(-2500)); process.exitCode = 1; }
  finally { await stopServer().catch(() => {}); try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} process.exit(process.exitCode || 0); }
})();
