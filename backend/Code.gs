/**
 * MoneyManager — Google Apps Script backend
 * ------------------------------------------------
 * A personal expense tracker that stores everything in a Google Sheet and
 * exposes a small JSON API for the mobile web app.
 *
 * Built on the same pattern as the 75 Hard dashboard:
 *   - Google Sheet = database (one tab per entity, auto-created on first run)
 *   - doPost(action) router returning { ok, data } JSON
 *   - Token auth (one rotating token per user, stored on the Users row)
 *   - Gemini for (a) reading expenses out of screenshots, (b) parsing bank/UPI
 *     SMS text, and (c) a personal-finance coach chatbot.
 *
 * Deploy:  Deploy > New deployment > Web app
 *          Execute as: Me   |   Who has access: Anyone
 *          Copy the /exec URL into js/config.js (API_URL).
 *
 * Script properties you can set (Project Settings > Script properties):
 *   GEMINI_API_KEY   - free key from https://aistudio.google.com (enables AI)
 *   USD_INR          - optional FX rate for AI cost logging (default 86)
 */

/* ----------------------------------------------------------------------- *
 *  Constants & schema
 * ----------------------------------------------------------------------- */

var GEMINI_MODEL = 'gemini-2.5-flash';          // good vision + reasoning, cheap
var DEFAULT_CURRENCY = 'INR';

var USERS_SHEET   = 'Users';
var ACCOUNTS_SHEET= 'Accounts';
var TXN_SHEET     = 'Transactions';
var CAT_SHEET     = 'Categories';
var BUDGET_SHEET  = 'Budgets';
var PROFILE_SHEET = 'Profiles';
var SCAN_SHEET    = 'ScanLog';

var USER_HEADERS    = ['username', 'displayName', 'passwordHash', 'salt', 'token', 'createdAt', 'email'];
// type: bank | credit_card | cash | wallet
var ACCOUNT_HEADERS = ['id', 'username', 'name', 'type', 'issuer', 'last4', 'creditLimit',
                       'billingCycleDay', 'openingBalance', 'color', 'archived', 'createdAt'];
// type: expense | income | transfer   |   source: manual | screenshot | sms | recurring
var TXN_HEADERS     = ['id', 'username', 'date', 'amount', 'type', 'accountId', 'categoryId',
                       'merchant', 'note', 'source', 'tags', 'createdAt', 'updatedAt', 'clientId'];
// kind: need | want | saving | income | transfer   |   group = display bucket
var CAT_HEADERS     = ['id', 'username', 'name', 'group', 'kind', 'icon', 'color', 'archived', 'createdAt'];
// Budgets keyed by username+month(YYYY-MM). limitsJson = { overall, perCategory:{catId:amt} }
var BUDGET_HEADERS  = ['username', 'month', 'overall', 'limitsJson', 'updatedAt'];
var PROFILE_HEADERS = ['username', 'dataJson', 'updatedAt'];
var SCAN_HEADERS    = ['id', 'at', 'username', 'kind', 'model', 'images', 'items',
                       'promptTokens', 'outputTokens', 'totalTokens', 'costUsd', 'costInr'];

var ADMIN_USERS = ['pronoy'];

var GEMINI_PRICES = {
  'gemini-2.5-flash':      { in: 0.30, out: 2.50 },
  'gemini-flash-latest':   { in: 0.30, out: 2.50 },
  'gemini-2.5-flash-lite': { in: 0.10, out: 0.40 },
  'gemini-flash-lite-latest': { in: 0.10, out: 0.40 }
};

/* Default category set — a Certified-Financial-Planner-grade taxonomy.
 * Every category carries a "kind" (need / want / saving) so the dashboard can
 * show the 50/30/20 split, plus a "group" for visual bifurcation. */
var DEFAULT_CATEGORIES = [
  // group              name                    kind     icon  color
  ['Food & Dining',    'Groceries',             'need',  '🛒', '#16a34a'],
  ['Food & Dining',    'Health Food',           'need',  '🥗', '#22c55e'],
  ['Food & Dining',    'Restaurants',           'want',  '🍽️', '#f59e0b'],
  ['Food & Dining',    'Online Delivery',       'want',  '🛵', '#ef4444'],
  ['Food & Dining',    'Junk / Snacks',         'want',  '🍔', '#f43f5e'],
  ['Food & Dining',    'Cafe & Coffee',         'want',  '☕', '#a16207'],
  ['Transport',        'Fuel',                  'need',  '⛽', '#0ea5e9'],
  ['Transport',        'Cabs / Ride-share',     'want',  '🚕', '#38bdf8'],
  ['Transport',        'Public Transport',      'need',  '🚌', '#0284c7'],
  ['Transport',        'Vehicle / Parking',     'need',  '🅿️', '#075985'],
  ['Entertainment',    'Movies',                'want',  '🎬', '#8b5cf6'],
  ['Entertainment',    'OTT / Subscriptions',   'want',  '📺', '#a855f7'],
  ['Entertainment',    'Events & Outings',      'want',  '🎟️', '#c084fc'],
  ['Shopping',         'Clothing',              'want',  '👕', '#ec4899'],
  ['Shopping',         'Electronics',           'want',  '🎧', '#db2777'],
  ['Shopping',         'General Shopping',      'want',  '🛍️', '#be185d'],
  ['Health',           'Pharmacy',              'need',  '💊', '#14b8a6'],
  ['Health',           'Doctor / Medical',      'need',  '🩺', '#0d9488'],
  ['Health',           'Gym / Fitness',         'want',  '🏋️', '#0f766e'],
  ['Bills & Utilities','Rent / EMI',            'need',  '🏠', '#64748b'],
  ['Bills & Utilities','Electricity / Water',   'need',  '💡', '#475569'],
  ['Bills & Utilities','Internet / Mobile',     'need',  '📶', '#334155'],
  ['Personal',         'Personal Care',         'want',  '💇', '#eab308'],
  ['Personal',         'Education',             'need',  '📚', '#3b82f6'],
  ['Travel',           'Travel & Hotels',       'want',  '✈️', '#06b6d4'],
  ['Pets',             'Pet Food & Supplies',   'want',  '🐾', '#f97316'],
  ['Pets',             'Vet & Pet Care',        'need',  '🐶', '#fb923c'],
  ['Money',            'Savings & Investments', 'saving','📈', '#10b981'],
  ['Money',            'Insurance',             'need',  '🛡️', '#059669'],
  ['Income',           'Income',                'income','💰', '#22c55e'],
  ['Transfers',        'Transfer / Card Payment','transfer','🔁','#94a3b8'],
  ['Other',            'Miscellaneous',         'want',  '📦', '#6b7280']
];

/* ----------------------------------------------------------------------- *
 *  HTTP entry points
 * ----------------------------------------------------------------------- */

function doGet(e) {
  return jsonOutput({ ok: true, service: 'moneymanager', time: new Date().toISOString() });
}

