// test-ranking-normal.js — v178 일반전 순위 (승수 순 · 승률 순) · 봇 표시/빼기 · 공개 API (임시 DB)
process.env.DB_PATH = ':memory:';
const assert = require('assert');
const http = require('http');
const express = require('express');
const db = require('./db');
const pvpdb = require('./pvp-db');

const mk = (name, nick, bot = 0) => Number(db.prepare('INSERT INTO users(username,pw_hash,created_at,nickname,is_bot) VALUES (?,?,?,?,?)').run(name, 'x', Date.now(), nick || name, bot).lastInsertRowid);   // v179 봇 표시 = is_bot
let mid = 0;
const game = (a, b, winner, { ranked = 0, friendly = 0, reason = 'normal' } = {}) => db.prepare('INSERT INTO pvp_matches(match_id,p0,p1,winner,reason,turns,reward,day,started_at,ended_at,ranked,friendly) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
  .run('m' + (++mid), a, b, winner, reason, 10, 0, '2026-12-01', mid, mid, ranked, friendly);

const kim = mk('kim'), lee = mk('lee'), park = mk('park'), bot = mk('aibot01', '봇_졸린두부', 1), smp = mk('sample3', null, 1), old = mk('zz', '봇07_3804', 1);
// kim: 30판 21승 9패 (70%) · lee: 5판 5승 (100%, 판 수 적음) · park: 40판 26승 14패 (65%) · bot: 25판 25승
for (let i = 0; i < 21; i++) game(kim, smp, kim); for (let i = 0; i < 9; i++) game(kim, smp, smp);
for (let i = 0; i < 5; i++) game(lee, smp, lee);
for (let i = 0; i < 26; i++) game(park, smp, park); for (let i = 0; i < 14; i++) game(smp, park, smp);
for (let i = 0; i < 25; i++) game(bot, old, bot);
// 세지 않는 판: 랭크전 · 친구 대전 · 무효 · (무승부는 판 수에만)
for (let i = 0; i < 50; i++) game(lee, kim, lee, { ranked: 1 });
for (let i = 0; i < 50; i++) game(lee, kim, lee, { friendly: 1 });
game(lee, kim, null, { reason: 'void' }); game(lee, kim, null, { reason: 'turnlimit' });

// ---------- 승수 순 ----------
{ const b = pvpdb.normalBoard('wins'), by = n => b.find(x => x.username === n);
  assert.deepStrictEqual(b.slice(0, 4).map(x => x.username), ['park', 'aibot01', 'sample3', 'kim'], '승수 순: park 26 · aibot01 25 · sample3 23 · kim 21');
  assert.strictEqual(by('kim').wins, 21); assert.strictEqual(by('kim').losses, 9);
  assert.strictEqual(by('lee').wins, 5, '랭크전·친구 대전은 안 셈'); assert.strictEqual(by('lee').games, 6, '무승부는 판 수에 들어가고 무효는 빠짐');
  assert.strictEqual(by('aibot01').bot, true); assert.strictEqual(by('zz').bot, true, '옛 봇 닉네임 봇01_xxxx'); assert.strictEqual(by('kim').bot, false); }
console.log('✔ 승수 순 · 랭크전/친구 대전/무효 제외 · 봇 표시');

// ---------- 승률 순 ----------
{ const b = pvpdb.normalBoard('rate');
  assert(!b.some(x => x.username === 'lee'), `${pvpdb.RATE_MIN}판 안 된 사람(5승 0패 = 100%)은 빠짐`);
  assert.deepStrictEqual(b.filter(x => !x.bot).map(x => x.username).slice(0, 2), ['kim', 'park'], '사람 중: kim 70%(30판) > park 65%(40판)');
  assert.strictEqual(b[0].username, 'aibot01', '25승 0패 봇이 1등');
  const lo = pvpdb.wilsonLow(21, 30); assert(lo > 0.5 && lo < 0.7, '윌슨 하한 ' + lo);
  assert(pvpdb.wilsonLow(5, 5) < pvpdb.wilsonLow(21, 30) + 0.2, '판 수가 적으면 하한이 낮음'); }
console.log('✔ 승률 순: 최소 판 수 · 판 수를 반영한 승률');

// ---------- 봇 빼고 · 검색 · 랭크 순위에도 봇 표시 ----------
{ const all = pvpdb.publicNormalBoard({ sort: 'wins' }), no = pvpdb.publicNormalBoard({ sort: 'wins', bots: false });
  assert.strictEqual(all.bots, 3); assert(no.rows.every(x => !x.bot), '봇 빼기');
  assert.deepStrictEqual(no.rows.map(x => x.place), no.rows.map((_, i) => i + 1), '봇을 빼면 순위를 다시 매김');
  assert.strictEqual(pvpdb.publicNormalBoard({ sort: 'wins', q: 'pa' }).rows[0].name, 'park');
  const rate = pvpdb.publicNormalBoard({ sort: 'rate', bots: false }); assert.strictEqual(rate.tooFew, 1, 'lee 하나가 판 수 부족');
  const rk = pvpdb.publicBoard({ bots: false }); assert(rk.rows.every(x => !x.bot) && rk.total === 3, '랭크 순위도 봇 빼기 (사람 3명)');
  assert(pvpdb.publicBoard({}).rows.some(x => x.bot)); }
console.log('✔ 봇 빼고 보기 · 검색 · 랭크 순위 봇 표시');

// ---------- 공개 API ----------
(async () => {
  const app = express(); app.use('/api', require('./pvp').publicRouter);
  const srv = http.createServer(app); await new Promise(r => srv.listen(0, r));
  const get = u => new Promise((res, rej) => http.get(`http://127.0.0.1:${srv.address().port}${u}`, r => { let s = ''; r.on('data', c => s += c); r.on('end', () => res({ status: r.statusCode, data: JSON.parse(s) })); }).on('error', rej));
  let r = await get('/api/public/ranking?mode=normal&sort=rate&bots=0'); assert.strictEqual(r.status, 200); assert.strictEqual(r.data.mode, 'normal'); assert.strictEqual(r.data.sort, 'rate'); assert.strictEqual(r.data.rows[0].name, 'kim');
  r = await get('/api/public/ranking'); assert.strictEqual(r.data.mode, 'rank', '예전 주소는 그대로 랭크 순위');
  srv.close(); console.log('✔ 공개 API: mode=normal · sort · bots');
  console.log('\ntest-ranking-normal: 모두 통과');
})().catch(e => { console.error(e); process.exit(1); });
