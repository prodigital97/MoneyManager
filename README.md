# 💸 MoneyManager

A personal **expense tracker** that lives entirely in your own Google account.
Track every rupee across all your **bank accounts and credit cards**, add spends
manually, by **screenshot**, or by **pasting a bank/UPI SMS**, and see exactly
where your money goes on a clean, mobile-first **dashboard** — with **filters**,
category/account bifurcation, a **needs-vs-wants-vs-savings** split, a built-in
**AI money coach**, and **guard-stop alerts** that slow you down as you approach
your monthly limit.

Same architecture as the 75 Hard dashboard: a **Google Apps Script** web app
(JSON API + Google Sheet as the database) plus a static mobile web front-end.

---

## ✨ Features

| | |
|---|---|
| **Multiple accounts & cards** | Bank accounts, credit cards (with limit + bill date), cash, wallets — each colour-coded. |
| **3 ways to log a spend** | ✍️ Manual · 📷 Screenshot (GPay/PhonePe/bank app/card statement — AI reads every row) · 💬 Paste an SMS (regex fast-path + AI fallback). |
| **Smart categorisation** | 30 CFP-grade categories pre-loaded (Online Delivery, Junk/Snacks, Health Food, Fuel, Movies, OTT, Groceries…). AI auto-tags imports; you confirm before saving. |
| **Visual dashboard** | Budget hero, doughnut by category, daily trend line, account & merchant breakdowns, top-spend bars. |
| **Filters** | By month, account/card, category, type, and free-text search. |
| **Needs / Wants / Savings** | Every category is tagged so you see your real **50/30/20** split. |
| **Guard-stop ladder** | Green → ⚠️ 70% → 🚨 85% → 🛑 100% hard stop, with a **pace marker** and a daily **“safe to spend”** figure. |
| **AI coach “Penny”** | A chatbot that sees your real numbers and tells you exactly where to cut. |
| **Per-category caps** | Optional envelope budgets per category. |

---

## 🚀 Setup (about 10 minutes)

### 1. Create the backend (Google Apps Script + Sheet)

1. Go to <https://sheets.google.com> → create a **blank spreadsheet** (this becomes your database). Name it e.g. *MoneyManager Data*.
2. In that sheet: **Extensions → Apps Script**.
3. Delete the placeholder code, then paste the contents of [`backend/Code.gs`](backend/Code.gs).
4. *(Optional but recommended)* Click ⚙️ **Project Settings** and tick **“Show appsscript.json manifest file in editor”**, then paste [`backend/appsscript.json`](backend/appsscript.json) into the manifest.
5. **Deploy → New deployment → Web app**
   - **Execute as:** Me
   - **Who has access:** Anyone
   - Click **Deploy**, authorise, and **copy the Web app URL** (ends in `/exec`).

### 2. (Optional) Turn on the AI features

The screenshot/SMS reader and the coach use Google Gemini.

1. Get a free key at <https://aistudio.google.com> (no card needed).
2. In Apps Script: **Project Settings → Script properties → Add script property**
   - `GEMINI_API_KEY` = *your key*
   - *(optional)* `USD_INR` = `86` (for the AI cost log)

> Without a key, the app still works fully for manual entry, and the SMS parser
> falls back to its built-in regex for common Indian bank messages.

### 3. Point the front-end at your backend

Open [`js/config.js`](js/config.js) and paste your `/exec` URL into `API_URL`.

### 4. Host the front-end

It’s a static site (HTML/CSS/JS) — host it anywhere:

- **GitHub Pages:** push this repo, enable Pages on the branch → done.
- **Locally:** `python3 -m http.server` then open `http://localhost:8000`.
- Add it to your phone’s home screen for an app-like experience.

Register a username, add your accounts/cards in **Settings**, set your monthly
limit, and start logging.

---

## 🧠 How it’s built — and the CFP thinking behind it

I designed this the way a Certified Financial Planner would actually want a
client to track money, not just as a ledger.

1. **Categories carry a “kind” (need / want / saving), not just a name.**
   That single field unlocks the **50/30/20 rule** view — the fastest way to see
   if your lifestyle is sustainable. Raw category totals tell you *what* you
   bought; the needs/wants split tells you *whether you can afford your life*.

2. **The guard-stop is pace-aware, not just a percentage.**
   Hitting 60% of your limit on the 5th of the month is a problem; hitting it on
   the 25th is fine. So the backend computes a **paced target** (where you should
   be today if you spread the limit evenly), a **projection** (your run-rate ×
   days in month), and a **safe-to-spend-per-day** number for the days remaining.
   The alert ladder (warn → critical → hard-stop) pushes back harder the closer
   you get — exactly the “slow me down before 15k” behaviour you asked for.

3. **Transfers and card-bill payments are excluded from “spend.”**
   Paying your credit-card bill isn’t a new expense — the spends already counted
   when you swiped. Counting both would double-count and wreck the numbers, so
   `transfer` transactions are tracked but never inflate your spend totals.

4. **Import-then-confirm, never import-then-trust.**
   AI is great at reading a screenshot but will occasionally mis-tag. Every
   parsed row lands in a **review screen** where you fix the category/account
   before it’s saved. Your data stays clean.

5. **Soft-delete for accounts/categories.**
   Removing a card archives it instead of deleting, so your spending history
   stays intact and your historical charts don’t suddenly change.

6. **Your data is yours.** No bank logins, no third-party aggregator, no shared
   database. Everything sits in one Google Sheet you own.

### Suggested next steps a CFP would add
- **Recurring/subscription detector** (flag the same merchant every month — the silent budget killer).
- **Emergency-fund tracker** (target = 3–6× monthly needs).
- **Sinking funds** for known lumpy costs (insurance, travel) so they don’t blow a single month.
- **Month-over-month comparison** and a weekly email digest.

---

## 🗂 Project structure

```
backend/
  Code.gs            Apps Script backend (JSON API + Google Sheets storage)
  appsscript.json    Web-app manifest (timezone, access)
css/
  styles.css         Dark, mobile-first dashboard styling
js/
  config.js          ← paste your /exec URL here
  api.js             Thin API client (token auth, all endpoints)
  app.js             All UI: dashboard, charts, import flows, coach, settings
index.html           App shell (auth + 5 tabbed views)
```

## 🔌 API actions (POST JSON `{ action, ... }`)

`register · login · getState · changePassword · deleteAccount · saveProfile ·
addAccount · updateAccount · deleteAccount2 · addCategory · updateCategory ·
deleteCategory · getTransactions · addTransaction · addTransactions ·
updateTransaction · deleteTransaction · dashboard · budgetStatus · saveBudget ·
parseScreenshot · parseMessage · coachChat · adminScans`

Each returns `{ ok: true, data }` or `{ ok: false, error }`.

---

*Built on the 75 Hard dashboard pattern. Manual tracking works with zero config;
add a Gemini key to unlock screenshot/SMS reading and the AI coach.*