function doPost(e) {
  try {
    var body = {};
    if (e && e.postData && e.postData.contents) body = JSON.parse(e.postData.contents);
    var action = body.action || '';
    var data;
    switch (action) {
      case 'register':        data = handleRegister(body); break;
      case 'login':           data = handleLogin(body); break;
      case 'getState':        data = handleGetState(body); break;
      case 'changePassword':  data = handleChangePassword(body); break;
      case 'deleteAccount':   data = handleDeleteAccount(body); break;

      case 'saveProfile':     data = handleSaveProfile(body); break;

      case 'addAccount':      data = handleAddAccount(body); break;
      case 'updateAccount':   data = handleUpdateAccount(body); break;
      case 'deleteAccount2':  data = handleDeleteFinAccount(body); break;

      case 'addCategory':     data = handleAddCategory(body); break;
      case 'updateCategory':  data = handleUpdateCategory(body); break;
      case 'deleteCategory':  data = handleDeleteCategory(body); break;

      case 'getTransactions': data = handleGetTransactions(body); break;
      case 'addTransaction':  data = handleAddTransaction(body); break;
      case 'addTransactions': data = handleAddTransactions(body); break;
      case 'updateTransaction': data = handleUpdateTransaction(body); break;
      case 'deleteTransaction': data = handleDeleteTransaction(body); break;

      case 'dashboard':       data = handleDashboard(body); break;
      case 'budgetStatus':    data = handleBudgetStatus(body); break;
      case 'saveBudget':      data = handleSaveBudget(body); break;

      case 'parseScreenshot': data = handleParseScreenshot(body); break;
      case 'parseMessage':    data = handleParseMessage(body); break;
      case 'coachChat':       data = handleCoachChat(body); break;

      case 'adminScans':      data = handleAdminScans(body); break;
      default:
        return jsonOutput({ ok: false, error: 'Unknown action: ' + action });
    }
    return jsonOutput({ ok: true, data: data });
  } catch (err) {
    return jsonOutput({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

/* ----------------------------------------------------------------------- *
 *  Auth
 * ----------------------------------------------------------------------- */

function handleRegister(body) {
  var username = normalizeUsername(body.username);
  var password = String(body.password || '');
  var displayName = String(body.displayName || username).trim() || username;
  var email = normalizeEmail(body.email);

  if (username.length < 3) throw new Error('Username must be at least 3 characters.');
  if (password.length < 4) throw new Error('Password must be at least 4 characters.');

  var sheet = getSheet(USERS_SHEET, USER_HEADERS);
  if (findUserRow(sheet, username)) throw new Error('That username is already taken.');

  var salt = Utilities.getUuid();
  var token = Utilities.getUuid();
  sheet.appendRow([username, displayName, hashPassword(password, salt), salt, token, new Date().toISOString(), email]);

  seedDefaults(username);
  return { token: token, user: publicUser(username, displayName, email), state: collectState(username) };
}

function handleLogin(body) {
  var username = normalizeUsername(body.username);
  var password = String(body.password || '');
  var sheet = getSheet(USERS_SHEET, USER_HEADERS);
  var found = findUserRow(sheet, username);
  if (!found) throw new Error('Invalid username or password.');
  var idx = colIndex(USER_HEADERS);
  if (hashPassword(password, found.values[idx.salt]) !== found.values[idx.passwordHash]) {
    throw new Error('Invalid username or password.');
  }
  var token = Utilities.getUuid();
  sheet.getRange(found.row, idx.token + 1).setValue(token);
  // Make sure categories exist (and backfill any newly-added defaults, e.g. Pets).
  if (getUserCategories(username).length === 0) seedDefaults(username);
  else ensureDefaultCategories(username);
  return {
    token: token,
    user: publicUser(username, found.values[idx.displayName], found.values[idx.email]),
    state: collectState(username)
  };
}

function handleGetState(body) {
  var user = authUser(body);
  return { user: publicUser(user.username, user.displayName, user.email), state: collectState(user.username) };
}

function handleChangePassword(body) {
  var user = authUser(body);
  var current = String(body.currentPassword || '');
  var next = String(body.newPassword || '');
  if (next.length < 4) throw new Error('New password must be at least 4 characters.');
  var sheet = getSheet(USERS_SHEET, USER_HEADERS);
  var idx = colIndex(USER_HEADERS);
  var row = sheet.getRange(user.row, 1, 1, USER_HEADERS.length).getValues()[0];
  if (hashPassword(current, row[idx.salt]) !== row[idx.passwordHash]) throw new Error('Current password is incorrect.');
  var salt = Utilities.getUuid();
  sheet.getRange(user.row, idx.salt + 1).setValue(salt);
  sheet.getRange(user.row, idx.passwordHash + 1).setValue(hashPassword(next, salt));
  return { ok: true };
}

function handleDeleteAccount(body) {
  var user = authUser(body);
  var sheet = getSheet(USERS_SHEET, USER_HEADERS);
  var found = findUserRow(sheet, user.username);
  var idx = colIndex(USER_HEADERS);
  if (hashPassword(String(body.password || ''), found.values[idx.salt]) !== found.values[idx.passwordHash]) {
    throw new Error('Password is incorrect.');
  }
  [ACCOUNTS_SHEET, TXN_SHEET, CAT_SHEET, BUDGET_SHEET, PROFILE_SHEET].forEach(function (name) {
    var hdr = headersFor(name);
    deleteRowsFor(getSheet(name, hdr), 0 === colIndex(hdr).username ? 0 : colIndex(hdr).username, user.username);
  });
  sheet.deleteRow(found.row);
  return { deleted: true };
}

/* ----------------------------------------------------------------------- *
 *  State snapshot (everything the app needs in one round-trip)
 * ----------------------------------------------------------------------- */

function collectState(username) {
  return {
    profile: getProfile(username),
    accounts: getUserAccounts(username),
    categories: getUserCategories(username),
    budget: getBudget(username, currentMonth()),
    currency: getProfile(username).currency || DEFAULT_CURRENCY
  };
}

function getProfile(username) {
  var sheet = getSheet(PROFILE_SHEET, PROFILE_HEADERS);
  var values = sheet.getDataRange().getValues();
  for (var i = 1; i < values.length; i++) {
    if (normalizeUsername(values[i][0]) === username) {
      try { return JSON.parse(values[i][1] || '{}'); } catch (e) { return {}; }
    }
  }
  return {};
}

function handleSaveProfile(body) {
  var user = authUser(body);
  var incoming = body.profile || {};
  var existing = getProfile(user.username);
  for (var k in incoming) existing[k] = incoming[k];
  var sheet = getSheet(PROFILE_SHEET, PROFILE_HEADERS);
  var values = sheet.getDataRange().getValues();
  var json = JSON.stringify(existing);
  for (var i = 1; i < values.length; i++) {
    if (normalizeUsername(values[i][0]) === user.username) {
      sheet.getRange(i + 1, 1, 1, 3).setValues([[user.username, json, new Date().toISOString()]]);
      return { profile: existing };
    }
  }
  sheet.appendRow([user.username, json, new Date().toISOString()]);
  return { profile: existing };
}

/* ----------------------------------------------------------------------- *
 *  Accounts (bank accounts + credit cards)
 * ----------------------------------------------------------------------- */

function getUserAccounts(username) {
  var sheet = getSheet(ACCOUNTS_SHEET, ACCOUNT_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(ACCOUNT_HEADERS);
  var out = [];
  for (var i = 1; i < values.length; i++) {
    if (normalizeUsername(values[i][idx.username]) !== username) continue;
    if (toBool(values[i][idx.archived])) continue;
    out.push(accountFromRow(values[i], idx));
  }
  return out;
}

function accountFromRow(r, idx) {
  return {
    id: String(r[idx.id]), name: String(r[idx.name]), type: String(r[idx.type] || 'bank'),
    issuer: String(r[idx.issuer] || ''), last4: String(r[idx.last4] || ''),
    creditLimit: Number(r[idx.creditLimit]) || 0, billingCycleDay: Number(r[idx.billingCycleDay]) || 0,
    openingBalance: Number(r[idx.openingBalance]) || 0, color: String(r[idx.color] || '#3b82f6')
  };
}

function handleAddAccount(body) {
  var user = authUser(body);
  var a = body.account || {};
  if (!String(a.name || '').trim()) throw new Error('Account name required.');
  var rec = {
    id: Utilities.getUuid(), username: user.username,
    name: String(a.name).trim().slice(0, 60), type: String(a.type || 'bank'),
    issuer: String(a.issuer || ''), last4: String(a.last4 || '').replace(/\D/g, '').slice(-4),
    creditLimit: Number(a.creditLimit) || 0, billingCycleDay: Number(a.billingCycleDay) || 0,
    openingBalance: Number(a.openingBalance) || 0, color: String(a.color || '#3b82f6'),
    archived: false, createdAt: new Date().toISOString()
  };
  getSheet(ACCOUNTS_SHEET, ACCOUNT_HEADERS).appendRow(ACCOUNT_HEADERS.map(function (h) { return rec[h]; }));
  return { account: accountFromRow(ACCOUNT_HEADERS.map(function (h) { return rec[h]; }), colIndex(ACCOUNT_HEADERS)) };
}

function handleUpdateAccount(body) {
  var user = authUser(body);
  var a = body.account || {};
  var id = String(a.id || '');
  var sheet = getSheet(ACCOUNTS_SHEET, ACCOUNT_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(ACCOUNT_HEADERS);
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][idx.id]) === id && normalizeUsername(values[i][idx.username]) === user.username) {
      ['name', 'type', 'issuer', 'last4', 'creditLimit', 'billingCycleDay', 'openingBalance', 'color'].forEach(function (f) {
        if (a[f] !== undefined) sheet.getRange(i + 1, idx[f] + 1).setValue(a[f]);
      });
      return { account: accountFromRow(sheet.getRange(i + 1, 1, 1, ACCOUNT_HEADERS.length).getValues()[0], idx) };
    }
  }
  throw new Error('Account not found.');
}

function handleDeleteFinAccount(body) {
  var user = authUser(body);
  var id = String(body.id || '');
  var sheet = getSheet(ACCOUNTS_SHEET, ACCOUNT_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(ACCOUNT_HEADERS);
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][idx.id]) === id && normalizeUsername(values[i][idx.username]) === user.username) {
      sheet.getRange(i + 1, idx.archived + 1).setValue(true);  // soft delete keeps history intact
      return { deleted: id };
    }
  }
  return { deleted: null };
}

