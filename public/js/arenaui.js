// arenaui.js (v180) — 투기장 화면. 규칙 · 숫자는 arena.js, 서버는 /api/arena (server/arena.js)
//  화면 하나(#screen-arena)에 런 단계(입장 → 영웅 능력 → 드래프트 → 대기 → 이긴 뒤 고르기)를 그린다.
//  판은 AI 대전과 같은 화면(ui.js)에서 상급 AI(학습 모델)와 둔다: 내 덱 · AI 덱 · 양쪽 특성은 서버가 정해 준다.
const Arena = (() => {
  let st = null;            // 서버 상태 {free, stats, run, wallet}
  let busy = false;
  let swapPick = null;      // 카드 교체: 고른 새 카드 번호
  let lastEnded = null;     // 방금 끝난 런 (보상 보여 주기)
  const body = () => $('arenaBody');
  const msg = t => { const m = $('arenaMsg'); if (m) m.textContent = t || ''; };
  const esc = s => escHtml(String(s == null ? '' : s));
  const heroInfo = id => (HERO_POWERS[id] ? { id, ...HERO_POWERS[id] } : { id, name: id, icon: '✦', text: '' });
  const curveKeys = [1, 2, 3, 4, 5, 6, 7];

  // ---------- 서버 ----------
  async function call(action, payload) {
    if (busy) return null;
    busy = true; msg(''); body() && body().classList.add('busy');
    const r = await ServerStore.arena(action, payload);
    busy = false; body() && body().classList.remove('busy');
    updateWallet();
    if (r.run !== undefined) st = r;
    if (r.ended) { lastEnded = r.ended; }
    if (r.forfeit && !r.ended) toast('하던 투기장 판이 끝나지 않아 패배로 처리됐어요.');
    if (!r.ok) { msg(r.error); render(); return null; }
    updateBadge();
    return r;
  }
  async function open() {
    showScreen('arena');
    if (!st) body().innerHTML = '<p class="ar-loading">불러오는 중…</p>';
    await call(null);
    render();
    if (lastEnded) showEnded();
  }

  // ---------- 그리기 ----------
  function pips(run) {
    const w = Array.from({ length: ARENA.MAX_WINS }, (_, i) => `<i class="${i < run.wins ? 'on' : ''}"></i>`).join('');
    const l = Array.from({ length: ARENA.MAX_LOSSES }, (_, i) => `<i class="${i < run.losses ? 'on' : ''}"></i>`).join('');
    return `<div class="ar-score"><div class="ar-wins"><b>${run.wins}승</b><span class="ar-pips w">${w}</span></div><div class="ar-losses"><b>${run.losses}패</b><span class="ar-pips l">${l}</span></div></div>`;
  }
  function curveHTML(deck) {
    const c = arenaCurve(deck), max = Math.max(1, ...curveKeys.map(k => c[k]));
    return `<div class="ar-curve" aria-label="마나 곡선">${curveKeys.map(k => `<div class="ar-bar"><span class="ar-n">${c[k] || ''}</span><span class="ar-fill" style="height:${Math.round(c[k] / max * 100)}%"></span><span class="ar-k">${k === 7 ? '7+' : k === 1 ? '0-1' : k}</span></div>`).join('')}</div>`;
  }
  // 덱 목록: 비용 순 · 같은 카드는 묶어서. onPick(i) 가 있으면 칸을 누를 수 있다 (i = 덱 배열의 첫 위치)
  function deckList(deck, onPick) {
    const box = document.createElement('div'); box.className = 'ar-deck' + (onPick ? ' pickable' : '');
    const groups = new Map();
    deck.forEach((n, i) => { if (!groups.has(n)) groups.set(n, { n, i, k: 0 }); groups.get(n).k++; });
    [...groups.values()].sort((a, b) => ((cardByName(a.n) || {}).cost ?? 99) - ((cardByName(b.n) || {}).cost ?? 99) || a.n.localeCompare(b.n, 'ko'))
      .forEach(g => {
        const c = cardByName(g.n) || { cost: '?', rarity: '일반' };
        const el = document.createElement(onPick ? 'button' : 'div'); if (onPick) el.type = 'button';
        el.className = 'ar-row r' + RARITY_ORDER.indexOf(c.rarity);
        el.innerHTML = `<span class="ar-cost">${esc(c.cost)}</span><span class="ar-name">${esc(g.n)}</span>${g.k > 1 ? `<span class="ar-cnt">×${g.k}</span>` : ''}`;
        if (onPick) el.onclick = () => onPick(g.i);
        else if (cardByName(g.n)) { el.title = '카드 보기'; el.onclick = () => showCardDetail(cardByName(g.n)); }
        box.appendChild(el);
      });
    return box;
  }
  function showCardDetail(c) {                               // 덱 목록의 카드를 누르면 카드 앞면을 크게 (아무 데나 누르면 닫힘)
    const old = $('arPeek'); if (old) old.remove();
    const m = document.createElement('div'); m.id = 'arPeek'; m.className = 'ar-peek'; m.appendChild(cardEl(c, {}));
    m.onclick = () => m.remove(); document.body.appendChild(m);
  }
  function cardChoice(names, onPick, opts = {}) {
    const row = document.createElement('div'); row.className = 'ar-choices';
    names.forEach((n, i) => {
      const c = cardByName(n); if (!c) return;
      const b = document.createElement('button'); b.type = 'button'; b.className = 'ar-choice' + (opts.selected === i ? ' on' : '');
      b.appendChild(cardEl(c, {}));
      const cnt = (opts.deck || []).filter(x => x === n).length;
      if (cnt) { const t = document.createElement('span'); t.className = 'ar-have'; t.textContent = `덱에 ${cnt}장`; b.appendChild(t); }
      b.onclick = () => onPick(i); row.appendChild(b);
    });
    return row;
  }
  const traitOf = id => { const i = arenaCheatInfo(id); return { id: i.id, name: i.name, desc: i.desc }; };
  function buffsHTML(run, title) {
    if (!run.buffs.length) return '';
    const wrap = document.createElement('div'); wrap.className = 'ar-buffs';
    wrap.innerHTML = `<h4>${title || '내 특성'}</h4>`;
    const row = document.createElement('div'); row.className = 'ar-trait-row';
    run.buffs.forEach(id => row.appendChild(traitCard(traitOf(id), { cls: 'mini' })));
    wrap.appendChild(row); return wrap;
  }
  function section(cls, html) { const d = document.createElement('div'); d.className = cls; if (html) d.innerHTML = html; return d; }
  function btn(text, cls, fn, sub) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'menu-btn ' + (cls || '');
    b.innerHTML = esc(text) + (sub ? `<span class="desc">${esc(sub)}</span>` : ''); b.onclick = fn; return b;
  }

  function render() {
    const box = body(); if (!box) return;
    box.innerHTML = '';
    if (!st) { box.innerHTML = '<p class="ar-loading">불러오는 중…</p>'; return; }
    const run = st.run;
    if (!run) return renderLobby(box);
    if (run.phase === 'hero') return renderHero(box, run);
    if (run.phase === 'draft') return renderDraft(box, run);
    if (run.phase === 'choice') return run.pending.kind === 'buff' ? renderBuff(box, run) : renderSwap(box, run);
    return renderReady(box, run);
  }

  function renderLobby(box) {
    const s = st.stats || {};
    box.appendChild(section('ar-intro', `
      <p class="ar-lead">카드 3장 중 1장을 30번 골라 즉석 덱을 만들고, <b>상급 AI(학습 모델)</b>와 계속 싸워요.<br><b>${ARENA.MAX_LOSSES}패</b>를 하거나 <b>${ARENA.MAX_WINS}승</b>을 하면 끝나고, 승수만큼 보상을 받아요.</p>
      <ul class="ar-rules">
        <li>🃏 같은 카드도 몇 장이든 넣을 수 있어요. 내 컬렉션과는 상관없어요.</li>
        <li>🔁 이길 때마다 카드 3장 중 1장을 덱의 카드 하나와 바꿀 수 있어요.</li>
        <li>✨ ${ARENA.BUFF_EVERY}승 · ${ARENA.BUFF_EVERY * 2}승 · ${ARENA.BUFF_EVERY * 3}승을 하면 내 특성을 하나 골라요.</li>
        <li>😈 대신 이길 때마다 상대 AI 특성이 하나씩 늘고, 상대 덱에 희귀 · 특급 · 전설 카드가 더 많이 나와요.</li>
        <li>⚠️ 판 도중에 새로고침하거나 나가면 그 판은 패배예요.</li>
      </ul>`));
    const tbl = section('ar-reward-table');
    tbl.innerHTML = `<h4>보상</h4><div class="ar-rw">${ARENA.REWARDS.map((r, w) => `<span class="${w === ARENA.MAX_WINS ? 'top' : ''}"><b>${w}승</b>${esc(arenaRewardText(r))}</span>`).join('')}</div>`;
    box.appendChild(tbl);
    const rt = section('ar-reward-table ar-rates');                    // v181 카드 등급 확률 공개
    rt.innerHTML = `<h4>카드 등급 확률 <small>3장은 모두 같은 등급 · 모험 · 보스 카드 포함</small></h4><table class="ar-rate-tbl"><tr><th>등급</th><th>보통</th><th>${ARENA.GUARANTEE_PICKS.join('·')}번째 · 교체 카드</th><th>카드 수</th></tr>${
      arenaRateTable().map(x => `<tr class="r${RARITY_ORDER.indexOf(x.rarity)}"><td>${esc(x.rarity)}</td><td>${x.normal}%</td><td>${x.guarantee ? x.guarantee + '%' : '-'}</td><td>${x.cards}장</td></tr>`).join('')}</table>`;
    box.appendChild(rt);
    box.appendChild(section('ar-stats', s.runs ? `<span>최고 <b>${s.best}승</b></span><span>평균 <b>${s.avg}승</b></span><span>${ARENA.MAX_WINS}승 <b>${s.twelve}번</b></span><span>이번 주 최고 <b>${s.weekBest}승</b></span><span>참가 <b>${s.runs}번</b></span>` : '<span>아직 투기장 기록이 없어요.</span>'));
    const btns = section('ar-btns');
    if (st.free > 0) btns.appendChild(btn(`무료 입장 (오늘 ${st.free}번)`, 'primary', () => enter(true)));
    const gold = Economy.get().gold;
    btns.appendChild(btn(`입장 ${fmt(ARENA.ENTRY)}골드`, st.free > 0 ? '' : 'primary', () => enter(false), gold < ARENA.ENTRY ? `골드가 부족해요 (보유 ${fmt(gold)})` : `보유 ${fmt(gold)}골드`));
    btns.appendChild(btn('투기장 순위 · 12승 덱 보기', '', () => window.open('/ranking#arena', '_blank', 'noopener')));
    box.appendChild(btns);
  }
  async function enter(free) {
    if (!free && Economy.get().gold < ARENA.ENTRY) { msg(`골드가 부족해요. (필요 ${fmt(ARENA.ENTRY)})`); return; }
    if (await call('enter', { free })) render();
  }

  function renderHero(box, run) {
    box.appendChild(section('ar-step', `<b>1단계</b> 영웅 능력을 하나 고르세요 <small>이번 투기장 동안 계속 써요</small>`));
    const grid = section('ar-heroes power-grid');
    run.heroOptions.forEach((id, i) => {
      const h = heroInfo(id), art = typeof hpArtOf === 'function' ? hpArtOf(id) : '';
      const b = document.createElement('button'); b.type = 'button'; b.className = 'power-pick';
      b.innerHTML = (art ? `<span class="pp-icon pp-img" style="background-image:url('${art}')"></span>` : `<span class="pp-icon">${esc(h.icon)}</span>`) + `<b>${esc(h.name)}</b><small>${esc(h.text)}</small>`;
      b.onclick = async () => { if (await call('hero', { index: i })) render(); };
      grid.appendChild(b);
    });
    box.appendChild(grid);
    box.appendChild(retireBtn(run));
  }

  function renderDraft(box, run) {
    const h = heroInfo(run.hero), guarantee = ARENA.GUARANTEE_PICKS.includes(run.pickNo);
    box.appendChild(section('ar-step', `<b>카드 고르기 ${run.pickNo} / ${ARENA.DECK_SIZE}</b> <small>${esc(h.icon)} ${esc(h.name)}${guarantee ? ' · 이번엔 희귀 이상' : ''}</small>`));
    const prog = section('ar-progress'); prog.innerHTML = `<span style="width:${Math.round((run.pickNo - 1) / ARENA.DECK_SIZE * 100)}%"></span>`; box.appendChild(prog);
    box.appendChild(cardChoice(run.offer || [], async i => { if (await call('pick', { index: i })) render(); }, { deck: run.deck }));
    if (run.deck.length) {
      const side = section('ar-side');
      side.appendChild(section('ar-curve-wrap', `<h4>마나 곡선 <small>${run.deck.length}장</small></h4>${curveHTML(run.deck)}`));
      const dl = section('ar-deck-wrap', '<h4>지금까지 고른 카드</h4>'); dl.appendChild(deckList(run.deck)); side.appendChild(dl);
      box.appendChild(side);
    }
    box.appendChild(retireBtn(run));
  }

  function renderReady(box, run) {
    const h = heroInfo(run.hero);
    box.appendChild(section('ar-head', pips(run)));
    const info = section('ar-next');
    const n = run.nextAiCheats;
    const ar = run.nextAiRates ? arenaRateTable(run.nextAiRates) : null;
    info.innerHTML = `<span>${esc(h.icon)} 내 영웅 능력 <b>${esc(h.name)}</b></span><span>😈 다음 상대 특성 <b>${n ? n + '개' : '없음'}</b></span>${ar ? `<span>🃏 다음 상대 덱 <b>${ar.slice(1).map(x => `${x.rarity} ${x.normal}%`).join(' · ')}</b></span>` : ''}<span>🎁 지금 그만두면 <b>${esc(arenaRewardText(run.nextReward))}</b></span>`;
    box.appendChild(info);
    const b = buffsHTML(run); if (b) box.appendChild(b);
    const btns = section('ar-btns');
    btns.appendChild(btn(run.phase === 'match' ? '대전 다시 시작' : `${run.wins + run.losses + 1}번째 대전 시작`, 'primary', start));
    if (run.phase === 'match') btns.appendChild(section('ar-warn', '⚠️ 끝나지 않은 판이 있어요. 다시 시작하면 그 판은 패배로 처리돼요.'));
    box.appendChild(btns);
    const side = section('ar-side');
    side.appendChild(section('ar-curve-wrap', `<h4>마나 곡선</h4>${curveHTML(run.deck)}`));
    const dl = section('ar-deck-wrap', `<h4>내 투기장 덱 <small>${run.deck.length}장</small></h4>`); dl.appendChild(deckList(run.deck)); side.appendChild(dl);
    box.appendChild(side);
    box.appendChild(retireBtn(run));
  }

  function renderBuff(box, run) {
    box.appendChild(section('ar-head', pips(run)));
    box.appendChild(section('ar-step', `<b>✨ ${run.wins}승 달성!</b> 내 특성을 하나 고르세요 <small>남은 투기장 판마다 계속 적용돼요</small>`));
    const row = section('ar-trait-row pick');
    run.pending.options.forEach((id, i) => {
      const card = traitCard(traitOf(id), { cls: 'pickable' }); card.tabIndex = 0; card.setAttribute('role', 'button');
      const go = async () => { if (await call('choose', { index: i })) { toast(`특성 획득: ${arenaCheatInfo(id).name}`, 'gold'); render(); } };
      card.onclick = go; card.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } };
      row.appendChild(card);
    });
    box.appendChild(row);
    const b = buffsHTML(run, '이미 가진 특성'); if (b) box.appendChild(b);
  }

  function renderSwap(box, run) {
    box.appendChild(section('ar-head', pips(run)));
    const cards = run.pending.cards;
    box.appendChild(section('ar-step', swapPick == null
      ? `<b>🔁 ${run.wins}승!</b> 덱에 넣을 카드를 하나 고르세요 <small>고르지 않고 넘어가도 돼요</small>`
      : `<b>「${esc(cards[swapPick])}」</b>와 바꿀 내 덱 카드를 누르세요`));
    box.appendChild(cardChoice(cards, i => { swapPick = swapPick === i ? null : i; render(); }, { selected: swapPick, deck: run.deck }));
    const btns = section('ar-btns');
    if (swapPick != null) btns.appendChild(btn('다른 카드 고르기', '', () => { swapPick = null; render(); }));
    btns.appendChild(btn('바꾸지 않고 넘어가기', '', async () => { swapPick = null; if (await call('choose', { index: -1 })) render(); }));
    const side = section('ar-side');
    side.appendChild(section('ar-curve-wrap', `<h4>마나 곡선</h4>${curveHTML(run.deck)}`));
    const dl = section('ar-deck-wrap', `<h4>${swapPick == null ? '내 투기장 덱' : '뺄 카드 고르기'}</h4>`);
    dl.appendChild(deckList(run.deck, swapPick == null ? null : async k => {
      const pick = swapPick, out = run.deck[k];
      if (await call('choose', { index: pick, replace: k })) { swapPick = null; toast(`${out} → ${cards[pick]}`); render(); }
    }));
    side.appendChild(dl); box.appendChild(side);
    box.appendChild(btns);
  }

  function retireBtn(run) {
    const wrap = section('ar-retire');
    const b = document.createElement('button'); b.type = 'button'; b.className = 'menu-btn danger-lite';
    b.innerHTML = `그만두기<span class="desc">지금 보상: ${esc(arenaRewardText(arenaReward(run.wins)))}</span>`;
    let armed = false;
    b.onclick = async () => {
      if (!armed) { armed = true; b.classList.add('armed'); b.firstChild.textContent = '정말 그만둘까요? 한 번 더 누르면 끝나요'; setTimeout(() => { armed = false; if (b.isConnected) { b.classList.remove('armed'); b.firstChild.textContent = '그만두기'; } }, 4000); return; }
      if (await call('retire')) { render(); showEnded(); }
    };
    wrap.appendChild(b); return wrap;
  }

  // ---------- 끝난 런 ----------
  function showEnded() {
    const e = lastEnded; if (!e) return; lastEnded = null;
    const rw = e.reward || {}, title = `투기장 ${e.wins}승 ${e.losses}패${e.retired ? ' (그만둠)' : ''}`;
    const parts = [rw.gold ? `+${fmt(rw.gold)}골드` : '', rw.dust ? `가루 +${rw.dust}` : ''].filter(Boolean).join(' · ');
    toast(title + (parts ? ` · ${parts}` : ''), 'gold');
    if ((rw.packs || []).length) {
      playPacks({ title: `${title} 보상`, packLabel: '투기장 보상 팩', spent: 0, sumInfo: parts,
        packs: rw.packs.map(cards => ({ cards, refund: 0, pityHit: null })) });
    }
    if (typeof updateDeckMenuDesc === 'function') updateDeckMenuDesc();
  }

  // ---------- 대전 ----------
  async function start() {
    const r = await call('start');
    if (!r) return;
    if (!r.id) { render(); if (lastEnded) showEnded(); return; }   // 하던 판이 패배로 처리되어 런이 끝남
    await Preload.ensure();
    await HardAI.ensure();
    if ((r.roll || []).length) await briefCheats(r.roll, r.run.wins);
    begin(r);
  }
  // 이번 상대가 가진 특성을 보여 준다 (배팅 특성 뽑기와 같은 카드 모양)
  function briefCheats(list, wins) {
    return new Promise(resolve => {
      const m = document.createElement('div'); m.className = 'brief-modal'; m.setAttribute('role', 'dialog'); m.setAttribute('aria-modal', 'true');
      m.innerHTML = `<div class="roll-box"><h3></h3><p class="roll-sub"></p><div class="roll-cards"></div><div class="brief-btns"><button type="button" class="btn-go">대전 시작</button></div></div>`;
      m.querySelector('h3').textContent = `상대 특성 ${list.length}개`;
      m.querySelector('.roll-sub').textContent = `${wins}승 · 이길 때마다 상대 특성이 하나씩 늘어요`;
      const box = m.querySelector('.roll-cards'); box.style.justifyContent = 'center'; if (list.length > 6) box.classList.add('many');
      list.forEach(c => box.appendChild(traitCard({ id: c.id, name: c.name, desc: c.desc, global: !!(cheatById(c.id) || {}).global }, { isNew: !codexHas(c.id), cls: 'pop' })));
      m.querySelector('.btn-go').onclick = () => { m.remove(); resolve(); };
      document.body.appendChild(m); m.querySelector('.btn-go').focus();
    });
  }
  function begin(r) {
    const d = DIFFICULTY.hard, run = r.run;
    game = { key: 'hard', mode: 'arena', ticket: r.id, bet: 0, tier: 0, cheats: (r.roll || []).map(c => ({ id: c.id, icon: c.icon, name: c.name, desc: c.desc })), pool: 0, settled: false, result: null,
      arena: { wins: run.wins, losses: run.losses, buffs: r.me.buffs.slice() }, deckNames: r.me.deck.slice() };
    QStats.start(); setTimeout(aiGreet, 0);
    Bot = d.bot;
    Host.state = newGame(Math.random, { mods: [r.me.mods || {}, r.ai.mods || {}], decks: [r.me.deck, r.ai.deck], freeDeck: [true, true], heroPowers: [r.me.hero, r.ai.hero] });
    view = Host.view(MY);
    ui.selected = null; ui.pending = null; ui.busy = false; stopArrow(); closeDeck(); resetSurrenderBtn();
    $('logList').innerHTML = ''; $('overlay').classList.remove('show'); $('overlayReward').innerHTML = '';
    $('verBadge').textContent = VERSION;
    const iFirst = Host.state.first === MY;
    $('diffBadge').textContent = `투기장 ${run.wins}승 ${run.losses}패, ${iFirst ? '선공' : '후공'}`;
    document.querySelector('#aiHero .name').textContent = '투기장 상대 · 상급 AI';
    overlayBtn('투기장으로');
    $('menu').classList.add('hidden');
    updateWallet();
    logLine(`투기장 ${run.wins + run.losses + 1}번째 대전, 상급 AI` + (iFirst ? ', 선공' : ', 후공'));
    if (HardAI.note) logLine(HardAI.note);
    if (game.arena.buffs.length) logLine('내 특성: ' + game.arena.buffs.map(id => arenaCheatInfo(id).name).join(' / '));
    if (game.cheats.length) logLine('상대 특성: ' + game.cheats.map(c => c.desc).join(' / '));
    beginMatch();
  }
  function overlayBtn(text) { const b = document.querySelector('#overlay button[onclick="goToMenu()"]'); if (b) b.textContent = text; }
  // ui.js finishGame 이 부른다 (한 판에 한 번)
  function finishGame(g, winner) {
    logLine(winner === 'me' ? '투기장 승리!' : winner === 'draw' ? '무승부: 승패에 반영되지 않아요' : '투기장 패배');
    g.arenaRes = null;
    g.settleP = ServerStore.arena('finish', { id: g.ticket, winner }).then(r => {
      g.arenaRes = r; if (r.run !== undefined) st = r; if (r.ended) lastEnded = r.ended;
      updateWallet(); updateBadge();
      if (game === g && $('overlay').classList.contains('show')) $('overlayReward').innerHTML = rewardHTML(g) + (typeof beatenHTML === 'function' ? beatenHTML() : '');
    });
  }
  function rewardHTML(g) {
    const r = g.arenaRes;
    if (!r) return '<span class="sub2">결과를 저장하는 중…</span>';
    if (!r.ok) return `<span class="minus">${esc(r.error || '결과를 저장하지 못했어요')}</span>`;
    const e = r.ended, run = r.run;
    if (e) return `<span class="plus">투기장 종료 · ${e.wins}승 ${e.losses}패</span><span class="sub2">${esc(arenaRewardText(arenaReward(e.wins)))}</span><span class="sub2">「투기장으로」를 누르면 보상 팩을 열어요</span>`;
    if (!run) return '';
    const next = run.pending ? (run.pending.kind === 'buff' ? '✨ 특성 고르기 · 🔁 카드 교체' : '🔁 카드 교체') : '';
    return `<span>${run.wins}승 ${run.losses}패</span>${next ? `<span class="sub2">투기장으로 돌아가서 ${next}</span>` : ''}<span class="sub2">${run.losses >= ARENA.MAX_LOSSES - 1 ? '한 번 더 지면 끝나요' : `${ARENA.MAX_LOSSES - run.losses}패 남음`}</span>`;
  }

  // ---------- 메인 메뉴 배지 (오늘 무료 입장 · 진행 중) ----------
  function updateBadge() {
    const el = $('arenaMenuBadge'); if (!el || !st) return;
    el.textContent = st.run ? `진행 중 ${st.run.wins}승 ${st.run.losses}패` : st.free > 0 ? '오늘 무료 입장' : '';
    el.hidden = !el.textContent;
  }
  ServerStore.ready.then(async () => {
    const r = await ServerStore.arena(null);
    if (r && r.ok) { st = r; updateBadge(); if (r.forfeit) toast('끝나지 않은 투기장 판이 패배로 처리됐어요.'); if (r.ended) lastEnded = r.ended; }
  }).catch(() => {});

  return { open, render, finishGame, rewardHTML, afterMatch: () => overlayBtn('처음 화면으로') };
})();
