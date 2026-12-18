// passes.js
// A pass: for a few days, one person may change budgets and planned savings
// without waiting for an OK. The others see each change and can suggest
// another amount. A pass runs to the end of its last day at home, and either
// side can end it early.
//
// Asking for a pass is a request like any other (kind 'pass', in the first 3
// days of a month), and so is offering one (kind 'pass_grant'). Once agreed,
// start() makes it. Changes made with it are kept as approved requests with
// pass_id set (requests.js).

const pool = require('./db');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const FIRST_DAYS = 3; // asking only in the first 3 days, matching the month close
const LONGEST_DAYS = 14;

// An approver whose OK still counts (w is the users row), as in requests.js.
const COUNTS = `w.role = 'approver' AND w.approval_needed AND w.left_at IS NULL AND w.email IS NOT NULL`;

// Today at home.
async function today(db = pool) {
  const { rows } = await db.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS today, extract(day FROM d)::int AS day_of_month,
            to_char(date_trunc('month', d), 'FMMonth') AS month_name,
            to_char((date_trunc('month', d) + interval '1 month - 1 day')::date, 'YYYY-MM-DD') AS month_end
     FROM (SELECT (now() AT TIME ZONE time_zone)::date AS d FROM household_settings WHERE id = 1) t`
  );
  return rows[0];
}

// 'YYYY-MM-DD' -> 'Jan 4'
function shortDay(day) {
  return new Date(`${day}T00:00:00Z`).toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// The last day of a pass: today or later, within this month, at most 14 days.
// asking: the person who wants the pass, only in the first 3 days of a month.
async function checkUntil(until, { asking = false } = {}) {
  if (typeof until !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(until) || Number.isNaN(Date.parse(`${until}T00:00:00Z`))) {
    throw httpError(400, 'Choose a day');
  }
  const t = await today();
  if (asking && t.day_of_month > FIRST_DAYS) {
    throw httpError(400, `A pass can be asked for in the first ${FIRST_DAYS} days of a month`);
  }
  if (until < t.today) throw httpError(400, 'Choose today or a later day');
  if (until > t.month_end) throw httpError(400, `Choose a day in ${t.month_name}`);
  const days = (Date.parse(`${until}T00:00:00Z`) - Date.parse(`${t.today}T00:00:00Z`)) / 86400000;
  if (days > LONGEST_DAYS) throw httpError(400, `Choose a day within ${LONGEST_DAYS} days`);
  return { until, day: shortDay(until), monthName: t.month_name };
}

// This person's pass, if one is running now.
async function activePass(db, userId) {
  const { rows } = await db.query(
    `SELECT p.id, p.holder_id, to_char(p.until_day, 'YYYY-MM-DD') AS until
     FROM passes p CROSS JOIN household_settings s
     WHERE s.id = 1 AND p.holder_id = $1 AND p.ended_at IS NULL
       AND (now() AT TIME ZONE s.time_zone)::date <= p.until_day
     ORDER BY p.id DESC LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
}

