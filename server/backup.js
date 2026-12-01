// backup.js — v179 DB 자동 백업
//  서버를 켤 때 한 번, 그 뒤로 BACKUP_HOURS(기본 24)시간마다 VACUUM INTO 로 data/backups/game-YYYYMMDD-HHmm.db 사본을 만든다.
//  사본은 최근 BACKUP_KEEP(기본 14)개만 남긴다. 서버가 켜져 있어도 안전하게 복사된다 (SQLite 가 한 시점의 내용을 그대로 쓴다).
//  손으로: npm run backup
//  복원: 서버를 끄고 → data/game.db, game.db-wal, game.db-shm 을 치우고 → 사본을 data/game.db 로 복사 → 서버를 켠다
//  끄기: BACKUP_HOURS=0
const fs = require('fs');
const path = require('path');
const db = require('./db');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'game.db');
const DIR = process.env.BACKUP_DIR || path.join(path.dirname(path.resolve(DB_PATH === ':memory:' ? path.join(__dirname, '..', 'data', 'x') : DB_PATH)), 'backups');
const HOURS = Math.max(0, Number(process.env.BACKUP_HOURS ?? 24));
const KEEP = Math.max(1, Math.floor(Number(process.env.BACKUP_KEEP) || 14));
const NAME_RE = /^game-\d{8}-\d{4,6}\.db$/;

let last = null;                     // {at, file, bytes, ms} | {at, error}
const pad = n => String(n).padStart(2, '0');
const stamp = d => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

function list() {
  try { return fs.readdirSync(DIR).filter(f => NAME_RE.test(f)).sort().map(f => { const st = fs.statSync(path.join(DIR, f)); return { file: f, bytes: st.size, at: st.mtimeMs }; }); }
  catch (_) { return []; }
}
function prune() {
  const all = list();
  for (const x of all.slice(0, Math.max(0, all.length - KEEP))) { try { fs.unlinkSync(path.join(DIR, x.file)); } catch (_) {} }
}
// 사본 하나 만들기. 반환: {ok, file, bytes, ms} | {ok:false, error}
function backupNow() {
  if (DB_PATH === ':memory:') return { ok: false, error: '메모리 DB 는 백업하지 않아요.' };
  const t0 = Date.now();
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const file = path.join(DIR, `game-${stamp(new Date())}.db`);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    const bytes = fs.statSync(file).size;
    last = { at: Date.now(), file: path.basename(file), bytes, ms: Date.now() - t0 };
    prune();
    console.log(`[backup] ${last.file} (${(bytes / 1048576).toFixed(1)}MB, ${last.ms}ms) · 보관 ${list().length}/${KEEP}`);
    return { ok: true, ...last };
  } catch (e) {
    last = { at: Date.now(), error: String(e && e.message || e) };
    console.error('[backup] 실패:', last.error);
    return { ok: false, error: last.error };
  }
}
let timer = null;
function start() {
  if (!HOURS || DB_PATH === ':memory:' || timer) return;
  setTimeout(backupNow, 3000).unref();                         // 켠 직후 한 번 (서버가 다 뜬 뒤)
  timer = setInterval(backupNow, HOURS * 3600 * 1000); timer.unref();
}
const status = () => {                                        // 서버를 다시 켠 직후에는 폴더의 가장 새 사본을 마지막 백업으로 보여 준다
  const all = list(), newest = all[all.length - 1];
  return { dir: DIR, everyHours: HOURS, keep: KEEP, last: last || (newest ? { at: newest.at, file: newest.file, bytes: newest.bytes } : null), files: all.length };
};

module.exports = { start, backupNow, status, list, DIR };

if (require.main === module) {                                 // npm run backup
  const r = backupNow();
  if (!r.ok) { console.error(r.error); process.exit(1); }
  console.log(path.join(DIR, r.file));
}
