// arena.js (공용, v180) — 투기장 규칙. 서버(server/arena.js)와 화면(ui.js 의 투기장 화면)이 같은 값을 쓴다.
//  숫자를 바꾸고 싶으면 ARENA 만 고치면 된다.
//
//  흐름: 입장(골드 또는 하루 무료 1번) → 영웅 능력 3개 중 1개 → 카드 3장 중 1장 고르기 × 30번 → 상급 AI(학습 모델)와 연전
//        → 3패 또는 12승이면 끝 → 승수만큼 보상 (골드 · 가루 · 팩)
//  로그라이크: 이길 때마다 카드 3장 중 1장을 덱의 카드 하나와 바꿀 수 있다 (건너뛰어도 됨)
//             3승 · 6승 · 9승을 하면 내 특성(치트) 3개 중 1개를 받는다 (판마다 계속 적용)
//  상대: 상급 AI. AI 도 서버가 매 판 새로 드래프트한 덱을 쓰고, 내 승수가 3승 오를 때마다 특성을 1개 더 받는다
//  같은 카드 장수 제한 없음 (드래프트에서 같은 카드가 또 나오면 또 고를 수 있다)
const ARENA = {
  ENTRY: 150,                       // 입장료 (골드)
  FREE_PER_DAY: 1,                  // 하루 무료 입장 횟수 (새벽 5시에 초기화, economy.js 의 RESET_HOUR)
  MAX_WINS: 12,                     // 이만큼 이기면 끝
  MAX_LOSSES: 3,                    // 이만큼 지면 끝
  DECK_SIZE: 30,
  OPTIONS: 3,                       // 한 번에 보여 주는 카드 · 영웅 능력 · 특성 수
  // v181 투기장 전용 등급 확률 (1000분율, 합 1000). 상점 팩(700/220/65/15)보다 희귀 · 특급 · 전설이 훨씬 잘 나온다
  //  보장 차례(희귀 이상)는 희귀 · 특급 · 전설만으로 다시 나눈다 → 희귀 54.5% · 특급 27.3% · 전설 18.2%
  RATES: { '일반': 450, '희귀': 300, '특급': 150, '전설': 100 },
  // v181 드래프트에 나오는 카드: 일반 카드 + 모험 전용 + 보스 전용 + 학사모(보상 전용) 전부. 직접 만든 카드만 뺀다
  POOL_SCOPES: ['normal', 'adventure', 'boss'],
  POOL_UNLOCK: true,
  GUARANTEE_PICKS: [1, 10, 20, 30], // 이 번째 고르기는 희귀 이상만 (1부터 셈)
  GUARANTEE_MIN: '희귀',
  SWAP_MIN: '희귀',                 // 이긴 뒤 보여 주는 교체 카드의 최소 등급
  BUFF_EVERY: 3,                    // 이 승수마다 내 특성 1개 (3 · 6 · 9승)
  AI_CHEATS_PER_WIN: 1,             // v182 내 승수 1마다 AI 특성 +1 (0승 0개 · 1승 1개 · … · 11승 11개)
  // v182 AI 덱 등급 확률: 기본 RATES 에서 내 승수 1마다 이만큼 옮긴다 (합은 그대로 1000)
  //  0승 45/30/15/10% → 6승 24/33/24/19% → 11승 6.5/35.5/31.5/26.5%
  AI_RATE_STEP: { '일반': -35, '희귀': 5, '특급': 15, '전설': 15 },
  // 끝났을 때 승수별 보상. packs = 그 자리에서 열어 주는 카드 팩 (상점 팩과 같은 규칙 · 천장 포함)
  REWARDS: [
    { gold: 0,    dust: 20, packs: 1 },   // 0승
    { gold: 0,    dust: 30, packs: 1 },   // 1승
    { gold: 0,    dust: 40, packs: 1 },   // 2승
    { gold: 150,  dust: 0,  packs: 1 },   // 3승 (입장료 본전)
    { gold: 180,  dust: 0,  packs: 1 },
    { gold: 210,  dust: 0,  packs: 1 },
    { gold: 300,  dust: 0,  packs: 1 },   // 6승
    { gold: 340,  dust: 0,  packs: 1 },
    { gold: 400,  dust: 0,  packs: 1 },
    { gold: 500,  dust: 0,  packs: 2 },   // 9승
    { gold: 600,  dust: 0,  packs: 2 },
    { gold: 750,  dust: 0,  packs: 2 },
    { gold: 1000, dust: 0,  packs: 3 },   // 12승
  ],
  HALL_KEEP: 30,                    // 12승 덱 공개 목록에 보여 주는 수
  BUFF_EXCLUDE: ['bloodHeal', 'frostArmor', 'unholyCorpse'],   // 룬 카드가 있어야 효과가 있는 특성은 내 특성 후보에서 뺀다
};

