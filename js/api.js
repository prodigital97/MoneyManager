/* MoneyManager — thin API client over the Apps Script backend.
 * Every call is a POST of JSON { action, ...payload } and returns data or throws.
 * The username + token are attached automatically once you log in. */
(function () {
  var session = { username: '', token: '' };
  try {
    var saved = JSON.parse(localStorage.getItem('mm_session') || '{}');
    if (saved && saved.token) session = saved;
  } catch (e) {}

  function setSession(username, token) {
    session = { username: username, token: token };
    localStorage.setItem('mm_session', JSON.stringify(session));
  }
  function clearSession() {
    session = { username: '', token: '' };
    localStorage.removeItem('mm_session');
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  async function call(action, payload, opts) {
    if (!window.CONFIG || !window.CONFIG.API_URL || window.CONFIG.API_URL.indexOf('PASTE_') === 0) {
      throw new Error('API not configured. Open js/config.js and paste your Apps Script /exec URL.');
    }
    opts = opts || {};
    var retries = opts.retries || 0;   // only set for idempotent calls (carry a clientId)
    var body = Object.assign({ action: action, username: session.username, token: session.token }, payload || {});
    // AI actions can run for a while on the server; give them a longer leash.
    var slow = action === 'parseScreenshot' || action === 'coachChat' || action === 'parseMessage';

    for (var attempt = 0; ; attempt++) {
      var res, networkFail = false;
      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, slow ? 90000 : 25000);
      try {
        // text/plain avoids a CORS preflight against Apps Script.
        res = await fetch(window.CONFIG.API_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(body),
          signal: ctrl.signal
        });
      } catch (e) {
        networkFail = true;
      } finally { clearTimeout(timer); }

      if (networkFail) {
        // Flaky mobile networks drop Apps Script POSTs intermittently. For
        // idempotent calls (clientId present) it's safe to retry — the server
        // dedupes, so a retry can't create a duplicate.
        if (attempt < retries) { await sleep(700 * (attempt + 1)); continue; }
        throw new Error('Network error. Check your connection and try again.');
      }

      var json;
      try { json = await res.json(); } catch (e) { throw new Error('Bad response from server.'); }
      if (!json.ok) {
        var msg = json.error || 'Request failed.';
        if (/session expired|not authenticated/i.test(msg)) { clearSession(); window.dispatchEvent(new Event('mm-logout')); }
        throw new Error(msg);
      }
      return json.data;
    }
  }

  window.API = {
    get session() { return session; },
    isLoggedIn: function () { return !!session.token; },
    setSession: setSession,
    clearSession: clearSession,

    register: function (p) { return call('register', p); },
    login: function (p) { return call('login', p); },
    getState: function () { return call('getState'); },
    changePassword: function (p) { return call('changePassword', p); },
    deleteAccount: function (p) { return call('deleteAccount', p); },
    saveProfile: function (profile) { return call('saveProfile', { profile: profile }); },

    addAccount: function (account) { return call('addAccount', { account: account }); },
    updateAccount: function (account) { return call('updateAccount', { account: account }); },
    deleteFinAccount: function (id) { return call('deleteAccount2', { id: id }); },

    addCategory: function (category) { return call('addCategory', { category: category }); },
    updateCategory: function (category) { return call('updateCategory', { category: category }); },
    deleteCategory: function (id) { return call('deleteCategory', { id: id }); },

    getTransactions: function (filters) { return call('getTransactions', filters || {}); },
    addTransaction: function (transaction) { return call('addTransaction', { transaction: transaction }, { retries: 2 }); },
    addTransactions: function (transactions) { return call('addTransactions', { transactions: transactions }, { retries: 2 }); },
    updateTransaction: function (transaction) { return call('updateTransaction', { transaction: transaction }); },
    deleteTransaction: function (id) { return call('deleteTransaction', { id: id }); },

    dashboard: function (filters) { return call('dashboard', filters || {}); },
    budgetStatus: function () { return call('budgetStatus'); },
    saveBudget: function (p) { return call('saveBudget', p); },

    parseScreenshot: function (p) { return call('parseScreenshot', p); },
    parseMessage: function (text) { return call('parseMessage', { text: text }); },
    coachChat: function (message, history) { return call('coachChat', { message: message, history: history }); },

    adminScans: function () { return call('adminScans'); }
  };
})();
