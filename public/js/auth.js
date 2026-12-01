// auth.js — 게임 화면(index.html)용: 로그인 확인 + 메뉴 오른쪽 위에 사용자 이름/로그아웃 표시
// (골드 칩 옆 #userBar. 메뉴 화면 안에 있어서 게임이 시작되면 같이 가려진다)
// 서버가 이미 로그인 안 한 사람을 로그인 화면으로 보내지만, 세션이 만료된 채 열려 있는 경우를 위해 한 번 더 확인한다.
// v141 닉네임이 없는 옛 계정이면 닉네임을 정하는 창을 띄운다 (한 번 정하면 바꿀 수 없다)
// v179 「계정」 버튼: 비밀번호 바꾸기 (다른 기기는 모두 로그아웃) · 다른 기기 모두 로그아웃
(() => {
  window.CURRENT_USER = null;
  const setName = n => { const el = document.querySelector('#userBar .uname'); if (el) el.textContent = n; };

  function askNickname(user) {
    const box = document.createElement('div');
    box.id = 'nickGate';
    box.innerHTML = `<form class="ng-panel" autocomplete="off">
      <h3>닉네임 정하기</h3>
      <p>닉네임은 대전 상대·친구·순위표에 보이는 이름이에요. 지금은 아이디 <b></b> 로 보이고 있어요.</p>
      <input maxlength="12" placeholder="2~12자" required>
      <p class="ng-warn">⚠ 닉네임은 한 번 정하면 바꿀 수 없어요.</p>
      <p class="ng-err" role="alert"></p>
      <button type="submit" class="end-turn">이 닉네임으로 정하기</button>
    </form>`;
    box.querySelector('b').textContent = user.username;
    document.body.appendChild(box);
    const form = box.querySelector('form'), inp = box.querySelector('input'), err = box.querySelector('.ng-err'), btn = box.querySelector('button');
    let armed = '';
    setTimeout(() => inp.focus(), 50);
    inp.oninput = () => { armed = ''; btn.textContent = '이 닉네임으로 정하기'; err.textContent = ''; };
    form.onsubmit = async e => {
      e.preventDefault();
      const nickname = inp.value.trim();
      if (!/^[A-Za-z0-9_가-힣]{2,12}$/.test(nickname)) { err.textContent = '닉네임은 2~12자의 한글·영문·숫자·밑줄(_)만 쓸 수 있어요.'; return; }
      if (armed !== nickname) { armed = nickname; btn.textContent = `${nickname} 확정`; err.textContent = ''; return; }
      btn.disabled = true;
      try {
        const r = await fetch('/api/profile/nickname', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nickname }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) { err.textContent = d.error || '닉네임을 저장하지 못했어요.'; armed = ''; btn.textContent = '이 닉네임으로 정하기'; return; }
        Object.assign(window.CURRENT_USER, d.me); setName(d.me.name);
        if (typeof PvpClient !== 'undefined' && PvpClient._state) PvpClient._state.meName = d.me.name;
        if (typeof Friends !== 'undefined') Friends.load();
        box.remove();
      } catch (_) { err.textContent = '서버에 연결할 수 없어요.'; }
      finally { btn.disabled = false; }
    };
  }

  const post = async (url, body) => {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    return { ok: r.ok, data: await r.json().catch(() => ({})) };
  };
  function openAccount(user) {
    if (document.getElementById('acctGate')) return;
    const box = document.createElement('div');
    box.id = 'acctGate';
    box.innerHTML = `<div class="ng-panel">
      <h3>계정</h3>
      <p>아이디 <b class="ac-id"></b> · 로그인한 기기 <b class="ac-n">…</b>대</p>
      <h4>비밀번호 바꾸기</h4>
      <form class="ac-pw" autocomplete="off">
        <input type="password" name="cur" placeholder="지금 비밀번호" autocomplete="current-password" required>
        <input type="password" name="nw" placeholder="새 비밀번호 (8~72자)" autocomplete="new-password" required>
        <input type="password" name="nw2" placeholder="새 비밀번호 한 번 더" autocomplete="new-password" required>
        <p class="ng-err" role="alert"></p>
        <button type="submit" class="end-turn">비밀번호 바꾸기</button>
        <p>바꾸면 이 기기만 남고 다른 기기는 모두 로그아웃돼요.</p>
      </form>
      <h4>다른 기기 모두 로그아웃</h4>
      <p>비밀번호가 새어 나간 것 같거나, 남의 기기에서 로그인했다면 눌러 주세요.</p>
      <p class="ng-ok ac-msg" role="status"></p>
      <button type="button" class="end-turn ac-out">다른 기기 모두 로그아웃</button>
      <button type="button" class="ac-close">닫기</button>
    </div>`;
    box.querySelector('.ac-id').textContent = user.username;
    document.body.appendChild(box);
    const count = () => fetch('/api/sessions').then(r => r.json()).then(d => { box.querySelector('.ac-n').textContent = d.count ?? '?'; }).catch(() => {});
    count();
    const close = () => box.remove();
    box.querySelector('.ac-close').onclick = close;
    box.addEventListener('click', e => { if (e.target === box) close(); });
    const form = box.querySelector('.ac-pw'), err = form.querySelector('.ng-err'), msg = box.querySelector('.ac-msg');
    form.onsubmit = async e => {
      e.preventDefault(); err.textContent = ''; msg.textContent = '';
      const cur = form.cur.value, nw = form.nw.value;
      if (nw !== form.nw2.value) { err.textContent = '새 비밀번호가 서로 달라요.'; return; }
      const btn = form.querySelector('button'); btn.disabled = true;
      try {
        const r = await post('/api/password', { current: cur, next: nw });
        if (!r.ok) { err.textContent = r.data.error || '비밀번호를 바꾸지 못했어요.'; return; }
        form.reset(); msg.textContent = `비밀번호를 바꿨어요. 다른 기기 ${r.data.loggedOut || 0}대를 로그아웃했어요.`; count();
      } catch (_) { err.textContent = '서버에 연결할 수 없어요.'; }
      finally { btn.disabled = false; }
    };
    box.querySelector('.ac-out').onclick = async ev => {
      ev.target.disabled = true; msg.textContent = '';
      try {
        const r = await post('/api/logout-others');
        msg.textContent = r.ok ? `다른 기기 ${r.data.loggedOut || 0}대를 로그아웃했어요.` : (r.data.error || '처리하지 못했어요.'); count();
      } catch (_) { msg.textContent = '서버에 연결할 수 없어요.'; }
      finally { ev.target.disabled = false; }
    };
  }

  fetch('/api/me').then(async r => {
    if (r.status === 401) { location.replace('/login.html'); return; }
    if (!r.ok) return;
    const { user } = await r.json();
    window.CURRENT_USER = user;
    if (!user.nickname) askNickname(user);
    const bar = document.getElementById('userBar');
    if (!bar) return;
    const name = document.createElement('span'); name.className = 'uname'; name.textContent = (user.name || user.username); name.title = '아이디: ' + user.username;   // v136 닉네임이 있으면 닉네임
    const out = document.createElement('button'); out.type = 'button'; out.textContent = '로그아웃';
    out.onclick = async () => {
      try { await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch (_) {}
      location.replace('/login.html');
    };
    const acct = document.createElement('button'); acct.type = 'button'; acct.textContent = '계정'; acct.title = '비밀번호 바꾸기 · 다른 기기 로그아웃';   // v179
    acct.onclick = () => openAccount(user);
    bar.replaceChildren(name, acct, out);
    bar.hidden = false;
  }).catch(() => {});
})();
