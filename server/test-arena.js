// test-arena.js — v180 투기장 (입장 · 드래프트 · 판 번호 · 승패 · 이긴 뒤 고르기 · 무효 판 = 패배 · 보상 · 순위)
//  실제 서버(index.js)를 임시 DB 로 띄워서 HTTP 로 확인한다
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const A = require(path.join(__dirname, '..', 'public', 'js', 'arena.js'));
const { ARENA } = A;

// ---- 규칙 (서버 없이) ----
{
  let seed = 7; const rng = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let p = 1; p <= 30; p++) {
    const o = A.arenaOffer(p, rng), cards = o.map(n => A.arenaPool && Object.values(A.arenaPool()).flat().find(c => c.name === n));
    assert.strictEqual(o.length, 3); assert.strictEqual(new Set(o).size, 3, '후보 3장은 서로 다름');
    assert.ok(cards.every(Boolean), '드래프트 풀의 카드만'); assert.strictEqual(new Set(cards.map(c => c.rarity)).size, 1, '3장은 같은 등급');
    if (ARENA.GUARANTEE_PICKS.includes(p)) assert.ok(cards[0].rarity !== '일반', `${p}번째는 희귀 이상`);
  }
  const d = A.arenaAiDeck(rng); assert.strictEqual(d.length, 30);
  assert.deepStrictEqual([0, 1, 2, 3, 6, 11].map(A.arenaAiCheatCount), [0, 1, 2, 3, 6, 11], '이길 때마다 AI 특성 +1');
  for (let w = 0; w <= 11; w++) { const r = A.arenaAiRates(w); assert.strictEqual(Object.values(r).reduce((a, b) => a + b, 0), 1000, '합 1000'); }
  assert.ok(A.arenaAiRates(11)['전설'] > A.arenaAiRates(6)['전설'] && A.arenaAiRates(6)['전설'] > A.arenaAiRates(0)['전설'], '승수가 오를수록 전설 비율 ↑');
  assert.ok(A.arenaAiRates(11)['일반'] < A.arenaAiRates(0)['일반'], '일반 비율 ↓');
  { const legends = w => { let n = 0; for (let k = 0; k < 40; k++) n += A.arenaAiDeck(rng, w).filter(x => Object.values(A.arenaPool()).flat().find(c => c.name === x).rarity === '전설').length; return n / 40; };
    const l0 = legends(0), l11 = legends(11); assert.ok(l11 > l0 * 1.6, `11승 AI 덱 전설 ${l11} > 0승 ${l0}`); }
  const b = A.arenaBuffOptions(['startMana'], rng); assert.strictEqual(b.length, 3); assert.ok(!b.includes('manaBonus') && !b.includes('startMana'), '같은 group · 가진 특성은 안 나옴');
  assert.deepStrictEqual(A.arenaAfterWin(1, [], rng).map(x => x.kind), ['swap']);
  assert.deepStrictEqual(A.arenaAfterWin(3, [], rng).map(x => x.kind), ['buff', 'swap']);
  assert.deepStrictEqual(A.arenaMods(['hp', 'buff']), { hp: 30, buff: 1 });
  assert.strictEqual(ARENA.REWARDS.length, ARENA.MAX_WINS + 1);
  { const all = Object.values(A.arenaPool()).flat();                                  // v181 모험 · 보스 카드 포함 · 직접 만든 카드 제외
    assert.ok(all.some(c => c.scope === 'adventure') && all.some(c => c.scope === 'boss') && all.some(c => c.unlock), '모험 전용 · 보스 전용 · 학사모 포함');
    assert.ok(!all.some(c => c.custom), '직접 만든 카드 제외');
    const t = A.arenaRateTable(); assert.strictEqual(Math.round(t.reduce((s, x) => s + x.normal, 0)), 100); assert.strictEqual(t[0].guarantee, 0);
    const cnt = {}; let r = 12345; const rng2 = n => { r = (r * 1103515245 + 12345) % 2147483648; return r % n; };
    for (let i = 0; i < 20000; i++) { const o = A.arenaOffer(2, rng2), c = all.find(x => x.name === o[0]); cnt[c.rarity] = (cnt[c.rarity] || 0) + 1; }
    assert.ok(Math.abs(cnt['전설'] / 20000 - ARENA.RATES['전설'] / 1000) < 0.015, '전설 확률 ' + cnt['전설'] / 20000); }
  console.log('✔ 투기장 규칙 (후보 · 보장 등급 · AI 덱 · AI 특성 수 · 내 특성 · 이긴 뒤 고르기)');
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cd180a-'));
const DB = path.join(TMP, 'game.db');
const PORT = 3800 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const MIN_WIN = 300;
const env = { ...process.env, PORT: String(PORT), DB_PATH: DB, AI_MIN_WIN_MS: String(MIN_WIN), BACKUP_HOURS: '0', NODE_NO_WARNINGS: '1' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
function client() {
  let cookie = '';
  return async (method, url, body) => {
    const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
}
const rows = q => JSON.parse(execFileSync(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(${JSON.stringify(DB)});console.log(JSON.stringify(d.prepare(${JSON.stringify(q)}).all()))`], { env }).toString());
const run1 = q => execFileSync(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(${JSON.stringify(DB)});d.exec(${JSON.stringify(q)})`], { env });

async function draft(C) {
  let r = await C('POST', '/api/arena/hero', { index: 1 }); assert.strictEqual(r.status, 200); assert.strictEqual(r.data.run.phase, 'draft');
  const picked = [];
  for (let i = 0; i < 30; i++) { const o = r.data.run.offer; picked.push(o[i % 3]); r = await C('POST', '/api/arena/pick', { index: i % 3 }); assert.strictEqual(r.status, 200); }
  assert.strictEqual(r.data.run.phase, 'ready'); assert.deepStrictEqual(r.data.run.deck, picked);
  return r;
}
async function play(C, winner) {
  let r = await C('POST', '/api/arena/start', {}); assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  const id = r.data.id;
  if (winner === 'me') await sleep(MIN_WIN + 30);
  r = await C('POST', '/api/arena/finish', { id, winner }); assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  return { r, id };
}

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(BASE + '/api/health')).ok) break; } catch (_) {} await sleep(100); }
    const C = client();
    let r = await C('GET', '/api/arena'); assert.strictEqual(r.status, 401, '로그인 필요');
    r = await C('POST', '/api/signup', { username: 'arena180', nickname: '투기장왕', password: 'password123' }); assert.strictEqual(r.status, 201);
    r = await C('GET', '/api/arena'); assert.strictEqual(r.status, 200); assert.strictEqual(r.data.run, null); assert.strictEqual(r.data.free, 1); assert.strictEqual(r.data.wallet.gold, 100);

    // ---- 입장: 골드 부족 → 무료 입장 ----
    r = await C('POST', '/api/arena/enter', {}); assert.strictEqual(r.status, 400, '100골드로는 150골드 입장 불가');
    r = await C('POST', '/api/arena/enter', { free: true }); assert.strictEqual(r.status, 200); assert.strictEqual(r.data.free, 0); assert.strictEqual(r.data.wallet.gold, 100, '무료 입장은 골드 그대로');
    assert.strictEqual(r.data.run.phase, 'hero'); assert.strictEqual(r.data.run.heroOptions.length, 3);
    r = await C('POST', '/api/arena/enter', { free: true }); assert.strictEqual(r.status, 409, '런은 하나만');
    r = await C('POST', '/api/arena/pick', { index: 0 }); assert.strictEqual(r.status, 409, '영웅 능력 먼저');
    r = await C('POST', '/api/arena/start', {}); assert.strictEqual(r.status, 409, '드래프트 전에는 대전 불가');
    const heroOpts = r.data.run ? r.data.run.heroOptions : (await C('GET', '/api/arena')).data.run.heroOptions;
    r = await draft(C); assert.strictEqual(r.data.run.hero, heroOpts[1]);
    r = await C('POST', '/api/arena/pick', { index: 0 }); assert.strictEqual(r.status, 409, '30장 뒤에는 못 고름');
    console.log('✔ 입장 (무료 · 골드 부족) · 영웅 능력 · 30장 드래프트');

    // ---- 판 시작 · 정산 ----
    r = await C('POST', '/api/arena/start', {}); assert.strictEqual(r.status, 200);
    const t1 = r.data.id; assert.strictEqual(r.data.me.deck.length, 30); assert.strictEqual(r.data.ai.deck.length, 30); assert.deepStrictEqual(r.data.ai.cheats, [], '0승: AI 특성 없음');
    assert.strictEqual(r.data.run.phase, 'match');
    r = await C('POST', '/api/ai/finish', { id: t1, winner: 'me' }); assert.strictEqual(r.status, 400, '투기장 판은 AI 대전 정산으로 못 보냄');
    r = await C('POST', '/api/arena/finish', { id: t1, winner: 'me' }); assert.strictEqual(r.status, 425, '너무 빨리 끝난 승리');
    await sleep(MIN_WIN + 30);
    r = await C('POST', '/api/arena/finish', { id: t1, winner: 'me' }); assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.run.wins, 1); assert.strictEqual(r.data.run.phase, 'choice'); assert.strictEqual(r.data.run.pending.kind, 'swap');
    r = await C('POST', '/api/arena/finish', { id: t1, winner: 'me' }); assert.strictEqual(r.status, 409, '한 판 한 번');
    r = await C('POST', '/api/arena/start', {}); assert.strictEqual(r.status, 409, '고르기를 끝내야 다음 판');
    // 퀘스트 · 도감: 투기장 판 번호로 기록
    let sv = await C('GET', '/api/save');
    r = await C('POST', '/api/quests/report', { stats: { games: 1 }, rev: sv.data.wallet.rev, beaten: [], ref: 'ai:' + t1 }); assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    // 카드 교체
    const swap = (await C('GET', '/api/arena')).data.run.pending.cards;
    r = await C('POST', '/api/arena/choose', { index: 0 }); assert.strictEqual(r.status, 400, '바꿀 덱 칸이 없으면 거부');
    r = await C('POST', '/api/arena/choose', { index: 2, replace: 5 }); assert.strictEqual(r.status, 200); assert.strictEqual(r.data.run.deck[5], swap[2]); assert.strictEqual(r.data.run.phase, 'ready');
    console.log('✔ 판 번호 · 최소 시간 · 한 번만 · AI 정산 거부 · 퀘스트 기록 · 카드 교체');

    // ---- 2승(교체 건너뛰기) · 3승 → 특성 먼저, 그다음 교체 ----
    ({ r } = await play(C, 'me')); assert.strictEqual(r.data.run.wins, 2);
    r = await C('POST', '/api/arena/choose', { index: -1 }); assert.strictEqual(r.status, 200, '교체 건너뛰기');
    ({ r } = await play(C, 'me')); assert.strictEqual(r.data.run.wins, 3); assert.strictEqual(r.data.run.pending.kind, 'buff'); assert.strictEqual(r.data.run.pendingLeft, 2);
    r = await C('POST', '/api/arena/choose', { index: -1 }); assert.strictEqual(r.status, 400, '특성은 건너뛸 수 없음');
    const buff = (await C('GET', '/api/arena')).data.run.pending.options[1];
    r = await C('POST', '/api/arena/choose', { index: 1 }); assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.data.run.buffs, [buff]); assert.strictEqual(r.data.run.pending.kind, 'swap');
    r = await C('POST', '/api/arena/choose', { index: -1 }); assert.strictEqual(r.data.run.phase, 'ready');
    r = await C('POST', '/api/arena/start', {}); assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.ai.cheats.length, 3, '3승: AI 특성 3개'); assert.strictEqual(r.data.run.nextAiRates['전설'], 100 + 15 * 3); assert.ok(buff in r.data.me.mods, '내 특성이 내 mods 로');
    const t4 = r.data.id;
    assert.deepStrictEqual(JSON.parse(rows(`SELECT cheats_json FROM ai_matches WHERE id='${t4}'`)[0].cheats_json), r.data.ai.cheats, '판 번호에 AI 특성 기록 (도감 검사용)');
    console.log('✔ 3승 특성 · 교체 건너뛰기 · AI 특성 수 · 내 mods');

    // ---- 판 도중 새로고침(/api/save) = 패배 ----
    await C('GET', '/api/save');
    r = await C('GET', '/api/arena'); assert.strictEqual(r.data.run.losses, 1, '무효가 된 판은 패배'); assert.strictEqual(r.data.run.phase, 'ready'); assert.ok(r.data.forfeit);
    // 다른 AI 판을 시작해도 패배
    r = await C('POST', '/api/arena/start', {}); const t5 = r.data.id;
    r = await C('POST', '/api/ai/start', { difficulty: 'normal2', mode: 'normal' }); assert.strictEqual(r.status, 200);
    r = await C('POST', '/api/arena/finish', { id: t5, winner: 'me' }); assert.strictEqual(r.status, 409, '무효가 된 판은 못 이김');
    r = await C('GET', '/api/arena'); assert.strictEqual(r.data.run.losses, 2);
    // 무승부는 승패 그대로
    ({ r } = await play(C, 'draw')); assert.strictEqual(r.data.run.wins, 3); assert.strictEqual(r.data.run.losses, 2); assert.strictEqual(r.data.run.phase, 'ready');
    console.log('✔ 새로고침 · 다른 AI 판 = 패배 · 무승부');

    // ---- 3패 → 끝 · 3승 보상 (150골드 + 팩 1개) ----
    const goldBefore = (await C('GET', '/api/arena')).data.wallet.gold;
    const colBefore = rows("SELECT COALESCE(SUM(count),0) AS n FROM collection c JOIN users u ON u.id=c.user_id WHERE u.username='arena180'")[0].n;
    ({ r } = await play(C, 'opp'));
    assert.ok(r.data.ended, '3패면 끝'); assert.strictEqual(r.data.run, null); assert.strictEqual(r.data.ended.wins, 3);
    assert.strictEqual(r.data.ended.reward.gold, ARENA.REWARDS[3].gold); assert.strictEqual(r.data.ended.reward.packs.length, ARENA.REWARDS[3].packs); assert.strictEqual(r.data.ended.reward.packs[0].length, 5);
    assert.strictEqual(r.data.wallet.gold, goldBefore + ARENA.REWARDS[3].gold);
    const colAfter = rows("SELECT COALESCE(SUM(count),0) AS n FROM collection c JOIN users u ON u.id=c.user_id WHERE u.username='arena180'")[0].n;
    assert.strictEqual(colAfter - colBefore, 5, '팩 카드가 컬렉션에');
    assert.strictEqual(r.data.stats.runs, 1); assert.strictEqual(r.data.stats.best, 3);
    assert.ok(rows("SELECT 1 FROM gold_ledger WHERE reason='arena_reward'").length === 1);
    console.log('✔ 3패 종료 · 보상 (골드 · 팩) · 기록');

    // ---- 골드 입장 · 그만두기 (0승 보상: 가루 + 팩) ----
    r = await C('POST', '/api/arena/enter', { free: true }); assert.strictEqual(r.status, 400, '오늘 무료 입장은 끝');
    run1("UPDATE wallets SET gold=1000 WHERE user_id=(SELECT id FROM users WHERE username='arena180')");
    r = await C('POST', '/api/arena/enter', {}); assert.strictEqual(r.status, 200); assert.strictEqual(r.data.wallet.gold, 1000 - ARENA.ENTRY);
    assert.strictEqual(rows("SELECT delta FROM gold_ledger WHERE reason='arena_entry'")[0].delta, -ARENA.ENTRY);
    const dust0 = rows("SELECT dust FROM player_progress p JOIN users u ON u.id=p.user_id WHERE u.username='arena180'")[0].dust;
    r = await C('POST', '/api/arena/retire', {}); assert.strictEqual(r.status, 200); assert.ok(r.data.ended.retired); assert.strictEqual(r.data.ended.wins, 0);
    const dust1 = rows("SELECT dust FROM player_progress p JOIN users u ON u.id=p.user_id WHERE u.username='arena180'")[0].dust;
    assert.strictEqual(dust1 - dust0, ARENA.REWARDS[0].dust, '0승 보상 가루');
    r = await C('POST', '/api/arena/retire', {}); assert.strictEqual(r.status, 409);
    console.log('✔ 골드 입장 · 하루 무료 1번 · 그만두기 (가루)');

    // ---- 12승 → 끝 · 공개 순위 · 12승 덱 ----
    const B = client();
    await B('POST', '/api/signup', { username: 'arena12', nickname: '열두승', password: 'password123' });
    await B('POST', '/api/arena/enter', { free: true }); await draft(B);
    for (let w = 1; w <= 12; w++) {
      ({ r } = await play(B, 'me'));
      if (w < 12) { while (r.data.run.phase === 'choice') r = await B('POST', '/api/arena/choose', r.data.run.pending.kind === 'buff' ? { index: 0 } : { index: -1 }); }
    }
    assert.ok(r.data.ended); assert.strictEqual(r.data.ended.wins, 12); assert.strictEqual(r.data.ended.reward.gold, ARENA.REWARDS[12].gold); assert.strictEqual(r.data.ended.reward.packs.length, 3);
    assert.strictEqual(rows("SELECT buffs_json FROM arena_history WHERE wins=12").map(x => JSON.parse(x.buffs_json).length)[0], 3, '3·6·9승 특성 3개');
    const P = await fetch(BASE + '/api/public/arena').then(x => x.json());
    assert.strictEqual(P.rows[0].name, '열두승'); assert.strictEqual(P.rows[0].best, 12); assert.strictEqual(P.rows[1].name, '투기장왕'); assert.strictEqual(P.rows[1].runs, 2);
    assert.strictEqual(P.hall.length, 1); assert.strictEqual(P.hall[0].deck.length, 30); assert.ok(P.hall[0].heroName && P.hall[0].buffs.length === 3 && P.hall[0].buffs[0].name);
    console.log('✔ 12승 종료 · 공개 순위 · 12승 덱');

    console.log('\ntest-arena: 모두 통과');
  } catch (e) { console.error(e); console.error('--- 서버 출력 ---\n' + out.slice(-3000)); process.exitCode = 1; }
  finally { srv.kill(); try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} }
})();
