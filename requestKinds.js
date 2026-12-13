// requestKinds.js
// Each kind of change that needs the other approvers' OK, for requests.js.
//
// A kind has:
//   check(payload, userId)  a rehearsal (nothing is kept) that also says what
//                           to show: { title, detail, key, about, needsOk }
//                             title    'Change Dining to $600'
//                             detail   'Now $500 · December'
//                             key      what it is a change to; a newer request
//                                      for the same key replaces the older one
//                             about    categories, targets and charges it
//                                      concerns, such as 'category:12'
//                             needsOk  false when nothing would really change
//   apply(payload, userId)  makes the change, with the same code as today, and
//                           returns what the route has always returned
//   removes(payload)        optional: what no longer exists once applied, so
//                           waiting requests about it are dropped

const pool = require('./db');
const plan = require('./plan');
const categories = require('./categories');
const savings = require('./savings');
const monthClose = require('./monthclose');
const household = require('./household');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// 600 -> '$600', 1200 -> '$1,200'
function dollars(value) {
  return `$${Math.round(Number(value)).toLocaleString('en-US')}`;
}

// 41230 -> '$412.30', 120000 -> '$1,200'
function money(cents) {
  const value = Number(cents) / 100;
  return Number.isInteger(value)
    ? `$${value.toLocaleString('en-US')}`
    : `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// 'date night' -> 'Date Night', as the app shows category names
function titleCase(name) {
  return String(name || '').replace(/\b\w/g, (c) => c.toUpperCase());
}

// 'America/New_York' -> 'New York'
function city(timeZone) {
  return String(timeZone || '').split('/').pop().replace(/_/g, ' ');
}

// '2026-11-01' -> 'November'
function nameOfMonth(month) {
  return new Date(`${month}T00:00:00Z`).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
}

// This month's name at home: 'December'
async function thisMonthName() {
  const { rows } = await pool.query(
    `SELECT to_char(date_trunc('month', now() AT TIME ZONE time_zone), 'FMMonth') AS name
     FROM household_settings WHERE id = 1`
  );
  return rows[0].name;
}

async function categoryName(id) {
  const { rows } = await pool.query('SELECT category FROM budgets WHERE id = $1', [id]);
  if (rows.length === 0) throw httpError(404, 'Category not found');
  return titleCase(rows[0].category);
}

// A target's name as the app shows it: 'Travel', or 'Flex savings'.
function placeName(target) {
  return target.is_flex ? 'Flex savings' : target.name;
}

// The same, followed by "savings": 'Travel savings', or 'Flex savings'.
function savingsName(target) {
  return target.is_flex ? 'Flex savings' : `${target.name} savings`;
}

async function readName(id) {
  const { rows } = await pool.query('SELECT name, is_flex FROM savings_targets WHERE id = $1', [id]);
  if (rows.length === 0) throw httpError(404, 'That target does not exist');
  return rows[0];
}
const targetName = async (id) => placeName(await readName(id));
const targetSavingsName = async (id) => savingsName(await readName(id));

// Up to two labels, or a count: 'Coffee shops, Bakeries' or '3 kinds'
function kindList(codes, labels) {
  if (codes.length <= 2) return codes.map((c) => labels.get(c) || c).join(', ');
  return `${codes.length} kinds`;
}

const KINDS = {
  // A category's budget. payload: { id, newBudget }
  budget: {
    async check({ id, newBudget }) {
      const r = await plan.setBudget(id, newBudget, { dryRun: true });
      return {
        needsOk: r.was !== newBudget,
        title: `Change ${titleCase(r.category)} to ${dollars(newBudget)}`,
        detail: `Now ${dollars(r.was)} · ${await thisMonthName()}`,
        key: `budget:${id}`,
        about: [`category:${id}`],
      };
    },
    apply: ({ id, newBudget }) => plan.setBudget(id, newBudget),
  },

  // Planned savings. payload: { plannedSavings }
  planned_savings: {
    async check({ plannedSavings }) {
      const r = await plan.setPlannedSavings(plannedSavings, { dryRun: true });
      return {
        needsOk: r.was !== plannedSavings,
        title: `Change planned savings to ${dollars(plannedSavings)}`,
        detail: `Now ${dollars(r.was)} · ${await thisMonthName()}`,
        key: 'planned_savings',
        about: [],
      };
    },
    apply: ({ plannedSavings }) => plan.setPlannedSavings(plannedSavings),
  },

  // A new category, its kinds and its budget, all as one request.
  // payload: { name, icon, kinds, budget, takenFromId, sourceBecomes }
  new_category: {
    async check(input) {
      const r = await categories.createCategory({ ...input, dryRun: true });
      const from = r.takenFrom
        ? `From ${titleCase(r.takenFrom.category)} · ${dollars(r.takenFrom.was)} → ${dollars(r.takenFrom.becomes)}`
        : 'Added to the total';
      return {
        needsOk: r.budget > 0 || r.kinds.length > 0,
        title: `Add ${titleCase(r.category)} with ${dollars(r.budget)}`,
        detail: from,
        key: `new_category:${r.category.toLowerCase()}`,
        about: r.takenFrom ? [`category:${r.takenFrom.id}`] : [],
      };
    },
    apply: (input) => categories.createCategory({ ...input, dryRun: false }),
  },

  // Removing a category, with where its budget goes.
  // payload: { id, returnToId, dropBudget }
  remove_category: {
    async check({ id, returnToId, dropBudget }) {
      const r = await categories.removeCategory(id, { returnToId, dropBudget, dryRun: true });
      return {
        title: `Remove ${titleCase(r.category)}`,
        detail: r.returnedTo
          ? `${dollars(r.budget)} back to ${titleCase(r.returnedTo.category)}`
          : `${dollars(r.budget)} leaves the total`,
        key: `remove_category:${id}`,
        about: [`category:${id}`, ...(r.returnedTo ? [`category:${r.returnedTo.id}`] : [])],
      };
    },
    apply: ({ id, returnToId, dropBudget }) => categories.removeCategory(id, { returnToId, dropBudget }),
    removes: ({ id }) => [`category:${id}`],
  },

  // What belongs in a category. payload: { id, kinds } (the full list wanted)
  category_kinds: {
    async check({ id, kinds }) {
      const offered = (await categories.listCategoryKinds(id)).kinds;
      const labels = new Map(offered.map((k) => [k.kind, k.label]));
      const r = await categories.setCategoryKinds(id, { kinds, dryRun: true });
      const parts = [];
      if (r.added.length) parts.push(`Adds ${kindList(r.added, labels)}`);
      if (r.removed.length) parts.push(`${parts.length ? 'drops' : 'Drops'} ${kindList(r.removed, labels)}`);
      return {
        needsOk: r.added.length + r.removed.length > 0,
        title: `Change what belongs in ${await categoryName(id)}`,
        detail: parts.join(' · '),
        key: `category_kinds:${id}`,
        about: [`category:${id}`],
      };
    },
    apply: ({ id, kinds }) => categories.setCategoryKinds(id, { kinds }),
  },

  // A target's goal and amount each month. Its name and category need no OK
  // and are saved before this. payload: { id, goalCents?, monthlyCents? }
  target_plan: {
    async check({ id, goalCents, monthlyCents }) {
      const { rows } = await pool.query(
        'SELECT goal_cents, monthly_cents FROM savings_targets WHERE id = $1 AND removed_at IS NULL',
        [id]
      );
      if (rows.length === 0) throw httpError(404, 'That target does not exist');
      const before = rows[0];
      const r = await savings.updateTarget(id, { goalCents, monthlyCents, dryRun: true });
      const goalChanges = goalCents !== undefined && goalCents !== before.goal_cents;
      const monthlyChanges = monthlyCents !== undefined && monthlyCents !== before.monthly_cents;
      const each = (cents) => (cents === null ? 'none' : money(cents));
      let title;
      let detail;
      if (goalChanges && monthlyChanges) {
        title = `Change ${r.name} goal and amount each month`;
        detail = `Goal ${money(goalCents)} · each month ${each(monthlyCents)}`;
      } else if (monthlyChanges) {
        title = `Change ${r.name} each month to ${each(monthlyCents)}`;
        detail = `Now ${each(before.monthly_cents)}`;
      } else {
        title = `Change ${r.name} goal to ${money(goalCents)}`;
        detail = `Now ${money(before.goal_cents)}`;
      }
      return {
        needsOk: goalChanges || monthlyChanges,
        title,
        detail,
        key: `target_plan:${id}`,
        about: [`target:${id}`],
      };
    },
    apply: ({ id, goalCents, monthlyCents }) => savings.updateTarget(id, { goalCents, monthlyCents }),
  },

  // "Change amount set aside". payload: { id, savedCents }
  target_amount: {
    async check({ id, savedCents }, userId) {
      const r = await savings.setAmount(id, { savedCents, userId, dryRun: true });
      return {
        needsOk: r.changedBy !== 0,
        title: `Change ${savingsName(r)} to ${money(savedCents)}`,
        detail: `Now ${money(r.saved_cents - r.changedBy)}`,
        key: `target_amount:${id}`,
        about: [`target:${id}`],
      };
    },
    apply: ({ id, savedCents }, userId) => savings.setAmount(id, { savedCents, userId }),
  },

  // Removing a target. Needs an OK only when it holds money.
  // payload: { id, moveToId }
  remove_target: {
    async check({ id, moveToId }, userId) {
      const r = await savings.removeTarget(id, { moveToId, userId, dryRun: true });
      let detail = '';
      if (r.saved_cents > 0) {
        detail = r.movedTo
          ? `${money(r.saved_cents)} to ${await targetName(r.movedTo.id)}`
          : `${money(r.saved_cents)} leaves savings`;
      }
      return {
        needsOk: r.saved_cents > 0,
        title: `Remove ${r.name}`,
        detail,
        key: `remove_target:${id}`,
        about: [`target:${id}`, ...(r.movedTo ? [`target:${r.movedTo.id}`] : [])],
      };
    },
    apply: ({ id, moveToId }, userId) => savings.removeTarget(id, { moveToId, userId }),
    removes: ({ id }) => [`target:${id}`],
  },

  // "Use savings" for a charge, or taking it off again.
  // payload: { transactionId, targetId, amountCents }
  use_savings: {
    async check({ transactionId, targetId, amountCents }, userId) {
      await savings.useForCharge(transactionId, { targetId, amountCents, userId, dryRun: true });
      const { rows: charges } = await pool.query(
        `SELECT COALESCE(merchant_name, raw_description, 'a charge') AS merchant,
                to_char(date, 'Mon FMDD') AS day, amount_cents
         FROM transactions WHERE id = $1`,
        [transactionId]
      );
      const charge = charges[0];
      const { rows: olds } = await pool.query(
        "SELECT target_id, amount_cents FROM savings_lines WHERE transaction_id = $1 AND kind = 'charge'",
        [transactionId]
      );
      const old = olds[0] || null;
      const takingOff = targetId === null || amountCents === 0;
      const about = [`charge:${transactionId}`];
      if (targetId !== null) about.push(`target:${targetId}`);
      if (old && old.target_id !== targetId) about.push(`target:${old.target_id}`);

      if (takingOff) {
        return {
          needsOk: old !== null,
          title: old ? `Stop using ${await targetSavingsName(old.target_id)} for ${charge.merchant}` : '',
          detail: old ? `${money(-old.amount_cents)} back to ${await targetName(old.target_id)}` : '',
          key: `use_savings:${transactionId}`,
          about,
        };
      }
      const same = old && old.target_id === targetId && -old.amount_cents === amountCents;
      return {
        needsOk: !same,
        title: `Use ${money(amountCents)} of ${await targetSavingsName(targetId)} for ${charge.merchant}`,
        detail: `${charge.day} · ${money(charge.amount_cents)}`,
        key: `use_savings:${transactionId}`,
        about,
      };
    },
    apply: ({ transactionId, targetId, amountCents }, userId) =>
      savings.useForCharge(transactionId, { targetId, amountCents, userId }),
  },

  // "Move savings". payload: { fromId, toId, amountCents }
  move_savings: {
    async check({ fromId, toId, amountCents }, userId) {
      const r = await savings.moveSavings({ fromId, toId, amountCents, userId, dryRun: true });
      const to = placeName(r.to);
      return {
        title: `Move ${money(amountCents)} from ${placeName(r.from)} to ${to}`,
        detail: `${to} ${money(r.to.saved_cents - amountCents)} → ${money(r.to.saved_cents)}`,
        key: `move_savings:${fromId}:${toId}`,
        about: [`target:${fromId}`, `target:${toId}`],
      };
    },
    apply: ({ fromId, toId, amountCents }, userId) =>
      savings.moveSavings({ fromId, toId, amountCents, userId }),
  },

  // Month end: which targets cover the rest of an overspend.
  // payload: { month, draws: [{ targetId, amountCents }] }
  month_draws: {
    async check({ month, draws }, userId) {
      await monthClose.chooseTargets(month, { draws, userId, dryRun: true });
      const parts = [];
      for (const d of draws) parts.push(`${await targetName(d.targetId)} ${money(d.amountCents)}`);
      return {
        title: `Cover ${nameOfMonth(month)}'s overspend from savings`,
        detail: parts.join(' · '),
        key: `month_draws:${month}`,
        about: draws.map((d) => `target:${d.targetId}`),
      };
    },
    apply: ({ month, draws }, userId) => monthClose.chooseTargets(month, { draws, userId }),
  },

  // A new target (Hyun, Dec 12: always needs an OK).
  // payload: { name, goalCents, savedCents, budgetId, monthlyCents }
  new_target: {
    async check(input, userId) {
      const r = await savings.createTarget({ ...input, userId, dryRun: true });
      const parts = [`Goal ${money(r.goal_cents)}`];
      if (r.monthly_cents) parts.push(`each month ${money(r.monthly_cents)}`);
      if (r.saved_cents > 0) parts.push(`starts with ${money(r.saved_cents)}`);
      return {
        title: `Add ${r.name} savings`,
        detail: parts.join(' · '),
        key: `new_target:${r.name.toLowerCase()}`,
        about: [],
      };
    },
    apply: (input, userId) => savings.createTarget({ ...input, userId, dryRun: false }),
  },

  // The home time zone. payload: { timeZone }
  time_zone: {
    async check({ timeZone }) {
      const { rows: known } = typeof timeZone === 'string' && timeZone.length <= 64
        ? await pool.query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [timeZone])
        : { rows: [] };
      if (!known.length) throw httpError(400, 'Choose a time zone from the list');
      const now = await household.getTimeZone();
      return {
        needsOk: now !== timeZone,
        title: `Change the home time zone to ${city(timeZone)}`,
        detail: `Now ${city(now)}`,
        key: 'time_zone',
        about: [],
      };
    },
    apply: ({ timeZone }) => household.setTimeZone(timeZone),
  },
};

module.exports = KINDS;
