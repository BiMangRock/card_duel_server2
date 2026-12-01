// arena.js (server, v180) — 투기장 API. 규칙 · 숫자는 public/js/arena.js (화면과 같이 씀)
//  드래프트 난수 · 입장료 · 승패 기록 · 보상은 전부 서버가 정한다. 런 상태는 DB(arena_runs)에 있어서 새로고침 · 다른 기기에서도 이어진다.
//  판 하나하나는 ai_matches 의 kind='arena' 판 번호 (AI 대전과 같은 방식: 판 번호 · 한 번만 정산 · 이긴 판 최소 시간)
//   ⚠ 승패는 AI 대전처럼 화면이 알려 준다. 판 도중 새로고침하거나 다른 AI 판을 시작하면 그 판은 패배로 센다 (배팅과 같은 규칙)
//
//  GET  /api/arena            → 내 상태 {config, free, stats, run, wallet}
//  POST /api/arena/enter      {free?}         입장 (free:true 면 오늘 무료 입장을 쓴다)
//  POST /api/arena/hero       {index}         영웅 능력 고르기
//  POST /api/arena/pick       {index}         카드 고르기 (30번)
//  POST /api/arena/start                      판 시작 → {id, me:{deck,hero,mods,buffs}, ai:{deck,hero,cheats,mods}}
//  POST /api/arena/finish     {id, winner}    판 끝 (me | opp | draw) → 런이 끝났으면 {ended:{wins,losses,reward}}
//  POST /api/arena/choose     {index, replace} 이긴 뒤 고르기 (특성: index · 카드 교체: index + 바꿀 덱 칸 replace, 건너뛰기 index:-1)
//  POST /api/arena/retire                     그만두기 (지금 승수로 보상)
//  GET  /api/public/arena     (로그인 없이)   이번 주 투기장 순위 · 12승 덱
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const db = require('./db');
const { requireAuth } = require('./auth');
const { walletOut, ensureWallet, ledger } = require('./wallet');
const { ensureCollection, collectionOf } = require('./collection');
const { openPacksTx } = require('./shop');
const progress = require('./progress');
const aimatch = require('./aimatch');
const JS = path.join(__dirname, '..', 'public', 'js');
const A = require(path.join(JS, 'arena.js'));
const { HERO_POWER_IDS, HERO_POWERS, CARD_POOL } = require(path.join(JS, 'engine.js'));
const { rollCheats, HARD_CHEAT_TIERS } = require(path.join(JS, 'cheats.js'));
const { ECON, Economy } = require(path.join(JS, 'economy.js'));
const { ARENA } = A;

const rng = n => crypto.randomInt(n);
const secureRng = () => crypto.randomInt(0, 2 ** 31) / 2 ** 31;
const MAX_AGE_MS = 6 * 3600 * 1000;                       // aimatch.js 와 같게: 이보다 오래 열린 판은 무효
const ID_RE = /^[a-f0-9]{24}$/;
const J = (s, d) => { try { const v = JSON.parse(s); return v == null ? d : v; } catch (_) { return d; } };

// ---------- DB ----------
const runRow = uid => db.prepare('SELECT * FROM arena_runs WHERE user_id=?').get(uid);
function runOf(uid) {
  const r = runRow(uid); if (!r) return null;
  return { id: r.id, entryGold: r.entry_gold, heroOpts: J(r.hero_opts, []), hero: r.hero || null, deck: J(r.deck_json, []), offer: J(r.offer_json, null),
    wins: r.wins, losses: r.losses, buffs: J(r.buffs_json, []), pending: J(r.pending_json, []), ticket: r.ticket || null, match: J(r.match_json, null), startedAt: r.started_at };
}
function saveRun(uid, r) {
  db.prepare(`UPDATE arena_runs SET hero=?, deck_json=?, offer_json=?, wins=?, losses=?, buffs_json=?, pending_json=?, ticket=?, match_json=? WHERE user_id=?`)
    .run(r.hero, JSON.stringify(r.deck), r.offer ? JSON.stringify(r.offer) : null, r.wins, r.losses, JSON.stringify(r.buffs), JSON.stringify(r.pending),
      r.ticket, r.match ? JSON.stringify(r.match) : null, uid);
}
const phaseOf = r => !r.hero ? 'hero' : r.deck.length < ARENA.DECK_SIZE ? 'draft' : r.pending.length ? 'choice' : r.ticket ? 'match' : 'ready';

