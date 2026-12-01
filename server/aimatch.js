// aimatch.js — v179 AI 대전 · 배팅 · 모험의 골드를 서버가 계산한다 ("판 번호" 방식)
//  POST /api/ai/start  {difficulty, mode:'normal'|'bet', bet, tier}  또는  {mode:'adventure', bossId}
//     → 서버가 배팅금을 바로 빼고(배팅), 상대 특성을 서버가 뽑고(배팅), 판 번호를 준다. 열려 있던 예전 판은 무효(배팅금 잃음)
//  POST /api/ai/finish {id, winner:'me'|'opp'|'draw'}
//     → 서버가 economy.js 의 Economy.settle 로 보상을 계산해 지갑에 넣는다. 판 번호 하나는 한 번만 정산된다
//     → 이긴 판이 AI_MIN_WIN_MS 보다 빨리 끝났으면 425 {waitMs} — 화면 · 봇은 그만큼 기다렸다가 다시 보낸다
//  모험에서 이긴 판은 /api/adventure/clear {bossId, ticket} 가 판 번호를 닫으며 보상을 준다 (saves.js)
//  ⚠ 승패는 아직 화면이 알려 준다. 서버는 골드 계산 · 한 판 한 번 · 최소 시간 · 급증 기록(gold_alerts)만 맡는다
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const db = require('./db');
const { requireAuth } = require('./auth');
const JS = path.join(__dirname, '..', 'public', 'js');
const { ECON, Economy } = require(path.join(JS, 'economy.js'));
const { cheatTable, rollCheats } = require(path.join(JS, 'cheats.js'));
const { walletRow, walletOut, ensureWallet, ledger } = require('./wallet');
const { currentBosses } = require('./bosses');

const MIN_WIN_MS = Math.max(0, Number(process.env.AI_MIN_WIN_MS ?? 20000));   // 이긴 판의 최소 길이 (사람 기준 넉넉히 짧게)
const MAX_AGE_MS = 6 * 3600 * 1000;                                            // 이보다 오래 열린 판은 무효
const DIFFS = ['easy', 'normal', 'normal2', 'hard'];
const ID_RE = /^[a-f0-9]{24}$/;
const BOSS_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const secureRng = () => crypto.randomInt(0, 2 ** 31) / 2 ** 31;

const ticketRow = (uid, id) => db.prepare('SELECT * FROM ai_matches WHERE id=? AND user_id=?').get(id, uid);
const ticketCheats = t => { try { return JSON.parse(t.cheats_json) || []; } catch (_) { return []; } };

// 열려 있는 판을 모두 무효로 (화면을 새로 열었거나 새 판을 시작함 = 하던 판은 끝난 것). 반환: 잃은 배팅금 합
function voidOpen(uid) {
  const open = db.prepare("SELECT id, bet FROM ai_matches WHERE user_id=? AND status='open'").all(uid);
  if (!open.length) return 0;
  db.prepare("UPDATE ai_matches SET status='void', finished_at=? WHERE user_id=? AND status='open'").run(Date.now(), uid);
  db.prepare('UPDATE wallets SET bet=0, rev=rev+1, updated_at=? WHERE user_id=? AND bet<>0').run(Date.now(), uid);
  return open.reduce((s, t) => s + (t.bet || 0), 0);
}
// 날짜가 바뀌었으면 보상 풀을 새로 (economy.js 와 같은 규칙)
function refreshPool(uid) {
  const w = ensureWallet(uid), sv = Economy.refresh({ gold: w.gold, pool: w.pool, poolDay: w.pool_day, bet: w.bet });
  if (sv.poolDay !== w.pool_day) db.prepare('UPDATE wallets SET pool=?, pool_day=?, rev=rev+1, updated_at=? WHERE user_id=?').run(sv.pool, sv.poolDay, Date.now(), uid);
  return walletRow(uid);
}
// 이긴 판이 너무 빨리 끝났는지. 반환: 더 기다려야 하는 ms (0 이면 괜찮음)
function waitNeeded(t, user) {
  if (user && user.isAdmin) return 0;                     // 개발자는 보스 건너뛰기 등으로 바로 끝낼 수 있다
  return Math.max(0, t.started_at + MIN_WIN_MS - Date.now());
}
function closeTicket(id, winner, payout) {
  db.prepare("UPDATE ai_matches SET status='done', winner=?, payout=?, finished_at=? WHERE id=? AND status='open'").run(winner, payout, Date.now(), id);
}
// 모험 판 번호 확인 (saves.js 의 /adventure/clear 가 쓴다). 반환: {ticket} | {status, error, waitMs?}
function checkAdventureTicket(user, id, bossId) {
  if (typeof id !== 'string' || !ID_RE.test(id)) return { status: 400, error: '판 번호가 없어요. 화면을 새로고침해 주세요.' };
  const t = ticketRow(user.id, id);
  if (!t || t.kind !== 'adventure' || t.boss_id !== bossId) return { status: 400, error: '이 보스의 판 번호가 아니에요.' };
  if (t.status !== 'open') return { status: 409, error: '이미 끝난 판이에요.' };
  if (Date.now() - t.started_at > MAX_AGE_MS) return { status: 410, error: '너무 오래된 판이에요.' };
  const wait = waitNeeded(t, user);
  if (wait > 0) return { status: 425, error: '판이 너무 빨리 끝났어요. 잠시 뒤 다시 보낼게요.', waitMs: wait };
  return { ticket: t };
}

