// serverstore.js — 골드 · 내 덱 · 모험 클리어 기록을 서버(내 계정)에 저장한다. (3단계)
//  - 게임이 시작되기 전에 /api/save 로 한 번 불러와서 메모리에 둔다. 게임 코드는 이전처럼 "동기"로 읽고 쓴다.
//  - 바뀐 값은 바로 서버로 보낸다(순서대로, 같은 종류가 밀려 있으면 최신 값만). 네트워크가 끊기면 3초마다 다시 시도한다.
//  - 골드는 저장 번호(rev)로 다른 기기/탭과의 충돌을 감지한다. 충돌하면 이 탭의 저장을 멈추고 새로고침을 안내한다.
//  - v179 골드는 서버가 계산한다. 화면은 골드를 보내지 않고, AI 판은 aiStart/aiFinish(판 번호), 모험 승리는 clearBoss 로 알린다.
//         서버가 돌려준 지갑(adoptWallet)이 언제나 정답이다. 화면의 Economy 계산은 결과를 바로 보여 주는 용도일 뿐이다.
//  - 로드 순서: economy.js 다음, ui.js 앞.  ui.js 는 ServerStore.ready 가 끝난 뒤에 시작한다.
(() => {
  'use strict';
  const S = { wallet: null, deck: null, advDeck: null, offers: [], runs: {}, cleared: {}, collection: {}, locked: false, isAdmin: false, bosses: null };
  window.ServerStore = S;

  let rev = 0, lastSnap = '', running = false;
  const pending = { wallet: null, deck: null, advDeck: null, clears: new Set(), bosses: undefined };   // bosses: undefined=보낼 것 없음 / null=기본값으로 되돌리기 / 배열=저장
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const J = { 'Content-Type': 'application/json' };

  // ---------- 화면에 알림 ----------
  function box(id, css) {
    let el = document.getElementById(id);
    if (!el) { el = document.createElement('div'); el.id = id; el.style.cssText = css; document.body.appendChild(el); }
    return el;
  }
  const BANNER_CSS = 'position:fixed;left:50%;top:8px;transform:translateX(-50%);z-index:99999;max-width:92vw;padding:8px 14px;border-radius:8px;font:14px/1.4 sans-serif;color:#fff;box-shadow:0 2px 10px #0008;display:none';
  function banner(text, bad) {
    const el = box('saveBanner', BANNER_CSS);
    if (!text) { el.style.display = 'none'; return; }
    el.textContent = text; el.style.background = bad ? '#b3261e' : '#8a6d00'; el.style.display = 'block';
    if (bad) { const b = document.createElement('button'); b.textContent = '새로고침'; b.style.cssText = 'margin-left:10px;padding:3px 10px;cursor:pointer'; b.onclick = () => location.reload(); el.appendChild(b); }
  }
  const OVERLAY_CSS = 'position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;background:#10131a;color:#dfe3ee;font:16px/1.5 sans-serif;text-align:center;padding:20px';
  const overlay = text => { const el = box('saveOverlay', OVERLAY_CSS); el.textContent = text; el.style.display = 'flex'; };
  const overlayOff = () => { const el = document.getElementById('saveOverlay'); if (el) el.remove(); };

  // ---------- 서버로 보내기 ----------
  async function call(method, url, body) {
    const r = await fetch(url, { method, headers: J, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', keepalive: true });
    if (r.status === 401) { location.replace('/login.html'); throw new Error('로그인 필요'); }
    return { status: r.status, ok: r.ok, data: await r.json().catch(() => ({})) };
  }
  // 반환: 'ok' | 'retry'(잠시 뒤 재시도) | 'drop'(서버가 거부 — 다시 보내도 소용없음) | 'conflict'
  async function send(job) {
    let res;
    try {
      if (job.k === 'deck') res = await call('PUT', '/api/deck', { deck: job.v });
      else if (job.k === 'advDeck') res = await call('PUT', '/api/adventure/deck', { deck: job.v });
      else if (job.k === 'bosses') res = await call('PUT', '/api/bosses', { bosses: job.v });
      else return 'drop';
    } catch (e) { return 'retry'; }
    if (res.ok) {
      return 'ok';
    }
    if (res.status === 409) return 'conflict';
    if (res.status >= 500 || res.status === 429) return 'retry';
    console.warn('저장 거부됨:', job.k, res.status, res.data && res.data.error);
    banner('⚠ 저장이 거부되었어요: ' + ((res.data && res.data.error) || res.status), false);
    if (job.k === 'bosses') bossMsg('⚠ 저장 거부: ' + ((res.data && res.data.error) || res.status));
    return 'drop';
  }
  async function flush() {
    if (running || S.locked) return;
    running = true;
    let warned = false;                                // 재시도 알림을 띄웠는지
    try {
      for (;;) {
        let job = null;
        if (pending.deck) job = { k: 'deck', v: pending.deck };
        else if (pending.advDeck) job = { k: 'advDeck', v: pending.advDeck };
        else if (pending.bosses !== undefined) job = { k: 'bosses', v: pending.bosses };
        if (!job) break;
        const r = await send(job);
        if (r === 'retry') {
          warned = true;
          banner('저장 실패, 다시 시도하는 중', false);
          await sleep(3000); continue;
        }
        if (r === 'conflict') {
          S.locked = true;
          banner('다른 곳에서 먼저 저장됐어요. 새로고침해 주세요.', true);
          return;
        }
        if (job.k === 'deck') { if (pending.deck === job.v) pending.deck = null; }
        else if (job.k === 'advDeck') { if (pending.advDeck === job.v) pending.advDeck = null; }
        else if (job.k === 'bosses') { if (pending.bosses === job.v) pending.bosses = undefined; if (r === 'ok') bossMsg('✔ 서버에 저장됨 (' + new Date().toLocaleTimeString() + ')'); }
      }
      if (warned) banner(null);                        // 재시도 끝에 다 저장됐으면 알림 지우기
    } finally { running = false; }
  }

  // ---------- 게임 코드가 쓰는 함수 ----------
  const strip = w => ({ gold: w.gold, pool: w.pool, poolDay: w.poolDay, bet: w.bet });
  S.getDeck = () => S.deck;
  S.setDeck = list => { S.deck = list.slice(); pending.deck = S.deck; flush(); };
  S.getAdvDeck = () => S.advDeck;                                                                   // v117 모험 덱
  S.setAdvDeck = list => { S.advDeck = list.slice(); pending.advDeck = S.advDeck; flush(); };
  S.onCardsGranted = null;
  S.onOffer = null; S.onGraduated = null; S.onRunChange = null;
  // ---- v117 입학(런): 바로 서버에 보내고 결과를 기다린다 (화면이 결과에 따라 바뀌므로) ----
  const runCall = async (url, body) => { await S.waitSaved(); try { const r = await call('POST', url, body); return r; } catch (e) { return { ok: false, data: { error: '서버에 연결할 수 없어요.' } }; } };
  S.enroll = async (chapter, deck) => { const r = await runCall('/api/adventure/enroll', { chapter, deck }); if (r.data && r.data.run) S.runs[chapter] = r.data.run; return r.ok ? { ok: true } : { ok: false, error: (r.data && r.data.error) || '입학하지 못했어요.' }; };
  S.loseRun = async bossId => { const r = await runCall('/api/adventure/lose', { bossId }); if (r.ok && r.data.ended) delete S.runs[r.data.chapter]; return !!(r.ok && r.data.ended); };
  S.dropRun = async chapter => { const r = await runCall('/api/adventure/drop', { chapter }); if (r.ok) delete S.runs[chapter]; return r.ok; };
                                                                                // v117: 첫 클리어 보상 묶음이 도착했을 때
  // v117 보상 묶음 고르기. 반환: {ok:true, granted} | {ok:false, error}
  S.pickOffer = async (bossId, index) => {
    let res; try { res = await call('POST', '/api/adventure/pick', { bossId, index }); } catch (e) { return { ok: false, error: '서버에 연결할 수 없어요.' }; }
    if (res.data && res.data.collection) S.collection = res.data.collection;
    if (res.data && res.data.run && res.data.chapter){ S.runs[res.data.chapter] = res.data.run; if (S.onRunChange) S.onRunChange(res.data.chapter); }   // v117: 잠긴 덱에 보상 묶음이 더해짐
    if (res.ok || res.status === 409 || res.status === 404) S.offers = S.offers.filter(o => o.bossId !== bossId);
    return res.ok ? { ok: true, granted: res.data.granted } : { ok: false, error: (res.data && res.data.error) || '보상을 받지 못했어요.' };
  };                                                                          // v117: 서버가 보상 카드를 지급했을 때 ui.js 가 알림을 띄운다
  S.owned = name => S.collection[name] || 0;       // 내가 가진 카드 장수 (4단계)
  S.hasCleared = id => !!S.cleared[id];
  // v179 모험 승리: 판 번호(ticket)와 함께 서버에 알린다. 서버가 보상 골드를 계산해 지갑에 넣는다.
  //  너무 빨리 끝난 판(425)은 서버가 알려 준 만큼 기다렸다가, 연결이 끊기면 3초마다 다시 보낸다. 반환: 서버 응답 data | null
  const applyClear = d => {
    if (d.wallet) S.adoptWallet(d.wallet);
    if (!d.collection) return;
    S.collection = d.collection;                                   // v117: 첫 클리어 보상 카드가 들어온 최신 컬렉션
    if (d.granted && d.granted.length && S.onCardsGranted) S.onCardsGranted(d.granted);
    if (d.chapter) { if (d.run) S.runs[d.chapter] = d.run; else delete S.runs[d.chapter]; }   // v117 입학(런) 진행
    if (d.graduated && S.onGraduated) S.onGraduated(d.chapter);
    if (d.chapter && S.onRunChange) S.onRunChange(d.chapter);
    if (d.offer) { S.offers = S.offers.filter(o => o.bossId !== d.offer.bossId).concat([d.offer]); if (S.onOffer) S.onOffer(d.offer); }   // v117 보상 묶음
  };
  // 판 번호가 걸린 요청: 서버가 425(너무 빨리 끝남)면 기다렸다가, 연결 오류 · 5xx 면 3초 뒤 다시. 반환 {ok, status, data}
  async function ticketCall(url, body) {
    let warned = false;
    for (let i = 0; i < 200; i++) {
      let r; try { r = await call('POST', url, body); } catch (e) { r = null; }
      if (r && r.status === 425) { const ms = Math.min(120000, Number(r.data && r.data.waitMs) || 3000); if (!warned) { warned = true; banner('결과를 확인하는 중이에요…', false); } await sleep(ms + 300); continue; }
      if (!r || r.status >= 500 || r.status === 429) { warned = true; banner('저장 실패, 다시 시도하는 중', false); await sleep(3000); continue; }
      if (warned) banner(null);
      return r;
    }
    return { ok: false, status: 0, data: { error: '서버에 저장하지 못했어요.' } };
  }
  S.clearBoss = async (id, ticket) => {
    if (!S.cleared[id]) S.cleared[id] = Date.now();
    const r = await ticketCall('/api/adventure/clear', { bossId: id, ticket });
    if (r.data && r.data.wallet) S.adoptWallet(r.data.wallet);
    if (!r.ok) { banner('⚠ 모험 결과가 저장되지 않았어요: ' + ((r.data && r.data.error) || r.status), false); return null; }
    applyClear(r.data); return r.data;
  };
  S.markCleared = id => { if (!S.cleared[id]) S.cleared[id] = Date.now(); };   // 예전 호출 호환 (서버에는 clearBoss 로만 알린다)
  // v179 AI 판 시작: {difficulty, mode:'normal'|'bet', bet, tier} | {mode:'adventure', bossId}. 반환 {ok, id, roll?, pool?} | {ok:false, error}
  S.aiStart = async opts => {
    if (S.locked) return { ok: false, error: '다른 곳에서 먼저 저장됐어요. 새로고침해 주세요.' };
    let r; try { r = await call('POST', '/api/ai/start', opts); } catch (e) { return { ok: false, error: '서버에 연결할 수 없어요.' }; }
    if (r.data && r.data.wallet) S.adoptWallet(r.data.wallet);
    return r.ok ? { ok: true, ...r.data } : { ok: false, error: (r.data && r.data.error) || '판을 시작하지 못했어요.' };
  };
  // v179 AI 판 끝: winner 'me'|'opp'|'draw'. 서버가 정산한 결과 {ok, summary} (summary 는 Economy.settle 과 같은 모양)
  S.aiFinish = async (id, winner) => {
    if (!id) return { ok: false };
    const r = await ticketCall('/api/ai/finish', { id, winner });
    if (r.data && r.data.wallet) S.adoptWallet(r.data.wallet);
    if (!r.ok) { if (r.status !== 409) banner('⚠ 판 결과가 저장되지 않았어요: ' + ((r.data && r.data.error) || r.status), false); return { ok: false, error: r.data && r.data.error }; }
    return { ok: true, summary: r.data.summary };
  };
  // v180 투기장: GET /api/arena · POST /api/arena/<동작>. 반환 {ok, ...서버 응답} | {ok:false, error}
  //  판 끝(finish)은 ticketCall 로 (이긴 판이 너무 빨리 끝났으면 기다렸다가 다시 보낸다)
  S.arena = async (action, body) => {
    let r;
    try {
      if (!action) r = await call('GET', '/api/arena');
      else if (action === 'finish') r = await ticketCall('/api/arena/finish', body);
      else r = await call('POST', '/api/arena/' + action, body || {});
    } catch (e) { return { ok: false, error: '서버에 연결할 수 없어요.' }; }
    const d = r.data || {};
    if (d.wallet) S.adoptWallet(d.wallet);
    if (d.collection) S.collection = d.collection;                                          // 런이 끝나 팩 카드가 들어왔다
    if (d.ended && S.loadProgress) S.loadProgress();                                        // 가루 · 퀘스트 새로
    return r.ok ? { ok: true, ...d } : { ok: false, status: r.status, ...d, error: d.error || '투기장 요청에 실패했어요.' };
  };
  // 보스 목록 (v116): 읽기는 메모리, 쓰기는 개발자만 서버로 (서버가 한 번 더 권한·덱을 검사한다)
  S.onBossMsg = null;
  const bossMsg = t => { if (S.onBossMsg) S.onBossMsg(t); };
  S.setBosses = list => { if (!S.isAdmin) return; S.bosses = list === null ? null : list.slice(); pending.bosses = S.bosses; bossMsg('저장 중…'); flush(); };
  S.flushNow = flush;

  // Economy 에 꽂는 저장소: 읽기는 메모리, 쓰기는 서버로
  //  v179 쓰기는 메모리만 (골드는 서버가 계산해 돌려준다 → adoptWallet)
  const walletStore = {
    read() { return S.wallet; },
    write(save) { S.wallet = strip(save); lastSnap = JSON.stringify(S.wallet); },
  };

  // ---------- 상점 (5단계) ----------
  // 팩 개봉은 서버가 전부 처리한다(난수·골드 차감·카드 지급). 여기서는 요청을 보내고 결과를 메모리에 반영만 한다.
  // 보내기 전에 밀려 있는 골드 저장을 먼저 끝내서, 서버가 "내가 아는 최신 골드(rev)" 기준으로 계산하게 한다.
  S.shopBusy = false;
  async function waitWalletSaved() {
    const t0 = Date.now();
    while (!S.locked && (running || pending.wallet)) {
      if (Date.now() - t0 > 15000) return false;
      if (!running) flush();
      await sleep(60);
    }
    return !S.locked;
  }
  // ---------- 유저 대전 (6단계) ----------
  // 대전은 서버에 저장된 내 덱으로 하므로, 밀려 있는 저장이 모두 끝날 때까지 기다린다. 반환: 저장 완료 여부
  S.waitSaved = async () => {
    const t0 = Date.now();
    while (!S.locked && (running || pending.wallet || pending.deck || pending.advDeck || pending.clears.size || pending.bosses !== undefined)) {
      if (Date.now() - t0 > 15000) return false;
      if (!running) flush();
      await sleep(60);
    }
    return !S.locked;
  };
  // 판이 끝나 서버가 지갑에 직접 넣은 보상: 새 저장 번호(rev)로 이어서 쓴다 (다시 보내지 않는다)
  S.adoptWallet = w => {
    if (!w || !Number.isInteger(w.rev)) return;
    rev = w.rev; S.wallet = strip(w); lastSnap = JSON.stringify(S.wallet);
    Economy.set({ ...Economy.get(), gold: w.gold, pool: w.pool, poolDay: w.poolDay, bet: w.bet });
  };
  S.loadShop = async () => {                         // 상점 화면용 정보 (확률·천장 진행도·최근 기록). 실패하면 null
    try { const r = await call('GET', '/api/shop'); return r.ok ? r.data : null; } catch (e) { return null; }
  };
  // 반환: {ok:true, packs, spent, refund, wallet, collection, pity, opened} | {ok:false, error}
  S.openPacks = async count => {
    if (S.shopBusy) return { ok: false, error: '처리 중이에요.' };
    if (S.locked) return { ok: false, error: '다른 곳에서 먼저 저장됐어요. 새로고침해 주세요.' };
    S.shopBusy = true;
    try {
      if (!(await waitWalletSaved())) return { ok: false, error: S.locked ? '다른 곳에서 먼저 저장됐어요. 새로고침해 주세요.' : '골드 저장 중이에요.' };
      let res;
      try { res = await call('POST', '/api/shop/open', { count, rev }); }
      catch (e) { return { ok: false, error: '서버에 연결할 수 없어요. 새로고침해서 골드를 확인해 주세요.' }; }
      if (res.status === 409) {
        S.locked = true; banner('다른 곳에서 먼저 저장됐어요. 새로고침해 주세요.', true);
        return { ok: false, error: '다른 곳에서 먼저 저장됐어요. 새로고침해 주세요.' };
      }
      if (!res.ok) return { ok: false, error: (res.data && res.data.error) || '팩을 열지 못했어요.' };
      const d = res.data;
      rev = d.wallet.rev; S.wallet = strip(d.wallet); lastSnap = JSON.stringify(S.wallet);   // 서버가 이미 저장한 값이므로 다시 보내지 않는다
      S.collection = d.collection || S.collection;
      Economy.set({ ...Economy.get(), gold: d.wallet.gold });
      return { ok: true, ...d };
    } finally { S.shopBusy = false; }
  };

  // ---------- v132 카드 제작·분해 · 일일 퀘스트 ----------
  S.progress = null;                                 // {dust, quests:{day, list, rerollsLeft, gamesLeft}}
  S.onProgress = null;                               // 가루·퀘스트가 바뀌면 화면이 다시 그린다
  const takeProgress = d => { if (d && d.quests) { S.progress = { dust: d.dust, quests: d.quests, tutorial: d.tutorial || {}, codex: d.codex || { got: {}, total: 0, gold: 0 } }; if (S.onProgress) S.onProgress(); } if (d && d.collection) S.collection = d.collection; };   // v163 codex = 특성 도감
  S.loadProgress = async () => { try { const r = await call('GET', '/api/progress'); if (r.ok) takeProgress(r.data); return r.ok; } catch (e) { return false; } };
  const progCall = async (url, body) => {
    let r; try { r = await call('POST', url, body); } catch (e) { return { ok: false, error: '서버에 연결할 수 없어요.' }; }
    if (r.ok) takeProgress(r.data);
    return r.ok ? { ok: true, ...r.data } : { ok: false, error: (r.data && r.data.error) || '처리하지 못했어요.' };
  };
  S.craft = name => progCall('/api/craft', { name });
  S.disenchant = (name, count) => progCall('/api/disenchant', { name, count });
  S.disenchantExtra = () => progCall('/api/disenchant-extra');
  S.rerollQuest = index => progCall('/api/quests/reroll', { index });
  // 한 판이 끝나면 기록을 보낸다. 퀘스트 보상 골드는 서버가 지갑에 넣으므로, 밀린 골드 저장을 먼저 끝내고 저장 번호(rev)를 같이 보낸다
  S.reportGame = async (stats, beaten, ref) => {   // v163 beaten = 이긴 판에서 상대가 가졌던 특성 id (도감) · v179 ref = 'ai:<판 번호>' | 'pvp:<판 번호>'
    if (S.locked || !ref) return { ok: false };
    if (!(await waitWalletSaved())) return { ok: false };
    let r; try { r = await call('POST', '/api/quests/report', { stats, rev, beaten: beaten || [], ref }); } catch (e) { return { ok: false }; }
    if (r.status === 409) { S.locked = true; banner('다른 곳에서 먼저 저장됐어요. 새로고침해 주세요.', true); return { ok: false }; }
    if (!r.ok) return { ok: false };
    const d = r.data;
    if (d.wallet) { rev = d.wallet.rev; S.wallet = strip(d.wallet); lastSnap = JSON.stringify(S.wallet); Economy.set({ ...Economy.get(), gold: d.wallet.gold }); }
    takeProgress(d);
    return { ok: true, completed: d.completed || [], codexNew: d.codexNew || [], gold: d.gold || 0, capped: !!d.capped };
  };

  // v140 첫 걸음: 튜토리얼 첫 완료 보상 받기. 골드 보상은 서버가 지갑에 넣으므로 밀린 골드 저장을 먼저 끝내고 rev 를 같이 보낸다
  //  반환 {ok:true, reward:{gold}|{card:{name,rarity,isNew}}} | {ok:false, error}
  S.claimTutorial = async id => {
    if (S.locked) return { ok: false, error: '다른 곳에서 먼저 저장됐어요. 새로고침해 주세요.' };
    if (!(await waitWalletSaved())) return { ok: false, error: '골드 저장 중이에요.' };
    let r; try { r = await call('POST', '/api/tutorial/claim', { tutorial: id, rev }); } catch (e) { return { ok: false, error: '서버에 연결할 수 없어요.' }; }
    if (r.status === 409) { S.locked = true; banner('다른 곳에서 먼저 저장됐어요. 새로고침해 주세요.', true); return { ok: false, error: '다른 곳에서 먼저 저장됐어요. 새로고침해 주세요.' }; }
    if (!r.ok) { S.loadProgress(); return { ok: false, error: (r.data && r.data.error) || '보상을 받지 못했어요.' }; }
    const d = r.data;
    if (d.wallet) { rev = d.wallet.rev; S.wallet = strip(d.wallet); lastSnap = JSON.stringify(S.wallet); Economy.set({ ...Economy.get(), gold: d.wallet.gold }); }
    takeProgress(d);
    return { ok: true, reward: d.reward };
  };

  // ---------- v135 덱 슬롯 ----------
  S.decks = null;                                    // {max, active, slots:[{slot,name,deck,heroPower,updatedAt}]}
  const takeDecks = d => { if (d && Array.isArray(d.slots)) { S.decks = { max: d.max, active: d.active, slots: d.slots }; if (typeof updateDeckMenuDesc === 'function') try { updateDeckMenuDesc(); } catch (_) {} } };
  S.loadDecks = async () => { await S.waitSaved(); try { const r = await call('GET', '/api/decks'); if (r.ok) takeDecks(r.data); return r.ok; } catch (e) { return false; } };
  const deckCall = async (method, url, body) => {
    await S.waitSaved();                             // 밀린 덱 저장이 먼저 끝나야 순서가 꼬이지 않는다
    let r; try { r = await call(method, url, body || {}); } catch (e) { return { ok: false, error: '서버에 연결할 수 없어요.' }; }
    if (r.ok) takeDecks(r.data);
    return r.ok ? { ok: true, ...r.data } : { ok: false, error: (r.data && r.data.error) || '처리하지 못했어요.' };
  };
  const syncDeck = () => { const a = S.decks && S.decks.slots.find(x => x.slot === S.decks.active); if (a && a.deck.length) S.deck = a.deck.slice(); };   // 사용 중 덱 = 대전 덱 (서버가 이미 저장함)
  S.createDeck = body => deckCall('POST', '/api/decks', body);
  S.updateDeck = async (slot, body) => { const r = await deckCall('PUT', '/api/decks/' + slot, body); if (r.ok && body.deck && S.decks.active === slot) syncDeck(); return r; };
  S.deleteDeck = slot => deckCall('DELETE', '/api/decks/' + slot);
  S.activateDeck = async slot => { const r = await deckCall('POST', '/api/decks/' + slot + '/activate'); if (r.ok) syncDeck(); return r; };

  // ---------- 시작: 서버에서 불러오기 ----------
  S.ready = (async () => {
    overlay(Flavor.wait('boot'));
    for (;;) {
      try {
        const r = await fetch('/api/save', { credentials: 'same-origin', cache: 'no-store' });
        if (r.status === 401) { location.replace('/login.html'); await new Promise(() => {}); }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const d = await r.json();
        S.wallet = strip(d.wallet); rev = d.wallet.rev; lastSnap = JSON.stringify(S.wallet);
        if (d.forfeitedBet > 0) S.wallet.bet = d.forfeitedBet;     // v179 서버가 끝나지 않은 판을 무효로 했다 → Economy.load 가 '배팅을 잃었어요' 안내를 띄운다
        S.minWinMs = d.minWinMs || 0;
        S.deck = Array.isArray(d.deck) ? d.deck : null;
        S.advDeck = Array.isArray(d.advDeck) ? d.advDeck : null;
        S.cleared = (d.adventure && d.adventure.cleared) || {};
        S.offers = (d.adventure && Array.isArray(d.adventure.offers)) ? d.adventure.offers : [];
        S.runs = (d.adventure && d.adventure.runs) || {};
        S.collection = d.collection || {};
        S.isAdmin = !!d.isAdmin; S.bosses = Array.isArray(d.bosses) ? d.bosses : null;
        Economy.useStore(walletStore);
        overlayOff();
        S.loadProgress();                            // v132 가루·퀘스트 (실패해도 게임은 그대로)
        S.loadDecks();                               // v135 덱 슬롯
        return;
      } catch (e) {
        overlay('서버에 연결할 수 없어요. 다시 시도하는 중…');
        await sleep(3000);
      }
    }
  })();

  window.addEventListener('beforeunload', e => {     // 아직 못 보낸 변경이 있으면 닫기 전에 경고
    if (pending.deck || pending.advDeck) { e.preventDefault(); e.returnValue = ''; }
  });
})();
