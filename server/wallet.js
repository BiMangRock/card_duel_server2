// wallet.js (server) — 지갑 DB 도우미. saves.js · shop.js · pvp-db.js · aimatch.js 가 같이 쓴다. express 와 무관.
//  v179 골드가 바뀔 때마다 ledger() 로 gold_ledger 에 한 줄 남긴다. 짧은 시간에 크게 늘면 gold_alerts 에도 남긴다 (막지는 않음)
const path = require('path');
const db = require('./db');
const { Economy } = require(path.join(__dirname, '..', 'public', 'js', 'economy.js'));

const walletRow = uid => db.prepare('SELECT gold,pool,pool_day,bet,rev FROM wallets WHERE user_id=?').get(uid);
const walletOut = r => ({ gold: r.gold, pool: r.pool, poolDay: r.pool_day, bet: r.bet, rev: r.rev });
function ensureWallet(uid) {                                // 첫 접속이면 시작 골드로 새로 만든다
  let r = walletRow(uid);
  if (!r) {
    const w = Economy.sanitize(null, new Date());
    db.prepare('INSERT OR IGNORE INTO wallets(user_id,gold,pool,pool_day,bet,rev,updated_at) VALUES (?,?,?,?,?,1,?)')
      .run(uid, w.gold, w.pool, w.poolDay, w.bet, Date.now());
    r = walletRow(uid);
  }
  return r;
}

// ---------- 골드 기록 · 이상 감지 ----------
//  ALERT_ONE    : 한 번에 이만큼 넘게 늘면 기록
//  ALERT_WINDOW : ALERT_WINDOW_MIN 분 안에 늘어난 골드 합이 이만큼 넘으면 기록 (같은 계정은 그 시간 안에 한 번만)
const ALERT_ONE = Math.max(1, Number(process.env.GOLD_ALERT_ONE) || 10000);
const ALERT_WINDOW = Math.max(1, Number(process.env.GOLD_ALERT_WINDOW) || 30000);
const ALERT_WINDOW_MIN = Math.max(1, Number(process.env.GOLD_ALERT_WINDOW_MIN) || 10);
const NO_ALERT = new Set(['admin']);                         // 개발자가 직접 바꾼 골드는 감지하지 않는다

// 지갑을 이미 바꾼 뒤(같은 트랜잭션 안에서) 부른다. delta = 바뀐 양 (+ 늘어남 / − 줄어듦)
function ledger(uid, delta, reason, ref = null) {
  delta = Math.round(Number(delta) || 0);
  if (!delta) return;
  const now = Date.now(), w = walletRow(uid);
  db.prepare('INSERT INTO gold_ledger(user_id,at,delta,balance,reason,ref) VALUES (?,?,?,?,?,?)').run(uid, now, delta, w ? w.gold : 0, String(reason), ref == null ? null : String(ref));
  if (delta <= 0 || NO_ALERT.has(reason)) return;
  if (delta >= ALERT_ONE) alert(uid, 'one', delta, `${reason}${ref ? ' ' + ref : ''} → 잔액 ${w ? w.gold : '?'}`);
  const since = now - ALERT_WINDOW_MIN * 60000;
  const sum = db.prepare(`SELECT COALESCE(SUM(delta),0) AS s FROM gold_ledger WHERE user_id=? AND at>=? AND delta>0 AND reason NOT IN (${[...NO_ALERT].map(() => '?').join(',')})`)
    .get(uid, since, ...NO_ALERT).s;
  if (sum >= ALERT_WINDOW && !db.prepare("SELECT 1 FROM gold_alerts WHERE user_id=? AND kind='window' AND at>=?").get(uid, since))
    alert(uid, 'window', sum, `${ALERT_WINDOW_MIN}분 동안 +${sum}`);
}
function alert(uid, kind, amount, detail) {
  db.prepare('INSERT INTO gold_alerts(user_id,at,kind,amount,detail) VALUES (?,?,?,?,?)').run(uid, Date.now(), kind, amount, detail);
  console.warn(`[gold] ⚠ 골드 급증 user=${uid} ${kind} +${amount} (${detail})`);
}
function alertsList(limit = 100) {
  return db.prepare(`SELECT a.id, a.user_id AS userId, u.username, u.nickname, a.at, a.kind, a.amount, a.detail FROM gold_alerts a
                     LEFT JOIN users u ON u.id=a.user_id ORDER BY a.at DESC LIMIT ?`).all(Math.max(1, Math.min(500, limit)));
}
function ledgerOf(uid, limit = 100) {
  return db.prepare('SELECT at, delta, balance, reason, ref FROM gold_ledger WHERE user_id=? ORDER BY id DESC LIMIT ?').all(uid, Math.max(1, Math.min(1000, limit)));
}

module.exports = { walletRow, walletOut, ensureWallet, ledger, alertsList, ledgerOf, ALERT: { ONE: ALERT_ONE, WINDOW: ALERT_WINDOW, WINDOW_MIN: ALERT_WINDOW_MIN } };
