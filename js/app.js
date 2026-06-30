/* MoneyManager — front-end app logic */
(function () {
  'use strict';

  var STATE = {
    user: null,
    accounts: [],
    categories: [],
    catById: {},
    acctById: {},
    profile: {},
    budget: null,
    monthOffset: 0,           // 0 = this month, -1 = last month, etc.
    dashboard: null,
    parsed: [],               // rows pending review from screenshot/SMS
    chatHistory: [],
    charts: {}
  };

  /* ---------------- tiny DOM helpers ---------------- */
  function $(s, r) { return (r || document).querySelector(s); }
  function $all(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function el(tag, cls, html) { var e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; }
  function fmt(n) {
    n = Number(n) || 0;
    var loc = (window.CONFIG && window.CONFIG.LOCALE) || 'en-IN';
    return '₹' + Math.round(n).toLocaleString(loc);
  }
  function fmtFull(n) {
    n = Number(n) || 0;
    var loc = (window.CONFIG && window.CONFIG.LOCALE) || 'en-IN';
    return '₹' + n.toLocaleString(loc, { maximumFractionDigits: 2 });
  }
  function toast(msg, kind) {
    var t = $('#toast'); t.textContent = msg; t.className = 'toast ' + (kind || '');
    t.classList.remove('hidden');
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.add('hidden'); }, 2600);
  }
  function todayISO() { return new Date().toISOString().slice(0, 10); }
  function uid() {
    try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
    return 'c-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  }
  // Clamp an AI/regex date to something sane on the client too (belt & braces,
  // works even if the backend hasn't been redeployed with sanitizeDate yet).
  function clampDate(d) {
    var today = todayISO();
    if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return today;
    if (d > today) return today;
    if (Number(d.slice(0, 4)) < Number(today.slice(0, 4)) - 1) return today;
    return d;
  }

  /* ---- tap feedback: haptic (Android) + soft click (iOS via WebAudio) ---- */
  var _audio = null;
  function unlockAudio() {
    try {
      if (!_audio) _audio = new (window.AudioContext || window.webkitAudioContext)();
      if (_audio && _audio.state === 'suspended') _audio.resume();
    } catch (e) {}
  }
  function tapFeedback() {
    try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) {}
    try {
      if (!_audio) return;
      var o = _audio.createOscillator(), g = _audio.createGain();
      o.type = 'triangle'; o.frequency.value = 530;
      g.gain.setValueAtTime(0.05, _audio.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, _audio.currentTime + 0.08);
      o.connect(g); g.connect(_audio.destination);
      o.start(); o.stop(_audio.currentTime + 0.09);
    } catch (e) {}
  }

  /* ---------------- month range helpers ---------------- */
  function monthRange(offset) {
    var now = new Date();
    var d = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    var from = d.toISOString().slice(0, 10);
    var end = new Date(d.getFullYear(), d.getMonth() + 1, 0);
    var to = (offset === 0) ? todayISO() : end.toISOString().slice(0, 10);
    var label = d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    return { from: from, to: to, label: offset === 0 ? 'This month' : label, monthKey: from.slice(0, 7) };
  }

  /* ===========================================================
   *  AUTH
   * =========================================================== */
  function initAuth() {
    var mode = 'login';
    var toggle = $('#authToggle'), form = $('#authForm'), submit = $('#authSubmit'), msg = $('#authMsg');

    function setMode(m) {
      mode = m;
      $all('.seg-btn', toggle).forEach(function (b) { b.classList.toggle('active', b.dataset.mode === m); });
      $all('[data-only="register"]').forEach(function (e) { e.style.display = m === 'register' ? '' : 'none'; });
      submit.textContent = m === 'register' ? 'Create account' : 'Log in';
      msg.textContent = '';
    }
    toggle.addEventListener('click', function (e) { if (e.target.dataset.mode) setMode(e.target.dataset.mode); });
    setMode('login');

    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var fd = new FormData(form);
      var payload = {
        username: fd.get('username'), password: fd.get('password'),
        displayName: fd.get('displayName'), email: fd.get('email')
      };
      msg.className = 'auth-msg'; msg.textContent = 'Please wait…';
      submit.disabled = true;
      try {
        var data = mode === 'register' ? await API.register(payload) : await API.login(payload);
        API.setSession(payload.username.trim().toLowerCase(), data.token);
        bootApp(data);
      } catch (err) {
        msg.className = 'auth-msg err'; msg.textContent = err.message;
      } finally { submit.disabled = false; }
    });
  }

  /* ===========================================================
   *  BOOT
   * =========================================================== */
  function applyState(data) {
    STATE.user = data.user;
    var s = data.state || {};
    STATE.accounts = s.accounts || [];
    STATE.categories = s.categories || [];
    STATE.profile = s.profile || {};
    STATE.budget = s.budget || null;
    STATE.catById = {}; STATE.categories.forEach(function (c) { STATE.catById[c.id] = c; });
    STATE.acctById = {}; STATE.accounts.forEach(function (a) { STATE.acctById[a.id] = a; });
  }

  function bootApp(data) {
    applyState(data);
    $('#authScreen').classList.add('hidden');
    $('#app').classList.remove('hidden');
    populateSelectors();
    $('#meName').textContent = STATE.user.displayName + ' (@' + STATE.user.username + ')';
    fillSettings();
    switchView('dashboard');
    loadDashboard();
  }

  async function tryResume() {
    if (!API.isLoggedIn()) { initAuth(); return; }
    try {
      var data = await API.getState();
      bootApp(data);
    } catch (err) {
      API.clearSession(); initAuth();
    }
  }

  window.addEventListener('mm-logout', function () {
    $('#app').classList.add('hidden');
    $('#authScreen').classList.remove('hidden');
    initAuth();
  });

  /* ===========================================================
   *  NAV
   * =========================================================== */
  var VIEW_TITLES = { dashboard: 'Dashboard', transactions: 'Activity', add: 'Add money', coach: 'Coach', settings: 'Settings' };
  function switchView(view) {
    $all('.view').forEach(function (v) { v.classList.add('hidden'); });
    $('#view-' + view).classList.remove('hidden');
    $all('.tab').forEach(function (t) { t.classList.toggle('active', t.dataset.view === view); });
    $('#topTitle').textContent = VIEW_TITLES[view] || '';
    window.scrollTo(0, 0);
    if (view === 'transactions') loadTransactions();
    if (view === 'coach') initCoachSuggestions();
  }

  function initNav() {
    $all('.tab').forEach(function (t) { t.addEventListener('click', function () { switchView(t.dataset.view); }); });
    $('#quickAddBtn').addEventListener('click', function () { switchView('add'); });
    $('#profileBtn').addEventListener('click', function () { switchView('settings'); });
    $('#prevMonth').addEventListener('click', function () { STATE.monthOffset--; loadDashboard(); });
    $('#nextMonth').addEventListener('click', function () { if (STATE.monthOffset < 0) { STATE.monthOffset++; loadDashboard(); } });
  }

  /* ===========================================================
   *  SHARED SELECTORS
   * =========================================================== */
  function populateSelectors() {
    // category dropdowns (grouped)
    var groups = {};
    STATE.categories.forEach(function (c) { (groups[c.group] = groups[c.group] || []).push(c); });
    function catOptions(includeAll) {
      var html = includeAll ? '<option value="">All categories</option>' : '';
      Object.keys(groups).forEach(function (g) {
        html += '<optgroup label="' + g + '">';
        groups[g].forEach(function (c) { html += '<option value="' + c.id + '">' + c.icon + ' ' + c.name + '</option>'; });
        html += '</optgroup>';
      });
      return html;
    }
    $('#manualCategory').innerHTML = catOptions(false);
    $('#txnCategoryFilter').innerHTML = catOptions(true);

    function acctOptions(includeAll, includeNone) {
      var html = includeAll ? '<option value="">All accounts</option>' : (includeNone ? '<option value="">— none —</option>' : '');
      STATE.accounts.forEach(function (a) {
        var tag = a.type === 'credit_card' ? '💳' : a.type === 'cash' ? '💵' : a.type === 'wallet' ? '👛' : '🏦';
        html += '<option value="' + a.id + '">' + tag + ' ' + a.name + (a.last4 ? ' ••' + a.last4 : '') + '</option>';
      });
      return html;
    }
    $('#manualAccount').innerHTML = acctOptions(false, true);
    $('#txnAccountFilter').innerHTML = acctOptions(true, false);
    $('#manualDate').value = todayISO();
  }

  /* ===========================================================
   *  DASHBOARD
   * =========================================================== */
  async function loadDashboard() {
    var r = monthRange(STATE.monthOffset);
    $('#monthLabel').textContent = r.label;
    $('#nextMonth').style.opacity = STATE.monthOffset < 0 ? 1 : .35;
    try {
      var d = await API.dashboard({ from: r.from, to: r.to });
      STATE.dashboard = d;
      renderGuard(d.budget);
      renderTiles(d);
      renderUpcomingBills(d.byAccount);
      renderSplit(d.byKind);
      renderCategory(d.byCategory);
      renderTrend(d.trend);
      renderAccountBars(d.byAccount);
      renderMerchantBars(d.topMerchants);
    } catch (err) { toast(err.message, 'err'); }
  }

  function renderGuard(b) {
    var spent = $('#guardSpent'), limit = $('#guardLimit'), pill = $('#guardPill'),
        fill = $('#guardFill'), pace = $('#guardPace'), safe = $('#guardSafe'),
        proj = $('#guardProjection'), alert = $('#guardAlert');
    spent.textContent = fmt(b.spent);
    if (!b.limit) {
      limit.textContent = 'no limit set — add one in Settings';
      pill.textContent = '—'; pill.className = 'guard-pill';
      fill.style.width = '0%'; pace.style.display = 'none';
      safe.textContent = ''; proj.textContent = ''; alert.classList.add('hidden');
      return;
    }
    limit.textContent = 'of ' + fmt(b.limit) + ' limit';
    var pctNum = Math.min(100, Math.round(b.pct * 100));
    fill.style.width = pctNum + '%';
    var lvlClass = b.level === 'ok' ? '' : b.level;
    fill.className = 'guard-fill ' + lvlClass;
    pill.textContent = Math.round(b.pct * 100) + '%';
    pill.className = 'guard-pill ' + (b.level === 'none' ? '' : b.level);

    // pace marker = where you should be by today
    pace.style.display = 'block';
    pace.style.left = Math.min(100, Math.round((b.pacedTarget / b.limit) * 100)) + '%';

    safe.textContent = '✅ Safe to spend: ' + fmt(b.safePerDay) + '/day · ' + b.daysLeft + ' days left';
    proj.textContent = (b.projection > b.limit ? '⚠️ ' : '') + 'Projected: ' + fmt(b.projection);

    var msg = '', cls = '';
    if (b.level === 'stop') {
      cls = 'stop'; msg = '🛑 HARD STOP — you\'ve hit your ' + fmt(b.limit) + ' limit. Every spend now is over budget. Pause non-essentials until next month.';
    } else if (b.level === 'critical') {
      cls = 'critical'; msg = '🚨 ' + Math.round(b.pct * 100) + '% used with ' + b.daysLeft + ' days to go. Slow down — keep it under ' + fmt(b.safePerDay) + '/day to make it.';
    } else if (b.level === 'warn') {
      cls = 'warn'; msg = '⚠️ ' + Math.round(b.pct * 100) + '% used. You\'re ' + (b.overPace > 0 ? fmt(b.overPace) + ' ahead of pace' : 'on pace') + '. Ease off the wants.';
    }
    if (msg) { alert.className = 'guard-alert ' + cls; alert.textContent = msg; alert.classList.remove('hidden'); }
    else alert.classList.add('hidden');
  }

  // Next bill date for a card given its billing-cycle day-of-month.
  function nextBillDate(billDay) {
    var now = new Date();
    function clamped(year, month) { // month 0-based; clamp day to month length
      var last = new Date(year, month + 1, 0).getDate();
      return new Date(year, month, Math.min(billDay, last));
    }
    var d = clamped(now.getFullYear(), now.getMonth());
    var todayMid = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (d < todayMid) d = clamped(now.getFullYear(), now.getMonth() + 1);
    var days = Math.round((d - todayMid) / 86400000);
    return { date: d, days: days };
  }

  function renderUpcomingBills(byAccount) {
    var card = $('#billsCard'), list = $('#billsList');
    var spendBy = {}; (byAccount || []).forEach(function (a) { spendBy[a.id] = a.total; });
    var cards = STATE.accounts.filter(function (a) { return a.type === 'credit_card' && a.billingCycleDay > 0; })
      .map(function (a) { var nb = nextBillDate(a.billingCycleDay); return { a: a, days: nb.days, date: nb.date }; })
      .sort(function (x, y) { return x.days - y.days; });
    if (!cards.length) { card.classList.add('hidden'); return; }
    card.classList.remove('hidden');
    list.innerHTML = '';
    cards.forEach(function (c) {
      var urgency = c.days <= 3 ? 'due' : c.days <= 7 ? 'soon' : '';
      var when = c.days === 0 ? 'Due today' : c.days === 1 ? 'Due tomorrow' : 'in ' + c.days + ' days';
      var dateStr = c.date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
      var spent = spendBy[c.a.id] || 0;
      var row = el('div', 'bill-row ' + urgency);
      row.innerHTML =
        '<div class="bill-ico" style="background:' + (c.a.color || '#3b82f6') + '">💳</div>' +
        '<div class="bill-mid"><div class="bill-name">' + c.a.name + (c.a.last4 ? ' ••' + c.a.last4 : '') + '</div>' +
        '<div class="bill-sub">Bill date ' + dateStr + (spent ? ' · ' + fmt(spent) + ' this month' : '') + '</div></div>' +
        '<div class="bill-right"><div class="bill-when ' + urgency + '">' + when + '</div>' +
        (c.a.creditLimit ? '<div class="bill-amt">limit ' + fmt(c.a.creditLimit) + '</div>' : '') + '</div>';
      list.appendChild(row);
    });
  }

  function renderTiles(d) {
    $('#statIncome').textContent = fmt(d.totalIncome);
    $('#statNet').textContent = fmt(d.totalIncome - d.totalSpend);
    $('#statToday').textContent = fmt(d.budget.todaySpent);
    $('#statCount').textContent = d.txnCount;
  }

  function renderSplit(k) {
    var total = (k.need || 0) + (k.want || 0) + (k.save || 0) + (k.saving || 0);
    var save = k.saving || k.save || 0;
    var bar = $('#splitBar'); bar.innerHTML = '';
    var parts = [
      { key: 'need', label: 'Needs', val: k.need || 0, color: 'var(--need)' },
      { key: 'want', label: 'Wants', val: k.want || 0, color: 'var(--want)' },
      { key: 'save', label: 'Savings', val: save, color: 'var(--save)' }
    ];
    if (total === 0) { bar.innerHTML = '<div class="split-seg" style="width:100%;background:var(--bg-2);color:var(--faint)">No spend yet</div>'; $('#splitLegend').innerHTML = ''; return; }
    parts.forEach(function (p) {
      var pct = total ? (p.val / total) * 100 : 0;
      if (pct <= 0) return;
      var seg = el('div', 'split-seg');
      seg.style.width = pct + '%'; seg.style.background = p.color;
      seg.textContent = pct >= 12 ? Math.round(pct) + '%' : '';
      bar.appendChild(seg);
    });
    var leg = $('#splitLegend'); leg.innerHTML = '';
    var targets = { need: 50, want: 30, save: 20 };
    parts.forEach(function (p) {
      var pct = total ? Math.round((p.val / total) * 100) : 0;
      var li = el('div', 'li');
      li.innerHTML = '<span class="dot" style="background:' + p.color + '"></span>' + p.label + ' ' + fmt(p.val) + ' · <strong style="color:var(--text)">' + pct + '%</strong> <span class="hint">/' + targets[p.key] + '%</span>';
      leg.appendChild(li);
    });
  }

  function renderCategory(cats) {
    // doughnut
    var ctx = $('#categoryChart');
    var top = cats.slice(0, 8);
    var rest = cats.slice(8).reduce(function (s, c) { return s + c.total; }, 0);
    var labels = top.map(function (c) { return c.name; });
    var data = top.map(function (c) { return c.total; });
    var colors = top.map(function (c) { return c.color; });
    if (rest > 0) { labels.push('Other'); data.push(rest); colors.push('#475569'); }
    drawDoughnut('category', ctx, labels, data, colors);

    // bars
    var wrap = $('#categoryBars'); wrap.innerHTML = '';
    var max = cats.length ? cats[0].total : 1;
    if (!cats.length) { wrap.innerHTML = '<div class="empty">No spending in this period.</div>'; return; }
    cats.slice(0, 10).forEach(function (c) {
      var row = el('div', 'bar-row');
      row.innerHTML =
        '<div class="bar-ico">' + (c.icon || '📦') + '</div>' +
        '<div><div class="bar-track"><div class="bar-fill" style="width:' + Math.max(4, (c.total / max) * 100) + '%;background:' + c.color + '"></div></div>' +
        '<div class="bar-name" style="margin-top:5px">' + c.name + ' <span class="bar-pct">· ' + c.group + '</span></div></div>' +
        '<div class="bar-amt">' + fmt(c.total) + '</div>';
      wrap.appendChild(row);
    });
  }

  function renderTrend(trend) {
    var ctx = $('#trendChart');
    var labels = trend.map(function (t) { return t.date.slice(8); });
    var data = trend.map(function (t) { return t.total; });
    drawLine('trend', ctx, labels, data);
  }

  function renderAccountBars(accts) {
    var wrap = $('#accountBars'); wrap.innerHTML = '';
    if (!accts.length) { wrap.innerHTML = '<div class="empty">No data.</div>'; return; }
    var max = accts[0].total || 1;
    accts.forEach(function (a) {
      var ico = a.type === 'credit_card' ? '💳' : a.type === 'cash' ? '💵' : a.type === 'wallet' ? '👛' : '🏦';
      var row = el('div', 'bar-row');
      row.innerHTML =
        '<div class="bar-ico">' + ico + '</div>' +
        '<div><div class="bar-track"><div class="bar-fill" style="width:' + Math.max(4, (a.total / max) * 100) + '%;background:' + (a.color || '#3b82f6') + '"></div></div>' +
        '<div class="bar-name" style="margin-top:5px">' + a.name + '</div></div>' +
        '<div class="bar-amt">' + fmt(a.total) + '</div>';
      wrap.appendChild(row);
    });
  }

  function renderMerchantBars(merch) {
    var wrap = $('#merchantBars'); wrap.innerHTML = '';
    if (!merch.length) { wrap.innerHTML = '<div class="empty">No data.</div>'; return; }
    var max = merch[0].total || 1;
    merch.forEach(function (m) {
      var row = el('div', 'bar-row');
      row.innerHTML =
        '<div class="bar-ico">🏷️</div>' +
        '<div><div class="bar-track"><div class="bar-fill" style="width:' + Math.max(4, (m.total / max) * 100) + '%;background:#64748b"></div></div>' +
        '<div class="bar-name" style="margin-top:5px">' + (m.merchant || '(unknown)') + '</div></div>' +
        '<div class="bar-amt">' + fmt(m.total) + '</div>';
      wrap.appendChild(row);
    });
  }

  /* ---------------- Chart.js wrappers ---------------- */
  function chartReady() { return typeof window.Chart !== 'undefined'; }
  function drawDoughnut(key, canvas, labels, data, colors) {
    if (!chartReady()) return;
    if (STATE.charts[key]) STATE.charts[key].destroy();
    STATE.charts[key] = new Chart(canvas, {
      type: 'doughnut',
      data: { labels: labels, datasets: [{ data: data, backgroundColor: colors, borderColor: '#0f1729', borderWidth: 2 }] },
      options: {
        cutout: '62%', responsive: true, maintainAspectRatio: false,
        plugins: {
          legend: { position: 'right', labels: { color: '#8a9bb5', boxWidth: 10, font: { size: 11 }, padding: 8 } },
          tooltip: { callbacks: { label: function (c) { return c.label + ': ' + fmt(c.parsed); } } }
        }
      }
    });
  }
  function drawLine(key, canvas, labels, data) {
    if (!chartReady()) return;
    if (STATE.charts[key]) STATE.charts[key].destroy();
    var g = canvas.getContext('2d').createLinearGradient(0, 0, 0, 180);
    g.addColorStop(0, 'rgba(99,102,241,.45)'); g.addColorStop(1, 'rgba(99,102,241,0)');
    STATE.charts[key] = new Chart(canvas, {
      type: 'line',
      data: { labels: labels, datasets: [{ data: data, borderColor: '#818cf8', backgroundColor: g, fill: true, tension: .35, pointRadius: 0, borderWidth: 2 }] },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: function (c) { return fmt(c.parsed.y); } } } },
        scales: {
          x: { grid: { display: false }, ticks: { color: '#5d6f8a', font: { size: 10 }, maxTicksLimit: 8 } },
          y: { grid: { color: '#1b2740' }, ticks: { color: '#5d6f8a', font: { size: 10 }, callback: function (v) { return '₹' + v; } } }
        }
      }
    });
  }

  /* ===========================================================
   *  TRANSACTIONS
   * =========================================================== */
  function initTxnFilters() {
    var deb;
    ['#txnSearch', '#txnAccountFilter', '#txnCategoryFilter', '#txnTypeFilter'].forEach(function (sel) {
      $(sel).addEventListener('input', function () { clearTimeout(deb); deb = setTimeout(loadTransactions, 250); });
    });
  }
  async function loadTransactions() {
    var r = monthRange(STATE.monthOffset);
    var filters = {
      q: $('#txnSearch').value, accountId: $('#txnAccountFilter').value,
      categoryId: $('#txnCategoryFilter').value, type: $('#txnTypeFilter').value, limit: 300
    };
    var list = $('#txnList'); list.innerHTML = '<div class="empty">Loading…</div>';
    try {
      var d = await API.getTransactions(filters);
      renderTxns(d.transactions);
    } catch (err) { list.innerHTML = '<div class="empty">' + err.message + '</div>'; }
  }
  function renderTxns(txns) {
    var list = $('#txnList'); list.innerHTML = '';
    if (!txns.length) { list.innerHTML = '<div class="empty">No transactions yet.<br>Add one with ＋</div>'; return; }
    var lastDay = '';
    txns.forEach(function (t) {
      if (t.date !== lastDay) {
        lastDay = t.date;
        var d = new Date(t.date + 'T00:00:00');
        list.appendChild(el('div', 'txn-day', d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })));
      }
      var cat = STATE.catById[t.categoryId] || { icon: '❓', name: 'Uncategorised', color: '#64748b' };
      var acct = STATE.acctById[t.accountId];
      var row = el('div', 'txn');
      var sign = t.type === 'income' ? '+' : t.type === 'transfer' ? '' : '−';
      row.innerHTML =
        '<div class="txn-ico" style="color:' + cat.color + '">' + cat.icon + '</div>' +
        '<div class="txn-mid"><div class="txn-merch">' + (t.merchant || cat.name) + '</div>' +
        '<div class="txn-sub">' + cat.name + (acct ? ' · ' + acct.name : '') + (t.note ? ' · ' + t.note : '') + '</div></div>' +
        '<div class="txn-amt ' + t.type + '">' + sign + fmt(t.amount) + '</div>';
      row.addEventListener('click', function () { openTxnEditor(t); });
      list.appendChild(row);
    });
  }

  /* ===========================================================
   *  ADD / IMPORT
   * =========================================================== */
  function initAdd() {
    // sub-tab toggle
    $('#addToggle').addEventListener('click', function (e) {
      var which = e.target.dataset.add; if (!which) return;
      $all('.seg-btn', $('#addToggle')).forEach(function (b) { b.classList.toggle('active', b.dataset.add === which); });
      $all('.add-pane').forEach(function (p) { p.classList.toggle('hidden', p.dataset.pane !== which); });
      $('#reviewCard').classList.add('hidden');
    });

    // manual type segment
    var manualType = 'expense';
    $('#typeSeg').addEventListener('click', function (e) {
      if (!e.target.dataset.type) return;
      manualType = e.target.dataset.type;
      $all('button', $('#typeSeg')).forEach(function (b) { b.classList.toggle('active', b.dataset.type === manualType); });
    });

    var submitting = false;
    $('#manualForm').addEventListener('submit', async function (e) {
      e.preventDefault();
      if (submitting) return;                       // block double-taps
      var btn = $('#manualForm button[type=submit]');
      var fd = new FormData($('#manualForm'));
      var t = {
        amount: fd.get('amount'), type: manualType, categoryId: fd.get('categoryId'),
        accountId: fd.get('accountId'), merchant: fd.get('merchant'),
        date: fd.get('date') || todayISO(), note: fd.get('note'), source: 'manual',
        clientId: uid()                             // idempotency: retries can't duplicate
      };
      if (!(Number(t.amount) > 0)) { setMsg('#manualMsg', 'Enter an amount.', 'err'); return; }
      submitting = true; btn.disabled = true;
      var label = btn.textContent; btn.innerHTML = '<span class="spinner"></span> Saving…';
      setMsg('#manualMsg', '', '');
      try {
        var d = await API.addTransaction(t);
        $('#manualForm').reset(); $('#manualDate').value = todayISO();
        if (d.budget) maybeGuardToast(d.budget);
        toast(d.duplicate ? 'Already saved ✓' : 'Transaction added ✓', 'ok');
      } catch (err) { setMsg('#manualMsg', err.message, 'err'); }
      finally { submitting = false; btn.disabled = false; btn.textContent = label; }
    });

    initScreenshot();
    initMessage();
    $('#reviewSave').addEventListener('click', saveReviewed);
  }

  function maybeGuardToast(b) {
    if (b.level === 'stop') toast('🛑 Over your monthly limit!', 'err');
    else if (b.level === 'critical') toast('🚨 ' + Math.round(b.pct * 100) + '% of limit used', 'err');
    else if (b.level === 'warn') toast('⚠️ ' + Math.round(b.pct * 100) + '% of limit used');
  }
  function setMsg(sel, text, kind) { var m = $(sel); m.className = 'auth-msg ' + (kind || ''); m.innerHTML = text; }

  /* ---- screenshot ---- */
  function initScreenshot() {
    var files = [];
    $('#shotPick').addEventListener('click', function () { $('#shotInput').click(); });
    $('#shotInput').addEventListener('change', function () {
      files = Array.prototype.slice.call(this.files).slice(0, 4);
      var prev = $('#shotPreview'); prev.innerHTML = '';
      files.forEach(function (f) {
        var img = el('img'); img.src = URL.createObjectURL(f); prev.appendChild(img);
      });
      $('#shotScan').classList.toggle('hidden', files.length === 0);
    });
    $('#shotScan').addEventListener('click', async function () {
      if (!files.length) return;
      setMsg('#shotMsg', '<span class="spinner"></span> Reading ' + files.length + ' image(s)…', '');
      $('#shotScan').disabled = true;
      try {
        var images = await Promise.all(files.map(toBase64));
        var d = await API.parseScreenshot({ images: images, mime: 'image/jpeg' });
        if (!d.transactions.length) { setMsg('#shotMsg', 'No transactions found. Try a clearer screenshot.', 'err'); return; }
        setMsg('#shotMsg', 'Found ' + d.transactions.length + ' transaction(s). Review below ↓', 'ok');
        showReview(d.transactions);
      } catch (err) { setMsg('#shotMsg', err.message, 'err'); }
      finally { $('#shotScan').disabled = false; }
    });
  }
  function toBase64(file) {
    return new Promise(function (resolve, reject) {
      // downscale large photos client-side to keep payloads small
      var img = new Image();
      img.onload = function () {
        var max = 1400, scale = Math.min(1, max / Math.max(img.width, img.height));
        var c = document.createElement('canvas');
        c.width = img.width * scale; c.height = img.height * scale;
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', 0.8).split(',')[1]);
      };
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });
  }

  /* ---- message ---- */
  function initMessage() {
    $('#msgParse').addEventListener('click', async function () {
      var text = $('#msgText').value.trim();
      if (!text) { setMsg('#msgMsg', 'Paste a message first.', 'err'); return; }
      setMsg('#msgMsg', '<span class="spinner"></span> Parsing…', '');
      try {
        var d = await API.parseMessage(text);
        if (!d.transactions.length) { setMsg('#msgMsg', 'Couldn\'t read a transaction. Add it manually.', 'err'); return; }
        setMsg('#msgMsg', 'Parsed ✓ (' + (d.source || 'ai') + '). Review below ↓', 'ok');
        showReview(d.transactions);
      } catch (err) { setMsg('#msgMsg', err.message, 'err'); }
    });
  }

  /* ---- review parsed rows ---- */
  function showReview(rows) {
    STATE.parsed = rows.map(function (r) { var c = Object.assign({}, r); c.date = clampDate(c.date); return c; });
    var card = $('#reviewCard'), list = $('#reviewList');
    $('#reviewCount').textContent = '(' + rows.length + ')';
    list.innerHTML = '';
    STATE.parsed.forEach(function (r, i) { list.appendChild(buildReviewRow(r, i)); });
    card.classList.remove('hidden');
    card.scrollIntoView({ behavior: 'smooth' });
  }
  function buildReviewRow(r, i) {
    var row = el('div', 'review-row');
    var catOpts = STATE.categories.map(function (c) {
      return '<option value="' + c.id + '"' + (c.id === r.categoryId ? ' selected' : '') + '>' + c.icon + ' ' + c.name + '</option>';
    }).join('');
    var acctOpts = '<option value="">— account —</option>' + STATE.accounts.map(function (a) {
      return '<option value="' + a.id + '"' + (a.id === r.accountId ? ' selected' : '') + '>' + a.name + '</option>';
    }).join('');
    var typeOpts = ['expense', 'income', 'transfer'].map(function (t) {
      return '<option value="' + t + '"' + (t === r.type ? ' selected' : '') + '>' + t + '</option>';
    }).join('');
    row.innerHTML =
      '<div class="rr-top"><input data-f="merchant" value="' + escapeHtml(r.merchant || '') + '" placeholder="Merchant"/>' +
      '<button class="rr-del" title="remove">🗑️</button></div>' +
      '<div class="rr-grid">' +
      '<input data-f="amount" type="number" step="0.01" value="' + (r.amount || '') + '" placeholder="Amount"/>' +
      '<input data-f="date" type="date" value="' + (r.date || todayISO()) + '"/>' +
      '<select data-f="categoryId">' + catOpts + '</select>' +
      '<select data-f="type">' + typeOpts + '</select>' +
      '<select data-f="accountId" style="grid-column:1/-1">' + acctOpts + '</select>' +
      '</div>';
    row.querySelectorAll('[data-f]').forEach(function (inp) {
      inp.addEventListener('input', function () { STATE.parsed[i][inp.dataset.f] = inp.value; });
    });
    row.querySelector('.rr-del').addEventListener('click', function () {
      STATE.parsed[i] = null; row.remove();
    });
    return row;
  }
  async function saveReviewed() {
    var rows = STATE.parsed.filter(Boolean).filter(function (r) { return Number(r.amount) > 0; });
    if (!rows.length) { toast('Nothing to save', 'err'); return; }
    rows.forEach(function (r) { if (!r.clientId) r.clientId = uid(); });  // idempotent save
    $('#reviewSave').disabled = true;
    var label = $('#reviewSave').textContent; $('#reviewSave').innerHTML = '<span class="spinner"></span> Saving…';
    try {
      var d = await API.addTransactions(rows);
      toast('Saved ' + d.added + ' transaction(s) ✓', 'ok');
      $('#reviewCard').classList.add('hidden');
      $('#shotPreview').innerHTML = ''; $('#shotScan').classList.add('hidden'); $('#msgText').value = '';
      STATE.parsed = [];
      if (d.budget) maybeGuardToast(d.budget);
      if (STATE.monthOffset === 0) loadDashboard();
    } catch (err) { toast(err.message, 'err'); }
    finally { $('#reviewSave').disabled = false; $('#reviewSave').textContent = label; }
  }

  /* ===========================================================
   *  TRANSACTION EDITOR (modal)
   * =========================================================== */
  function openTxnEditor(t) {
    var catOpts = STATE.categories.map(function (c) { return '<option value="' + c.id + '"' + (c.id === t.categoryId ? ' selected' : '') + '>' + c.icon + ' ' + c.name + '</option>'; }).join('');
    var acctOpts = '<option value="">— account —</option>' + STATE.accounts.map(function (a) { return '<option value="' + a.id + '"' + (a.id === t.accountId ? ' selected' : '') + '>' + a.name + '</option>'; }).join('');
    var typeOpts = ['expense', 'income', 'transfer'].map(function (x) { return '<option value="' + x + '"' + (x === t.type ? ' selected' : '') + '>' + x + '</option>'; }).join('');
    openModal('Edit transaction',
      '<label class="field"><span>Amount</span><input id="eAmt" type="number" step="0.01" value="' + t.amount + '"/></label>' +
      '<label class="field"><span>Merchant</span><input id="eMerch" value="' + escapeHtml(t.merchant || '') + '"/></label>' +
      '<div class="row-2"><label class="field"><span>Type</span><select id="eType">' + typeOpts + '</select></label>' +
      '<label class="field"><span>Date</span><input id="eDate" type="date" value="' + t.date + '"/></label></div>' +
      '<label class="field"><span>Category</span><select id="eCat">' + catOpts + '</select></label>' +
      '<label class="field"><span>Account</span><select id="eAcct">' + acctOpts + '</select></label>' +
      '<label class="field"><span>Note</span><input id="eNote" value="' + escapeHtml(t.note || '') + '"/></label>' +
      '<button class="btn btn-primary btn-block" id="eSave">Save changes</button>' +
      '<button class="btn btn-danger-ghost btn-block" id="eDel">Delete</button>');
    $('#eSave').addEventListener('click', async function () {
      try {
        var d = await API.updateTransaction({
          id: t.id, amount: $('#eAmt').value, merchant: $('#eMerch').value, type: $('#eType').value,
          date: $('#eDate').value, categoryId: $('#eCat').value, accountId: $('#eAcct').value, note: $('#eNote').value
        });
        closeModal(); toast('Updated ✓', 'ok'); loadTransactions();
        if (STATE.monthOffset === 0) loadDashboard();
      } catch (err) { toast(err.message, 'err'); }
    });
    $('#eDel').addEventListener('click', async function () {
      try { await API.deleteTransaction(t.id); closeModal(); toast('Deleted', 'ok'); loadTransactions(); if (STATE.monthOffset === 0) loadDashboard(); }
      catch (err) { toast(err.message, 'err'); }
    });
  }

  /* ===========================================================
   *  COACH
   * =========================================================== */
  var COACH_SUGGESTIONS = [
    'Where am I overspending this month?',
    'How can I cut ₹3000 from my budget?',
    'Am I on track for my savings goal?',
    'Which subscriptions should I drop?'
  ];
  function initCoachSuggestions() {
    var wrap = $('#coachSuggest');
    if (wrap.childElementCount) return;
    COACH_SUGGESTIONS.forEach(function (s) {
      var b = el('button', '', s);
      b.addEventListener('click', function () { $('#chatText').value = s; sendChat(); });
      wrap.appendChild(b);
    });
  }
  function initCoach() {
    $('#chatForm').addEventListener('submit', function (e) { e.preventDefault(); sendChat(); });
  }
  async function sendChat() {
    var input = $('#chatText'); var text = input.value.trim();
    if (!text) return;
    input.value = '';
    addBubble(text, 'user');
    STATE.chatHistory.push({ role: 'user', text: text });
    var typing = addBubble('Penny is thinking…', 'bot typing');
    try {
      var d = await API.coachChat(text, STATE.chatHistory.slice(-8));
      typing.remove();
      addBubble(d.reply, 'bot');
      STATE.chatHistory.push({ role: 'model', text: d.reply });
    } catch (err) { typing.remove(); addBubble('⚠️ ' + err.message, 'bot'); }
  }
  function addBubble(text, cls) {
    var b = el('div', 'bubble ' + cls, escapeHtml(text));
    $('#chatLog').appendChild(b);
    b.scrollIntoView({ behavior: 'smooth', block: 'end' });
    return b;
  }

  /* ===========================================================
   *  SETTINGS
   * =========================================================== */
  function fillSettings() {
    $('#setLimit').value = STATE.profile.monthlyLimit || (STATE.budget && STATE.budget.overall) || '';
    $('#setIncome').value = STATE.profile.monthlyIncome || '';
    $('#setSavings').value = STATE.profile.savingsGoal || '';
    renderAccountList();
    renderCatBudgets();
    if (STATE.user && STATE.user.isAdmin) {
      $('#adminCard').classList.remove('hidden');
      loadAdmin();
    }
  }

  async function loadAdmin() {
    try {
      var d = await API.adminScans();
      var tiles = $('#adminTiles');
      tiles.innerHTML =
        tile('Total ₹', fmtFull(d.totalCostInr)) +
        tile('This month', fmtFull(d.monthCostInr)) +
        tile('Today', fmtFull(d.todayCostInr)) +
        tile('Calls', d.totalCalls);
      tiles.innerHTML += tile('Avg/call', fmtFull(d.avgCostInr)) + tile('Avg tokens', d.avgTokens) +
        tile('≈ USD', '$' + (d.totalCostUsd || 0)) + tile('', '');
      $('#adminByKind').innerHTML = barsFor(d.byKind, function (r) { return kindIcon(r.kind) + ' ' + r.kind + ' · ' + r.calls + ' calls'; });
      $('#adminByUser').innerHTML = barsFor(d.byUser, function (r) { return '👤 ' + r.username + ' · ' + r.calls + ' calls'; });
      renderAdminRecent(d.recent);
    } catch (err) { toast(err.message, 'err'); }
  }
  function tile(label, val) { return '<div class="tile"><div class="tile-label">' + label + '</div><div class="tile-val">' + val + '</div></div>'; }
  function kindIcon(k) { return ({ screenshot: '📷', sms: '💬', coach: '🧠' })[k] || '🔹'; }
  function barsFor(list, labelFn) {
    if (!list || !list.length) return '<div class="muted">No AI calls yet.</div>';
    var max = list[0].costInr || 1;
    return list.map(function (r) {
      return '<div class="bar-row"><div class="bar-ico"></div>' +
        '<div><div class="bar-track"><div class="bar-fill" style="width:' + Math.max(4, (r.costInr / max) * 100) + '%;background:var(--accent)"></div></div>' +
        '<div class="bar-name" style="margin-top:5px">' + labelFn(r) + '</div></div>' +
        '<div class="bar-amt">' + fmtFull(r.costInr) + '</div></div>';
    }).join('');
  }
  function renderAdminRecent(recent) {
    var wrap = $('#adminRecent');
    if (!recent || !recent.length) { wrap.innerHTML = '<div class="muted">No API calls logged yet.</div>'; return; }
    wrap.innerHTML = recent.map(function (r) {
      var when = new Date(r.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      var detail = r.kind + (r.items ? ' · ' + r.items + ' txns' : '') + (r.tokens ? ' · ' + r.tokens + ' tok' : '');
      return '<div class="alog-row"><div class="alog-kind">' + kindIcon(r.kind) + '</div>' +
        '<div class="alog-mid"><div class="alog-top">' + r.username + ' · ' + when + '</div>' +
        '<div class="alog-sub">' + detail + '</div></div>' +
        '<div class="alog-cost">' + fmtFull(r.costInr) + '</div></div>';
    }).join('');
  }

  function initSettings() {
    $('#saveBudgetBtn').addEventListener('click', async function () {
      var limit = Number($('#setLimit').value) || 0;
      try {
        await API.saveProfile({
          monthlyLimit: limit, monthlyIncome: Number($('#setIncome').value) || 0,
          savingsGoal: Number($('#setSavings').value) || 0
        });
        await API.saveBudget({ month: monthRange(0).monthKey, overall: limit, perCategory: collectCatCaps() });
        STATE.profile.monthlyLimit = limit;
        setMsg('#budgetMsg', 'Saved ✓', 'ok'); toast('Budget saved', 'ok');
        loadDashboard();
      } catch (err) { setMsg('#budgetMsg', err.message, 'err'); }
    });
    $('#saveCatBudgets').addEventListener('click', async function () {
      try {
        await API.saveBudget({ month: monthRange(0).monthKey, overall: Number($('#setLimit').value) || 0, perCategory: collectCatCaps() });
        toast('Category caps saved', 'ok'); loadDashboard();
      } catch (err) { toast(err.message, 'err'); }
    });
    $('#addAccountBtn').addEventListener('click', function () { openAccountEditor(null); });
    $('#adminRefresh').addEventListener('click', loadAdmin);
    $('#logoutBtn').addEventListener('click', function () { API.clearSession(); location.reload(); });
    $('#changePassBtn').addEventListener('click', openChangePassword);
  }

  function renderAccountList() {
    var wrap = $('#accountList'); wrap.innerHTML = '';
    if (!STATE.accounts.length) { wrap.innerHTML = '<div class="muted">No accounts yet. Add your bank accounts and credit cards.</div>'; return; }
    STATE.accounts.forEach(function (a) {
      var ico = a.type === 'credit_card' ? '💳' : a.type === 'cash' ? '💵' : a.type === 'wallet' ? '👛' : '🏦';
      var item = el('div', 'acct-item');
      var meta = a.type === 'credit_card'
        ? (a.issuer || 'Credit card') + (a.last4 ? ' ••' + a.last4 : '') + (a.creditLimit ? ' · limit ' + fmt(a.creditLimit) : '')
        : (a.issuer || ({ bank: 'Bank account', cash: 'Cash', wallet: 'Wallet' }[a.type] || 'Account')) + (a.last4 ? ' ••' + a.last4 : '');
      item.innerHTML =
        '<div class="acct-swatch" style="background:' + (a.color || '#3b82f6') + '">' + ico + '</div>' +
        '<div class="acct-info"><div class="acct-name">' + a.name + '</div><div class="acct-meta">' + meta + '</div></div>' +
        '<button class="acct-del">✕</button>';
      item.querySelector('.acct-info').addEventListener('click', function () { openAccountEditor(a); });
      item.querySelector('.acct-del').addEventListener('click', async function () {
        if (!confirm('Remove "' + a.name + '"? Past transactions are kept.')) return;
        try { await API.deleteFinAccount(a.id); STATE.accounts = STATE.accounts.filter(function (x) { return x.id !== a.id; }); refreshDerived(); renderAccountList(); populateSelectors(); toast('Removed', 'ok'); }
        catch (err) { toast(err.message, 'err'); }
      });
      wrap.appendChild(item);
    });
  }

  function openAccountEditor(a) {
    var isNew = !a;
    a = a || { name: '', type: 'bank', issuer: '', last4: '', creditLimit: 0, billingCycleDay: '', color: '#3b82f6' };
    var typeOpts = [['bank', '🏦 Bank account'], ['credit_card', '💳 Credit card'], ['cash', '💵 Cash'], ['wallet', '👛 Wallet']]
      .map(function (t) { return '<option value="' + t[0] + '"' + (t[0] === a.type ? ' selected' : '') + '>' + t[1] + '</option>'; }).join('');
    var colors = ['#3b82f6', '#22c55e', '#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4', '#ec4899', '#64748b'];
    var swatches = colors.map(function (c) { return '<button type="button" class="cswatch" data-c="' + c + '" style="width:30px;height:30px;border-radius:8px;border:2px solid ' + (c === a.color ? '#fff' : 'transparent') + ';background:' + c + '"></button>'; }).join('');
    openModal(isNew ? 'Add account' : 'Edit account',
      '<label class="field"><span>Type</span><select id="aType">' + typeOpts + '</select></label>' +
      '<label class="field"><span>Name</span><input id="aName" value="' + escapeHtml(a.name) + '" placeholder="HDFC Millennia / SBI Savings"/></label>' +
      '<div class="row-2"><label class="field"><span>Issuer / Bank</span><input id="aIssuer" value="' + escapeHtml(a.issuer) + '" placeholder="HDFC"/></label>' +
      '<label class="field"><span>Last 4 digits</span><input id="aLast4" value="' + escapeHtml(a.last4) + '" maxlength="4" inputmode="numeric"/></label></div>' +
      '<div class="row-2" id="ccFields"><label class="field"><span>Credit limit (₹)</span><input id="aLimit" type="number" value="' + (a.creditLimit || '') + '"/></label>' +
      '<label class="field"><span>Bill date</span><input id="aBill" type="number" min="1" max="31" value="' + (a.billingCycleDay || '') + '"/></label></div>' +
      '<div class="field"><span>Colour</span><div style="display:flex;gap:8px;flex-wrap:wrap" id="aColors">' + swatches + '</div></div>' +
      '<button class="btn btn-primary btn-block" id="aSave">' + (isNew ? 'Add account' : 'Save') + '</button>');
    var chosen = a.color;
    function syncCC() { $('#ccFields').style.display = $('#aType').value === 'credit_card' ? '' : 'none'; }
    $('#aType').addEventListener('change', syncCC); syncCC();
    $('#aColors').addEventListener('click', function (e) {
      if (!e.target.dataset.c) return; chosen = e.target.dataset.c;
      $all('.cswatch', $('#aColors')).forEach(function (b) { b.style.borderColor = b.dataset.c === chosen ? '#fff' : 'transparent'; });
    });
    $('#aSave').addEventListener('click', async function () {
      var payload = {
        id: a.id, name: $('#aName').value.trim(), type: $('#aType').value, issuer: $('#aIssuer').value.trim(),
        last4: $('#aLast4').value.trim(), creditLimit: Number($('#aLimit').value) || 0,
        billingCycleDay: Number($('#aBill').value) || 0, color: chosen
      };
      if (!payload.name) { toast('Name required', 'err'); return; }
      try {
        var d = isNew ? await API.addAccount(payload) : await API.updateAccount(payload);
        if (isNew) STATE.accounts.push(d.account);
        else STATE.accounts = STATE.accounts.map(function (x) { return x.id === d.account.id ? d.account : x; });
        refreshDerived(); renderAccountList(); populateSelectors(); closeModal(); toast('Saved ✓', 'ok');
      } catch (err) { toast(err.message, 'err'); }
    });
  }

  function renderCatBudgets() {
    var wrap = $('#catBudgetList'); wrap.innerHTML = '';
    var caps = (STATE.budget && STATE.budget.perCategory) || {};
    // show the spendable categories only (skip income/transfer)
    STATE.categories.filter(function (c) { return c.kind !== 'income' && c.kind !== 'transfer'; }).forEach(function (c) {
      var row = el('div', 'catbud-row');
      row.innerHTML = '<label>' + c.icon + ' ' + c.name + '</label>' +
        '<input type="number" data-cap="' + c.id + '" placeholder="—" value="' + (caps[c.id] || '') + '"/>';
      wrap.appendChild(row);
    });
  }
  function collectCatCaps() {
    var out = {};
    $all('[data-cap]').forEach(function (inp) { var v = Number(inp.value); if (v > 0) out[inp.dataset.cap] = v; });
    return out;
  }

  function openChangePassword() {
    openModal('Change password',
      '<label class="field"><span>Current password</span><input id="cpCur" type="password"/></label>' +
      '<label class="field"><span>New password</span><input id="cpNew" type="password"/></label>' +
      '<button class="btn btn-primary btn-block" id="cpSave">Update password</button>');
    $('#cpSave').addEventListener('click', async function () {
      try { await API.changePassword({ currentPassword: $('#cpCur').value, newPassword: $('#cpNew').value }); closeModal(); toast('Password changed ✓', 'ok'); }
      catch (err) { toast(err.message, 'err'); }
    });
  }

  function refreshDerived() {
    STATE.catById = {}; STATE.categories.forEach(function (c) { STATE.catById[c.id] = c; });
    STATE.acctById = {}; STATE.accounts.forEach(function (a) { STATE.acctById[a.id] = a; });
  }

  /* ===========================================================
   *  MODAL
   * =========================================================== */
  function openModal(title, html) {
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = html;
    $('#modalBackdrop').classList.remove('hidden');
  }
  function closeModal() { $('#modalBackdrop').classList.add('hidden'); $('#modalBody').innerHTML = ''; }
  function initModal() {
    $('#modalClose').addEventListener('click', closeModal);
    $('#modalBackdrop').addEventListener('click', function (e) { if (e.target.id === 'modalBackdrop') closeModal(); });
  }

  function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  /* ===========================================================
   *  INIT
   * =========================================================== */
  document.addEventListener('DOMContentLoaded', function () {
    initNav(); initAdd(); initCoach(); initSettings(); initModal(); initTxnFilters();
    // Unlock the audio context on the first touch (iOS requirement).
    document.addEventListener('pointerdown', unlockAudio, { once: true });
    // Tactile + audible feedback on any button/tab tap.
    document.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('.btn,.tab,.icon-btn,.seg-btn,.chip-btn,.mini-btn,.type-seg button')) tapFeedback();
    }, true);
    tryResume();
  });
})();