/* ----------------------------------------------------------------------- *
 *  Categories
 * ----------------------------------------------------------------------- */

function seedDefaults(username) {
  var sheet = getSheet(CAT_SHEET, CAT_HEADERS);
  var rows = DEFAULT_CATEGORIES.map(function (c) {
    return [Utilities.getUuid(), username, c[1], c[0], c[2], c[3], c[4], false, new Date().toISOString()];
  });
  if (rows.length) sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, CAT_HEADERS.length).setValues(rows);
}

// Add any default categories the user is missing (by name), without touching
// existing ones. Lets us roll out new categories like "Pets" to old accounts.
function ensureDefaultCategories(username) {
  var sheet = getSheet(CAT_SHEET, CAT_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(CAT_HEADERS);
  var have = {};
  for (var i = 1; i < values.length; i++) {
    if (normalizeUsername(values[i][idx.username]) === username) have[String(values[i][idx.name]).toLowerCase()] = true;
  }
  var add = [];
  DEFAULT_CATEGORIES.forEach(function (c) {
    if (!have[c[1].toLowerCase()]) add.push([Utilities.getUuid(), username, c[1], c[0], c[2], c[3], c[4], false, new Date().toISOString()]);
  });
  if (add.length) sheet.getRange(sheet.getLastRow() + 1, 1, add.length, CAT_HEADERS.length).setValues(add);
}

function getUserCategories(username) {
  var sheet = getSheet(CAT_SHEET, CAT_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(CAT_HEADERS);
  var out = [];
  for (var i = 1; i < values.length; i++) {
    if (normalizeUsername(values[i][idx.username]) !== username) continue;
    if (toBool(values[i][idx.archived])) continue;
    out.push(catFromRow(values[i], idx));
  }
  return out;
}

function catFromRow(r, idx) {
  return {
    id: String(r[idx.id]), name: String(r[idx.name]), group: String(r[idx.group] || 'Other'),
    kind: String(r[idx.kind] || 'want'), icon: String(r[idx.icon] || '📦'), color: String(r[idx.color] || '#6b7280')
  };
}

function handleAddCategory(body) {
  var user = authUser(body);
  var c = body.category || {};
  if (!String(c.name || '').trim()) throw new Error('Category name required.');
  var rec = {
    id: Utilities.getUuid(), username: user.username, name: String(c.name).trim().slice(0, 40),
    group: String(c.group || 'Other'), kind: String(c.kind || 'want'),
    icon: String(c.icon || '📦'), color: String(c.color || '#6b7280'), archived: false, createdAt: new Date().toISOString()
  };
  getSheet(CAT_SHEET, CAT_HEADERS).appendRow(CAT_HEADERS.map(function (h) { return rec[h]; }));
  return { category: catFromRow(CAT_HEADERS.map(function (h) { return rec[h]; }), colIndex(CAT_HEADERS)) };
}

function handleUpdateCategory(body) {
  var user = authUser(body);
  var c = body.category || {};
  var id = String(c.id || '');
  var sheet = getSheet(CAT_SHEET, CAT_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(CAT_HEADERS);
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][idx.id]) === id && normalizeUsername(values[i][idx.username]) === user.username) {
      ['name', 'group', 'kind', 'icon', 'color'].forEach(function (f) {
        if (c[f] !== undefined) sheet.getRange(i + 1, idx[f] + 1).setValue(c[f]);
      });
      return { category: catFromRow(sheet.getRange(i + 1, 1, 1, CAT_HEADERS.length).getValues()[0], idx) };
    }
  }
  throw new Error('Category not found.');
}

function handleDeleteCategory(body) {
  var user = authUser(body);
  var id = String(body.id || '');
  var sheet = getSheet(CAT_SHEET, CAT_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(CAT_HEADERS);
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][idx.id]) === id && normalizeUsername(values[i][idx.username]) === user.username) {
      sheet.getRange(i + 1, idx.archived + 1).setValue(true);
      return { deleted: id };
    }
  }
  return { deleted: null };
}

/* ----------------------------------------------------------------------- *
 *  Transactions
 * ----------------------------------------------------------------------- */

function handleGetTransactions(body) {
  var user = authUser(body);
  var from = body.from ? formatDate(body.from) : '0000-00-00';
  var to = body.to ? formatDate(body.to) : '9999-99-99';
  var accountId = String(body.accountId || '');
  var categoryId = String(body.categoryId || '');
  var type = String(body.type || '');
  var q = String(body.q || '').trim().toLowerCase();
  var limit = Number(body.limit) || 0;

  var sheet = getSheet(TXN_SHEET, TXN_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(TXN_HEADERS);
  var out = [];
  for (var i = 1; i < values.length; i++) {
    var r = values[i];
    if (normalizeUsername(r[idx.username]) !== user.username) continue;
    var d = formatDate(r[idx.date]);
    if (d < from || d > to) continue;
    if (accountId && String(r[idx.accountId]) !== accountId) continue;
    if (categoryId && String(r[idx.categoryId]) !== categoryId) continue;
    if (type && String(r[idx.type]) !== type) continue;
    if (q) {
      var hay = (String(r[idx.merchant]) + ' ' + String(r[idx.note]) + ' ' + String(r[idx.tags])).toLowerCase();
      if (hay.indexOf(q) < 0) continue;
    }
    out.push(txnFromRow(r, idx));
  }
  out.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : (a.createdAt < b.createdAt ? 1 : -1); });
  if (limit > 0) out = out.slice(0, limit);
  return { transactions: out };
}

function txnFromRow(r, idx) {
  return {
    id: String(r[idx.id]), date: formatDate(r[idx.date]), amount: Number(r[idx.amount]) || 0,
    type: String(r[idx.type] || 'expense'), accountId: String(r[idx.accountId] || ''),
    categoryId: String(r[idx.categoryId] || ''), merchant: String(r[idx.merchant] || ''),
    note: String(r[idx.note] || ''), source: String(r[idx.source] || 'manual'),
    tags: String(r[idx.tags] || ''), createdAt: String(r[idx.createdAt] || '')
  };
}

function buildTxnRecord(username, t) {
  var now = new Date().toISOString();
  return {
    id: Utilities.getUuid(), username: username,
    date: t.date ? formatDate(t.date) : todayStr(),
    amount: Math.abs(Number(t.amount) || 0),
    type: ['expense', 'income', 'transfer'].indexOf(t.type) >= 0 ? t.type : 'expense',
    accountId: String(t.accountId || ''), categoryId: String(t.categoryId || ''),
    merchant: String(t.merchant || '').slice(0, 120), note: String(t.note || '').slice(0, 300),
    source: String(t.source || 'manual'), tags: String(t.tags || ''),
    createdAt: now, updatedAt: now, clientId: String(t.clientId || '')
  };
}

