// Import Express and PostgreSQL
require('dotenv').config();
const express = require('express');
const { onServer, host, port, linkPort, trustProxy } = require('./serverMode');
const { logProblem } = require('./log');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', trustProxy);

// Only callers that send the shared key are answered (see apiKey.js).
// This comes first, so nothing else about a stranger's request is even read.
app.use('/api', require('./apiKey'));
app.use(express.json());

// AI assistants ask from outside, without the shared key. They have a sign-in
// of their own, and can only read (assistantRoutes.js).
app.use(require('./assistantRoutes'));

// Accounts (authRoutes.js). Creating an account, signing in and joining come
// first, so an old key on the phone never blocks them. Then the phone's key
// tells who is asking, and a view-only person cannot change anything.
const authRoutes = require('./authRoutes');
app.use(authRoutes.open);
app.use('/api', require('./auth').identify);
app.use('/api', authRoutes.viewersRead);
app.use(authRoutes.signedIn);

// Connect to PostgreSQL
const pool = require('./db');
const { getBudgetsWithSpent, getCategoryTransactions, getMonths, monthsBackFrom, getSavingsMonths, monthGuard } = require('./spending');
const monthClose = require('./monthclose');
const tiers = require('./tier');
const requests = require('./requests');

// Saves a change to the plan or, when other approvers must agree, stores it
// as a request and answers 202 { waiting: true, request } (requests.js).
function planRoute(label, kind, payloadOf, failMessage = 'Could not save that') {
  return async (req, res) => {
    try {
      const out = await requests.changeOrAsk(kind, payloadOf(req, req.body || {}), req.user && req.user.id);
      if (out.waiting) return res.status(202).json({ waiting: true, request: out.request });
      res.json(out.result);
    } catch (err) {
      if (!err.status) logProblem(`${label} failed`, err);
      res.status(err.status || 500).json({ error: err.status ? err.message : failMessage });
    }
  };
}

// Before the screens that show savings or months are read, close any month
// whose time has come. A failure is logged and the screen still loads.
async function closeFirst(req, res, next) {
  try {
    await monthClose.closeDueMonths();
  } catch (err) {
    logProblem('Closing months failed', err);
  }
  next();
}
const { retagTransaction } = require('./retag');
const { divideCharge } = require('./divide');
const { setTransactionSplit, listUsers } = require('./split');
const { getSetup, saveSetup } = require('./setup');

// The link page and its routes. On the Mac they are part of this app. On the
// server they are not: they get a door of their own, at the bottom of this file.
if (!onServer) app.use(require('./linkRoutes'));

// Test database connection
pool.query('SELECT 1')
  .then(() => console.log('✅ Connected to PostgreSQL database!'))
  .catch((err) => logProblem('Database connection error', err));

// Route 1: Home. Says nothing about what this is.
app.get('/', (req, res) => {
  res.send('OK');
});