// Starts a pass. A pass already running for the same person gives way to it.
async function start(holderId, until, grantedBy = null) {
  await checkUntil(until);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE passes SET ended_at = now() WHERE holder_id = $1 AND ended_at IS NULL`,
      [holderId]
    );
    const { rows } = await client.query(
      `INSERT INTO passes (holder_id, until_day, granted_by) VALUES ($1, $2::date, $3)
       RETURNING id, to_char(until_day, 'YYYY-MM-DD') AS until`,
      [holderId, until, Number.isInteger(grantedBy) ? grantedBy : null]
    );
    await client.query('COMMIT');
    return { pass: { id: rows[0].id, holderId, until: rows[0].until, day: shortDay(rows[0].until) } };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// End now: the holder, or any approver whose OK the pass rests on.
async function end(passId, userId) {
  if (!Number.isInteger(passId) || passId <= 0) throw httpError(404, 'That pass does not exist');
  const { rows } = await pool.query(
    `SELECT p.holder_id,
            EXISTS (SELECT 1 FROM users w WHERE w.id = $2 AND ${COUNTS}) AS counts
     FROM passes p WHERE p.id = $1`,
    [passId, userId]
  );
  if (rows.length === 0) throw httpError(404, 'That pass does not exist');
  if (rows[0].holder_id !== userId && !rows[0].counts) throw httpError(403, 'Only those it concerns can end it');
  await pool.query(
    `UPDATE passes p SET ended_at = now(), ended_by = $2
     FROM household_settings s
     WHERE s.id = 1 AND p.id = $1 AND p.ended_at IS NULL
       AND (now() AT TIME ZONE s.time_zone)::date <= p.until_day`,
    [passId, userId]
  );
  return { id: passId, ended: true };
}

// Got it, on a pass that has ended.
async function markSeen(passId, userId) {
  if (!Number.isInteger(passId) || passId <= 0) throw httpError(404, 'That pass does not exist');
  await pool.query(
    'INSERT INTO pass_seen (pass_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [passId, userId]
  );
  return { id: passId, seen: true };
}

// What the Requests sheet and Home show about passes, for one person:
//   others  passes held by someone else: running, or ended with changes not
//           yet seen (Got it). Each with the changes made with it.
//   mine    this person's running pass, with who sees the changes; or, once,
//           the pass someone else ended early.
async function listFor(userId) {
  const { rows: others } = await pool.query(
    `SELECT p.id, p.holder_id, h.name AS holder_name,
            to_char(p.until_day, 'YYYY-MM-DD') AS until,
            (p.ended_at IS NULL AND (now() AT TIME ZONE s.time_zone)::date <= p.until_day) AS running,
            to_char(COALESCE((p.ended_at AT TIME ZONE s.time_zone)::date, p.until_day), 'YYYY-MM-DD') AS ended_on
     FROM passes p
     JOIN users h ON h.id = p.holder_id
     CROSS JOIN household_settings s
     WHERE s.id = 1 AND p.holder_id <> $1 AND h.left_at IS NULL
       AND EXISTS (SELECT 1 FROM users w WHERE w.id = $1 AND w.role = 'approver' AND w.left_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM pass_seen ps WHERE ps.pass_id = p.id AND ps.user_id = $1)
       AND p.created_at > now() - interval '45 days'
     ORDER BY p.id`,
    [userId]
  );
  const shown = [];
  for (const p of others) {
    // A change stops showing here once this person has asked about its item
    // since (a Suggest, waiting or decided): that request takes over. If they
    // cancel it, the change shows again. One about a category since removed
    // goes too (there is nothing left to suggest on).
    const { rows: changes } = await pool.query(
      `SELECT c.id, c.title, c.lines FROM change_requests c
       WHERE c.pass_id = $1 AND c.status = 'approved'
         AND (c.payload->>'main' IS NULL OR c.payload->>'main' = 'planned_savings'
              OR EXISTS (SELECT 1 FROM budgets b WHERE b.id::text = c.payload->>'main'))
         AND NOT EXISTS (
           SELECT 1 FROM change_requests s
           WHERE s.asked_by = $2 AND s.status <> 'cancelled' AND s.created_at > c.decided_at
             AND s.lines @> jsonb_build_array(jsonb_build_object('tag',
                   CASE WHEN c.payload->>'main' = 'planned_savings' THEN 'planned_savings'
                        ELSE 'category:' || (c.payload->>'main') END)))
       ORDER BY c.created_at, c.id`,
      [p.id, userId]
    );
    if (!p.running && changes.length === 0) continue; // ended with nothing to look at
    shown.push({
      id: p.id,
      holder: { id: p.holder_id, name: p.holder_name },
      until: p.until,
      day: shortDay(p.until),
      running: p.running,
      endedDay: p.running ? null : shortDay(p.ended_on),
      changes,
    });
  }

  const { rows: mine } = await pool.query(
    `SELECT p.id, to_char(p.until_day, 'YYYY-MM-DD') AS until,
            (p.ended_at IS NULL AND (now() AT TIME ZONE s.time_zone)::date <= p.until_day) AS running,
            e.name AS ended_by_name,
            to_char((p.ended_at AT TIME ZONE s.time_zone)::date, 'YYYY-MM-DD') AS ended_on
     FROM passes p
     CROSS JOIN household_settings s
     LEFT JOIN users e ON e.id = p.ended_by AND p.ended_by <> p.holder_id
     WHERE s.id = 1 AND p.holder_id = $1
       AND ((p.ended_at IS NULL AND (now() AT TIME ZONE s.time_zone)::date <= p.until_day)
            OR (e.id IS NOT NULL AND NOT EXISTS
                  (SELECT 1 FROM pass_seen ps WHERE ps.pass_id = p.id AND ps.user_id = $1)))
     ORDER BY (p.ended_at IS NULL) DESC, p.id DESC
     LIMIT 1`,
    [userId]
  );
  let my = null;
  if (mine.length) {
    const m = mine[0];
    const { rows: seers } = await pool.query(
      `SELECT w.name FROM users w WHERE ${COUNTS} AND w.id <> $1 ORDER BY w.id`,
      [userId]
    );
    my = {
      id: m.id,
      until: m.until,
      day: shortDay(m.until),
      running: m.running,
      seenBy: seers.map((s) => s.name),
      endedBy: m.running ? null : m.ended_by_name,
      endedDay: m.running || !m.ended_on ? null : shortDay(m.ended_on),
    };
  }
  // Who this person could offer a pass to ("Let Hyunsok adjust for a few days"):
  // the other approvers, while this person's own OK counts and theirs is not running.
  const { rows: offer } = await pool.query(
    `SELECT h.id, h.name FROM users h
     CROSS JOIN household_settings s
     WHERE s.id = 1 AND h.id <> $1 AND h.role = 'approver' AND h.left_at IS NULL AND h.email IS NOT NULL
       AND EXISTS (SELECT 1 FROM users w WHERE w.id = $1 AND ${COUNTS})
       AND NOT EXISTS (SELECT 1 FROM passes p WHERE p.holder_id = h.id AND p.ended_at IS NULL
                         AND (now() AT TIME ZONE s.time_zone)::date <= p.until_day)
     ORDER BY h.id`,
    [userId]
  );
  return { others: shown, mine: my, canOffer: offer.map((h) => ({ id: h.id, name: h.name })) };
}

module.exports = { today, shortDay, checkUntil, activePass, start, end, markSeen, listFor, FIRST_DAYS };
