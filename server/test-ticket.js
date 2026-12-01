// test-ticket.js — v179 시험용: 모험 판 번호를 DB 에 바로 만든다 (1분 전에 시작한 판 → 최소 시간 통과)
//  예전 시험들이 /api/adventure/clear 를 부를 때 쓴다. 실제 화면은 /api/ai/start {mode:'adventure'} 로 받는다
const crypto = require('crypto');
const db = require('./db');
function advTicket(username, bossId) {
  const u = db.prepare('SELECT id FROM users WHERE username=?').get(username);
  if (!u) return 'x'.repeat(24);
  const id = crypto.randomBytes(12).toString('hex');
  db.prepare("INSERT INTO ai_matches(id,user_id,kind,difficulty,boss_id,started_at) VALUES (?,?,'adventure','adventure',?,?)").run(id, u.id, String(bossId), Date.now() - 60000);
  return id;
}
module.exports = { advTicket };
// 끝난 AI 판 번호를 만들고 퀘스트 기록용 ref('ai:<번호>')를 돌려준다
function doneRef(username, { won = true, cheats = [], kind = 'bet' } = {}) {
  const u = db.prepare('SELECT id FROM users WHERE username=?').get(username);
  const id = crypto.randomBytes(12).toString('hex');
  db.prepare("INSERT INTO ai_matches(id,user_id,kind,difficulty,cheats_json,status,winner,started_at,finished_at) VALUES (?,?,?,?,?,'done',?,?,?)")
    .run(id, u.id, kind, 'normal2', JSON.stringify(cheats), won ? 'me' : 'opp', Date.now() - 60000, Date.now());
  return 'ai:' + id;
}
// 시험용으로 골드를 바로 정한다 (예전 PUT /api/wallet 대신). 반환: {gold, rev}
function setGold(username, gold) {
  const u = db.prepare('SELECT id FROM users WHERE username=?').get(username);
  db.prepare('UPDATE wallets SET gold=?, rev=rev+1 WHERE user_id=?').run(gold, u.id);
  return db.prepare('SELECT gold, rev FROM wallets WHERE user_id=?').get(u.id);
}
module.exports = { advTicket, doneRef, setGold };