// Look up an already-saved row by its client-generated idempotency key.
function findTxnByClientId(values, idx, username, clientId) {
  if (!clientId) return null;
  for (var i = 1; i < values.length; i++) {
    if (normalizeUsername(values[i][idx.username]) === username && String(values[i][idx.clientId]) === clientId) {
      return txnFromRow(values[i], idx);
    }
  }
  return null;
}

function handleAddTransaction(body) {
  var user = authUser(body);
  var t = body.transaction || {};
  var sheet = getSheet(TXN_SHEET, TXN_HEADERS);
  var idx = colIndex(TXN_HEADERS);
  // Idempotency: if this exact submission already landed (retry after a flaky
  // network), return the existing row instead of creating a duplicate.
  if (t.clientId) {
    var dup = findTxnByClientId(sheet.getDataRange().getValues(), idx, user.username, String(t.clientId));
    if (dup) return { transaction: dup, budget: computeBudgetStatus(user.username), duplicate: true };
  }
  var rec = buildTxnRecord(user.username, t);
  sheet.appendRow(TXN_HEADERS.map(function (h) { return rec[h]; }));
  return { transaction: txnFromRow(TXN_HEADERS.map(function (h) { return rec[h]; }), idx),
           budget: computeBudgetStatus(user.username) };
}

// Bulk insert (used after parsing a screenshot or message into several rows).
function handleAddTransactions(body) {
  var user = authUser(body);
  var list = body.transactions || [];
  if (!list.length) return { added: 0, transactions: [] };
  var sheet = getSheet(TXN_SHEET, TXN_HEADERS);
  var idx = colIndex(TXN_HEADERS);
  var existing = sheet.getDataRange().getValues();
  var rows = [], objs = [];
  list.forEach(function (t) {
    if (t.clientId && findTxnByClientId(existing, idx, user.username, String(t.clientId))) return; // skip dupes
    var rec = buildTxnRecord(user.username, t);
    rows.push(TXN_HEADERS.map(function (h) { return rec[h]; }));
    objs.push(txnFromRow(TXN_HEADERS.map(function (h) { return rec[h]; }), idx));
  });
  if (rows.length) sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, TXN_HEADERS.length).setValues(rows);
  return { added: rows.length, transactions: objs, budget: computeBudgetStatus(user.username) };
}

function handleUpdateTransaction(body) {
  var user = authUser(body);
  var t = body.transaction || {};
  var id = String(t.id || '');
  var sheet = getSheet(TXN_SHEET, TXN_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(TXN_HEADERS);
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][idx.id]) === id && normalizeUsername(values[i][idx.username]) === user.username) {
      ['date', 'amount', 'type', 'accountId', 'categoryId', 'merchant', 'note', 'tags'].forEach(function (f) {
        if (t[f] === undefined) return;
        var v = t[f];
        if (f === 'date') v = formatDate(v);
        if (f === 'amount') v = Math.abs(Number(v) || 0);
        sheet.getRange(i + 1, idx[f] + 1).setValue(v);
      });
      sheet.getRange(i + 1, idx.updatedAt + 1).setValue(new Date().toISOString());
      return { transaction: txnFromRow(sheet.getRange(i + 1, 1, 1, TXN_HEADERS.length).getValues()[0], idx),
               budget: computeBudgetStatus(user.username) };
    }
  }
  throw new Error('Transaction not found.');
}

function handleDeleteTransaction(body) {
  var user = authUser(body);
  var id = String(body.id || '');
  var sheet = getSheet(TXN_SHEET, TXN_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(TXN_HEADERS);
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][idx.id]) === id && normalizeUsername(values[i][idx.username]) === user.username) {
      sheet.deleteRow(i + 1);
      return { deleted: id, budget: computeBudgetStatus(user.username) };
    }
  }
  return { deleted: null };
}

/* ----------------------------------------------------------------------- *
 *  Dashboard aggregation
 * ----------------------------------------------------------------------- */

