// make-bots.js — v179 봇 계정 만들기 (가입 제한 없이, 봇 표시 is_bot=1)
//   npm run make-bots -- 20                       → bot001 … bot020, 결과는 data/bots-<시각>.json
//   node server/make-bots.js 20 --prefix=aibot --out=bots.json --names=names.txt
//     --names : 닉네임을 한 줄에 하나씩 적은 파일 (없으면 봇_<아이디>)
//   만든 파일에는 비밀번호가 들어 있다. 봇 프로젝트(card_bots)의 `node bots/accounts.js import <파일>` 로 가져간다. 공유 · 커밋 금지
//   서버가 켜져 있어도 된다. 개발자 계정으로 POST /api/admin/bots 를 불러도 같은 일을 한다
const fs = require('fs');
const path = require('path');
const { createBots } = require('./admin');

const args = process.argv.slice(2), opt = k => { const a = args.find(x => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };
const count = Number(args.find(x => /^\d+$/.test(x)) || 10);
const prefix = opt('prefix') || 'bot';
const names = opt('names') ? fs.readFileSync(opt('names'), 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean) : [];
const out = opt('out') || path.join(__dirname, '..', 'data', `bots-${Date.now()}.json`);

createBots({ count, prefix, nicknames: names }).then(r => {
  if (r.error) { console.error(r.error); process.exit(1); }
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(r.accounts.map(({ username, nickname, password }) => ({ username, nickname, password })), null, 1));
  console.log(`봇 계정 ${r.accounts.length}개: ${r.accounts[0].username} … ${r.accounts[r.accounts.length - 1].username}`);
  console.log(`비밀번호가 든 파일: ${path.resolve(out)} (공유 · 커밋하지 마세요)`);
  process.exit(0);
}).catch(e => { console.error(e); process.exit(1); });
