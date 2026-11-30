// test-hard.js — v177 상급 AI (학습 모델 DQN) · 상급 배팅표 (100% 마다 치트 1개, 최대 2000% = 20개)
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const JS = path.join(__dirname, '..', 'public', 'js');
const E = require(path.join(JS, 'engine.js'));
global.CARD_POOL = E.CARD_POOL; global.HERO_POWER_IDS = E.HERO_POWER_IDS;
const C = require(path.join(JS, 'cheats.js'));
const { ECON, Economy } = require(path.join(JS, 'economy.js'));
const PV3 = require(path.join(JS, 'policy_v3.js'));
const ok = m => console.log('✔ ' + m);

// 1) 배당표
assert.deepStrictEqual(ECON.HARD_BET_TIERS, Array.from({ length: 20 }, (_, i) => (i + 1) * 100));
for (const p of ECON.HARD_BET_TIERS) assert.strictEqual(C.HARD_CHEAT_TIERS[p].count, p / 100, p + '%');
assert.strictEqual(C.cheatTable('hard'), C.HARD_CHEAT_TIERS); assert.strictEqual(C.cheatTable('normal'), C.CHEAT_TIERS);
assert.strictEqual(C.CHEAT_TIERS[500].count, 5, '중급 배당표는 그대로');
ok('상급 배당표 100%~2000% · 치트 = 배당/100 · 중급 표는 그대로');

// 2) 치트 뽑기: 개수 정확 · 중복 없음 · 보스 전용 없음 · 같은 group 하나만
for (const p of ECON.HARD_BET_TIERS) for (let k = 0; k < 20; k++) {
  const r = C.rollCheats(p, Math.random, C.HARD_CHEAT_TIERS), ids = r.list.map(c => c.id);
  assert.strictEqual(ids.length, p / 100, `${p}% → ${ids.length}개`);
  assert.strictEqual(new Set(ids).size, ids.length, '중복');
  const defs = ids.map(id => C.CHEATS.find(c => c.id === id));
  assert.ok(defs.every(d => d && !d.bossOnly), '보스 전용');
  const g = defs.filter(d => d.group).map(d => d.group); assert.strictEqual(new Set(g).size, g.length, 'group');
  assert.strictEqual(Object.keys(r.mods).length, ids.length);
}
assert.strictEqual(C.rollCheats(500).list.length, 5, '중급 rollCheats 기본값 그대로');
ok('치트 뽑기 (100%~2000% × 20번): 개수 · 중복 · 보스 전용 · 그룹');

// 3) 정산: 2000% 이기면 건 금액 + 20배
const s0 = { v: 1, gold: 1000, pool: 100, poolDay: Economy.dayKey(), bet: 0 };
const placed = Economy.placeBet(s0, 100); assert.strictEqual(placed.gold, 900);
const w = Economy.settle(placed, { difficulty: 'hard', mode: 'bet', bet: 100, payoutPct: 2000, winner: 0 });
assert.strictEqual(w.save.gold, 900 + 100 + 2000); assert.strictEqual(w.summary.net, 2000);
const l = Economy.settle(placed, { difficulty: 'hard', mode: 'bet', bet: 100, payoutPct: 2000, winner: 1 });
assert.strictEqual(l.save.gold, 900);
ok('2000% 정산: 이기면 +2000 (건 100), 지면 −100');

// 4) 모델 파일: 브라우저 추론기(policy_v3)와 호환 · 치트 20개 상대로도 끝까지 오류 없이
const file = path.join(__dirname, '..', 'public', ECON.HARD_MODEL);
assert.ok(fs.existsSync(file), '모델 파일 없음: ' + file);
const bot = PV3.make(JSON.parse(fs.readFileSync(file, 'utf8')), E.BotPlayers.rule2);
let games = 0, errors = 0, plays = 0, hardWins = 0, turns = 0, idle = 0;
for (let g = 0; g < 12; g++) {
  const roll = C.rollCheats(2000, Math.random, C.HARD_CHEAT_TIERS);
  let s = E.newGame(Math.random, { mods: [{}, roll.mods], decks: [E.buildRandomDeck(), E.buildRandomDeck()], heroPowers: [E.randomHeroPower(), E.randomHeroPower()] });
  let last = -1, played = 0;
  for (let k = 0; k < 3000 && !s.over && s.turnNo <= 200; k++) {
    const v = E.viewFor(s, s.turn), a = s.turn === 1 ? bot.decide(v) : E.BotPlayers.rule2.decide(v);
    if (s.turn === 1) { if (s.turnNo !== last) { if (last >= 0) { turns++; if (!played) idle++; } last = s.turnNo; played = 0; } if (a.type === 'PLAY_CARD') { plays++; played++; } }
    const r = E.apply(s, a, s.turn); if (!r.ok) { errors++; break; } s = r.state;
  }
  games++; if (s.over && s.winner === 1) hardWins++;
}
assert.strictEqual(errors, 0, '상급 AI 가 규칙에 안 맞는 행동');
assert.ok(plays > 0 && idle / Math.max(1, turns) < 0.5, `상급 AI 가 카드를 낸다 (카드 ${plays}장, 카드 없이 넘긴 턴 ${idle}/${turns})`);   // 치트가 많으면 판이 7턴쯤에 끝나 카드 수 자체는 적다
ok(`상급 AI(DQN) + 치트 20개 vs 중급2: ${games}판 오류 없음 · 카드 ${plays}장 · 카드 없이 넘긴 턴 ${idle}/${turns} · 상급 ${hardWins}승`);
console.log('test-hard: 모두 통과');