function handleDashboard(body) {
  var user = authUser(body);
  var from = body.from ? formatDate(body.from) : monthStart();
  var to = body.to ? formatDate(body.to) : todayStr();
  var accountId = String(body.accountId || '');

  var cats = {};
  getUserCategories(user.username).forEach(function (c) { cats[c.id] = c; });
  var accts = {};
  getUserAccounts(user.username).forEach(function (a) { accts[a.id] = a; });

  var sheet = getSheet(TXN_SHEET, TXN_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(TXN_HEADERS);

  var totalSpend = 0, totalIncome = 0;
  var byCategory = {}, byGroup = {}, byAccount = {}, byKind = { need: 0, want: 0, saving: 0 };
  var byDay = {}, byMerchant = {};
  var count = 0;

  for (var i = 1; i < values.length; i++) {
    var r = values[i];
    if (normalizeUsername(r[idx.username]) !== user.username) continue;
    var d = formatDate(r[idx.date]);
    if (d < from || d > to) continue;
    if (accountId && String(r[idx.accountId]) !== accountId) continue;
    var type = String(r[idx.type] || 'expense');
    var amt = Number(r[idx.amount]) || 0;
    if (type === 'transfer') continue;            // transfers are not spend
    if (type === 'income') { totalIncome += amt; continue; }

    count++;
    totalSpend += amt;
    var cid = String(r[idx.categoryId] || '');
    var cat = cats[cid] || { name: 'Uncategorised', group: 'Other', kind: 'want', color: '#6b7280', icon: '❓' };
    byCategory[cid] = (byCategory[cid] || 0) + amt;
    byGroup[cat.group] = (byGroup[cat.group] || 0) + amt;
    byKind[cat.kind] = (byKind[cat.kind] || 0) + amt;
    var aid = String(r[idx.accountId] || '');
    byAccount[aid] = (byAccount[aid] || 0) + amt;
    byDay[d] = (byDay[d] || 0) + amt;
    var m = String(r[idx.merchant] || '').trim() || '(unknown)';
    byMerchant[m] = (byMerchant[m] || 0) + amt;
  }

  function catList() {
    return Object.keys(byCategory).map(function (id) {
      var c = cats[id] || { name: 'Uncategorised', group: 'Other', kind: 'want', color: '#6b7280', icon: '❓' };
      return { id: id, name: c.name, group: c.group, kind: c.kind, icon: c.icon, color: c.color, total: round2(byCategory[id]) };
    }).sort(function (a, b) { return b.total - a.total; });
  }
  function groupList() {
    return Object.keys(byGroup).map(function (g) { return { group: g, total: round2(byGroup[g]) }; })
      .sort(function (a, b) { return b.total - a.total; });
  }
  function acctList() {
    return Object.keys(byAccount).map(function (id) {
      var a = accts[id] || { name: 'Unassigned', type: 'bank', color: '#94a3b8' };
      return { id: id, name: a.name, type: a.type, color: a.color, total: round2(byAccount[id]) };
    }).sort(function (a, b) { return b.total - a.total; });
  }
  function merchList() {
    return Object.keys(byMerchant).map(function (m) { return { merchant: m, total: round2(byMerchant[m]) }; })
      .sort(function (a, b) { return b.total - a.total; }).slice(0, 8);
  }
  function trend() {
    return Object.keys(byDay).sort().map(function (d) { return { date: d, total: round2(byDay[d]) }; });
  }

  return {
    range: { from: from, to: to },
    totalSpend: round2(totalSpend), totalIncome: round2(totalIncome), txnCount: count,
    byCategory: catList(), byGroup: groupList(), byAccount: acctList(),
    byKind: { need: round2(byKind.need), want: round2(byKind.want), saving: round2(byKind.saving) },
    topMerchants: merchList(), trend: trend(),
    budget: computeBudgetStatus(user.username)
  };
}

/* ----------------------------------------------------------------------- *
 *  Budgets & the guard-stop ladder
 * ----------------------------------------------------------------------- */

function getBudget(username, month) {
  var sheet = getSheet(BUDGET_SHEET, BUDGET_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(BUDGET_HEADERS);
  for (var i = 1; i < values.length; i++) {
    if (normalizeUsername(values[i][idx.username]) === username && String(values[i][idx.month]) === month) {
      var limits = {};
      try { limits = JSON.parse(values[i][idx.limitsJson] || '{}'); } catch (e) {}
      return { month: month, overall: Number(values[i][idx.overall]) || 0, perCategory: limits.perCategory || {} };
    }
  }
  // Fall back to the profile's standing monthly limit if no month-specific budget exists.
  var prof = getProfile(username);
  return { month: month, overall: Number(prof.monthlyLimit) || 0, perCategory: {} };
}

function handleSaveBudget(body) {
  var user = authUser(body);
  var month = String(body.month || currentMonth());
  var overall = Number(body.overall) || 0;
  var perCategory = body.perCategory || {};
  var sheet = getSheet(BUDGET_SHEET, BUDGET_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(BUDGET_HEADERS);
  var json = JSON.stringify({ perCategory: perCategory });
  for (var i = 1; i < values.length; i++) {
    if (normalizeUsername(values[i][idx.username]) === user.username && String(values[i][idx.month]) === month) {
      sheet.getRange(i + 1, 1, 1, BUDGET_HEADERS.length).setValues([[user.username, month, overall, json, new Date().toISOString()]]);
      return { budget: getBudget(user.username, month), status: computeBudgetStatus(user.username) };
    }
  }
  sheet.appendRow([user.username, month, overall, json, new Date().toISOString()]);
  return { budget: getBudget(user.username, month), status: computeBudgetStatus(user.username) };
}

function handleBudgetStatus(body) {
  var user = authUser(body);
  return computeBudgetStatus(user.username);
}

/* The heart of the "slow me down before I hit my limit" feature.
 * Returns the month-to-date spend, the limit, where we are on the guard ladder,
 * and a pace-aware "safe to spend per day" figure a CFP would actually use. */
function computeBudgetStatus(username) {
  var month = currentMonth();
  var budget = getBudget(username, month);
  var limit = budget.overall;
  var from = monthStart();
  var to = todayStr();

  var sheet = getSheet(TXN_SHEET, TXN_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(TXN_HEADERS);
  var spent = 0, todaySpent = 0, perCat = {};
  var today = todayStr();
  for (var i = 1; i < values.length; i++) {
    var r = values[i];
    if (normalizeUsername(r[idx.username]) !== username) continue;
    if (String(r[idx.type]) !== 'expense') continue;
    var d = formatDate(r[idx.date]);
    if (d < from || d > to) continue;
    var amt = Number(r[idx.amount]) || 0;
    spent += amt;
    if (d === today) todaySpent += amt;
    var cid = String(r[idx.categoryId] || '');
    perCat[cid] = (perCat[cid] || 0) + amt;
  }

  var now = new Date();
  var daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  var dayOfMonth = now.getDate();
  var daysLeft = Math.max(1, daysInMonth - dayOfMonth + 1);

  var pct = limit > 0 ? spent / limit : 0;
  // Guard ladder: how hard the app should push back.
  var level = 'none';
  if (limit > 0) {
    if (pct >= 1) level = 'stop';
    else if (pct >= 0.85) level = 'critical';
    else if (pct >= 0.70) level = 'warn';
    else level = 'ok';
  }

  var remaining = limit > 0 ? Math.max(0, limit - spent) : 0;
  var safePerDay = limit > 0 ? remaining / daysLeft : 0;
  // Pace = where you "should" be by today if you spread the limit evenly.
  var pacedTarget = limit > 0 ? limit * (dayOfMonth / daysInMonth) : 0;
  var projection = dayOfMonth > 0 ? (spent / dayOfMonth) * daysInMonth : 0;

  // Per-category over/under against any per-category caps set.
  var catFlags = [];
  Object.keys(budget.perCategory || {}).forEach(function (cid) {
    var cap = Number(budget.perCategory[cid]) || 0;
    if (cap <= 0) return;
    var used = perCat[cid] || 0;
    if (used >= cap * 0.85) catFlags.push({ categoryId: cid, used: round2(used), cap: cap, pct: round2(used / cap) });
  });

  return {
    month: month, limit: round2(limit), spent: round2(spent), remaining: round2(remaining),
    pct: round2(pct), level: level, todaySpent: round2(todaySpent),
    daysLeft: daysLeft, daysInMonth: daysInMonth, dayOfMonth: dayOfMonth,
    safePerDay: round2(safePerDay), pacedTarget: round2(pacedTarget),
    overPace: round2(spent - pacedTarget), projection: round2(projection),
    onTrack: limit > 0 ? projection <= limit : true,
    categoryFlags: catFlags
  };
}

/* ----------------------------------------------------------------------- *
 *  Gemini — screenshot OCR, SMS parsing, coach chat
 * ----------------------------------------------------------------------- */

function geminiGenerate(key, payload, models) {
  models = dedupe(models || [GEMINI_MODEL, 'gemini-2.5-flash-lite', 'gemini-flash-lite-latest']);
  var lastErr = '';
  for (var i = 0; i < models.length; i++) {
    var url = 'https://generativelanguage.googleapis.com/v1beta/models/' + models[i] + ':generateContent?key=' + encodeURIComponent(key);
    for (var attempt = 0; attempt < 3; attempt++) {
      var resp = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', payload: JSON.stringify(payload), muteHttpExceptions: true });
      var data = JSON.parse(resp.getContentText() || '{}');
      if (data.error) {
        lastErr = data.error.message || 'request failed';
        if (/not found|not available|not supported|unsupported|retired|deprecated/i.test(lastErr)) break;
        if (resp.getResponseCode() >= 500 || resp.getResponseCode() === 429 || /overload|high demand|unavailable|try again|exhausted|rate/i.test(lastErr)) {
          if (attempt < 2) { Utilities.sleep(800 * (attempt + 1)); continue; }
          break;
        }
        throw new Error('Gemini: ' + lastErr);
      }
      try { return { text: data.candidates[0].content.parts[0].text, model: models[i], usage: data.usageMetadata || null }; }
      catch (e) { lastErr = 'No response from the AI.'; break; }
    }
  }
  throw new Error('AI is busy right now — please try again in a moment. (' + lastErr + ')');
}

// Shared instruction so the AI returns rows our app understands.
function extractionPrompt(username) {
  var cats = getUserCategories(username);
  var catList = cats.map(function (c) { return c.name + ' [' + c.group + ']'; }).join(', ');
  var today = todayStr();
  return 'You extract expense transactions for a personal money tracker (India-first, currency ₹ INR by default).\n' +
    'TODAY\'S DATE IS ' + today + '. You do NOT otherwise know the current date — always use this value as "today".\n' +
    'Categorise each transaction into the SINGLE best-fitting category NAME from this list (use the exact name):\n' + catList + '.\n' +
    'Rules:\n' +
    '- "type" is "expense" for money going out (debit/paid/spent), "income" for money received (credit/refund/salary), "transfer" for card bill payments or moving money between own accounts.\n' +
    '- Food ordered on Swiggy/Zomato/EatSure = "Online Delivery". Petrol/diesel/HP/IOC/Shell = "Fuel". Netflix/Prime/Hotstar/Spotify = "OTT / Subscriptions". BookMyShow/PVR/INOX = "Movies". Blinkit/Zepto/BigBasket groceries = "Groceries". Uber/Ola/Rapido = "Cabs / Ride-share".\n' +
    '- Pet food, cat/dog food, treats, litter, pet toys/supplies (Supertails, Heads Up For Tails, Drools, Whiskas, Pedigree, Petsutra) = "Pet Food & Supplies". Vet visits, pet grooming, vaccinations, pet medicine = "Vet & Pet Care".\n' +
    '- "amount" is a positive number, no currency symbol or commas.\n' +
    '- "date" in YYYY-MM-DD. Only use a date that is ACTUALLY PRINTED in the image. If only day+month are printed, use ' + today.slice(0, 4) + ' as the year. If NO date is printed (e.g. a shopping cart or order summary), return "' + today + '". NEVER invent or guess a date from memory, and never output a year before ' + today.slice(0, 4) + ' unless it is explicitly printed.\n' +
    '- "merchant" = the payee/shop/app name, cleaned up.\n' +
    '- "note" = anything useful (UPI ref, last 4 digits of card/account if shown).\n' +
    'Return ONLY JSON, no markdown: {"transactions":[{"date":"YYYY-MM-DD","amount":number,"type":"expense|income|transfer","category":string,"merchant":string,"note":string}]}. ' +
    'If nothing is a transaction, return {"transactions":[]}.';
}

/* Keep AI/regex dates sane: a real, parseable date that isn't in the future and
 * isn't an obviously hallucinated old year. Anything else falls back to today
 * (the server knows the true date; the model does not). */
function sanitizeDate(s) {
  var today = todayStr();
  if (!s) return today;
  var d = formatDate(s);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return today;
  if (d > today) return today;                          // no future-dated spends
  if (Number(d.slice(0, 4)) < Number(today.slice(0, 4)) - 1) return today;  // stale hallucinated year
  return d;
}

function mapExtracted(username, list) {
  var cats = getUserCategories(username);
  var byName = {};
  cats.forEach(function (c) { byName[c.name.toLowerCase()] = c.id; });
  var miscId = (cats.filter(function (c) { return c.name === 'Miscellaneous'; })[0] || cats[0] || {}).id || '';
  return (list || []).map(function (t) {
    var cid = byName[String(t.category || '').toLowerCase()] || miscId;
    return {
      date: sanitizeDate(t.date),
      amount: Math.abs(Number(t.amount) || 0),
      type: ['expense', 'income', 'transfer'].indexOf(t.type) >= 0 ? t.type : 'expense',
      categoryId: cid, category: t.category || '',
      merchant: String(t.merchant || '').slice(0, 120),
      note: String(t.note || '').slice(0, 300)
    };
  }).filter(function (t) { return t.amount > 0; });
}

function handleParseScreenshot(body) {
  var user = authUser(body);
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('AI scanner not set up (missing GEMINI_API_KEY).');
  var mime = String(body.mime || 'image/jpeg');
  var imgs = [];
  if (body.images && body.images.length) { for (var k = 0; k < body.images.length; k++) { if (body.images[k]) imgs.push(String(body.images[k])); } }
  else if (body.image) imgs.push(String(body.image));
  if (!imgs.length) throw new Error('No image received.');

  var prompt = extractionPrompt(user.username) +
    '\n\nThese are screenshots from a banking app, UPI app (GPay/PhonePe/Paytm), credit-card statement, or an order history. ' +
    'Read EVERY transaction visible (there may be many in a list). Read amounts and dates carefully.';
  var parts = [{ text: prompt }];
  for (var j = 0; j < imgs.length; j++) parts.push({ inline_data: { mime_type: mime, data: imgs[j] } });

  var payload = {
    contents: [{ parts: parts }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 2000, thinkingConfig: { thinkingBudget: 0 } }
  };
  var res = geminiGenerate(key, payload, [GEMINI_MODEL, 'gemini-2.5-flash-lite', 'gemini-flash-latest']);
  var parsed = safeJson(res.text);
  var out = mapExtracted(user.username, parsed.transactions || []);
  try { logScan(user.username, 'screenshot', res.model, imgs.length, out.length, res.usage); } catch (e) {}
  return { transactions: out };
}

function handleParseMessage(body) {
  var user = authUser(body);
  var text = String(body.text || '').trim();
  if (!text) throw new Error('Paste a transaction message.');

  // Regex fast-path FIRST: most bank/UPI SMS parse instantly with no AI call,
  // which keeps this reliable (and free) even when AI is slow or not set up.
  // Keyword detection fills in a sensible category; the user can fix it on review.
  var quick = quickParseSms(text);
  if (quick) return { transactions: mapExtracted(user.username, [quick]), source: 'regex' };

  // Only when the rules can't find an amount do we ask the AI.
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('Could not read that automatically. Add the transaction manually, or set up the AI (GEMINI_API_KEY).');

  var prompt = extractionPrompt(user.username) +
    '\n\nParse the following bank / UPI / credit-card SMS or notification text. It may contain one or more transactions:\n"""\n' + text.slice(0, 4000) + '\n"""';
  var payload = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 800, thinkingConfig: { thinkingBudget: 0 } }
  };
  var res;
  try { res = geminiGenerate(key, payload, [GEMINI_MODEL, 'gemini-2.5-flash-lite', 'gemini-flash-lite-latest']); }
  catch (e) {
    if (quick) return { transactions: mapExtracted(user.username, [quick]), source: 'regex' };
    throw e;
  }
  var parsed = safeJson(res.text);
  var out = mapExtracted(user.username, parsed.transactions || []);
  if (!out.length && quick) return { transactions: mapExtracted(user.username, [quick]), source: 'regex' };
  try { logScan(user.username, 'sms', res.model, 0, out.length, res.usage); } catch (e) {}
  return { transactions: out, source: 'ai' };
}

/* Regex fast-path for the most common Indian debit/credit SMS shapes, e.g.:
 *  "Rs.450.00 debited from a/c XX1234 on 12-06-24 to SWIGGY UPI ref 123"
 *  "INR 1,299 spent on HDFC Card xx5678 at AMAZON on 11-Jun" */
function quickParseSms(text) {
  var t = text.replace(/\s+/g, ' ').trim();
  var amtM = t.match(/(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d{1,2})?)/i);
  if (!amtM) return null;
  var amount = Number(amtM[1].replace(/,/g, ''));
  if (!amount) return null;

  var isCredit = /credited|received|refund|deposit/i.test(t);
  var isDebit = /debited|spent|paid|withdrawn|purchase|deducted|sent/i.test(t);
  var type = isCredit && !isDebit ? 'income' : 'expense';

  // Merchant: text after "to", "at", or "VPA"; trimmed at the next keyword.
  var merch = '';
  var mM = t.match(/\b(?:to|at|towards|vpa|info:?)\s+([A-Za-z0-9 ._@&-]{2,40})/i);
  if (mM) merch = mM[1].replace(/\b(on|ref|upi|avl|bal|info).*$/i, '').trim();

  // Try to read the transaction date out of the message (dd-mm-yy, dd/mm, yyyy-mm-dd…).
  var date = todayStr();
  var dM = t.match(/\bon\s+(\d{4}-\d{2}-\d{2})/i) || t.match(/\bon\s+(\d{1,2}[\/\-][A-Za-z]{3}[\/\-]?\d{0,4})/i) || t.match(/\bon\s+(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/i);
  if (dM) { var nd = formatDate(dM[1]); if (/^\d{4}-\d{2}-\d{2}$/.test(nd)) date = nd; }

  return { amount: amount, type: type, merchant: merch, category: guessCategory(t + ' ' + merch), note: t.slice(0, 200), date: date };
}

/* Best-effort category guess from merchant/SMS keywords. Returns a default
 * category NAME (must match a seeded category) or '' to fall through to Misc. */
function guessCategory(s) {
  s = String(s).toLowerCase();
  var rules = [
    [/swiggy|zomato|eatsure|eat sure|box8|faasos/, 'Online Delivery'],
    [/blinkit|zepto|bigbasket|big basket|instamart|dmart|d-mart|grofers|jiomart/, 'Groceries'],
    [/uber|ola |olacabs|rapido|namma yatri/, 'Cabs / Ride-share'],
    [/petrol|diesel|fuel|hpcl|iocl|bpcl|indian oil|bharat petroleum|hp |shell|essar/, 'Fuel'],
    [/service cent|car service|garage|workshop|puncture|tyre|automobile/, 'Vehicle / Parking'],
    [/netflix|prime video|hotstar|disney|spotify|youtube|sony liv|zee5|jiocinema|jio cinema|subscription/, 'OTT / Subscriptions'],
    [/bookmyshow|pvr|inox|cinema|cinepolis|movie/, 'Movies'],
    [/amazon|flipkart|myntra|ajio|meesho|nykaa|tatacliq/, 'General Shopping'],
    [/pharmacy|pharmeasy|apollo|1mg|netmeds|medplus|chemist|medical store/, 'Pharmacy'],
    [/hospital|clinic|diagnostic|lab |pathology|doctor/, 'Doctor / Medical'],
    [/dominos|pizza|mcdonald|kfc|burger|starbucks|cafe|coffee|restaurant|hotel |dhaba|biryani/, 'Restaurants'],
    [/electricity|power|mseb|bescom|adani electric|tata power|water bill/, 'Electricity / Water'],
    [/airtel|jio|vodafone|vi |bsnl|broadband|wifi|recharge/, 'Internet / Mobile'],
    [/rent|landlord|emi|loan/, 'Rent / EMI'],
    [/gym|cult|fitness|gold gym/, 'Gym / Fitness'],
    [/supertails|headsupfortails|heads up for tails|petsutra|drools|pedigree|whiskas|cat food|dog food|pet food|petshop|pet shop|pet supplies/, 'Pet Food & Supplies'],
    [/\bvet\b|veterinary|pet clinic|pet grooming/, 'Vet & Pet Care'],
    [/irctc|makemytrip|goibibo|ixigo|indigo|vistara|air india|oyo|airbnb|flight|hotel booking/, 'Travel & Hotels'],
    [/salary|credited by|neft cr|imps cr|interest/, 'Income']
  ];
  for (var i = 0; i < rules.length; i++) if (rules[i][0].test(s)) return rules[i][1];
  return '';
}

function handleCoachChat(body) {
  var user = authUser(body);
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('AI coach not set up (missing GEMINI_API_KEY).');
  var message = String(body.message || '').trim();
  if (!message) throw new Error('Type a message.');
  var history = body.history || [];

  var context = buildCoachContext(user.username, user.displayName);
  var system = 'You are "Penny", a sharp, friendly Certified Financial Planner built into a personal expense-tracking app for an Indian user (currency ₹ INR). ' +
    'You are talking to ' + (user.displayName || user.username) + '. ' +
    'Use the DATA below (their real tracked spending) plus solid personal-finance principles (50/30/20 budgeting, needs vs wants, pay-yourself-first, cutting recurring leaks, emergency fund). ' +
    'Reference their actual numbers and categories when relevant. Be concrete: name the category, the amount, and a specific action. ' +
    'Keep replies concise and practical — short paragraphs or bullets, not an essay. Be encouraging but honest about overspending. ' +
    'When they are close to or over their monthly limit, help them slow down with specific cuts. Do NOT give regulated investment/tax advice or product recommendations; for those, suggest a licensed advisor. ' +
    'Never invent numbers you were not given; if it is not in the data, say so.\n\n' +
    '=== THIS USER\'S MONEY DATA ===\n' + context;

  var contents = [];
  contents.push({ role: 'user', parts: [{ text: system }] });
  contents.push({ role: 'model', parts: [{ text: 'Got it — I have ' + (user.displayName || 'your') + ' latest spending in front of me. Ready.' }] });
  (history || []).slice(-8).forEach(function (m) {
    contents.push({ role: (m.role === 'model' ? 'model' : 'user'), parts: [{ text: String(m.text || '').slice(0, 2000) }] });
  });
  contents.push({ role: 'user', parts: [{ text: message.slice(0, 2000) }] });

  var payload = { contents: contents, generationConfig: { temperature: 0.6, maxOutputTokens: 700, thinkingConfig: { thinkingBudget: 0 } } };
  var res = geminiGenerate(key, payload, [GEMINI_MODEL, 'gemini-2.5-flash-lite', 'gemini-flash-lite-latest']);
  try { logScan(user.username, 'coach', res.model, 0, 0, res.usage); } catch (e) {}
  return { reply: String(res.text || '').trim() };
}

// Compact snapshot of this user's finances for the coach prompt.
function buildCoachContext(username, displayName) {
  var status = computeBudgetStatus(username);
  var from = monthStart(), to = todayStr();
  var cats = {}; getUserCategories(username).forEach(function (c) { cats[c.id] = c; });
  var accts = {}; getUserAccounts(username).forEach(function (a) { accts[a.id] = a; });

  var sheet = getSheet(TXN_SHEET, TXN_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(TXN_HEADERS);
  var byCat = {}, byKind = { need: 0, want: 0, saving: 0 }, byAcct = {}, income = 0, spend = 0;
  for (var i = 1; i < values.length; i++) {
    var r = values[i];
    if (normalizeUsername(r[idx.username]) !== username) continue;
    var d = formatDate(r[idx.date]); if (d < from || d > to) continue;
    var type = String(r[idx.type]); var amt = Number(r[idx.amount]) || 0;
    if (type === 'income') { income += amt; continue; }
    if (type === 'transfer') continue;
    spend += amt;
    var c = cats[String(r[idx.categoryId])] || { name: 'Uncategorised', kind: 'want' };
    byCat[c.name] = (byCat[c.name] || 0) + amt;
    byKind[c.kind] = (byKind[c.kind] || 0) + amt;
    var a = accts[String(r[idx.accountId])] || { name: 'Unassigned' };
    byAcct[a.name] = (byAcct[a.name] || 0) + amt;
  }
  function top(o, n) {
    return Object.keys(o).map(function (k) { return [k, o[k]]; }).sort(function (a, b) { return b[1] - a[1]; })
      .slice(0, n || 8).map(function (p) { return p[0] + ' ₹' + Math.round(p[1]); }).join(', ');
  }
  var prof = getProfile(username);
  var lines = [];
  lines.push('Name: ' + (displayName || username) + '. Monthly income (if set): ₹' + (prof.monthlyIncome || '?') + '. Savings goal: ₹' + (prof.savingsGoal || '?') + '/month.');
  lines.push('This month so far (' + from + ' to ' + to + '): spent ₹' + Math.round(spend) + ', income ₹' + Math.round(income) + '.');
  lines.push('Monthly limit: ₹' + status.limit + '. Spent ₹' + status.spent + ' (' + Math.round(status.pct * 100) + '%). Remaining ₹' + status.remaining + ' over ' + status.daysLeft + ' days = ₹' + status.safePerDay + '/day safe to spend. Projected month-end: ₹' + status.projection + '. Guard level: ' + status.level + '.');
  lines.push('Needs ₹' + Math.round(byKind.need) + ' / Wants ₹' + Math.round(byKind.want) + ' / Savings ₹' + Math.round(byKind.saving) + ' (target roughly 50/30/20).');
  lines.push('Top spend categories: ' + (top(byCat, 8) || 'none yet') + '.');
  lines.push('By account/card: ' + (top(byAcct, 6) || 'none') + '.');
  return lines.join('\n');
}

function safeJson(txt) {
  try { return JSON.parse(txt); }
  catch (e) { var m = String(txt || '').match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : {}; }
}

function logScan(username, kind, model, images, items, usage) {
  var promptTok = usage ? (Number(usage.promptTokenCount) || 0) : 0;
  var outTok = usage ? (Number(usage.candidatesTokenCount) || 0) : 0;
  var totalTok = usage ? (Number(usage.totalTokenCount) || (promptTok + outTok)) : 0;
  var price = GEMINI_PRICES[model] || { in: 0.30, out: 2.50 };
  var costUsd = (promptTok / 1e6) * price.in + (outTok / 1e6) * price.out;
  var rate = Number(PropertiesService.getScriptProperties().getProperty('USD_INR')) || 86;
  getSheet(SCAN_SHEET, SCAN_HEADERS).appendRow([
    Utilities.getUuid(), new Date().toISOString(), username, kind, model, images, items,
    promptTok, outTok, totalTok, Math.round(costUsd * 1e6) / 1e6, Math.round(costUsd * rate * 1000) / 1000
  ]);
}

/* ----------------------------------------------------------------------- *
 *  Admin
 * ----------------------------------------------------------------------- */

function requireAdmin(body) {
  var user = authUser(body);
  if (ADMIN_USERS.indexOf(user.username) < 0) throw new Error('Admin access only.');
  return user;
}

function handleAdminScans(body) {
  requireAdmin(body);
  var rows = getSheet(SCAN_SHEET, SCAN_HEADERS).getDataRange().getValues();
  var idx = colIndex(SCAN_HEADERS);
  var monthPrefix = currentMonth();          // YYYY-MM
  var totalInr = 0, totalUsd = 0, monthInr = 0, todayInr = 0, count = 0, tokens = 0;
  var byUser = {}, byKind = {}, byModel = {}, recent = [];
  var today = todayStr();
  for (var i = 1; i < rows.length; i++) {
    if (!rows[i][idx.at]) continue;
    count++;
    var at = String(rows[i][idx.at]);
    var inr = Number(rows[i][idx.costInr]) || 0;
    var usd = Number(rows[i][idx.costUsd]) || 0;
    var tok = Number(rows[i][idx.totalTokens]) || 0;
    totalInr += inr; totalUsd += usd; tokens += tok;
    if (at.slice(0, 7) === monthPrefix) monthInr += inr;
    if (at.slice(0, 10) === today) todayInr += inr;
    var u = String(rows[i][idx.username] || 'unknown');
    if (!byUser[u]) byUser[u] = { username: u, calls: 0, costInr: 0 };
    byUser[u].calls++; byUser[u].costInr += inr;
    var k = String(rows[i][idx.kind] || 'other');
    if (!byKind[k]) byKind[k] = { kind: k, calls: 0, costInr: 0 };
    byKind[k].calls++; byKind[k].costInr += inr;
    var m = String(rows[i][idx.model] || '?');
    if (!byModel[m]) byModel[m] = { model: m, calls: 0, costInr: 0 };
    byModel[m].calls++; byModel[m].costInr += inr;
    recent.push({
      at: at, username: u, kind: k, model: m,
      images: Number(rows[i][idx.images]) || 0, items: Number(rows[i][idx.items]) || 0,
      tokens: tok, costInr: Math.round(inr * 1000) / 1000
    });
  }
  recent.sort(function (a, b) { return a.at < b.at ? 1 : -1; });
  function arr(o, key) { return Object.keys(o).map(function (x) { return o[x]; }).sort(function (a, b) { return b.costInr - a.costInr; }); }
  return {
    totalCalls: count,
    totalCostInr: Math.round(totalInr * 100) / 100,
    totalCostUsd: Math.round(totalUsd * 1e5) / 1e5,
    monthCostInr: Math.round(monthInr * 100) / 100,
    todayCostInr: Math.round(todayInr * 1000) / 1000,
    avgCostInr: count ? Math.round((totalInr / count) * 1000) / 1000 : 0,
    avgTokens: count ? Math.round(tokens / count) : 0,
    byUser: arr(byUser), byKind: arr(byKind), byModel: arr(byModel),
    recent: recent.slice(0, 60)
  };
}

/* ----------------------------------------------------------------------- *
 *  Helpers — auth & users
 * ----------------------------------------------------------------------- */

function authUser(body) {
  var username = normalizeUsername(body.username);
  var token = String(body.token || '');
  if (!username || !token) throw new Error('Not authenticated. Please log in again.');
  var sheet = getSheet(USERS_SHEET, USER_HEADERS);
  var found = findUserRow(sheet, username);
  var idx = colIndex(USER_HEADERS);
  if (!found || found.values[idx.token] !== token) throw new Error('Session expired. Please log in again.');
  return { username: username, displayName: found.values[idx.displayName], email: String(found.values[idx.email] || ''), row: found.row };
}

function publicUser(username, displayName, email) {
  return { username: username, displayName: displayName, email: email || '', currency: getProfile(username).currency || DEFAULT_CURRENCY, isAdmin: ADMIN_USERS.indexOf(username) >= 0 };
}

function findUserRow(sheet, username) {
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(USER_HEADERS);
  for (var i = 1; i < values.length; i++) {
    if (normalizeUsername(values[i][idx.username]) === username) return { row: i + 1, values: values[i] };
  }
  return null;
}

function hashPassword(password, salt) {
  var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, password + '::' + salt, Utilities.Charset.UTF_8);
  return raw.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function deleteRowsFor(sheet, usernameCol, username) {
  var values = sheet.getDataRange().getValues();
  for (var i = values.length - 1; i >= 1; i--) {
    if (normalizeUsername(values[i][usernameCol]) === username) sheet.deleteRow(i + 1);
  }
}

/* ----------------------------------------------------------------------- *
 *  Helpers — sheets & utilities
 * ----------------------------------------------------------------------- */

function headersFor(name) {
  return ({}[name]) ||
    (name === USERS_SHEET ? USER_HEADERS :
     name === ACCOUNTS_SHEET ? ACCOUNT_HEADERS :
     name === TXN_SHEET ? TXN_HEADERS :
     name === CAT_SHEET ? CAT_HEADERS :
     name === BUDGET_SHEET ? BUDGET_HEADERS :
     name === PROFILE_SHEET ? PROFILE_HEADERS : SCAN_HEADERS);
}

function getSheet(name, headers) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
  } else if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
  } else {
    var existing = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), headers.length)).getValues()[0];
    var needs = false;
    for (var i = 0; i < headers.length; i++) { if (String(existing[i] || '') !== String(headers[i])) { needs = true; break; } }
    if (needs) { sheet.getRange(1, 1, 1, headers.length).setValues([headers]); sheet.setFrozenRows(1); }
  }
  return sheet;
}

