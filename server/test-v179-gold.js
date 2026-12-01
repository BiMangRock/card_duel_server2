// test-v179-gold.js — v179 골드는 서버가 계산한다 (판 번호 · 정산 · 최소 시간 · 퀘스트 연결 · 골드 기록 · 급증 감지)
//  실제 서버(index.js)를 임시 DB 로 띄워서 HTTP 로 확인한다
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cd179g-'));
const DB = path.join(TMP, 'game.db');
const PORT = 3400 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const MIN_WIN = 1200;
const env = { ...process.env, PORT: String(PORT), DB_PATH: DB, AI_MIN_WIN_MS: String(MIN_WIN), BACKUP_HOURS: '0', GOLD_ALERT_ONE: '1500', GOLD_ALERT_WINDOW: '2500', NODE_NO_WARNINGS: '1' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function client() {
  let cookie = '';
  return async (method, url, body) => {
    const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
}
const sql = q => execFileSync(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(${JSON.stringify(DB)});const r=d.prepare(${JSON.stringify(q)}).all();console.log(JSON.stringify(r))`], { env: { ...env } }).toString();
const rows = q => JSON.parse(sql(q));

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(BASE + '/api/health')).ok) break; } catch (_) {} await sleep(100); }
    const A = client();
    let r = await A('POST', '/api/signup', { username: 'gold179', nickname: 'gold179', password: 'password123' }); assert.strictEqual(r.status, 201);
    r = await A('GET', '/api/save'); assert.strictEqual(r.data.wallet.gold, 100); assert.strictEqual(r.data.minWinMs, MIN_WIN);

    // ---- 화면이 골드를 못 정함 ----
    r = await A('PUT', '/api/wallet', { gold: 999999, pool: 300, poolDay: 'x', bet: 0, rev: r.data.wallet.rev });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.data.wallet.gold, 100, 'PUT /wallet 의 골드는 무시');

    // ---- 초급: 판 번호 → 이김 (최소 시간 전에는 425) ----
    r = await A('POST', '/api/ai/start', { difficulty: 'easy', mode: 'normal' }); assert.strictEqual(r.status, 200); const easy = r.data.id;
    r = await A('POST', '/api/ai/finish', { id: easy, winner: 'me' }); assert.strictEqual(r.status, 425, '너무 빨리 끝난 승리'); assert.ok(r.data.waitMs > 0 && r.data.waitMs <= MIN_WIN);
    await sleep(r.data.waitMs + 50);
    r = await A('POST', '/api/ai/finish', { id: easy, winner: 'me' }); assert.strictEqual(r.status, 200); assert.strictEqual(r.data.summary.payout, 10); assert.strictEqual(r.data.wallet.gold, 110);
    r = await A('POST', '/api/ai/finish', { id: easy, winner: 'me' }); assert.strictEqual(r.status, 409, '판 번호 하나에 정산 한 번');
    console.log('✔ 초급 정산 · 최소 시간 · 한 번만');

    // ---- 중급 일반: 보상 풀 (서버 값) ----
    r = await A('POST', '/api/ai/start', { difficulty: 'normal2', mode: 'normal' }); const pool0 = r.data.pool; assert.strictEqual(pool0, 100); const n1 = r.data.id;
    r = await A('POST', '/api/ai/finish', { id: n1, winner: 'opp' }); assert.strictEqual(r.status, 200, '진 판은 바로 끝내도 됨'); assert.strictEqual(r.data.summary.payout, 0);
    assert.strictEqual(Math.round(r.data.wallet.pool), 95, '지면 풀 ×0.95'); assert.strictEqual(r.data.wallet.gold, 110);
    console.log('✔ 일반 모드 풀');

    // ---- 배팅: 서버가 빼고 · 서버가 특성을 뽑고 · 서버가 정산 ----
    r = await A('POST', '/api/ai/start', { difficulty: 'normal2', mode: 'bet', bet: 50, tier: 400 }); assert.strictEqual(r.status, 200);
    const bet1 = r.data.id; assert.strictEqual(r.data.wallet.gold, 60, '시작할 때 배팅금 차감'); assert.strictEqual(r.data.wallet.bet, 50); assert.strictEqual(r.data.roll.list.length, 3, '400% = 특성 3개');
    const cheats1 = r.data.roll.list.map(c => c.id);
    r = await A('POST', '/api/ai/start', { difficulty: 'normal2', mode: 'bet', bet: 50, tier: 999 }); assert.strictEqual(r.status, 400, '없는 배당');
    assert.ok(rows("SELECT status FROM ai_matches WHERE id='" + bet1 + "'")[0].status === 'open', '잘못된 요청은 열린 판을 건드리지 않음 (트랜잭션 되돌림)');
    r = await A('POST', '/api/ai/start', { difficulty: 'easy', mode: 'bet', bet: 5, tier: 200 }); assert.strictEqual(r.status, 400, '초급 배팅 불가');
    r = await A('POST', '/api/ai/start', { difficulty: 'hard', mode: 'bet', bet: 1, tier: 150 }); assert.strictEqual(r.status, 400, '상급 배당표에 없는 배당');
    await sleep(MIN_WIN + 50);
    r = await A('POST', '/api/ai/finish', { id: bet1, winner: 'me' }); assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.summary.payout, 50 + 200, '이기면 건 금액 + 건 금액×400%'); assert.strictEqual(r.data.wallet.gold, 310); assert.strictEqual(r.data.wallet.bet, 0);
    console.log('✔ 배팅 차감 · 특성 · 정산');

    // ---- 퀘스트: 끝난 판 번호로 한 번만 · 도감은 그 판 특성만 ----
    r = await A('GET', '/api/save'); let rev = r.data.wallet.rev;
    r = await A('POST', '/api/quests/report', { stats: { games: 1, wins: 1 }, rev, beaten: [] }); assert.strictEqual(r.status, 400, '판 번호 없으면 거부');
    const other = ['armor', 'mirror', 'recycle2', 'hp'].find(id => !cheats1.includes(id));
    r = await A('POST', '/api/quests/report', { stats: { games: 1, wins: 0 }, rev, beaten: [...cheats1, other], ref: 'ai:' + bet1 });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.deepStrictEqual(r.data.codexNew.map(x => x.id).sort(), cheats1.slice().sort(), '이긴 판(서버 기록)의 특성만 도감에 · wins 는 서버 값');
    rev = r.data.wallet.rev;
    r = await A('POST', '/api/quests/report', { stats: { games: 1, wins: 1 }, rev, beaten: [], ref: 'ai:' + bet1 }); assert.strictEqual(r.status, 409, '같은 판 두 번 기록 불가');
    r = await A('POST', '/api/ai/start', { difficulty: 'normal', mode: 'normal' }); const open1 = r.data.id;
    r = await A('POST', '/api/quests/report', { stats: { games: 1 }, rev: r.data.wallet.rev, ref: 'ai:' + open1 }); assert.strictEqual(r.status, 400, '아직 안 끝난 판은 기록 불가');
    console.log('✔ 퀘스트 · 도감은 서버가 아는 판으로만');

    // ---- 무효: 새 판을 시작하거나 화면을 새로 열면 하던 판은 끝 (배팅금 잃음) ----
    r = await A('POST', '/api/ai/start', { difficulty: 'normal2', mode: 'bet', bet: 30, tier: 200 }); const lostBet = r.data.id; const goldAfterBet = r.data.wallet.gold;
    r = await A('GET', '/api/save'); assert.strictEqual(r.data.forfeitedBet, 30, '화면을 새로 열면 배팅 무효 안내'); assert.strictEqual(r.data.wallet.bet, 0); assert.strictEqual(r.data.wallet.gold, goldAfterBet, '배팅금은 돌아오지 않음');
    r = await A('POST', '/api/ai/finish', { id: lostBet, winner: 'me' }); assert.strictEqual(r.status, 409, '무효가 된 판은 정산 불가');
    r = await A('POST', '/api/ai/finish', { id: open1, winner: 'me' }); assert.strictEqual(r.status, 409, '새 판을 시작하면 예전 판은 무효');
    r = await A('POST', '/api/ai/finish', { id: 'f'.repeat(24), winner: 'me' }); assert.strictEqual(r.status, 404);
    r = await A('POST', '/api/ai/finish', { id: lostBet, winner: 'boss' }); assert.strictEqual(r.status, 400);
    console.log('✔ 끝나지 않은 판 무효');

    // ---- 다른 사람 판 번호는 못 씀 ----
    const B = client();
    await B('POST', '/api/signup', { username: 'gold179b', nickname: 'gold179b', password: 'password123' }); await B('GET', '/api/save');
    r = await A('POST', '/api/ai/start', { difficulty: 'easy', mode: 'normal' }); const aId = r.data.id;
    r = await B('POST', '/api/ai/finish', { id: aId, winner: 'me' }); assert.strictEqual(r.status, 404, '남의 판 번호');
    console.log('✔ 남의 판 번호 불가');

    // ---- 모험: 판 번호 + 서버가 보상 ----
    r = await A('POST', '/api/ai/start', { mode: 'adventure', bossId: 'nope' }); assert.strictEqual(r.status, 400);
    r = await A('GET', '/api/save'); const boss = (r.data.bosses || require('../public/js/adventure.js').BOSS_DEFAULT).find(b => !b.chapter) || null;
    if (boss) {
      const g0 = r.data.wallet.gold;
      r = await A('POST', '/api/ai/start', { mode: 'adventure', bossId: boss.id }); const t = r.data.id;
      r = await A('POST', '/api/ai/finish', { id: t, winner: 'me' }); assert.strictEqual(r.status, 400, '모험 승리는 clear 로');
      r = await A('POST', '/api/adventure/clear', { bossId: boss.id, ticket: t }); assert.strictEqual(r.status, 425, '모험도 최소 시간');
      await sleep(MIN_WIN + 50);
      r = await A('POST', '/api/adventure/clear', { bossId: boss.id, ticket: t }); assert.strictEqual(r.status, 200); assert.ok(r.data.gold > 0); assert.strictEqual(r.data.wallet.gold, g0 + r.data.gold); const advGold = r.data.gold;
      r = await A('POST', '/api/adventure/clear', { bossId: boss.id, ticket: t }); assert.strictEqual(r.status, 409);
      console.log('✔ 모험 보상 (서버 계산) ·', boss.id, '+' + advGold);
    } else console.log('… 자유 보스가 없어 모험 시험 건너뜀');

    // ---- 골드 기록 · 급증 감지 ----
    const uid = rows("SELECT id FROM users WHERE username='gold179'")[0].id;
    const led = rows(`SELECT delta, reason FROM gold_ledger WHERE user_id=${uid} ORDER BY id`);
    assert.ok(led.some(x => x.reason === 'ai_win' && x.delta === 10)); assert.ok(led.some(x => x.reason === 'ai_bet' && x.delta === -50)); assert.ok(led.some(x => x.reason === 'ai_bet_win' && x.delta === 250));
    const last = rows(`SELECT balance FROM gold_ledger WHERE user_id=${uid} ORDER BY id DESC LIMIT 1`)[0].balance;
    assert.strictEqual(last, rows(`SELECT gold FROM wallets WHERE user_id=${uid}`)[0].gold, '마지막 기록의 잔액 = 지갑');
    // 큰 배팅 한 번 → 급증 기록 (GOLD_ALERT_ONE=1500)
    execFileSync(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite');new DatabaseSync(${JSON.stringify(DB)}).prepare('UPDATE wallets SET gold=1000 WHERE user_id=${uid}').run()`]);
    r = await A('POST', '/api/ai/start', { difficulty: 'hard', mode: 'bet', bet: 1000, tier: 300 }); assert.strictEqual(r.status, 200, JSON.stringify(r.data)); const big = r.data.id;
    await sleep(MIN_WIN + 50);
    r = await A('POST', '/api/ai/finish', { id: big, winner: 'me' }); assert.strictEqual(r.data.summary.payout, 4000);
    const al = rows(`SELECT kind, amount FROM gold_alerts WHERE user_id=${uid}`);
    assert.ok(al.some(a => a.kind === 'one' && a.amount === 4000), JSON.stringify(al)); assert.ok(al.some(a => a.kind === 'window'));
    console.log('✔ 골드 기록 · 급증 감지 (막지는 않음)');
    console.log('\ntest-v179-gold: 모두 통과');
  } catch (e) { console.error(e); console.error(out.slice(-2000)); process.exitCode = 1; }
  finally { srv.kill(); await sleep(200); try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} }
})();