function freeLeft(uid) {
  const today = Economy.dayKey(new Date()), f = db.prepare('SELECT day, used FROM arena_free WHERE user_id=?').get(uid);
  return Math.max(0, ARENA.FREE_PER_DAY - (f && f.day === today ? f.used : 0));
}
function useFree(uid) {
  const today = Economy.dayKey(new Date());
  db.prepare(`INSERT INTO arena_free(user_id,day,used) VALUES (?,?,1)
              ON CONFLICT(user_id) DO UPDATE SET used=CASE WHEN day=excluded.day THEN used+1 ELSE 1 END, day=excluded.day`).run(uid, today);
}
// 이번 주 시작 (월요일 새벽 RESET_HOUR 시, 서버 시간 기준 — economy.js 의 하루 경계와 같은 방식)
function weekStart(now = Date.now()) {
  const d = new Date(now - ECON.RESET_HOUR * 3600 * 1000), dow = (d.getDay() + 6) % 7;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow, ECON.RESET_HOUR).getTime();
}
function statsOf(uid) {
  const all = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(wins),0) AS best, COALESCE(AVG(wins),0) AS avg, COALESCE(SUM(wins>=?),0) AS twelve FROM arena_history WHERE user_id=?').get(ARENA.MAX_WINS, uid);
  const wk = db.prepare('SELECT COALESCE(MAX(wins),0) AS best, COUNT(*) AS n FROM arena_history WHERE user_id=? AND finished_at>=?').get(uid, weekStart());
  return { runs: all.n, best: all.best, avg: Math.round(all.avg * 10) / 10, twelve: all.twelve, weekBest: wk.best, weekRuns: wk.n };
}