const router = express.Router();
router.use('/ai', requireAuth);

router.post('/ai/start', (req, res) => {
  const uid = req.user.id, b = req.body || {}, mode = b.mode;
  db.exec('BEGIN IMMEDIATE');
  try {
    const lost = voidOpen(uid);
    const id = crypto.randomBytes(12).toString('hex'), now = Date.now();
    let out = { ok: true, id, lost };
    if (mode === 'adventure') {
      const boss = typeof b.bossId === 'string' && BOSS_ID_RE.test(b.bossId) ? currentBosses().find(x => x.id === b.bossId) : null;
      if (!boss) { db.exec('ROLLBACK'); return res.status(400).json({ error: '없는 보스예요.' }); }
      db.prepare("INSERT INTO ai_matches(id,user_id,kind,difficulty,boss_id,cheats_json,started_at) VALUES (?,?,'adventure','adventure',?,?,?)")
        .run(id, uid, boss.id, JSON.stringify(boss.cheats || []), now);
    } else {
      const diff = DIFFS.includes(b.difficulty) ? b.difficulty : null;
      if (!diff) { db.exec('ROLLBACK'); return res.status(400).json({ error: '없는 난이도예요.' }); }
      const w = refreshPool(uid);
      if (mode === 'bet') {
        if (diff === 'easy') { db.exec('ROLLBACK'); return res.status(400).json({ error: '초급은 배팅할 수 없어요.' }); }
        const table = cheatTable(diff === 'hard' ? 'hard' : ''), tiers = diff === 'hard' ? ECON.HARD_BET_TIERS : ECON.BET_TIERS;
        const tier = Number(b.tier), amount = b.bet;
        if (!tiers.includes(tier) || !table[tier]) { db.exec('ROLLBACK'); return res.status(400).json({ error: '없는 배당이에요.' }); }
        const sv = { gold: w.gold, pool: w.pool, poolDay: w.pool_day, bet: 0 };
        if (!Economy.placeBet(sv, amount)) { db.exec('ROLLBACK'); return res.status(400).json({ error: `걸 수 있는 금액은 1 ~ ${Economy.maxBet(sv)}골드예요.`, wallet: walletOut(w) }); }
        const roll = rollCheats(tier, secureRng, table);
        db.prepare('UPDATE wallets SET gold=gold-?, bet=?, rev=rev+1, updated_at=? WHERE user_id=?').run(amount, amount, now, uid);
        ledger(uid, -amount, 'ai_bet', id);
        db.prepare("INSERT INTO ai_matches(id,user_id,kind,difficulty,bet,payout_pct,cheats_json,started_at) VALUES (?,?,'bet',?,?,?,?,?)")
          .run(id, uid, diff, amount, tier, JSON.stringify(roll.list.map(c => c.id)), now);
        out.roll = roll;
      } else {
        const kind = diff === 'easy' ? 'easy' : 'normal';
        db.prepare('INSERT INTO ai_matches(id,user_id,kind,difficulty,pool,started_at) VALUES (?,?,?,?,?,?)').run(id, uid, kind, diff, w.pool, now);
        out.pool = Economy.poolNow({ pool: w.pool });
      }
    }
    db.exec('COMMIT');
    out.wallet = walletOut(walletRow(uid) || ensureWallet(uid));
    res.json(out);
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} console.error('ai/start 실패:', e); res.status(500).json({ error: '서버 오류가 났어요.' }); }
});