// ---- 브라우저 · Node 양쪽에서 엔진 · 상점 · 치트 규칙을 쓴다 ----
const ArenaDeps = (() => {
  if (typeof window === 'undefined' && typeof module !== 'undefined' && typeof require === 'function') {
    const E = require('./engine.js'); if (typeof globalThis.CARD_POOL === 'undefined') globalThis.CARD_POOL = E.CARD_POOL;
    const S = require('./shop.js'), C = require('./cheats.js');
    return { CARD_POOL: E.CARD_POOL, HERO_POWERS: E.HERO_POWERS, HERO_POWER_IDS: E.HERO_POWER_IDS, SHOP: S.SHOP, shopCardOk: S.shopCardOk, CHEATS: C.CHEATS, cheatValue: C.cheatValue };
  }
  return { CARD_POOL, HERO_POWERS, HERO_POWER_IDS, SHOP, shopCardOk, CHEATS, cheatValue };
})();
const ARENA_RARITIES = ['일반', '희귀', '특급', '전설'];

// rng(n) → 0 이상 n 미만의 정수 (서버는 crypto.randomInt, 테스트는 시드 난수)
const arenaShuffle = (a, rng) => { for (let i = a.length - 1; i > 0; i--) { const j = rng(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// 드래프트에 나오는 카드 (v181: 일반 + 모험 전용 + 보스 전용 + 학사모. 직접 만든 카드는 제외)
const arenaCardOk = c => !!(c && c.type && !c.custom && ARENA.POOL_SCOPES.includes(c.scope || 'normal') && (ARENA.POOL_UNLOCK || !c.unlock));
let arenaPoolCache = null;
function arenaPool() {
  if (arenaPoolCache && arenaPoolCache.src === ArenaDeps.CARD_POOL && arenaPoolCache.n === ArenaDeps.CARD_POOL.length) return arenaPoolCache.by;
  const by = {}; ARENA_RARITIES.forEach(r => { by[r] = []; });
  for (const c of ArenaDeps.CARD_POOL) if (by[c.rarity] && arenaCardOk(c)) by[c.rarity].push(c);
  arenaPoolCache = { src: ArenaDeps.CARD_POOL, n: ArenaDeps.CARD_POOL.length, by };
  return by;
}
// AI 덱 등급 확률 (내 승수에 따라). 반환 {일반, 희귀, 특급, 전설} 1000분율
function arenaAiRates(wins) {
  const w = Math.max(0, Math.min(ARENA.MAX_WINS, wins | 0)), out = {};
  for (const r of ARENA_RARITIES) out[r] = Math.max(0, ARENA.RATES[r] + (ARENA.AI_RATE_STEP[r] || 0) * w);
  return out;
}
function arenaRarity(rng, min, rates = ARENA.RATES) {
  const list = ARENA_RARITIES.slice(min ? ARENA_RARITIES.indexOf(min) : 0).filter(r => arenaPool()[r].length && rates[r] > 0);
  const total = list.reduce((s, r) => s + rates[r], 0);
  let x = rng(total);
  for (const r of list) { if (x < rates[r]) return r; x -= rates[r]; }
  return list[list.length - 1];
}
// 한 등급에서 서로 다른 카드 OPTIONS 장 (카드 이름 배열)
function arenaCardsOf(rarity, rng, n = ARENA.OPTIONS) {
  const pool = arenaPool()[rarity].slice();
  return arenaShuffle(pool, rng).slice(0, n).map(c => c.name);
}
// pickNo 번째(1부터) 고르기의 후보 3장. 3장 모두 같은 등급
function arenaOffer(pickNo, rng, rates) {
  const min = ARENA.GUARANTEE_PICKS.includes(pickNo) ? ARENA.GUARANTEE_MIN : null;
  return arenaCardsOf(arenaRarity(rng, min, rates), rng);
}
// 이긴 뒤 바꿀 수 있는 카드 3장 (희귀 이상)
const arenaSwapOffer = rng => arenaCardsOf(arenaRarity(rng, ARENA.SWAP_MIN), rng);
// 영웅 능력 후보 3개 (id)
const arenaHeroOptions = rng => arenaShuffle(ArenaDeps.HERO_POWER_IDS.slice(), rng).slice(0, ARENA.OPTIONS);

// ---- AI 드래프트: 마나 곡선 틀(엔진의 AI 랜덤 덱과 비슷)에서 가장 모자란 비용을 고르고, 같으면 높은 등급 ----
const ARENA_AI_CURVE = { 1: 4, 2: 6, 3: 6, 4: 5, 5: 4, 6: 3, 7: 2 };   // 7 = 7 이상. 합 30
const arenaCostKey = c => Math.max(1, Math.min(7, c.cost | 0));
function arenaAutoPick(options, deck) {
  const byName = n => ArenaDeps.CARD_POOL.find(c => c.name === n);
  const have = {}; deck.forEach(n => { const c = byName(n); if (c) { const k = arenaCostKey(c); have[k] = (have[k] || 0) + 1; } });
  const minions = deck.filter(n => { const c = byName(n); return c && c.type === 'minion'; }).length;
  let best = 0, bestScore = -Infinity;
  options.forEach((n, i) => {
    const c = byName(n); if (!c) return;
    const k = arenaCostKey(c), need = (ARENA_AI_CURVE[k] || 0) - (have[k] || 0);
    let score = need * 10 + ARENA_RARITIES.indexOf(c.rarity) * 3;
    if (c.type === 'minion' && minions < deck.length * 0.6) score += 4;   // 하수인이 너무 적지 않게
    if (score > bestScore) { bestScore = score; best = i; }
  });
  return best;
}
// AI 덱: 매 판 새로 드래프트 (후보는 무작위, 3장 중 고르는 건 마나 곡선 기준). wins = 내 승수 → 등급 확률이 오른다
function arenaAiDeck(rng, wins = 0) {
  const deck = [], rates = arenaAiRates(wins);
  for (let p = 1; p <= ARENA.DECK_SIZE; p++) { const o = arenaOffer(p, rng, rates); deck.push(o[arenaAutoPick(o, deck)]); }
  return deck;
}
const arenaAiCheatCount = wins => Math.max(0, wins | 0) * ARENA.AI_CHEATS_PER_WIN;

// ---- 내 특성 (배팅 치트를 내 편으로) ----
//  보스 전용 · 양쪽 규칙(global)은 빼고, 이미 가진 것 · 같은 group 은 안 나온다
function arenaBuffPool(owned) {
  const have = new Set(owned || []);
  const groups = new Set(ArenaDeps.CHEATS.filter(c => have.has(c.id) && c.group).map(c => c.group));
  return ArenaDeps.CHEATS.filter(c => !c.bossOnly && !c.global && !ARENA.BUFF_EXCLUDE.includes(c.id) && !have.has(c.id) && !(c.group && groups.has(c.group)));
}
const arenaBuffOptions = (owned, rng) => arenaShuffle(arenaBuffPool(owned).map(c => c.id), rng).slice(0, ARENA.OPTIONS);
// 특성 id 목록 → 엔진 mods {id: 값}
function arenaMods(ids) {
  const m = {};
  for (const id of ids || []) { const c = ArenaDeps.CHEATS.find(x => x.id === id); if (c) m[c.id] = ArenaDeps.cheatValue(c, 0); }
  return m;
}
// 특성 id → 화면에 보여 줄 {id, icon, name, desc}
function arenaCheatInfo(id) {
  const c = ArenaDeps.CHEATS.find(x => x.id === id); if (!c) return { id, icon: '✦', name: id, desc: '' };
  const v = ArenaDeps.cheatValue(c, 0); return { id: c.id, icon: c.icon || '✦', name: c.name, desc: c.desc(v) };
}
// 이긴 뒤 고를 것들 (차례대로): 3·6·9승이면 특성 먼저, 그다음 카드 교체
function arenaAfterWin(wins, buffs, rng) {
  const out = [];
  if (wins > 0 && wins % ARENA.BUFF_EVERY === 0 && wins < ARENA.MAX_WINS) {
    const opts = arenaBuffOptions(buffs, rng); if (opts.length) out.push({ kind: 'buff', options: opts });
  }
  if (wins < ARENA.MAX_WINS) out.push({ kind: 'swap', cards: arenaSwapOffer(rng) });
  return out;
}
// 등급 확률표 (%) — 보통 차례 · 보장 차례. 화면에 공개
function arenaRateTable(rates = ARENA.RATES) {
  const tot = ARENA_RARITIES.reduce((s, r) => s + rates[r], 0), g = ARENA_RARITIES.slice(ARENA_RARITIES.indexOf(ARENA.GUARANTEE_MIN));
  const gt = g.reduce((s, r) => s + rates[r], 0), pct = (a, b) => Math.round(a / b * 1000) / 10;
  return ARENA_RARITIES.map(r => ({ rarity: r, normal: pct(rates[r], tot), guarantee: g.includes(r) ? pct(rates[r], gt) : 0, cards: arenaPool()[r].length }));
}
const arenaReward = wins => ARENA.REWARDS[Math.max(0, Math.min(ARENA.REWARDS.length - 1, wins | 0))];
const arenaRewardText = r => [r.gold ? `${r.gold}골드` : '', r.dust ? `가루 ${r.dust}` : '', r.packs ? `카드 팩 ${r.packs}개` : ''].filter(Boolean).join(' · ');

// 마나 곡선 (덱 → {1:n, …, 7:n}). 7 = 7 이상
function arenaCurve(deck) {
  const out = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0 };
  for (const n of deck || []) { const c = ArenaDeps.CARD_POOL.find(x => x.name === n); if (c) out[c.cost >= 7 ? 7 : Math.max(1, c.cost | 0)]++; }
  return out;
}

if (typeof module !== 'undefined') {
  module.exports = { ARENA, ARENA_RARITIES, arenaPool, arenaCardOk, arenaRateTable, arenaAiRates, arenaOffer, arenaSwapOffer, arenaHeroOptions, arenaAutoPick, arenaAiDeck, arenaAiCheatCount,
    arenaBuffPool, arenaBuffOptions, arenaMods, arenaCheatInfo, arenaAfterWin, arenaReward, arenaRewardText, arenaCurve };
}