// ---------- 런 끝내기 · 보상 ----------
//  트랜잭션 안에서 부른다. ensureCollection 은 미리 (그 함수가 자기 트랜잭션을 연다)
function finalize(uid, r, retired) {
  const rw = A.arenaReward(r.wins), now = Date.now();
  let gold = rw.gold, packs = [];
  if (rw.packs) { const o = openPacksTx(uid, rw.packs, 0); packs = o.packs.map(p => p.cards); gold += o.refund; }
  if (gold) { ensureWallet(uid); db.prepare('UPDATE wallets SET gold=gold+?, rev=rev+1, updated_at=? WHERE user_id=?').run(gold, now, uid); ledger(uid, gold, 'arena_reward', r.id); }
  if (rw.dust) { progress.rowOf(uid); db.prepare('UPDATE player_progress SET dust=dust+?, updated_at=? WHERE user_id=?').run(rw.dust, now, uid); }
  const reward = { gold, dust: rw.dust, packs };
  db.prepare(`INSERT INTO arena_history(user_id,run_id,wins,losses,retired,hero,deck_json,buffs_json,reward_json,started_at,finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(uid, r.id, r.wins, r.losses, retired ? 1 : 0, r.hero, JSON.stringify(r.deck), JSON.stringify(r.buffs), JSON.stringify(reward), r.startedAt, now);
  db.prepare('DELETE FROM arena_runs WHERE user_id=?').run(uid);
  return { wins: r.wins, losses: r.losses, retired: !!retired, reward };
}
// 진행 중이던 판이 무효가 됐으면(새로고침 · 다른 AI 판 시작 · 너무 오래됨) 패배로 센다. 반환 {run, ended}
function settleStale(uid, r) {
  if (!r || !r.ticket) return { run: r, ended: null };
  const t = db.prepare('SELECT status, started_at FROM ai_matches WHERE id=? AND user_id=?').get(r.ticket, uid);
  if (t && t.status === 'open' && Date.now() - t.started_at <= MAX_AGE_MS) return { run: r, ended: null };
  if (t && t.status === 'open') db.prepare("UPDATE ai_matches SET status='void', finished_at=? WHERE id=?").run(Date.now(), r.ticket);
  r.ticket = null; r.match = null; r.losses++;
  if (r.losses >= ARENA.MAX_LOSSES) return { run: null, ended: { ...finalize(uid, r, false), forfeit: true } };
  saveRun(uid, r);
  return { run: r, ended: null, forfeit: true };
}

// ---------- 화면에 보내는 모양 ----------
function runOut(r) {
  if (!r) return null;
  const phase = phaseOf(r);
  return { id: r.id, phase, heroOptions: r.heroOpts, hero: r.hero, deck: r.deck, pickNo: r.deck.length + 1, offer: phase === 'draft' ? r.offer : null,
    wins: r.wins, losses: r.losses, buffs: r.buffs, pending: r.pending[0] || null, pendingLeft: r.pending.length, entryGold: r.entryGold,
    nextAiCheats: A.arenaAiCheatCount(r.wins), nextAiRates: A.arenaAiRates(r.wins), nextReward: A.arenaReward(r.wins), ticket: phase === 'match' ? r.ticket : null };
}
const stateOut = (uid, r) => ({ ok: true, free: freeLeft(uid), stats: statsOf(uid), run: runOut(r), wallet: walletOut(ensureWallet(uid)) });

// 런을 읽고(무효 판 정리 포함) fn(run) 을 트랜잭션 안에서 실행. fn 이 {status, error} 를 돌려주면 되돌린다
function tx(req, res, fn) {
  const uid = req.user.id;
  ensureCollection(uid);
  db.exec('BEGIN IMMEDIATE');
  try {
    const s = settleStale(uid, runOf(uid));
    const out = fn(uid, s.run, s);
    if (out && out.error) { db.exec('ROLLBACK'); return res.status(out.status || 400).json({ error: out.error, ...(out.extra || {}) }); }
    db.exec('COMMIT');
    const ended = (out && out.ended) || s.ended;
    res.json({ ...stateOut(uid, runOf(uid)), ...(s.ended ? { ended: s.ended } : {}), ...(s.forfeit ? { forfeit: true } : {}), ...(out || {}), ...(ended ? { collection: collectionOf(uid) } : {}) });
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} console.error('arena 실패:', req.path, e); res.status(500).json({ error: '서버 오류가 났어요.' }); }
}

const router = express.Router();
router.use('/arena', requireAuth);

router.get('/arena', (req, res) => { res.set('Cache-Control', 'no-store'); tx(req, res, () => null); });

router.post('/arena/enter', (req, res) => tx(req, res, (uid, r) => {
  if (r) return { status: 409, error: '이미 진행 중인 투기장이 있어요.' };
  const wantFree = !!(req.body && req.body.free);
  let entry = 0;
  if (wantFree) { if (freeLeft(uid) <= 0) return { error: '오늘 무료 입장은 이미 썼어요.' }; useFree(uid); }
  else {
    const w = ensureWallet(uid);
    if (w.gold < ARENA.ENTRY) return { error: `골드가 부족해요. (필요 ${ARENA.ENTRY} · 보유 ${w.gold})`, extra: { wallet: walletOut(w) } };
    db.prepare('UPDATE wallets SET gold=gold-?, rev=rev+1, updated_at=? WHERE user_id=?').run(ARENA.ENTRY, Date.now(), uid);
    entry = ARENA.ENTRY;
  }
  const id = crypto.randomBytes(12).toString('hex');
  db.prepare('INSERT INTO arena_runs(user_id,id,entry_gold,hero_opts,started_at) VALUES (?,?,?,?,?)').run(uid, id, entry, JSON.stringify(A.arenaHeroOptions(rng)), Date.now());
  if (entry) ledger(uid, -entry, 'arena_entry', id);
  return null;
}));

router.post('/arena/hero', (req, res) => tx(req, res, (uid, r) => {
  if (!r || phaseOf(r) !== 'hero') return { status: 409, error: '지금은 영웅 능력을 고를 수 없어요.' };
  const i = (req.body || {}).index;
  if (!Number.isInteger(i) || !r.heroOpts[i]) return { error: '잘못된 선택이에요.' };
  r.hero = r.heroOpts[i]; r.offer = A.arenaOffer(1, rng);
  saveRun(uid, r); return null;
}));

router.post('/arena/pick', (req, res) => tx(req, res, (uid, r) => {
  if (!r || phaseOf(r) !== 'draft' || !Array.isArray(r.offer)) return { status: 409, error: '지금은 카드를 고를 수 없어요.' };
  const i = (req.body || {}).index;
  if (!Number.isInteger(i) || !r.offer[i]) return { error: '잘못된 선택이에요.' };
  r.deck.push(r.offer[i]);
  r.offer = r.deck.length < ARENA.DECK_SIZE ? A.arenaOffer(r.deck.length + 1, rng) : null;
  saveRun(uid, r); return null;
}));

router.post('/arena/start', (req, res) => {
  const uid = req.user.id;
  ensureCollection(uid);
  db.exec('BEGIN IMMEDIATE');
  try {
    const before = runOf(uid);
    if (!before || !['ready', 'match'].includes(phaseOf(before))) { db.exec('ROLLBACK'); return res.status(409).json({ error: '지금은 대전을 시작할 수 없어요.' }); }
    aimatch.voidOpen(uid);                                   // 열려 있던 AI 판(이 런의 판 포함)은 끝난 것 → 아래에서 패배로 센다
    const s = settleStale(uid, before);
    if (!s.run) { db.exec('COMMIT'); return res.json({ ...stateOut(uid, null), ended: s.ended, forfeit: true, collection: collectionOf(uid) }); }
    const r = s.run, id = crypto.randomBytes(12).toString('hex'), n = A.arenaAiCheatCount(r.wins);
    const roll = n > 0 ? rollCheats(n * 100, secureRng, HARD_CHEAT_TIERS) : { mods: {}, list: [] };
    const match = { me: { deck: r.deck.slice(), hero: r.hero, buffs: r.buffs.slice(), mods: A.arenaMods(r.buffs) },
      ai: { deck: A.arenaAiDeck(rng, r.wins), hero: HERO_POWER_IDS[rng(HERO_POWER_IDS.length)], cheats: roll.list.map(c => c.id), mods: roll.mods } };
    db.prepare("INSERT INTO ai_matches(id,user_id,kind,difficulty,cheats_json,started_at) VALUES (?,?,'arena','hard',?,?)").run(id, uid, JSON.stringify(match.ai.cheats), Date.now());
    r.ticket = id; r.match = match; saveRun(uid, r);
    db.exec('COMMIT');
    res.json({ ...stateOut(uid, runOf(uid)), ...(s.forfeit ? { forfeit: true } : {}), id, me: match.me, ai: match.ai, roll: roll.list });
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} console.error('arena/start 실패:', e); res.status(500).json({ error: '서버 오류가 났어요.' }); }
});

router.post('/arena/finish', (req, res) => {
  const uid = req.user.id, b = req.body || {};
  const winner = ['me', 'opp', 'draw'].includes(b.winner) ? b.winner : null;
  if (typeof b.id !== 'string' || !ID_RE.test(b.id) || !winner) return res.status(400).json({ error: '잘못된 요청이에요.' });
  ensureCollection(uid);
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = runOf(uid), t = db.prepare('SELECT * FROM ai_matches WHERE id=? AND user_id=?').get(b.id, uid);
    if (!t || t.kind !== 'arena') { db.exec('ROLLBACK'); return res.status(404).json({ error: '없는 판이에요.' }); }
    if (!r || r.ticket !== b.id || t.status !== 'open') { db.exec('ROLLBACK'); return res.status(409).json({ error: '이미 끝난 판이에요.', ...stateOut(uid, runOf(uid)) }); }
    if (Date.now() - t.started_at > MAX_AGE_MS) {            // 너무 오래된 판 → 무효 = 패배
      const s = settleStale(uid, r); db.exec('COMMIT');
      return res.status(410).json({ error: '너무 오래된 판이라 패배로 처리됐어요.', ...stateOut(uid, s.run), ...(s.ended ? { ended: s.ended, collection: collectionOf(uid) } : {}) });
    }
    if (winner === 'me' && !(req.user && req.user.isAdmin)) {
      const wait = t.started_at + aimatch.MIN_WIN_MS - Date.now();
      if (wait > 0) { db.exec('ROLLBACK'); return res.status(425).json({ error: '판이 너무 빨리 끝났어요. 잠시 뒤 다시 보낼게요.', waitMs: wait }); }
    }
    aimatch.closeTicket(t.id, winner, 0);
    r.ticket = null; r.match = null;
    let ended = null;
    if (winner === 'me') {
      r.wins++;
      if (r.wins >= ARENA.MAX_WINS) ended = finalize(uid, r, false);
      else r.pending = A.arenaAfterWin(r.wins, r.buffs, rng);
    } else if (winner === 'opp') {
      r.losses++;
      if (r.losses >= ARENA.MAX_LOSSES) ended = finalize(uid, r, false);
    }
    if (!ended) saveRun(uid, r);
    db.exec('COMMIT');
    res.json({ ...stateOut(uid, runOf(uid)), result: { winner, wins: r.wins, losses: r.losses }, ...(ended ? { ended, collection: collectionOf(uid) } : {}) });
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} console.error('arena/finish 실패:', e); res.status(500).json({ error: '서버 오류가 났어요.' }); }
});

router.post('/arena/choose', (req, res) => tx(req, res, (uid, r) => {
  if (!r || phaseOf(r) !== 'choice') return { status: 409, error: '지금은 고를 것이 없어요.' };
  const p = r.pending[0], b = req.body || {}, i = b.index;
  if (p.kind === 'buff') {
    if (!Number.isInteger(i) || !p.options[i]) return { error: '특성을 하나 골라 주세요.' };
    r.buffs.push(p.options[i]);
  } else if (p.kind === 'swap') {
    if (i !== -1) {
      if (!Number.isInteger(i) || !p.cards[i]) return { error: '잘못된 선택이에요.' };
      const k = b.replace;
      if (!Number.isInteger(k) || k < 0 || k >= r.deck.length) return { error: '바꿀 덱 카드를 골라 주세요.' };
      r.deck[k] = p.cards[i];
    }
  }
  r.pending.shift(); saveRun(uid, r); return null;
}));

router.post('/arena/retire', (req, res) => tx(req, res, (uid, r) => {
  if (!r) return { status: 409, error: '진행 중인 투기장이 없어요.' };
  if (r.ticket) { aimatch.closeTicket(r.ticket, 'opp', 0); r.ticket = null; r.match = null; }   // 하던 판은 진 것으로 닫는다 (승수는 그대로)
  return { ended: finalize(uid, r, true) };
}));

// ---------- 공개 순위 (로그인 없이) ----------
const nameOf = r => r.nickname || r.username;
const publicRouter = express.Router();
let pubCache = { at: 0, key: '', data: null };
publicRouter.get('/public/arena', (req, res) => {
  const bots = req.query.bots !== '0', key = String(bots);
  res.set('Cache-Control', 'public, max-age=10');
  if (pubCache.data && pubCache.key === key && Date.now() - pubCache.at < 10000) return res.json(pubCache.data);
  const ws = weekStart(), botSql = bots ? '' : ' AND u.is_bot=0';
  const rows = db.prepare(`SELECT u.username, u.nickname, u.is_bot AS bot, MAX(h.wins) AS best, COUNT(*) AS runs, AVG(h.wins) AS avg, MIN(CASE WHEN h.wins>=? THEN h.finished_at END) AS firstTwelve,
                                  MIN(h.finished_at) AS firstAt
                           FROM arena_history h JOIN users u ON u.id=h.user_id WHERE h.finished_at>=?${botSql}
                           GROUP BY h.user_id ORDER BY best DESC, avg DESC, firstAt ASC LIMIT 100`).all(ARENA.MAX_WINS, ws)
    .map((x, i) => ({ place: i + 1, name: nameOf(x), bot: !!x.bot, best: x.best, runs: x.runs, avg: Math.round(x.avg * 10) / 10 }));
  const hall = db.prepare(`SELECT u.username, u.nickname, u.is_bot AS bot, h.hero, h.deck_json, h.buffs_json, h.finished_at FROM arena_history h JOIN users u ON u.id=h.user_id
                           WHERE h.wins>=?${botSql} ORDER BY h.finished_at DESC LIMIT ?`).all(ARENA.MAX_WINS, ARENA.HALL_KEEP)
    .map(x => {
      const h = HERO_POWERS[x.hero], cost = n => { const c = CARD_POOL.find(k => k.name === n); return c ? c.cost : 99; };
      return { name: nameOf(x), bot: !!x.bot, hero: x.hero, heroName: h ? `${h.icon} ${h.name}` : '', at: x.finished_at,
        deck: J(x.deck_json, []).slice().sort((a, b) => cost(a) - cost(b) || a.localeCompare(b, 'ko')).map(n => ({ name: n, cost: cost(n) === 99 ? null : cost(n) })),
        buffs: J(x.buffs_json, []).map(id => { const i = A.arenaCheatInfo(id); return { id, name: `${i.icon} ${i.name}`, desc: i.desc }; }) };
    });
  pubCache = { at: Date.now(), key, data: { weekStart: ws, maxWins: ARENA.MAX_WINS, rows, hall } };
  res.json(pubCache.data);
});

module.exports = { router, publicRouter, weekStart };