router.post('/ai/finish', (req, res) => {
  const uid = req.user.id, b = req.body || {};
  const winner = ['me', 'opp', 'draw'].includes(b.winner) ? b.winner : null;
  if (typeof b.id !== 'string' || !ID_RE.test(b.id) || !winner) return res.status(400).json({ error: '잘못된 요청이에요.' });
  db.exec('BEGIN IMMEDIATE');
  try {
    const t = ticketRow(uid, b.id);
    if (!t) { db.exec('ROLLBACK'); return res.status(404).json({ error: '없는 판이에요.' }); }
    if (t.status !== 'open') { db.exec('ROLLBACK'); return res.status(409).json({ error: '이미 끝난 판이에요.', wallet: walletOut(ensureWallet(uid)) }); }
    if (Date.now() - t.started_at > MAX_AGE_MS) {
      db.prepare("UPDATE ai_matches SET status='void', finished_at=? WHERE id=?").run(Date.now(), t.id);
      db.prepare('UPDATE wallets SET bet=0, rev=rev+1, updated_at=? WHERE user_id=? AND bet<>0').run(Date.now(), uid);
      db.exec('COMMIT'); return res.status(410).json({ error: '너무 오래된 판이라 무효가 됐어요.', wallet: walletOut(ensureWallet(uid)) });
    }
    if (t.kind === 'arena') { db.exec('ROLLBACK'); return res.status(400).json({ error: '투기장 판은 /api/arena/finish 로 보내요.' }); }
    if (t.kind === 'adventure' && winner === 'me') { db.exec('ROLLBACK'); return res.status(400).json({ error: '모험 승리는 /api/adventure/clear 로 보내요.' }); }
    if (winner === 'me') {
      const wait = waitNeeded(t, req.user);
      if (wait > 0) { db.exec('ROLLBACK'); return res.status(425).json({ error: '판이 너무 빨리 끝났어요. 잠시 뒤 다시 보낼게요.', waitMs: wait }); }
    }
    if (t.kind === 'adventure') {                          // 모험 패배 · 무승부: 판만 닫는다 (입학 처리는 /adventure/lose)
      closeTicket(t.id, winner, 0); db.exec('COMMIT');
      return res.json({ ok: true, summary: null, wallet: walletOut(ensureWallet(uid)) });
    }
    const w = refreshPool(uid);
    const r = Economy.settle({ gold: w.gold, pool: w.pool, poolDay: w.pool_day, bet: w.bet },
      { difficulty: t.kind === 'easy' ? 'easy' : t.difficulty, mode: t.kind === 'bet' ? 'bet' : 'normal', bet: t.bet, payoutPct: t.payout_pct || ECON.BET_DEFAULT, pool: t.pool, winner: winner === 'me' ? 0 : winner === 'opp' ? 1 : null });
    const payout = r.summary.payout;
    db.prepare('UPDATE wallets SET gold=gold+?, pool=?, bet=?, rev=rev+1, updated_at=? WHERE user_id=?')
      .run(payout, r.save.pool, t.kind === 'bet' ? 0 : w.bet, Date.now(), uid);
    if (payout) ledger(uid, payout, t.kind === 'bet' ? (winner === 'draw' ? 'ai_bet_refund' : 'ai_bet_win') : 'ai_win', t.id);
    closeTicket(t.id, winner, payout);
    db.exec('COMMIT');
    res.json({ ok: true, summary: r.summary, wallet: walletOut(walletRow(uid)) });
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} console.error('ai/finish 실패:', e); res.status(500).json({ error: '서버 오류가 났어요.' }); }
});

// 퀘스트 기록에 쓸 판 확인 (progress.js). ref = 'ai:<판 번호>' | 'pvp:<판 번호>'
//  반환: {ok:true, won, pvp, adv, cheats:[이 판 상대 특성 id]} | {ok:false, status, error}
function questRef(uid, ref) {
  const m = /^(ai|pvp):([A-Za-z0-9]{1,40})$/.exec(String(ref || ''));
  if (!m) return { ok: false, status: 400, error: '판 번호가 없어요.' };
  if (db.prepare('SELECT 1 FROM quest_reports WHERE user_id=? AND ref=?').get(uid, ref)) return { ok: false, status: 409, error: '이미 기록한 판이에요.' };
  if (m[1] === 'ai') {
    const t = ticketRow(uid, m[2]);
    if (!t || t.status !== 'done') return { ok: false, status: 400, error: '끝나지 않은 판이에요.' };
    return { ok: true, won: t.winner === 'me', pvp: 0, adv: t.kind === 'adventure' ? 1 : 0, arena: t.kind === 'arena' ? 1 : 0, cheats: ticketCheats(t) };
  }
  const p = db.prepare('SELECT p0, p1, winner, reason, friendly FROM pvp_matches WHERE match_id=? AND (p0=? OR p1=?)').get(m[2], uid, uid);
  if (!p || p.reason === 'void' || p.friendly) return { ok: false, status: 400, error: '기록할 수 없는 판이에요.' };
  return { ok: true, won: p.winner === uid, pvp: 1, adv: 0, arena: 0, cheats: [] };
}
const markReported = (uid, ref) => db.prepare('INSERT OR IGNORE INTO quest_reports(user_id,ref,at) VALUES (?,?,?)').run(uid, ref, Date.now());

module.exports = { router, voidOpen, checkAdventureTicket, closeTicket, questRef, markReported, MIN_WIN_MS };