// Route 2: Get budgets, with spent calculated from this month's transactions
app.get('/api/budgets', async (req, res) => {
  try {
    const monthsBack = monthsBackFrom(req.query.month);
    if (monthsBack === null) return res.status(400).json({ error: 'Invalid month' });
    const budgets = await getBudgetsWithSpent(undefined, monthsBack);

    res.json(budgets);
  } catch (error) {
    logProblem('GET /api/budgets failed', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Route 3: Get spending summary, from the same numbers as Route 2
app.get('/api/summary', async (req, res) => {
  try {
    const monthsBack = monthsBackFrom(req.query.month);
    if (monthsBack === null) return res.status(400).json({ error: 'Invalid month' });
    const budgets = await getBudgetsWithSpent(undefined, monthsBack);

    const totalBudget = budgets.reduce((sum, b) => sum + b.budget, 0);
    const totalSpentCents = budgets.reduce((sum, b) => sum + b.spent_cents, 0);
    const totalSpent = Math.round(totalSpentCents / 100);
    const percentageUsed = totalBudget > 0 ? Math.round((totalSpent / totalBudget) * 100) : 0;

    res.json({
      totalBudget,
      totalSpent,
      spendFree: totalBudget - totalSpent,
      percentageUsed,
    });
  } catch (error) {
    logProblem('GET /api/summary failed', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Route 3s: The Savings card: what this month, and last month while it is closing, add so far.
app.get('/api/savings/months', closeFirst, async (req, res) => {
  try {
    res.json(await getSavingsMonths());
  } catch (error) {
    logProblem('GET /api/savings/months failed', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Route 3a: Which months home can show: this month and up to twelve before it.
app.get('/api/months', closeFirst, async (req, res) => {
  try {
    res.json(await getMonths());
  } catch (error) {
    logProblem('GET /api/months failed', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Route 3b: A month's charges for one budget category, newest first (?month=last, or ?month=2026-11)
app.get('/api/budgets/:id/transactions', async (req, res) => {
  const budgetId = parseInt(req.params.id, 10);
  if (Number.isNaN(budgetId)) {
    return res.status(400).json({ error: 'Invalid budget id' });
  }

  try {
    const monthsBack = monthsBackFrom(req.query.month);
    if (monthsBack === null) return res.status(400).json({ error: 'Invalid month' });
    const transactions = await getCategoryTransactions(budgetId, undefined, monthsBack);
    res.json(transactions);
  } catch (error) {
    logProblem('GET /api/budgets/:id/transactions failed', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Route 3c: Move a charge to another category and remember the merchant
app.post('/api/transactions/:id/category', async (req, res) => {
  const txnId = parseInt(req.params.id, 10);
  const budgetId = parseInt(req.body.budgetId, 10);
  if (Number.isNaN(txnId) || Number.isNaN(budgetId)) {
    return res.status(400).json({ error: 'Invalid transaction or budget id' });
  }

  const remember = req.body.remember !== false; // default: remember the merchant
  const restore = parseInt(req.body.restoreRuleBudgetId, 10);

  try {
    const result = await retagTransaction(txnId, budgetId, {
      onlyThis: req.body.onlyThis === true,
      userId: req.user ? req.user.id : null,
      remember,
      restoreRuleBudgetId: Number.isNaN(restore) ? null : restore,
    });
    res.json(result);
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.message });
    }
    logProblem('POST /api/transactions/:id/category failed', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Route 3c2: Divide a charge between categories (divide.js). parts: every part
// except the charge's own category; an empty list makes it one charge again.
app.post('/api/transactions/:id/divide', async (req, res) => {
  try {
    res.json(await divideCharge(Number(req.params.id), (req.body || {}).parts, { userId: req.user ? req.user.id : null }));
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    logProblem('POST /api/transactions/:id/divide failed', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Route 3d: Set who a charge belongs to (a person's id, or null for Shared)
app.post('/api/transactions/:id/split', async (req, res) => {
  const txnId = parseInt(req.params.id, 10);
  if (Number.isNaN(txnId) || !('splitUserId' in req.body)) {
    return res.status(400).json({ error: 'Invalid transaction id or missing splitUserId' });
  }

  const raw = req.body.splitUserId;
  const splitUserId = raw === null ? null : parseInt(raw, 10);
  if (splitUserId !== null && Number.isNaN(splitUserId)) {
    return res.status(400).json({ error: 'Invalid splitUserId' });
  }

  try {
    const result = await setTransactionSplit(txnId, splitUserId);
    res.json(result);
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.message });
    }
    logProblem('POST /api/transactions/:id/split failed', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Route 3e: Household members, for the split control
app.get('/api/users', async (req, res) => {
  try {
    res.json(await listUsers());
  } catch (error) {
    logProblem('GET /api/users failed', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Route 3f: Everything the setup screens need
app.get('/api/setup', async (req, res) => {
  try {
    res.json(await getSetup());
  } catch (error) {
    logProblem('GET /api/setup failed', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Route 3g: Save planned savings and all budgets together, or nothing
app.post('/api/setup', async (req, res) => {
  try {
    res.json(await saveSetup(req.body));
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.message });
    }
    logProblem('POST /api/setup failed', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Route 4: A category's budget (plan.js; waits for an OK when others must agree)
app.post('/api/budgets/update', monthGuard, planRoute('POST /api/budgets/update', 'budget',
  (req, b) => ({ id: Number(b.id), newBudget: Math.round(Number(b.newBudget)) }), 'Database error'));

// Route 4b: Budgets and planned savings changed together, always balanced:
// Adjust with where the money comes from or goes, spread over several items,
// and the month plan (plan.js setPlan; waits for an OK when others must agree).
app.post('/api/plan/change', monthGuard, planRoute('POST /api/plan/change', 'budget_plan',
  (req, b) => ({
    plan: b.plan === true,
    main: Number.isInteger(b.main) ? b.main : b.main === 'planned_savings' ? 'planned_savings' : null,
    lines: b.lines,
    plannedSavings: b.plannedSavings === undefined ? undefined : b.plannedSavings,
    totalChange: b.totalChange === undefined ? 0 : b.totalChange,
  }), 'Could not save the changes'));

// Route 4c: Splits (splits.js). The Split card on a category's screen; Split
// this budget / Change split (waits for an OK when others must agree); and a
// gift from your own share (no OK), with the reaction to it.
const splits = require('./splits');
app.get('/api/budgets/:id/split', async (req, res) => {
  try {
    const monthsBack = monthsBackFrom(req.query.month);
    if (monthsBack === null) return res.status(400).json({ error: 'Invalid month' });
    res.json(await splits.getCategorySplit(Number(req.params.id), monthsBack));
  } catch (err) {
    if (!err.status) logProblem('GET /api/budgets/:id/split failed', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Database error' });
  }
});
app.post('/api/budgets/:id/split', monthGuard, planRoute('POST /api/budgets/:id/split', 'split',
  (req, b) => ({ id: Number(req.params.id), shares: b.shares, remove: b.remove === true }), 'Could not save the split'));
app.post('/api/budgets/:id/gift', monthGuard, async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await splits.giveGift(Number(req.params.id), req.user && req.user.id, {
      toUserId: b.toUserId,
      amount: Math.round(Number(b.amount)),
    }));
  } catch (err) {
    if (!err.status) logProblem('POST /api/budgets/:id/gift failed', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not give that' });
  }
});
app.post('/api/gifts/:id/react', async (req, res) => {
  try {
    res.json(await splits.react(Number(req.params.id), req.user && req.user.id, (req.body || {}).emoji));
  } catch (err) {
    if (!err.status) logProblem('POST /api/gifts/:id/react failed', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not send that' });
  }
});
app.post('/api/gifts/:id/seen', async (req, res) => {
  try {
    res.json(await splits.giftSeen(Number(req.params.id), req.user && req.user.id));
  } catch (err) {
    if (!err.status) logProblem('POST /api/gifts/:id/seen failed', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not save that' });
  }
});

// Fetch new charges from the banks, unless they were fetched recently.
const { refreshFromBanks } = require('./syncAll');

app.post('/api/sync', async (req, res) => {
  try {
    const minutes = Number((req.body || {}).ifOlderThanMinutes);
    res.json(await refreshFromBanks(Number.isFinite(minutes) ? minutes : 60));
  } catch (err) {
    console.error('Sync route error:', err.message);
    res.status(500).json({ error: 'Could not fetch from the banks' });
  }
});

// The kinds of charge a new category could be built from
const { listKinds } = require('./kinds');
app.get('/api/kinds', async (req, res) => {
  try {
    const name = typeof req.query.name === 'string' ? req.query.name.slice(0, 60) : '';
    const include = typeof req.query.include === 'string' ? [req.query.include.slice(0, 80)] : [];
    res.json(await listKinds(undefined, { name, include, suggestIncluded: true }));
  } catch (err) {
    console.error('GET /api/kinds failed:', err.message);
    res.status(500).json({ error: 'Could not list kinds' });
  }
});

// Categories of your own
const {
  createCategory,
  suggestForKinds,
  updateCategory,
  removeCategory,
  previewRemoveCategory,
  saveCategoryOrder,
  listCategoryKinds,
  setCategoryKinds,  
} = require('./categories');

app.post('/api/categories/suggest', async (req, res) => {
  try {
    res.json(await suggestForKinds((req.body || {}).kinds));
  } catch (err) {
    if (!err.status) console.error('POST /api/categories/suggest failed:', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not work that out' });
  }
});

app.post('/api/categories', monthGuard, planRoute('POST /api/categories', 'new_category',
  (req, b) => ({
    name: b.name,
    icon: b.icon,
    kinds: b.kinds,
    budget: b.budget,
    takenFromId: b.takenFromId === undefined ? null : b.takenFromId,
    ...(b.sourceBecomes !== undefined ? { sourceBecomes: b.sourceBecomes } : {}),
    ...(Array.isArray(b.takenFromMany) ? { takenFromMany: b.takenFromMany } : {}),
  }), 'Could not add the category'));

app.post('/api/categories/:id', async (req, res) => {
  try {
    res.json(await updateCategory(Number(req.params.id), req.body));
  } catch (err) {
    if (!err.status) console.error('POST /api/categories/:id failed:', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not save the category' });
  }
});

app.post('/api/categories/:id/remove', monthGuard, planRoute('POST /api/categories/:id/remove', 'remove_category',
  (req, b) => ({
    id: Number(req.params.id),
    returnToId: b.returnToId,
    dropBudget: b.dropBudget === true,
    ...(Array.isArray(b.returnToMany) ? { returnToMany: b.returnToMany } : {}),
  }),
  'Could not remove the category'));

app.get('/api/categories/:id/removal', async (req, res) => {
  try {
    res.json(await previewRemoveCategory(Number(req.params.id)));
  } catch (err) {
    if (!err.status) console.error('GET /api/categories/:id/removal failed:', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not work that out' });
  }
});

app.post('/api/category-order', async (req, res) => {
  try {
    res.json(await saveCategoryOrder((req.body || {}).ids));
  } catch (err) {
    if (!err.status) console.error('POST /api/category-order failed:', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not save the order' });
  }
});

app.get('/api/categories/:id/kinds', async (req, res) => {
  try {
    res.json(await listCategoryKinds(Number(req.params.id)));
  } catch (err) {
    if (!err.status) console.error('GET /api/categories/:id/kinds failed:', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not list kinds' });
  }
});

app.post('/api/categories/:id/kinds', planRoute('POST /api/categories/:id/kinds', 'category_kinds',
  (req, b) => ({ id: Number(req.params.id), kinds: b.kinds }), 'Could not save'));

// Savings targets
const savings = require('./savings');

// Who is asking: the signed-in person, or for now the number today's app sends.
function asker(req) {
  const body = req.body || {};
  return { ...body, userId: req.user ? req.user.id : body.userId };
}

function savingsRoute(label, work) {
  return async (req, res) => {
    try {
      res.json(await work(req));
    } catch (err) {
      if (!err.status) logProblem(`${label} failed`, err);
      res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not save that' });
    }
  };
}

const targetId = (req) => Number(req.params.id);

app.get('/api/savings/targets', closeFirst,
  savingsRoute('GET /api/savings/targets', () => savings.listTargets()));

// Adding a target always waits for an OK when others must agree.
app.post('/api/savings/targets', planRoute('POST /api/savings/targets', 'new_target',
  (req, b) => ({
    name: b.name,
    goalCents: b.goalCents,
    savedCents: b.savedCents === undefined ? 0 : b.savedCents,
    budgetId: b.budgetId === undefined ? null : b.budgetId,
    monthlyCents: b.monthlyCents === undefined ? null : b.monthlyCents,
    icon: b.icon === undefined ? null : b.icon,
  })));

// Editing a target: its name and category save straight away; its goal and
// amount each month wait for an OK when others must agree.
app.post('/api/savings/targets/:id', async (req, res) => {
  const b = req.body || {};
  try {
    const id = targetId(req);
    const free = {};
    if (b.name !== undefined) free.name = b.name;
    if (b.budgetId !== undefined) free.budgetId = b.budgetId;
    if (b.icon !== undefined) free.icon = b.icon;
    const planned = {};
    if (b.goalCents !== undefined) planned.goalCents = b.goalCents;
    if (b.monthlyCents !== undefined) planned.monthlyCents = b.monthlyCents;
    // Everything is test-run together first, so nothing is half saved.
    await savings.updateTarget(id, { ...free, ...planned, dryRun: true });

    let result = Object.keys(free).length ? await savings.updateTarget(id, free) : null;
    if (Object.keys(planned).length) {
      const out = await requests.changeOrAsk('target_plan', { id, ...planned }, req.user && req.user.id);
      if (out.waiting) return res.status(202).json({ waiting: true, request: out.request, target: result });
      result = out.result;
    }
    res.json(result || (await savings.updateTarget(id, { dryRun: true })));
  } catch (err) {
    if (!err.status) logProblem('POST /api/savings/targets/:id failed', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not save that' });
  }
});

app.post('/api/savings/targets/:id/amount', planRoute('POST /api/savings/targets/:id/amount', 'target_amount',
  (req, b) => ({ id: targetId(req), savedCents: b.savedCents })));

app.post('/api/savings/targets/:id/remove', planRoute('POST /api/savings/targets/:id/remove', 'remove_target',
  (req, b) => ({ id: targetId(req), moveToId: b.moveToId === undefined ? null : b.moveToId })));

// Use savings for a charge, or take it off again
app.post('/api/transactions/:id/savings', planRoute('POST /api/transactions/:id/savings', 'use_savings',
  (req, b) => ({
    transactionId: Number(req.params.id),
    targetId: b.targetId === undefined ? null : b.targetId,
    amountCents: b.amountCents === undefined ? 0 : b.amountCents,
  })));

// Planned savings, changed from the Savings card. Applies to this month on;
// past months keep theirs (month_plans). Refused if the month has changed.
app.post('/api/savings/planned', monthGuard, planRoute('POST /api/savings/planned', 'planned_savings',
  (req, b) => ({ plannedSavings: Number(b.plannedSavings) }), 'Database error'));

// Move savings between Flex and targets
app.post('/api/savings/move', planRoute('POST /api/savings/move', 'move_savings',
  (req, b) => ({ fromId: b.fromId, toId: b.toId, amountCents: b.amountCents })));

// Month end: the sheet for this person, choosing targets for the rest of an
// overspend, Done, and marking the sheet seen.
app.get('/api/close/sheet', closeFirst,
  savingsRoute('GET /api/close/sheet', (req) => monthClose.getSheet(req.user ? req.user.id : req.query.userId)));
app.post('/api/close/:month/choose', planRoute('POST /api/close/:month/choose', 'month_draws',
  (req, b) => ({ month: req.params.month, draws: b.draws })));
app.post('/api/close/:month/confirm',
  savingsRoute('POST /api/close/:month/confirm', (req) => monthClose.confirmClose(req.params.month, asker(req))));
app.post('/api/close/:month/seen',
  savingsRoute('POST /api/close/:month/seen', (req) => monthClose.markSeen(req.params.month, asker(req))));

// The tier: step 0 to 6 and months to the next (the app before the new look),
// the sprinkles of the new look, and which praise Savings shows.
app.get('/api/tier', closeFirst, savingsRoute('GET /api/tier', () => tiers.getTier()));

// Requests waiting for an OK (requests.js)
const requestId = (req) => Number(req.params.id);
const who = (req) => req.user && req.user.id;
app.get('/api/requests',
  savingsRoute('GET /api/requests', (req) => requests.listRequests(who(req))));
app.post('/api/requests/:id/approve',
  savingsRoute('POST /api/requests/:id/approve', (req) => requests.approve(requestId(req), who(req))));
app.post('/api/requests/:id/decline',
  savingsRoute('POST /api/requests/:id/decline', (req) => requests.decline(requestId(req), who(req))));
app.post('/api/requests/:id/counter',
  savingsRoute('POST /api/requests/:id/counter', (req) => requests.counter(requestId(req), who(req), req.body || {})));

// Passes (passes.js): asking for one, offering one, ending one early, Got it.
app.post('/api/passes/ask', planRoute('POST /api/passes/ask', 'pass',
  (req, b) => ({ until: b.until })));
app.post('/api/passes/grant', planRoute('POST /api/passes/grant', 'pass_grant',
  (req, b) => ({ holderId: b.holderId, until: b.until, suggested: false })));
app.post('/api/passes/:id/end',
  savingsRoute('POST /api/passes/:id/end', (req) => requests.endPass(requestId(req), who(req))));
app.post('/api/passes/:id/seen',
  savingsRoute('POST /api/passes/:id/seen', (req) => requests.passSeen(requestId(req), who(req))));
app.post('/api/requests/:id/cancel',
  savingsRoute('POST /api/requests/:id/cancel', (req) => requests.cancel(requestId(req), who(req))));
app.post('/api/requests/:id/seen',
  savingsRoute('POST /api/requests/:id/seen', (req) => requests.markSeen(requestId(req), who(req))));

// What a target was used for
app.get('/api/savings/targets/:id/activity', closeFirst,
  savingsRoute('GET /api/savings/targets/:id/activity', (req) => savings.listActivity(targetId(req))));

app.get('/api/savings/targets/:id/uses',
  savingsRoute('GET /api/savings/targets/:id/uses', (req) => savings.listUses(targetId(req))));

  // Health check with uptime
const startTime = Date.now();

app.get('/api/health', (req, res) => {
  const uptime = Math.floor((Date.now() - startTime) / 1000);
  const hours = Math.floor(uptime / 3600);
  const minutes = Math.floor((uptime % 3600) / 60);
  const seconds = uptime % 60;
  
  res.json({
    status: 'healthy',
    uptime: `${hours}h ${minutes}m ${seconds}s`,
    database: 'connected',
    timestamp: new Date().toISOString()
  });
});

// Close any month whose time has come: now, and every hour.
const closeNow = () =>
  monthClose.closeDueMonths().catch((err) => logProblem('Closing months failed', err));
closeNow();
setInterval(closeNow, 60 * 60 * 1000);

// Anything not answered above.
function notFound(req, res) {
  res.status(404).json({ error: 'Not found' });
}

// Anything that went wrong before a route could answer, such as a request that
// could not be read. Its message can repeat what was sent, so it is not logged.
function lastResort(err, req, res, next) {
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) logProblem(`${req.method} failed`, err);
  if (res.headersSent) return next(err);
  res.status(status).json({ error: status === 500 ? 'Something went wrong' : 'That request could not be read' });
}

app.use(notFound);
app.use(lastResort);

// Start server
app.listen(port, host, () => {
  console.log(`Sprinkles is running at http://localhost:${port}`);
});

// On the server: the link page's own door, open only to the machine itself.
if (onServer) {
  const linkApp = express();
  linkApp.disable('x-powered-by');
  linkApp.use(express.json());
  linkApp.use(require('./linkRoutes'));
  linkApp.use(notFound);
  linkApp.use(lastResort);
  linkApp.listen(linkPort, '127.0.0.1', () => {
    console.log(`The link page is at http://localhost:${linkPort}/link (through ssh only)`);
  });
}
