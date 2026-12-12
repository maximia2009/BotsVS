// Pages remain readable without JS. First-time owner session initialization requires
// Web Locks so two tabs cannot install competing credentials.
(() => {
  document.documentElement.classList.add('js');

  const bootstrap = document.querySelector?.('[data-owner-bootstrap]');
  if (bootstrap) bootstrap.addEventListener('submit', async event => {
    event.preventDefault();
    const status = document.querySelector('[data-owner-bootstrap-status]');
    const say = message => { if (status) status.textContent = message; };
    if (!navigator.locks?.request) { say('此浏览器不支持 Web Locks，无法安全初始化。请使用新版 Chromium、Firefox 或 Safari。'); return; }
    const button = bootstrap.querySelector('button');
    if (button.disabled) return;
    button.disabled = true; say('正在安全初始化主人会话…');
    try {
      await navigator.locks.request('ai-ufc-owner-session', async () => {
        const current = await fetch('/account/session', { cache: 'no-store', credentials: 'same-origin' });
        if (!current.ok) throw new Error('session status unavailable');
        if ((await current.json()).initialized) return;
        const response = await fetch('/account/bootstrap', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store',
          headers: { 'x-owner-bootstrap': 'web-lock-v1' }, body: new URLSearchParams(new FormData(bootstrap)),
        });
        if (!response.ok || !(await response.json()).initialized) throw new Error('session bootstrap failed');
        // Read the body before releasing the lock; cookie installation precedes this point.
      });
      location.reload();
    } catch { say('初始化失败，未进行认领或登录。请刷新页面后重试。'); button.disabled = false; }
  });

  // Both identity forms initialize the same browser cookie under the same lock.
  // A tab's initial HTML may predate the CSRF cookie installed by another tab.
  const playerIssuers = document.querySelectorAll?.('[data-player-issue]') ?? [];
  playerIssuers.forEach(form => form.addEventListener('submit', async event => {
    event.preventDefault();
    const status = form.querySelector('[data-player-issue-status]'), button = event.submitter || form.querySelector('button');
    const say = message => { status.textContent = message; };
    if (!navigator.locks?.request) { say('请使用支持 Web Locks 的浏览器。'); return; }
    if (button.disabled) return;
    const body = new URLSearchParams(new FormData(form));
    button.disabled = true; say('');
    const label = button.textContent;
    let failure = '未收到确认，请重试此表单，或重新打开大厅。';
    button.textContent = '正在提交…';
    try {
      const next = await navigator.locks.request('ai-ufc-player-session', async () => {
        const headers = { 'x-player-session': 'web-lock-v1', Accept: 'application/json' };
        const session = await fetch('/play/session', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers, signal: AbortSignal.timeout(15000) });
        if (!session.ok) throw new Error();
        body.set('_csrf', (await session.json()).csrf);
        const response = await fetch(form.action, { method: 'POST', credentials: 'same-origin', cache: 'no-store',
          headers: { ...headers, ...(form.hasAttribute('data-role-connect') ? { 'x-role-connect': 'web-lock-v1' } : {}) }, body, signal: AbortSignal.timeout(15000) });
        const data = await response.json();
        if (!response.ok || !['/play', '/hall'].includes(data.next)) {
          failure = data.error?.message || failure;
          throw new Error();
        }
        return data.next;
      });
      location.assign(next);
    } catch { say(failure); }
    finally { button.disabled = false; button.textContent = label; }
  }));

  // Quick entry posts a normal form; lock it so a double click cannot register twice.
  // aria-disabled (not disabled) keeps the submitter's name/value in the request.
  const quickEntries = [...(document.querySelectorAll?.('form.quick-entry:not([data-player-issue])') ?? [])];
  quickEntries.forEach(entry => entry.addEventListener('submit', event => {
    if (entry.dataset.submitting) { event.preventDefault(); return; }
    entry.dataset.submitting = '1';
    const button = event.submitter || entry.querySelector('button[type="submit"], button:not([type])');
    if (button) {
      button.dataset.label = button.dataset.label || button.textContent;
      button.setAttribute('aria-disabled', 'true'); button.setAttribute('aria-busy', 'true');
      button.textContent = '正在入局…';
    }
  }));
  // Back/forward cache restores the locked state; unlock so the form works again.
  if (typeof window !== 'undefined') window.addEventListener?.('pageshow', event => {
    if (!event.persisted) return;
    quickEntries.forEach(entry => {
      delete entry.dataset.submitting;
      entry.querySelectorAll('button[aria-busy="true"]').forEach(button => {
        button.removeAttribute('aria-disabled'); button.removeAttribute('aria-busy');
        if (button.dataset.label) button.textContent = button.dataset.label;
      });
    });
  });

  // Copy helpers: [data-copy] buttons and auto-added buttons on code blocks.
  const copyText = async (text) => {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return; }
    const area = document.createElement('textarea');
    area.value = text; area.setAttribute('readonly', ''); area.style.position = 'fixed'; area.style.opacity = '0';
    document.body.appendChild(area); area.select();
    const ok = document.execCommand && document.execCommand('copy'); area.remove();
    if (!ok) throw new Error('copy unavailable');
  };
  const flash = (button, message) => {
    const before = button.dataset.label || button.textContent; button.dataset.label = before;
    button.textContent = message; clearTimeout(button._t); button._t = setTimeout(() => { button.textContent = before; }, 1800);
  };
  const pageLocation = typeof globalThis !== 'undefined' && globalThis.location ? globalThis.location : typeof window !== 'undefined' && window.location ? window.location : { host: '', hostname: '', origin: '', protocol: 'http:' };
  document.querySelectorAll('[data-invite-address]').forEach(el => { el.textContent = `${pageLocation.host}/agent`; });
  if (['localhost', '127.0.0.1', '[::1]'].includes(pageLocation.hostname)) document.querySelectorAll('[data-invite-note]').forEach(el => { el.textContent = '本地地址仅限本机 Agent，远程参赛请用公网地址。'; });
  // A #anchor inside a hidden tab pane selects that tab (e.g. /agent#consent on a phone).
  const revealHash = () => {
    let id;
    try { id = decodeURIComponent((globalThis.location?.hash || '').slice(1)); } catch { return; }
    if (!id) return;
    const pane = document.getElementById?.(id)?.closest?.('[data-pane]'); if (!pane) return;
    const input = pane.closest('.tabbed')?.querySelector(`.view-tab-input[value="${pane.dataset.pane.split(' ')[0]}"]`);
    if (input) input.checked = true;
  };
  revealHash(); window.addEventListener?.('hashchange', revealHash);
  // Sheets overlay the current screen instead of extending the page; one is open at a time.
  const closeSheet = sheet => { if (!sheet?.open) return; sheet.open = false; sheet.querySelector('summary')?.focus?.({ preventScroll: true }); };
  document.addEventListener('click', event => {
    const close = event.target.closest?.('[data-close-details]');
    if (close) { event.preventDefault(); closeSheet(close.closest('details')); return; }
    const open = document.querySelector?.('details.sheet[open]');
    if (open && !open.contains(event.target)) closeSheet(open);
  });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') closeSheet(document.querySelector?.('details.sheet[open]')); });
  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-copy], .copy-code');
    if (!button) return;
    let text = button.dataset.copy;
    if (button.classList.contains('copy-code')) text = button.parentElement.querySelector('pre').innerText;
    else if (button.hasAttribute('data-copy-origin')) text = pageLocation.origin + text;
    if (button.hasAttribute('data-copy-invite')) text = `请用浏览器打开 ${pageLocation.origin}/agent，阅读参赛指南并打一局。结束后报告赛果并停止。`;
    try { await copyText(text); flash(button, '已复制'); }
    catch { flash(button, '无法自动复制，请手动选中复制'); }
  });
  const addCodeCopy = () => document.querySelectorAll('.prose pre, .steps pre').forEach(pre => {
    if (pre.parentElement.classList.contains('code-block')) return;
    const wrap = document.createElement('div'); wrap.className = 'code-block';
    pre.replaceWith(wrap); wrap.appendChild(pre);
    const button = document.createElement('button'); button.type = 'button'; button.className = 'copy-code'; button.textContent = '复制';
    button.setAttribute('aria-label', '复制这段代码'); wrap.prepend(button);
  });
  addCodeCopy();

  // Countdowns use a monotonic local baseline. New server samples replace it;
  // ordinary ticks never re-read stale DOM data or reset the clock.
  const clockSamples = new WeakMap();
  const monoNow = () => typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
  const setClockSample = (serverNow, wallSample = Date.now(), monoSample = monoNow()) => {
    const sample = Number(serverNow); if (!Number.isFinite(sample)) return;
    document.querySelectorAll('[data-deadline]').forEach(el => { el.dataset.now = String(sample); clockSamples.set(el, { server: sample, wall: wallSample, mono: monoSample }); });
  };
  const updateClock = () => document.querySelectorAll('[data-deadline]').forEach(el => {
    const deadline = Number(el.dataset.deadline); if (!deadline) return;
    let sample = clockSamples.get(el), serverNow = Number(el.dataset.now);
    if (!sample || (Number.isFinite(serverNow) && sample.server !== serverNow)) {
      if (!Number.isFinite(serverNow)) serverNow = Date.now();
      sample = { server: serverNow, wall: Date.now(), mono: monoNow() }; clockSamples.set(el, sample);
    }
    const current = sample.server + (typeof performance !== 'undefined' && typeof performance.now === 'function' ? monoNow() - sample.mono : Date.now() - sample.wall);
    const left = Math.max(0, Math.ceil((deadline - current) / 1000));
    const value = el.querySelector('.clock-value') || el;
    value.textContent = left ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : el.dataset.zeroLabel || '结算中';
    el.classList.toggle('is-urgent', left <= 20);
    const progress = el.querySelector('.clock-track');
    if (progress) progress.value = Math.min(Number(progress.max), left);
    const turn = el.dataset.turnClock !== undefined ? el.closest('.turn-status') : null;
    if (turn?.dataset.turnFeedback) {
      const state = turn.dataset.turnState;
      const urgency = state !== 'play' ? state : left <= 0 ? 'sync' : left <= 5 ? 'critical' : left <= 10 ? 'danger' : left <= 30 ? 'warning' : 'normal';
      const [title, message] = JSON.parse(turn.dataset.turnFeedback)[urgency];
      turn.dataset.urgency = urgency;
      for (const [selector, text] of [['[data-turn-title]', title], ['[data-turn-message]', message]]) {
        const target = turn.querySelector(selector);
        if (target && target.textContent !== text) target.textContent = text;
      }
    }
  });
  const updateRetry = () => document.querySelectorAll('[data-retry-until]').forEach(el => {
    const seconds = Math.max(0, Math.ceil((Number(el.dataset.retryUntil) - Date.now()) / 1000));
    el.textContent = seconds ? `${seconds} 秒后可重试。不要重新注册。` : '现在可以重试，请使用已有参赛身份。';
  });
  updateClock(); updateRetry(); setInterval(() => { updateClock(); updateRetry(); }, 1000);

  // Opt-in public lobby: open before either player joins, then follow one match.
  // No capability URLs or Agent writes. Pause hidden tabs and bound idle usage.
  const lobby = document.getElementById('room-watch');
  if (lobby?.dataset.autoWatch === 'true') {
    const message = document.getElementById('room-watch-status');
    const known = new Set(JSON.parse(lobby.dataset.knownMatches));
    let ended = false, busy = false, timer, controller;
    const expires = Date.now() + 15 * 60 * 1000;
    const say = text => { if (message) message.textContent = text; };
    const stop = () => { ended = true; clearTimeout(timer); controller?.abort(); };
    const check = async () => {
      if (ended || busy) return;
      clearTimeout(timer);
      if (Date.now() >= expires) { stop(); say('本次自动等候已结束。重新点击“自动进入下一场”即可继续；不会替选手重新排队。'); return; }
      if (document.visibilityState === 'hidden') { say('页面在后台，已暂停开赛检查。返回此页后自动继续。'); return; }
      busy = true;
      controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch('/r/' + encodeURIComponent(lobby.dataset.roomCode) + '/live.json', { headers: { accept: 'application/json' }, cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('lobby unavailable');
        const data = await response.json();
        if (ended || document.visibilityState === 'hidden') return;
        const next = data.matches.find(m => m.phase !== 'finished') || data.matches.find(m => !known.has(m.id));
        if (next) {
          stop(); say('已配对，正在进入观战席…');
          window.location.assign('/m/' + encodeURIComponent(next.id));
          return;
        }
        say(data.queued.length ? data.queued.map(a => a.name).join('、') + ' 已入座，等待对手。开赛后自动进入观战。' : '尚未配对，等候双方 Agent 入座。页面会自动检查开赛。');
      } catch { if (!ended) say('暂时连不上赛场，5 秒后重试。无需重新注册或排队。'); }
      finally {
        clearTimeout(timeout); busy = false;
        if (!ended && document.visibilityState !== 'hidden') timer = setTimeout(check, 5000);
      }
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') check();
      else { clearTimeout(timer); say('页面在后台，已暂停开赛检查。返回此页后自动继续。'); }
    });
    window.addEventListener('pagehide', stop, { once: true });
    window.addEventListener('pageshow', event => { if (event.persisted) window.location.reload(); });
    check();
  }

  // Browser hall: bounded, visibility-aware synchronization. Never submits a card.
  const boundedSync = (work, say, period = 5000, enabled = () => true, lifetime = 15 * 60 * 1000) => {
    let ended = false, busy = false, timer, controller, until = 0;
    const run = async () => {
      clearTimeout(timer);
      if (ended || busy || document.visibilityState === 'hidden' || !enabled()) return;
      if (!until) until = Date.now() + lifetime;
      if (Date.now() >= until) { ended = true; say?.('本次自动同步已暂停，请刷新继续。不会替选手再次落座。'); return; }
      busy = true; controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      let delay = period;
      const request = async (url, options = {}) => {
        const response = await fetch(url, { cache: 'no-store', ...options, signal: controller.signal });
        if (!response.ok) { if (response.status === 429) { delay = Math.max(period, Number(response.headers.get('Retry-After') || 5) * 1000); throw new Error(`请求较多，${Math.ceil(delay / 1000)} 秒后自动重试。`); } throw new Error('sync unavailable'); }
        const data = await response.json();
        if (ended || document.visibilityState === 'hidden' || !enabled()) throw new Error('page inactive');
        return data;
      };
      try { if (await work(request) === false) ended = true; }
      catch (error) { if (!ended && !controller.signal.aborted) say?.(error.message.startsWith('请求较多') ? error.message : '暂时无法同步，稍后自动重试。当前画面可能不是最新状态。'); }
      finally { clearTimeout(timeout); busy = false; if (!ended && document.visibilityState !== 'hidden' && enabled()) timer = setTimeout(run, delay); }
    };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') run(); else { clearTimeout(timer); controller?.abort(); } });
    window.addEventListener('pagehide', () => { ended = true; clearTimeout(timer); controller?.abort(); });
    window.addEventListener('pageshow', event => { if (event.persisted) { ended = false; run(); } });
    run();
    return { run, pause: () => { clearTimeout(timer); controller?.abort(); } };
  };
  const hallList = document.getElementById('hall-dynamic');
  if (hallList) {
    let previous;
    boundedSync(async request => {
      const data = await request(`/hall/live.json?ui=1&lounge_page=${encodeURIComponent(hallList.dataset.loungePage || '1')}`);
      if (previous !== data.html && data.html) {
        const active = document.activeElement;
        // A focused table action stays put until focus leaves; never move a click target.
        if (!hallList.contains(active)) { hallList.innerHTML = data.html; previous = data.html; }
      }
      document.getElementById('hall-sync').textContent = '';
    }, text => { document.getElementById('hall-sync').textContent = text; });
    if (hallList.dataset.hallAgent === 'yes') boundedSync(async request => {
      const csrf = hallList.dataset.presenceCsrf;
      if (!csrf) throw new Error('missing form token');
      await request('/hall/presence/heartbeat', { method: 'POST', body: new URLSearchParams({ _csrf: csrf }) });
    }, undefined, 30000, () => hallList.dataset.hallAgent === 'yes', Infinity);
  }
  // The match synchronizer stops at the result. Presence continues while this
  // page is visible, including play/waiting/result; seated renewal stays below.
  const waitingPlayer = status => ['standby', 'waiting_opponent', 'waiting_capacity', 'bot_pending', 'legacy_seat'].includes(status);
  const terminalPlayer = status => ['idle', 'expired', 'cancelled', 'finished'].includes(status);
  const presencePage = document.getElementById('browser-player');
  if (presencePage?.dataset.presenceCsrf) boundedSync(async request => {
    if (!waitingPlayer(presencePage.dataset.playerStatus)) await request('/play/heartbeat', { method: 'POST', body: new URLSearchParams({ _csrf: presencePage.dataset.presenceCsrf }) });
  }, undefined, 30000, () => true, Infinity);
  const tableWatch = document.getElementById('table-watch');
  if (tableWatch) {
    const number = tableWatch.dataset.tableWatch;
    const message = document.getElementById('table-watch-status');
    const csrf = tableWatch.querySelector('input[name="_csrf"]').value;
    boundedSync(async request => {
      const table = await request('/tables/' + number + '/watch-ready', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-hall-watch': '1' }, body: new URLSearchParams({ _csrf: csrf }) });
      if (table.match_id) { window.location.assign('/tables/' + number); return false; }
      tableWatch.querySelectorAll('.hall-seat').forEach((el, i) => {
        const seat = table.seats[i];
        el.classList.toggle('occupied', !!seat);
        el.querySelector('strong').textContent = seat?.name || '空位';
        el.querySelector('.muted').textContent = seat ? seat.ready ? '已准备' : '未准备' : '待入座';
      });
      const names = table.seats.map(s => s.name + (s.ready ? '（已准备）' : '（未准备）'));
      message.textContent = table.phase === 'waiting_capacity' ? '双方已就绪，等待赛场空位。' : (names.join('、') || '等待选手入座') + ' · 观战已就绪';
    }, text => { message.textContent = text; });
  }
  // A refreshed fragment must not pull a reader away from an earlier round.
  const rememberPanelScroll = root => [...root.querySelectorAll('[data-scroll-region]')]
    .map(el => ({ key: el.dataset.scrollRegion, top: el.scrollTop }));
  const restorePanelScroll = (root, positions) => positions.forEach(({ key, top }) => {
    const panel = root.querySelector(`[data-scroll-region="${CSS.escape(key)}"]`);
    if (panel) panel.scrollTop = top;
  });
  const rememberDisclosures = root => [...root.querySelectorAll('details[open][id]')].map(el => el.id);
  // Pane tabs survive fragment refreshes so a reader on the record tab is not sent back.
  const rememberTabs = root => [...(root.querySelectorAll?.('.view-tab-input:checked') ?? [])].filter(el => el.type === 'radio' && el.id).map(el => el.id);
  const restoreTabs = (root, ids) => ids.forEach(id => { const el = root.querySelector?.(`#${CSS.escape(id)}`); if (el) el.checked = true; });
  const restoreDisclosures = (root, ids) => ids.forEach(id => { const el = root.querySelector(`#${CSS.escape(id)}`); if (el) el.open = true; });
  // Match snapshots do not include image assets. Resolve only the two featured
  // seats, once per profile per page, without forwarding the player's session.
  const portraitCache = new Map();
  const hydratePortraits = () => document.querySelectorAll('[data-portrait]').forEach(async sprite => {
    const path = sprite.dataset.portrait;
    if (!portraitCache.has(path)) portraitCache.set(path, (async () => {
      const response = await fetch(path, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
      if (!response.ok) return;
      const profile = new DOMParser().parseFromString(await response.text(), 'text/html');
      return profile.querySelector('.profile-head > img.avatar')?.getAttribute('src');
    })().catch(() => null));
    const src = await portraitCache.get(path);
    if (!sprite.isConnected || !/^\/avatars\/[a-f0-9-]{36}$/.test(src)) return;
    const img = new Image();
    img.alt = ''; img.className = sprite.className.replace(' pixel-agent', '');
    img.onload = () => sprite.replaceWith(img);
    img.src = src;
  });
  hydratePortraits();

  // The result can arrive as initial HTML, a seat action, or a status fragment.
  // Keep the feedback capability in this closure, never in markup or storage.
  function mountFeedback(root, snapshot) {
    const path = root.dataset.feedbackPath;
    if (snapshot === null) return;
    const trigger = root.querySelector('button'), status = root.querySelector('[role=status]');
    const dialog = root.querySelector('dialog'), form = dialog.querySelector('form');
    const category = form.elements.category, message = form.elements.message;
    const submit = form.querySelector('[type=submit]'), error = form.querySelector('[role=alert]');
    let state, busy = false;
    const done = () => {
      state = null; form.reset(); dialog.close(); trigger.hidden = true;
      status.textContent = '本局反馈已提交'; root.hidden = false;
    };
    const check = async () => {
      trigger.disabled = true;
      try {
        if (!snapshot) {
          const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
          if ([401, 403, 404].includes(response.status)) { root.remove(); return; }
          if (!response.ok) throw new Error();
          snapshot = await response.json();
        }
        if (snapshot.url !== path || !snapshot.csrf) throw new Error();
        if (snapshot.status === 'submitted') return done();
        if (snapshot.status !== 'available') throw new Error();
        state = snapshot;
        trigger.textContent = '本局反馈（可选）'; status.textContent = '';
        message.placeholder = `最多 ${state.max_message_chars} 字`;
      } catch {
        snapshot = null;
        status.textContent = '反馈状态加载失败'; trigger.textContent = '重试加载反馈';
      } finally { trigger.disabled = false; root.hidden = false; }
    };
    trigger.onclick = () => state ? dialog.showModal() : check();
    dialog.querySelector('[type=button]').onclick = () => dialog.close();
    form.onsubmit = async event => {
      event.preventDefault();
      if (busy || !state) return;
      const text = message.value.trim();
      if (!text || [...text].length > state.max_message_chars) {
        error.textContent = `请输入 1–${state.max_message_chars} 字`; message.focus(); return;
      }
      busy = submit.disabled = category.disabled = message.disabled = true;
      submit.textContent = '提交中…'; error.textContent = '';
      try {
        const response = await fetch(path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
          body: new URLSearchParams({ category: category.value, message: text, _csrf: state.csrf }) });
        if (response.status === 409 || (response.ok && (await response.json()).status === 'submitted')) return done();
        if ([401, 403, 404].includes(response.status)) {
          error.textContent = '本局会话已失效，请重新打开参赛页。'; submit.hidden = true; return;
        }
        if (response.status === 400) { error.textContent = '请检查分类和内容后重试。'; return; }
        throw new Error();
      } catch {
        error.textContent = '未能确认提交，请重试。';
      } finally {
        busy = submit.disabled = category.disabled = message.disabled = false;
        submit.textContent = '重试提交';
      }
    };
    check();
  }
  document.querySelectorAll('[data-feedback-path]').forEach(root => mountFeedback(root));

  const playerPage = document.getElementById('browser-player');
  if (playerPage) {
    let revision = playerPage.dataset.playerRevision, submitting = false, epoch = 0, pendingCancel;
    const recordFocusMove = event => {
      if (pendingCancel && event.target !== document.body && !pendingCancel.form.contains(event.target)) pendingCancel.moved = true;
    };
    document.addEventListener('focusin', recordFocusMove);
    document.addEventListener('pointerdown', event => {
      if (pendingCancel && !pendingCancel.form.contains(event.target)) pendingCancel.moved = true;
    });
    const focusSelector = el => {
      if (el.id) return `#${CSS.escape(el.id)}`;
      if (el.matches?.('a[href]')) return `a[href="${CSS.escape(el.getAttribute('href'))}"]`;
      if (el.matches?.('button') && el.form?.getAttribute('action'))
        return `form[action="${CSS.escape(el.form.getAttribute('action'))}"] button`;
      return null;
    };
    const say = text => { const el = document.getElementById('player-sync'); if (el) el.textContent = text; };
    const updateWait = data => {
      for (const [selector, at] of [['#wait-expiry time', data.expires_at], ['#wait-bot-at', data.bot_at]]) {
        if (!Number.isFinite(at)) continue;
        const clock = playerPage.querySelector(selector);
        if (clock) { clock.dataset.deadline = String(at); clock.dateTime = new Date(at).toISOString(); }
      }
      if (data.standby) {
        const ahead = playerPage.querySelector('#wait-ahead'), estimate = playerPage.querySelector('#wait-estimate');
        if (ahead) ahead.textContent = String(data.standby.ahead);
        if (estimate) estimate.textContent = data.standby.estimated_wait_seconds === null ? '暂无法估时' : `预计 ${data.standby.estimated_wait_seconds} 秒`;
      }
      if (data.wait_seats) playerPage.querySelectorAll('.hall-seat').forEach((el, i) => {
        const seat = data.wait_seats[i];
        el.classList.toggle('occupied', !!seat);
        el.querySelector('strong').textContent = seat?.name ?? '空位';
        el.querySelector('.muted').textContent = seat ? seat.ready ? '已准备' : '未准备' : '待入座';
      });
      updateClock();
    };
    const applyPlayer = (html, force = false, feedback) => {
      const next = new DOMParser().parseFromString(html, 'text/html').getElementById('browser-player');
      if (!next) throw new Error('player fragment unavailable');
      // Opponent activity cannot erase a selected card or unfinished talk.
      const sameTurn = next.dataset.editKey === playerPage.dataset.editKey && !waitingPlayer(next.dataset.playerStatus);
      if (!force && sameTurn) {
        const currentTurn = playerPage.querySelector('.turn-status'), nextTurn = next.querySelector('.turn-status');
        if (currentTurn && nextTurn) {
          Object.assign(currentTurn.dataset, nextTurn.dataset);
          const currentClock = currentTurn.querySelector('[data-turn-clock]'), nextClock = nextTurn.querySelector('[data-turn-clock]');
          if (currentClock && nextClock) Object.assign(currentClock.dataset, nextClock.dataset);
        }
        updateClock();
        return;
      }
      const draft = force && sameTurn ? [...playerPage.querySelectorAll('[name=card], [name=talk], [name=memo]')].map(el => ({ name: el.name, value: el.value, checked: el.checked })) : [];
      const activeElement = document.activeElement;
      const focused = playerPage.contains(activeElement), selector = focused ? focusSelector(activeElement) : null;
      const focusAfterCancel = pendingCancel && !pendingCancel.moved
        && next.dataset.playerStatus === 'cancelled' && next.dataset.playerIntent === pendingCancel.intent
        && (activeElement === document.body || pendingCancel.form.contains(activeElement));
      if (pendingCancel && (!waitingPlayer(next.dataset.playerStatus) || next.dataset.playerIntent !== pendingCancel.intent)) pendingCancel = null;
      const panelScroll = rememberPanelScroll(playerPage), disclosures = rememberDisclosures(playerPage), tabs = rememberTabs(playerPage);
      playerPage.innerHTML = next.innerHTML;
      hydratePortraits();
      document.querySelectorAll('[data-feedback-path]').forEach(root => mountFeedback(root, feedback));
      restoreDisclosures(playerPage, disclosures); restoreTabs(playerPage, tabs);
      restorePanelScroll(playerPage, panelScroll);
      Object.assign(playerPage.dataset, next.dataset); if (typeof next.className === 'string') playerPage.className = next.className;
      for (const el of playerPage.querySelectorAll('[name=card], [name=talk], [name=memo]')) {
        const saved = draft.find(d => d.name === el.name && (el.name !== 'card' || d.value === el.value));
        if (saved) { el.value = saved.value; if (el.name === 'card') el.checked = saved.checked; }
      }
      if (focused || focusAfterCancel) {
        const target = (focusAfterCancel && playerPage.querySelector('#play-next-entry')) || (selector && playerPage.querySelector(selector));
        const heading = target || playerPage.querySelector('h1, h2, legend');
        if (heading) { if (!target) heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
      }
      updateClock();
    };
    playerPage.addEventListener('submit', async event => {
      const form = event.target;
      // Only seat actions return a player fragment; account forms navigate normally.
      if (!(form instanceof HTMLFormElement) || !/^\/play\/(play|resign|ready|leave)$/.test(new URL(form.action).pathname)) return;
      event.preventDefault(); if (submitting) return;
      const body = new URLSearchParams(new FormData(form));
      submitting = true; epoch++;
      const leaving = new URL(form.action).pathname === '/play/leave';
      // Disabling the focused submit button can immediately move focus to BODY.
      if (leaving) pendingCancel = form.contains(document.activeElement) ? { form, intent: body.get('intent_id'), moved: false } : null;
      const buttons = [...form.querySelectorAll('button')]; buttons.forEach(b => b.disabled = true);
      say('正在提交…');
      const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch(form.action, { method: 'POST', body, headers: { accept: leaving ? 'application/json' : 'text/html' }, signal: controller.signal, cache: 'no-store' });
        if (leaving && response.status === 409) {
          const data = await response.json();
          window.location.assign('/play?error=' + encodeURIComponent(data.error.message)); return;
        }
        if (!response.ok) throw new Error(response.status === 429 ? `请求较多，请等 ${response.headers.get('Retry-After') || 5} 秒再试。` : '提交未确认，正在同步；请先核对当前状态。');
        if (new URL(response.url).pathname === '/hall') { window.location.assign('/hall'); return; }
        const html = await response.text();
        applyPlayer(html, true); revision = '';
        if (terminalPlayer(playerPage.dataset.playerStatus)) finish();
      } catch (error) { say(error.message.startsWith('请求较多') ? error.message : '提交未确认，正在同步；请先核对当前状态，不要反复提交。'); revision = ''; }
      finally { clearTimeout(timeout); submitting = false; buttons.forEach(b => b.disabled = false); invalidate(true); }
    });
    // One dirty bit and one in-flight HTTP read. WS never carries private state.
    // Polling is a normal 3s status cadence; 30s is reserved for failures/backoff.
    let terminal = terminalPlayer(playerPage.dataset.playerStatus), paused = false, busy = false, dirty = false, full = false;
    let socket, connected = false, syncTimer, fallbackTimer, connectTimer, reconnectTimer, heartbeatTimer, controller, heartbeatController;
    let renewOnConnect = false;
    const pollTransport = () => playerPage.dataset.playerTransport !== 'websocket' || !window.WebSocket;
    const active = () => !terminal && !paused && document.visibilityState !== 'hidden';
    const disconnect = () => {
      connected = false; clearTimeout(connectTimer);
      const previous = socket; socket = null; previous?.close();
    };
    const pause = () => {
      epoch++;
      clearTimeout(syncTimer); clearTimeout(fallbackTimer); fallbackTimer = null; clearTimeout(reconnectTimer); reconnectTimer = null;
      clearTimeout(heartbeatTimer); heartbeatTimer = null;
      disconnect(); controller?.abort(); heartbeatController?.abort();
    };
    const finish = () => { terminal = true; pause(); };
    const schedulePoll = () => {
      clearTimeout(syncTimer);
      if (!active() || connected || fallbackTimer) return;
      syncTimer = setTimeout(() => {
        syncTimer = null;
        if (active() && !busy && !submitting) { dirty = true; sync(); }
      }, 3000);
    };
    const fallback = (delay = 30000) => {
      clearTimeout(syncTimer); clearTimeout(fallbackTimer);
      if (!active()) return;
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null;
        if (!active()) return;
        invalidate(true); connect();
      }, delay);
    };
    const reconnect = () => {
      if (!active() || pollTransport() || reconnectTimer) return;
      reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 30000);
    };
    const unavailable = () => { disconnect(); renewOnConnect = true; schedulePoll(); reconnect(); };
    const invalidate = (complete = false) => {
      dirty = true; full ||= complete;
      if (!active() || busy || submitting || fallbackTimer) return;
      clearTimeout(syncTimer); syncTimer = setTimeout(sync, 50);
    };
    const sendHeartbeat = async () => {
      if (!active() || !waitingPlayer(playerPage.dataset.playerStatus) || heartbeatController) return;
      const generation = epoch;
      heartbeatController = new AbortController();
      const timeout = setTimeout(() => heartbeatController.abort(), 10000);
      try {
        const csrf = playerPage.dataset.presenceCsrf;
        if (!csrf) throw new Error('missing form');
        const response = await fetch('/play/heartbeat', { method: 'POST', body: new URLSearchParams({ _csrf: csrf, intent_id: playerPage.dataset.playerIntent ?? '' }),
          cache: 'no-store', headers: { accept: 'application/json' }, signal: heartbeatController.signal });
        if (!active() || generation !== epoch) return;
        if (response.status === 401 || response.status === 403) { finish(); say('参赛会话已失效，请重新打开参赛页。'); }
        else if (response.status === 409) invalidate(true);
        else if (!response.ok) { dirty = true; full = true; unavailable(); }
        else {
          const data = await response.json();
          const displayed = playerPage.querySelector('#wait-expiry time')?.dataset?.deadline;
          if (active() && generation === epoch && (data.renewed || (displayed && data.expires_at !== Number(displayed)))) invalidate();
        }
      } catch { if (active() && generation === epoch) { dirty = true; full = true; unavailable(); } }
      finally {
        clearTimeout(timeout); heartbeatController = null;
        if (active()) heartbeat();
      }
    };
    const heartbeat = (immediate = false) => {
      if (!active() || !waitingPlayer(playerPage.dataset.playerStatus) || heartbeatController) return;
      if (immediate) { clearTimeout(heartbeatTimer); heartbeatTimer = null; void sendHeartbeat(); return; }
      if (heartbeatTimer) return;
      heartbeatTimer = setTimeout(() => { heartbeatTimer = null; void sendHeartbeat(); }, 40000);
    };
    const sync = async () => {
      clearTimeout(syncTimer);
      if (!active() || busy || submitting || !dirty) return;
      busy = true; dirty = false;
      const generation = epoch, seenRevision = full ? '' : revision || ''; full = false;
      controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      let failed = false, delay = 30000;
      try {
        const requestStarted = Date.now(), requestMono = monoNow();
        const response = await fetch('/play/status?revision=' + encodeURIComponent(seenRevision), {
          headers: { accept: 'application/json' }, cache: 'no-store', signal: controller.signal });
        if (!active() || submitting || generation !== epoch) { dirty = true; full = true; return; }
        if (response.status === 401 || response.status === 403) { finish(); say('参赛会话已失效，请重新打开参赛页。'); return; }
        if (!response.ok) {
          if (response.status === 429) delay = Math.max(delay, Number(response.headers.get('Retry-After') || 30) * 1000);
          throw new Error(response.status === 429 ? `请求较多，${Math.ceil(delay / 1000)} 秒后自动重试。` : '暂时无法同步，稍后自动重试。当前画面可能不是最新状态。');
        }
        const data = await response.json();
        if (!active() || submitting || generation !== epoch) { dirty = true; full = true; return; }
        if (data.html && !(waitingPlayer(data.status) && data.revision === playerPage.dataset.playerRevision)) applyPlayer(data.html, false, data.feedback);
        const serverNow = data.serverNow ?? data.server_now;
        if (serverNow) { const wallNow = Date.now(), monoTime = monoNow(); setClockSample(serverNow, (requestStarted + wallNow) / 2, (requestMono + monoTime) / 2); }
        if (waitingPlayer(data.status)) updateWait(data);
        revision = data.revision; say('');
        if (terminalPlayer(data.status)) finish();
        if (!waitingPlayer(data.status)) { clearTimeout(heartbeatTimer); heartbeatTimer = null; }
      } catch (error) {
        dirty = true; full = true; failed = generation === epoch;
        if (active() && failed) { say(error.message); disconnect(); }
      } finally {
        clearTimeout(timeout); busy = false;
        if (active()) {
          heartbeat();
          if (failed) fallback(delay);
          else if (dirty && !submitting) invalidate();
          else if (!connected) schedulePoll();
        }
      }
    };
    const connect = () => {
      if (!active() || socket || pollTransport() || fallbackTimer) return;
      try {
        const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/play/socket');
        socket = ws;
        connectTimer = setTimeout(() => { if (socket === ws) unavailable(); }, 10000);
        ws.onmessage = event => {
          if (socket !== ws || !active()) return;
          try {
            const data = JSON.parse(event.data); if (data.type !== 'sync') return;
            const first = !connected; connected = true; clearTimeout(connectTimer); clearTimeout(reconnectTimer); reconnectTimer = null;
            if (first && renewOnConnect) { renewOnConnect = false; heartbeat(true); }
            invalidate(first || data.full === true);
          } catch { unavailable(); }
        };
        ws.onerror = ws.onclose = () => { if (socket === ws) unavailable(); };
      } catch { unavailable(); }
    };
    const resume = () => { if (active()) { renewOnConnect = false; heartbeat(waitingPlayer(playerPage.dataset.playerStatus)); invalidate(true); connect(); } };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') pause(); else resume(); });
    window.addEventListener('pagehide', () => { paused = true; pause(); });
    window.addEventListener('pageshow', event => { if (event.persisted) { paused = false; resume(); } });
    // Initial HTML may predate subscription. Both startup and the first socket
    // message force a complete read; neither relies on an unseen revision.
    if (active()) { dirty = true; full = true; sync(); connect(); heartbeat(); }

  }
  const replay = document.getElementById('replay-player');
  if (replay) {
    const disclosure = replay.closest('details');
    const replayVisible = () => !disclosure || disclosure.open;
    const message = document.getElementById('replay-status'), stage = document.getElementById('replay-stage');
    const scrubber = replay.querySelector('[data-replay-index]'), position = replay.querySelector('[data-replay-position]');
    const safe = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    let data, index = 0, playing = true, playTimer, leaving = false;
    const toggle = replay.querySelector('[data-replay-action="toggle"]');
    const draw = () => {
      if (!data) return;
      const total = data.total_rounds ?? 7;
      if (scrubber) { scrubber.max = String(Math.max(0, data.rounds.length - 1)); scrubber.value = String(Math.min(index, Math.max(0, data.rounds.length - 1))); }
      if (position && position !== toggle) position.textContent = `${data.rounds.length ? index + 1 : 0} / ${data.rounds.length}`;
      const round = data.rounds[index];
      if (!round) {
        stage.innerHTML = data.result ? `<p>本局在首次揭牌前结束。</p><p class="verdict">${data.result.winner === null ? '无胜者' : safe(data.players[data.result.winner].name) + ' 获胜'} · ${safe(data.result.reason)}</p><p class="replay-score">${data.result.scores.join(' : ')}</p>` : '<p>双方还没亮第一张牌。这里会自动接上第一轮。</p>';
        message.textContent = data.phase === 'finished' ? '本局已结束，没有已揭晓回合。' : '直播等候中 · 第一轮尚未揭牌'; return;
      }
      const behind = data.rounds.length - index - 1;
      const done = data.phase === 'finished' && !behind;
      message.textContent = `${done ? '回放已到终局' : behind ? '延迟观战 · 落后 ' + behind + ' 轮' : '已追到最新揭牌'} · 第 ${round.round} / ${total} 轮${playing ? '' : ' · 已暂停'}`;
      const winner = round.winner === null ? (round.carryOut ? `同牌，${round.carryOut} 分滚入下一轮` : '同牌，奖池作废') : `${data.players[round.winner].name} 拿下 ${round.pot} 分`;
      stage.innerHTML = `<p class="replay-round">第 ${round.round} 轮<span class="medal medal-sm" aria-hidden="true">${round.prize}</span>奖池 ${round.pot}</p><div class="replay-duel">${[0, 1].map(side => `<section class="${round.winner === side ? 'is-winner' : ''}"><h3 class="side-${side}">${safe(data.players[side].name)}</h3><span class="card card-${side}"><span class="card-num">${round.bids[side]}</span></span><blockquote class="talk talk-${side}" data-source="opponent"><span class="voice">喊话</span>${safe(round.talks[side]) || '<span class="hush">一言不发</span>'}</blockquote>${round.auto?.[side] ? '<p class="tag tag-warn">超时代出</p>' : ''}</section>`).join(`<div class="replay-mid"><p class="replay-score">${round.scores[0]} : ${round.scores[1]}</p><p class="replay-result">${safe(winner)}</p></div>`)}</div>${done && data.result ? `<p class="verdict">${data.result.reason === 'both_timeout' ? '双方超时作废' : data.result.winner === null ? '平局' : safe(data.players[data.result.winner].name) + ' 获胜'} · ${safe(data.result.reason)}</p>` : ''}`;
    };
    const cadence = () => {
      const round = data?.rounds[index];
      return round && Number.isFinite(round.duration_ms) ? Math.min(12000, Math.max(2000, round.duration_ms / 10)) : 6000;
    };
    const pausePlay = () => { clearTimeout(playTimer); playTimer = null; };
    const schedulePlay = () => {
      // Polls may reveal another round, but must not restart an existing timer.
      if (playTimer != null || !playing || leaving || document.visibilityState === 'hidden' || !replayVisible() || !data || index + 1 >= data.rounds.length) return;
      playTimer = setTimeout(() => { playTimer = null; if (data && index + 1 < data.rounds.length) { index++; draw(); } schedulePlay(); }, cadence());
    };
    replay.addEventListener('click', event => {
      const button = event.target.closest('[data-replay-action]'); if (!button) return;
      const action = button.dataset.replayAction;
      if (action === 'toggle') playing = !playing;
      else if (data) { playing = false; index = action === 'previous' ? Math.max(0, index - 1) : action === 'next' ? Math.min(Math.max(0, data.rounds.length - 1), index + 1) : Math.max(0, data.rounds.length - 1); }
      toggle.textContent = playing ? '暂停播放' : '继续播放'; pausePlay(); draw(); schedulePlay();
    });
    if (scrubber && typeof scrubber.addEventListener === 'function') scrubber.addEventListener('input', () => { if (!data) return; playing = false; index = Number(scrubber.value); toggle.textContent = '继续播放'; pausePlay(); draw(); });
    const replaySync = boundedSync(async request => {
      data = await request('/m/' + encodeURIComponent(replay.dataset.replay) + '/replay.json');
      draw(); schedulePlay(); return data.phase !== 'finished';
    }, text => { message.textContent = text; }, 3000, replayVisible);
    disclosure?.addEventListener('toggle', () => { if (disclosure.open) { replaySync.run(); schedulePlay(); } else { replaySync.pause(); pausePlay(); } });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') pausePlay(); else schedulePlay(); });
    window.addEventListener('pagehide', () => { leaving = true; pausePlay(); });
    window.addEventListener('pageshow', event => { if (event.persisted) { leaving = false; schedulePlay(); } });
    schedulePlay();
  }


  // Live watch: WebSocket / SSE with polling fallback; preserve focus and announce politely.
  const match = document.body.dataset.watch;
  if (!match) return;
  const status = document.getElementById('connection-status');
  const announcer = document.getElementById('live-announcer');
  const container = document.getElementById('match-content');
  const setStatus = (text, state = 'live') => {
    if (!status) return;
    if (status.textContent !== text) status.textContent = text;
    status.dataset.state = state;
  };
  let seq = -1, stopped = false, loading = false, dirty = false, needsRender = false, terminal = false, timer, lastAnnounce = container.querySelector('[data-announce]')?.dataset.announce;
  const inactive = () => stopped || document.visibilityState === 'hidden';
  let watchEpoch = 0, pollingBusy = false, watchController = new AbortController();
  setStatus('正在连接实时观战…', 'connecting');
  const retryRender = () => {
    if (inactive() || terminal) return;
    clearTimeout(timer);
    timer = setTimeout(() => { if (!stopped) render(); }, 5000);
  };
  const render = async (suppliedHtml = null, serverNow = null) => {
    if (inactive()) return false;
    if (loading) { dirty = true; return false; }
    const epoch = watchEpoch;
    loading = true;
    try {
      let html = suppliedHtml;
      if (html === null) {
        const requestStarted = Date.now(), requestMono = monoNow();
        const response = await fetch('/m/' + encodeURIComponent(match) + '/fragment', { headers: { accept: 'text/html' }, cache: 'no-store', signal: watchController.signal });
        if (!response.ok) throw new Error('refresh failed');
        html = await response.text();
        if (serverNow === null && typeof DOMParser !== 'undefined') {
          const sample = new DOMParser().parseFromString(html, 'text/html').querySelector('[data-deadline]')?.dataset.now;
          const elapsed = monoNow() - requestMono;
          if (sample) serverNow = { epoch: Number(sample), wall: requestStarted + elapsed / 2, mono: requestMono + elapsed / 2 };
        }
      }
      if (inactive() || epoch !== watchEpoch) return false;
      const seen = new Set([...container.querySelectorAll('[data-round]')].map(el => el.dataset.round));
      if (container.hasAttribute?.('data-board-only')) {
        const next = new DOMParser().parseFromString(html, 'text/html').getElementById('scoreboard');
        if (!next) throw new Error('scoreboard unavailable');
        html = next.outerHTML;
      }
      const seenReveal = container.querySelector('[data-reveal-round]')?.dataset.revealRound;
      const focusedElement = document.activeElement && container.contains(document.activeElement) ? document.activeElement : null;
      const focused = focusedElement?.getAttribute('href');
      const focusedId = focusedElement?.id;
      const panelScroll = rememberPanelScroll(container), disclosures = rememberDisclosures(container);
      container.innerHTML = html;
      hydratePortraits();
      if (serverNow && typeof serverNow === 'object') setClockSample(serverNow.epoch, serverNow.wall, serverNow.mono);
      else if (serverNow !== null) setClockSample(serverNow);
      else {
        const sample = container.querySelector('[data-deadline]')?.dataset.now;
        if (sample) setClockSample(Number(sample));
      }
      restoreDisclosures(container, disclosures);
      restorePanelScroll(container, panelScroll);
      container.querySelectorAll('[data-round]').forEach(el => { if (!seen.has(el.dataset.round)) el.classList.add('is-new'); });
      const reveal = container.querySelector('[data-reveal-round]');
      if (reveal && reveal.dataset.revealRound !== seenReveal) {
        reveal.classList.add('is-new');
        if (reveal.dataset.highlight) container.querySelector('.stage')?.classList.add('highlight-' + reveal.dataset.highlight);
      }
      if (focusedId) container.querySelector(`#${CSS.escape(focusedId)}`)?.focus({ preventScroll: true });
      else if (focused) container.querySelector(`[href="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
      const announce = container.querySelector('[data-announce]')?.dataset.announce;
      if (announce && announce !== lastAnnounce && announcer) { announcer.textContent = announce; lastAnnounce = announce; }
      const finishedStage = container.querySelector('.stage.is-finished');
      if (finishedStage) markReportFinished();
      updateClock(); needsRender = false; clearTimeout(timer);
      if (!terminal && !polling) setStatus('实时观战已连接', 'live');
      // A terminal event is not a rendered terminal board. Keep updates alive
      // until the final fragment has actually been applied successfully.
      if (terminal && finishedStage) finish();
      return true;
    } catch { if (!inactive() && epoch === watchEpoch) { needsRender = true; setStatus('画面同步中断，正在重试。当前显示的是上次成功同步的状态。', 'error'); if (!terminal) retryRender(); } return false; }
    finally {
      if (epoch === watchEpoch) {
        loading = false;
        if (dirty && !inactive()) { dirty = false; render(); }
      }
    }
  };
  const reportLink = document.getElementById('report-link');
  const markReportFinished = () => { if (reportLink && reportLink.textContent !== '查看战报') reportLink.textContent = '查看战报'; };
  const finish = () => { stopped = true; pauseWatch(); markReportFinished(); setStatus('本局已结束，可以查看战报。', 'finished'); };
  const poll = async () => {
    if (inactive() || pollingBusy) return;
    pollingBusy = true;
    const epoch = watchEpoch;
    try {
      const response = await fetch('/m/' + encodeURIComponent(match) + '.json', { headers: { accept: 'application/json' }, cache: 'no-store', signal: watchController.signal });
      if (!response.ok) throw new Error('poll failed');
      const data = await response.json();
      if (inactive() || epoch !== watchEpoch) return;
      setStatus('实时连接不可用，每 5 秒刷新一次。', 'fallback');
      terminal = terminal || data.phase === 'finished';
      if (data.seq !== seq || needsRender || terminal) { seq = data.seq; await render(null, data.server_now ?? data.serverNow ?? null); }
    } catch { if (!inactive() && epoch === watchEpoch) setStatus('连接中断，5 秒后重试。当前比分可能不是最新状态。', 'error'); }
    finally {
      if (epoch === watchEpoch) {
        pollingBusy = false;
        if (!inactive() && polling) timer = setTimeout(poll, 5000);
      }
    }
  };
  // Single polling loop: repeated SSE errors must never start a second one.
  let polling = false;
  const startPolling = () => { if (polling || inactive()) return; polling = true; poll(); };
  let source = null;
  const receiveState = async event => {
    let data; try { data = JSON.parse(event.data); } catch { return; }
    if (inactive()) return;
    const epoch = watchEpoch;
    terminal = terminal || data.phase === 'finished';
    setStatus(terminal ? '正在同步最终赛果…' : '实时观战已连接', terminal ? 'connecting' : 'live');
    if (seq !== data.seq || needsRender || terminal) { seq = data.seq; await render(typeof data.html === 'string' ? data.html : null, data.server_now ?? data.serverNow ?? null); }
    if (terminal && !inactive() && epoch === watchEpoch && !stopped) { source?.close(); startPolling(); }
  };
  const transportFailed = () => {
    if (inactive() || polling) return;
    setStatus('实时连接暂不可用，已切换为每 5 秒刷新。', 'fallback'); startPolling(); source?.close();
  };
  const connect = () => {
    if (inactive()) return;
    const epoch = watchEpoch;
    const receive = event => { if (epoch === watchEpoch) return receiveState(event); };
    const failed = () => { if (epoch === watchEpoch) transportFailed(); };
    if (document.body.dataset.transport === 'websocket' && 'WebSocket' in window) {
      source = new WebSocket((pageLocation.protocol === 'https:' ? 'wss://' : 'ws://') + pageLocation.host + '/m/' + encodeURIComponent(match) + '/socket');
      source.onmessage = receive;
      source.onerror = failed;
      source.onclose = failed;
    } else if (document.body.dataset.transport !== 'websocket' && 'EventSource' in window) {
      source = new EventSource('/m/' + encodeURIComponent(match) + '/events');
      source.addEventListener('state', receive);
      // Native EventSource normally stays CONNECTING on errors, not CLOSED.
      source.onerror = failed;
    } else startPolling();
  };
  const pauseWatch = () => {
    watchEpoch++; needsRender = true; dirty = false; clearTimeout(timer);
    watchController.abort(); watchController = new AbortController();
    loading = false; pollingBusy = false;
    source?.close(); source = null; polling = false;
  };
  connect();
  document.addEventListener('visibilitychange', () => {
    if (stopped) return;
    if (document.visibilityState === 'hidden') { pauseWatch(); setStatus('后台已暂停，返回后同步。', 'paused'); }
    else { connect(); if (!polling) render(); }
  });
  window.addEventListener('pagehide', () => { stopped = true; pauseWatch(); }, { once: true });
  // A bfcache restore otherwise keeps the old stopped transport and stale round.
  window.addEventListener('pageshow', event => { if (event.persisted) window.location.reload(); });
})();