function colIndex(headers) { var m = {}; headers.forEach(function (h, i) { m[h] = i; }); return m; }
function normalizeUsername(u) { return String(u || '').trim().toLowerCase(); }
function normalizeEmail(e) { return String(e || '').trim().toLowerCase(); }
function todayStr() { return formatDate(new Date()); }
function currentMonth() { return todayStr().slice(0, 7); }
function monthStart() { return currentMonth() + '-01'; }

function formatDate(d) {
  if (d instanceof Date) return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  var s = String(d).trim();
  // Normalise common dd-mm-yyyy or dd/mm/yy into yyyy-MM-dd.
  var m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (m) {
    var yr = m[3].length === 2 ? '20' + m[3] : m[3];
    return yr + '-' + pad2(m[2]) + '-' + pad2(m[1]);
  }
  return s.slice(0, 10);
}
function pad2(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
function round2(v) { var n = Number(v) || 0; return Math.round(n * 100) / 100; }
function toBool(v) {
  if (v === true) return true; if (v === false) return false;
  var s = String(v).trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === '1';
}
function dedupe(arr) { var s = {}, o = []; arr.forEach(function (x) { if (!s[x]) { s[x] = 1; o.push(x); } }); return o; }

function jsonOutput(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* MAINTENANCE — run once from the Apps Script editor to remove duplicate
 * transactions that were created before idempotency existed (e.g. the same
 * manual entry saved many times after a flaky "network error").
 * Edit USERNAME to your account, pick this function, click Run.
 * It keeps the EARLIEST of each set of rows that share the same
 * date+amount+type+merchant+category+account+note. */
function removeDuplicateTransactions() {
  var USERNAME = 'pronoy';   // <-- your username
  var u = normalizeUsername(USERNAME);
  var sheet = getSheet(TXN_SHEET, TXN_HEADERS);
  var values = sheet.getDataRange().getValues();
  var idx = colIndex(TXN_HEADERS);
  var seen = {};
  var toDelete = [];
  for (var i = 1; i < values.length; i++) {
    var r = values[i];
    if (normalizeUsername(r[idx.username]) !== u) continue;
    var key = [formatDate(r[idx.date]), r[idx.amount], r[idx.type], String(r[idx.merchant]).toLowerCase(),
               r[idx.categoryId], r[idx.accountId], String(r[idx.note]).toLowerCase()].join('|');
    if (seen[key]) toDelete.push(i + 1); else seen[key] = true;
  }
  // Delete from the bottom up so row indexes stay valid.
  for (var j = toDelete.length - 1; j >= 0; j--) sheet.deleteRow(toDelete[j]);
  Logger.log('Removed ' + toDelete.length + ' duplicate transaction(s).');
}

/** Run once manually to pre-create the sheets/headers (optional). */
function setup() {
  getSheet(USERS_SHEET, USER_HEADERS);
  getSheet(ACCOUNTS_SHEET, ACCOUNT_HEADERS);
  getSheet(TXN_SHEET, TXN_HEADERS);
  getSheet(CAT_SHEET, CAT_HEADERS);
  getSheet(BUDGET_SHEET, BUDGET_HEADERS);
  getSheet(PROFILE_SHEET, PROFILE_HEADERS);
  getSheet(SCAN_SHEET, SCAN_HEADERS);
}
