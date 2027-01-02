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
//                             lines    optional: what changes, line by line, for
//                                      showing it ({ tag, name, was, now })
//                             payload  optional: the payload to keep, with what
//                                      the person saw ("was"), checked on apply
//                             skip     optional: people not to ask (user ids)
//   apply(payload, userId)  makes the change, with the same code as today, and
//                           returns what the route has always returned
//   everyone                optional: true when every other approver must
//                           agree, also those not ticked under Approvals
//   removes(payload)        optional: what no longer exists once applied, so
//                           waiting requests about it are dropped

const pool = require('./db');
const plan = require('./plan');
const categories = require('./categories');
const savings = require('./savings');
const monthClose = require('./monthclose');
const household = require('./household');
const passes = require('./passes');
const splits = require('./splits');
const members = require('./members');
const assistants = require('./assistants');
const auth = require('./auth');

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

// The month plan and other balanced changes, as plan.setPlan takes them.
// A line's name inside a sentence: 'planned savings', a category as it is.
const inSentence = (l) => (l.tag === 'planned_savings' ? 'planned savings' : l.name);

function planPayload(input) {
  const p = input || {};
  const num = (v) => (v === undefined || v === null ? v : Number(v));
  const lines = Array.isArray(p.lines)
    ? p.lines.map((l) => ({
        id: num(l && l.id),
        budget: num(l && l.budget),
        ...(l && l.was !== undefined ? { was: num(l.was) } : {}),
        ...(l && l.shares && typeof l.shares === 'object' ? { shares: l.shares } : {}),
      }))
    : p.lines;
  const ps = p.plannedSavings === undefined || p.plannedSavings === null
    ? undefined
    : { value: num(p.plannedSavings.value), ...(p.plannedSavings.was !== undefined ? { was: num(p.plannedSavings.was) } : {}) };
  return {
    plan: p.plan === true,
    main: Number.isInteger(p.main) ? p.main : p.main === 'planned_savings' ? 'planned_savings' : null,
    lines,
    plannedSavings: ps,
    totalChange: p.totalChange === undefined ? 0 : num(p.totalChange),
    ...(p.asked && typeof p.asked === 'object' ? { asked: p.asked } : {}),
    ...(Number.isInteger(p.counterOf) ? { counterOf: p.counterOf } : {}),
  };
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
        lines: [{ tag: `category:${id}`, name: titleCase(r.category), was: r.was, now: newBudget }],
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
        lines: [{ tag: 'planned_savings', name: 'Planned savings', was: r.was, now: plannedSavings }],
      };
    },
    apply: ({ plannedSavings }) => plan.setPlannedSavings(plannedSavings),
  },

  // A new category, its kinds and its budget, all as one request.
  // payload: { name, icon, kinds, budget, takenFromId, sourceBecomes, takenFromMany }
  new_category: {
    async check(input) {
      const r = await categories.createCategory({ ...input, dryRun: true });
      const many = r.takenFromMany;
      const from = many
        ? `From ${many.map((t) => `${titleCase(t.category)} ${dollars(t.was - t.becomes)}`).join(' · ')}`
        : r.takenFrom
        ? `From ${titleCase(r.takenFrom.category)} · ${dollars(r.takenFrom.was)} → ${dollars(r.takenFrom.becomes)}`
        : 'From extra money';
      return {
        needsOk: r.budget > 0 || r.kinds.length > 0,
        title: `Add ${titleCase(r.category)} with ${dollars(r.budget)}`,
        detail: from,
        key: `new_category:${r.category.toLowerCase()}`,
        about: many ? many.map((t) => `category:${t.id}`) : r.takenFrom ? [`category:${r.takenFrom.id}`] : [],
      };
    },
    apply: (input) => categories.createCategory({ ...input, dryRun: false }),
  },

  // Removing a category, with where its budget goes.
  // payload: { id, returnToId, dropBudget }
  remove_category: {
    async check({ id, returnToId, dropBudget, returnToMany }) {
      const r = await categories.removeCategory(id, { returnToId, dropBudget, returnToMany, dryRun: true });
      const many = r.returnedToMany;
      return {
        title: `Remove ${titleCase(r.category)}`,
        detail: many
          ? many.map((t) => `${dollars(t.gets)} to ${titleCase(t.category)}`).join(' · ')
          : r.returnedTo
          ? `${dollars(r.budget)} back to ${titleCase(r.returnedTo.category)}`
          : 'Nothing else goes up',
        key: `remove_category:${id}`,
        about: [
          `category:${id}`,
          ...(many ? many.map((t) => `category:${t.id}`) : r.returnedTo ? [`category:${r.returnedTo.id}`] : []),
        ],
      };
    },
    apply: ({ id, returnToId, dropBudget, returnToMany }) =>
      categories.removeCategory(id, { returnToId, dropBudget, returnToMany }),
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
         FROM transactions_dated WHERE id = $1`,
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

  // Budgets and planned savings changed together, always balanced (plan.js
  // setPlan): the Adjust pop-up with where the money comes from or goes,
  // spread over several items, and the month plan.
  // payload: { plan, main, lines: [{ id, budget }], plannedSavings: { value },
  //            totalChange, asked, counterOf }
  //   plan       true for the month plan
  //   main       the category the person started from (Adjust), if any
  //   asked      on an edited plan sent back: what was asked, by tag
  //   counterOf  on an edited plan sent back: the request it answers
  budget_plan: {
    async check(input) {
      const payload = planPayload(input);
      const r = await plan.setPlan(payload, { dryRun: true });
      // A line whose split changes carries it, for showing: Shared and each person, before and after.
      const splitChanged = (sp) => sp && (sp.shared.was !== sp.shared.now || sp.people.some((x) => x.was !== x.now));
      // Each person shows as they stand this month: their share plus or minus this month's gifts.
      const thisMonth = async (id, sp) => {
        const net = await splits.giftNet(pool, id);
        const add = (x) => ({ ...x, was: x.was + (net[x.userId] || 0), now: x.now + (net[x.userId] || 0) });
        return { shared: sp.shared, people: sp.people.map(add) };
      };
      const lines = [];
      for (const l of r.lines) {
        const showSplit = splitChanged(l.split) && l.split.people.some((x) => x.was !== x.now);
        lines.push({
          tag: `category:${l.id}`,
          name: titleCase(l.category),
          was: l.was,
          now: l.now,
          ...(showSplit ? { split: await thisMonth(l.id, l.split) } : {}),
        });
      }
      if (r.plannedSavings) lines.push({ tag: 'planned_savings', name: 'Planned savings', ...r.plannedSavings });
      const changed = lines.filter((l) => l.now !== l.was);
      const month = await thisMonthName();
      const mainTag = payload.main === 'planned_savings' ? 'planned_savings' : payload.main ? `category:${payload.main}` : null;
      const main = changed.find((l) => l.tag === mainTag) || changed[0];
      const rest = changed.filter((l) => l !== main);

      let title;
      let detail;
      if (payload.plan) {
        title = `${month} plan`;
        detail = `${dollars(r.totalAfter - r.savingsAfter)} to spend and ${dollars(r.savingsAfter)} to save`;
      } else if (changed.length === 1) {
        title = `Change ${inSentence(main)} from ${dollars(main.was)} to ${dollars(main.now)}`;
        detail = r.totalAfter > r.totalBefore ? 'From extra money' : 'Nothing else goes up';
      } else if (changed.length === 2 && r.totalAfter === r.totalBefore) {
        const other = rest[0];
        title = `Change ${inSentence(main)} from ${dollars(main.was)} to ${dollars(main.now)}`;
        detail = `${main.now > main.was ? 'From' : 'To'} ${other.name} · ${dollars(other.was)} → ${dollars(other.now)}`;
      } else {
        title = `Change ${month} budgets`;
        detail = changed.map((l) => `${l.name} ${dollars(l.now)}`).join(' · ');
      }
      return {
        needsOk: changed.length > 0,
        title,
        detail,
        key: payload.plan ? 'month_plan' : `budget_plan:${main ? main.tag : 'none'}`,
        about: changed.map((l) => l.tag).filter((t) => t.startsWith('category:')),
        lines,
        payload: {
          ...payload,
          lines: r.lines.map((l, i) => ({
            id: l.id,
            budget: l.now,
            was: l.was,
            ...(payload.lines[i] && payload.lines[i].shares ? { shares: payload.lines[i].shares } : {}),
          })),
          plannedSavings: r.plannedSavings ? { value: r.plannedSavings.now, was: r.plannedSavings.was } : undefined,
        },
      };
    },
    apply: (input) => plan.setPlan(planPayload(input)),
  },

  // Asking for a pass, in the first 3 days of a month (passes.js).
  // payload: { until: 'YYYY-MM-DD' }, the last day
  pass: {
    async check({ until }) {
      const u = await passes.checkUntil(until, { asking: true });
      return {
        title: `Adjust ${u.monthName} budgets and savings until ${u.day}`,
        detail: '',
        key: 'pass',
        about: [],
      };
    },
    // Checked again while waiting: asking is limited to the first 3 days, but
    // agreeing later is fine as long as the day has not passed.
    async recheck({ until }) {
      const u = await passes.checkUntil(until);
      return {
        title: `Adjust ${u.monthName} budgets and savings until ${u.day}`,
        detail: '',
        key: 'pass',
        about: [],
      };
    },
    apply: ({ until }, userId) => passes.start(userId, until, null),
  },

  // Offering a pass to someone ("Let Hyunsok adjust for a few days"), or
  // suggesting another date for one asked for. An offer does not wait for the
  // person it is offered to; another date does.
  // payload: { holderId, until, suggested, asked, counterOf }
  pass_grant: {
    async check({ holderId, until, suggested = false, asked }, userId) {
      if (!Number.isInteger(holderId) || holderId === userId) throw httpError(400, 'Choose who may adjust');
      const { rows } = await pool.query(
        "SELECT name FROM users WHERE id = $1 AND role = 'approver' AND left_at IS NULL AND email IS NOT NULL",
        [holderId]
      );
      if (rows.length === 0) throw httpError(400, 'Choose who may adjust');
      const u = await passes.checkUntil(until);
      return {
        title: `Let ${rows[0].name} adjust ${u.monthName} budgets and savings until ${u.day}`,
        detail: suggested && asked ? `Another date · asked ${passes.shortDay(asked)}` : '',
        key: `pass_grant:${holderId}`,
        about: [],
        skip: suggested ? [] : [holderId],
      };
    },
    apply: ({ holderId, until }, userId) => passes.start(holderId, until, userId),
  },

  // Split this budget, Change split, or no split.
  // payload: { id, shares: { userId: amount }, remove }
  split: {
    // payload may also carry, on a split sent back with changes (counter):
    //   asked      the shares first asked for, by user id
    //   counterOf  the request it answers
    async check({ id, shares, remove = false, counterOf }) {
      const r = await splits.setShares(id, { shares, remove, dryRun: true });
      const name = titleCase(r.category);
      const people = r.people.filter((x) => x.now > 0 || x.was > 0);
      const hadSplit = r.people.some((x) => x.was > 0) || (await splits.readShares(pool, id)) !== null;
      const changed = remove ? hadSplit : !hadSplit || r.people.some((x) => x.was !== x.now);
      // Each person as they stand this month: their share plus or minus this month's gifts.
      const net = await splits.giftNet(pool, id);
      return {
        needsOk: changed,
        // Sent back with changes it reads "Hwayeon suggests a Dining split".
        title: remove
          ? `Remove ${name} split`
          : Number.isInteger(counterOf)
          ? `${name} split`
          : hadSplit
          ? `Change ${name} split`
          : `Split ${name}`,
        // Shared first, as in the Split row of Adjust budget.
        detail: remove
          ? `All ${dollars(r.budget)} Shared`
          : [`Shared ${dollars(r.shared.now)}`, ...people.map((x) => `${x.name} ${dollars(x.now + (net[x.userId] || 0))}`)].join(' · '),
        key: `split:${id}`,
        about: [`category:${id}`],
        lines: [{ tag: `category:${id}`, name, was: r.budget, now: r.budget, split: { shared: r.shared, people: r.people } }],
      };
    },
    apply: ({ id, shares, remove = false }) => splits.setShares(id, { shares, remove }),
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

  // Someone becomes an approver, or view only. payload: { id, role }
  person_role: {
    everyone: true,
    async check({ id, role }) {
      const r = await members.setRole(id, role, { dryRun: true });
      return {
        needsOk: r.was !== r.role,
        title: role === 'approver' ? `Make ${r.name} an approver` : `Make ${r.name} view only`,
        detail: r.was === 'approver' ? 'Now an approver' : 'Now view only',
        key: `person_role:${id}`,
        about: [`person:${id}`],
      };
    },
    apply: ({ id, role }) => members.setRole(id, role),
  },

  // Someone is removed. Leaving needs no OK, so it is not here.
  // Their charges can go too, which they see and agree to as an approver.
  // payload: { id, keepCharges }
  person_remove: {
    everyone: true,
    async check({ id, keepCharges = true }, userId) {
      if (id === userId) throw httpError(400, 'Leave the household instead');
      const r = await members.takeOut(id, { keepCharges, by: userId, dryRun: true });
      const count = r.charges === 1 ? '1 charge' : `${r.charges.toLocaleString('en-US')} charges`;
      const gone = !keepCharges && r.charges > 0;
      return {
        title: gone ? `Remove ${r.name} and ${count} from the household` : `Remove ${r.name} from the household`,
        detail: gone
          ? `All charges from ${r.name}'s cards · This cannot be undone`
          : r.cards ? `${r.name}'s cards stop updating · Charges so far stay` : '',
        key: `person_remove:${id}`,
        about: [`person:${id}`],
      };
    },
    apply: ({ id, keepCharges = true }, userId) => members.takeOut(id, { keepCharges, by: userId }),
    removes: ({ id }) => [`person:${id}`],
  },

  // Who must agree to changes. Giving up your own say needs no OK.
  // payload: { ids }
  approvals: {
    everyone: true,
    async check({ ids }, userId) {
      const r = await members.setApprovals(ids, { dryRun: true });
      const moved = r.approvers.filter((p) => p.approval_needed !== ids.includes(p.id));
      const before = r.approvers.filter((p) => p.approval_needed).map((p) => p.id);
      const words = (list) => {
        const named = r.approvers.filter((p) => list.includes(p.id)).map((p) => p.name);
        if (named.length === r.approvers.length) return 'all approvers';
        return named.length === 0 ? 'no one' : named.length === 1 ? `${named[0]} only` : named.join(' and ');
      };
      return {
        needsOk: moved.some((p) => p.id !== userId || ids.includes(p.id)),
        title: `Change approvals to ${words(ids)}`,
        detail: `Now ${words(before)}`,
        key: 'approvals',
        about: ['approvals'],
      };
    },
    apply: ({ ids }) => members.setApprovals(ids),
  },

  // An AI assistant may read everything the app shows, which then goes to the
  // company that makes it. Once per company, for everyone. payload: { platform }
  assistant: {
    everyone: true,
    async check({ platform }) {
      const p = assistants.platformOf(platform);
      return {
        needsOk: !(await assistants.isAgreed(pool, platform)),
        title: `Connect Sprinkles to ${p.name}`,
        detail: `Reads categories, savings and everyone's charges, with store names · This goes to ${p.company} · It cannot change anything`,
        key: `assistant:${platform}`,
        about: [`assistant:${platform}`],
      };
    },
    apply: ({ platform }, userId) => assistants.agree(platform, userId),
  },

  // Another approver joins: the code is made once the others agree, and shows
  // on the Invite page of the person who asked. payload: {}
  invite_approver: {
    everyone: true,
    async check() {
      return { title: 'Invite another approver', detail: 'Changes budgets and savings, and approves', key: 'invite_approver', about: ['invite'] };
    },
    apply: (payload, userId) => auth.createInvite(userId, { role: 'approver', agreed: true }),
  },
};

module.exports = KINDS;
