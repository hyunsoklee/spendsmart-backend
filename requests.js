// requests.js
// Changes that wait for the other approvers' OK.
//
// When no one else has to agree (a household with one approver), a change is
// saved straight away, exactly as before. Otherwise it is test-run first, so a
// broken request never reaches anyone, then stored as a request. Once every
// approver asked has said yes, it is applied by the same code that saves it
// today (requestKinds.js).
//
// Who is asked: every approver ticked on the Approvals screen who has joined
// and not left, apart from the person asking, fixed at the moment of asking.
// Someone who has since unticked themselves or left no longer counts.
//
// Keeping it light:
//   - a newer request for the same thing from the same person replaces the old
//   - a request lapses when the month it was asked in ends
//   - a request about a category, target or charge that has gone is dropped
//     without a word, and so is one that can no longer be made when approved
//   - a declined request shows once to the person who asked, until Got it
//
// Edit and send back: an approver may answer a plan, or a pass asked for,
// with changes of their own. The first request is then 'countered', and the
// edited one is a new request from the approver, waiting for the others.
//
// A pass (passes.js): while someone holds one, their changes to budgets and
// planned savings save straight away and are kept as approved requests with
// pass_id set, so the others can see each one.

const pool = require('./db');
const KINDS = require('./requestKinds');
const passes = require('./passes');
const splits = require('./splits');

// Changes a pass lets someone make without an OK.
const PASS_KINDS = new Set(['budget_plan', 'budget', 'planned_savings']);

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function checkUser(userId) {
  if (!Number.isInteger(userId) || userId <= 0) throw httpError(401, 'Signed out');
  return userId;
}

function checkId(id) {
  if (!Number.isInteger(id) || id <= 0) throw httpError(404, 'That request does not exist');
  return id;
}

async function inTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// An approver whose OK is still needed (w is the users row).
const STILL_COUNTS = `w.role = 'approver' AND w.approval_needed AND w.left_at IS NULL AND w.email IS NOT NULL`;

// Someone asked who still counts and has not yet said yes (r is the request).
const NOT_YET_AGREED = `
  SELECT 1 FROM change_request_answers a
  JOIN users w ON w.id = a.user_id
  WHERE a.request_id = r.id AND a.answer IS DISTINCT FROM 'approve' AND ${STILL_COUNTS}`;

// The approvers who must agree to a change asked by userId.
async function approversToAsk(db, userId) {
  const { rows } = await db.query(
    `SELECT w.id, w.name FROM users w WHERE ${STILL_COUNTS} AND w.id <> $1 ORDER BY w.id`,
    [userId]
  );
  return rows;
}

// ---------- Asking ----------

// Saves a change, or stores it as a request when other approvers must agree.
// Returns { waiting: false, result } with what the route has always returned,
// or { waiting: true, request }.
async function changeOrAsk(kindName, payload, userId) {
  const kind = KINDS[kindName];
  if (!kind) throw new Error(`Unknown kind of change: ${kindName}`);
  checkUser(userId);

  const others = await approversToAsk(pool, userId);
  if (others.length > 0) {
    const info = await kind.check(payload, userId);
    const skip = new Set(info.skip || []);
    if (info.needsOk !== false && others.some((p) => !skip.has(p.id))) {
      if (PASS_KINDS.has(kindName)) {
        const pass = await passes.activePass(pool, userId);
        if (pass) return { waiting: false, result: await applyWithPass(kindName, kind, info, payload, userId, pass) };
      }
      return { waiting: true, request: await store(kindName, payload, info, userId) };
    }
    return { waiting: false, result: await applyNow(kind, info.payload || payload, userId) };
  }
  return { waiting: false, result: await applyNow(kind, payload, userId) };
}

// A change made with a pass: saved now, and kept so the others can see it.
async function applyWithPass(kindName, kind, info, payload, userId, pass) {
  const kept = info.payload || payload;
  const result = await applyNow(kind, kept, userId);
  try {
    await pool.query(
      `INSERT INTO change_requests (kind, replace_key, about, payload, title, detail, month, asked_by,
                                    status, decided_at, lines, pass_id)
       SELECT $1, $2, $3, $4, $5, $6, date_trunc('month', now() AT TIME ZONE s.time_zone)::date, $7,
              'approved', now(), $8, $9
       FROM household_settings s WHERE s.id = 1`,
      [kindName, info.key, info.about || [], JSON.stringify(kept), info.title, info.detail || '', userId,
       JSON.stringify(info.lines || []), pass.id]
    );
  } catch (err) {
    // The change is saved; only the record of it for the others is missing.
    console.error('Keeping a change made with a pass failed:', err.message);
  }
  return result;
}

async function store(kindName, payload, info, userId) {
  const kept = info.payload || payload;
  const skip = new Set(info.skip || []);
  const id = await inTransaction(async (client) => {
    const askNow = (await approversToAsk(client, userId)).filter((p) => !skip.has(p.id));
    // The same person asking again for the same thing replaces the older
    // request, and clears a decline of it from their list.
    await client.query(
      `UPDATE change_requests SET status = 'replaced', decided_at = now()
       WHERE status = 'waiting' AND asked_by = $1 AND replace_key = $2`,
      [userId, info.key]
    );
    await client.query(
      `UPDATE change_requests SET seen_at = now()
       WHERE status = 'declined' AND seen_at IS NULL AND asked_by = $1 AND replace_key = $2`,
      [userId, info.key]
    );
    const { rows } = await client.query(
      `INSERT INTO change_requests (kind, replace_key, about, payload, title, detail, month, asked_by, lines)
       SELECT $1, $2, $3, $4, $5, $6, date_trunc('month', now() AT TIME ZONE s.time_zone)::date, $7, $8
       FROM household_settings s WHERE s.id = 1
       RETURNING id`,
      [kindName, info.key, info.about || [], JSON.stringify(kept), info.title, info.detail || '', userId,
       JSON.stringify(info.lines || [])]
    );
    for (const person of askNow) {
      await client.query(
        'INSERT INTO change_request_answers (request_id, user_id) VALUES ($1, $2)',
        [rows[0].id, person.id]
      );
    }
    return rows[0].id;
  });
  const [request] = await readRequests(userId, 'r.id = $2', [id]);
  return shape(request);
}

// Applies a change, then drops waiting requests about anything it removed.
async function applyNow(kind, payload, userId) {
  const result = await kind.apply(payload, userId);
  if (kind.removes) await dropAbout(kind.removes(payload));
  // A pass has just started: the holder's changes already waiting go in with it.
  if (result && result.pass && Number.isInteger(result.pass.holderId)) {
    try {
      await takeIntoPass(result.pass.holderId);
    } catch (err) {
      // The pass stands; anything not taken in simply keeps waiting.
      console.error('Taking waiting changes into a pass failed:', err.message);
    }
  }
  return result;
}

// A change from Adjust budget or Spread is a move by amounts ("Dining +$50
// from Other"). If one of its budgets has moved since it was asked (often by
// another change of the same person's approved first), it keeps the same
// moves from where things stand now, rather than failing as out of date. A
// month plan sets whole amounts, so it is left as it is (and is dropped if
// out of date). A move that would leave a budget below $0 is refused later.
async function rebase(kind, payload) {
  if (kind !== 'budget_plan' || !payload || payload.plan || !Array.isArray(payload.lines)) return payload;
  const ids = payload.lines.map((l) => l.id).filter(Number.isInteger);
  const { rows } = await pool.query('SELECT id, budget FROM budgets WHERE id = ANY($1::int[])', [ids]);
  const now = Object.fromEntries(rows.map((r) => [r.id, Number(r.budget)]));
  const lines = payload.lines.map((l) => {
    const cur = now[l.id];
    if (cur === undefined || l.was === undefined || l.was === cur) return l;
    // Hand-chosen shares were for the old amount: the split is fitted again.
    return { id: l.id, budget: cur + (l.budget - l.was), was: cur };
  });
  let plannedSavings = payload.plannedSavings;
  if (plannedSavings && plannedSavings.was !== undefined) {
    const { rows: s } = await pool.query('SELECT planned_savings FROM household_settings WHERE id = 1');
    const cur = Number(s[0].planned_savings);
    if (plannedSavings.was !== cur) {
      plannedSavings = { value: cur + (plannedSavings.value - plannedSavings.was), was: cur };
    }
  }
  return { ...payload, lines, plannedSavings };
}

// When a pass starts (asked for or offered), the holder's own changes to
// budgets and planned savings that were waiting for an OK are saved as if
// made with the pass, oldest first, so the others see each one under "Made
// with Hyunsok's pass" and can Suggest. Each is checked again against today's
// amounts; one that can no longer be made is dropped, as on approval.
async function takeIntoPass(holderId) {
  const pass = await passes.activePass(pool, holderId);
  if (!pass) return;
  const { rows } = await pool.query(
    `SELECT id FROM change_requests
     WHERE asked_by = $1 AND status = 'waiting' AND kind = ANY($2::text[])
     ORDER BY created_at, id`,
    [holderId, [...PASS_KINDS]]
  );
  for (const { id } of rows) {
    const { rows: claimed } = await pool.query(
      `UPDATE change_requests SET status = 'applying', decided_at = now()
       WHERE id = $1 AND status = 'waiting' RETURNING kind, payload`,
      [id]
    );
    if (claimed.length === 0) continue; // answered in the meantime
    const { kind, payload } = claimed[0];
    try {
      const info = await KINDS[kind].check(await rebase(kind, payload), holderId);
      const kept = info.payload || payload;
      await KINDS[kind].apply(kept, holderId);
      await pool.query(
        `UPDATE change_requests
         SET status = 'approved', decided_at = now(), pass_id = $2,
             title = $3, detail = $4, lines = $5, payload = $6
         WHERE id = $1`,
        [id, pass.id, info.title, info.detail || '', JSON.stringify(info.lines || []), JSON.stringify(kept)]
      );
    } catch (err) {
      if (err.status && err.status < 500) {
        await pool.query("UPDATE change_requests SET status = 'dropped', decided_at = now() WHERE id = $1", [id]);
      } else {
        await pool.query(
          "UPDATE change_requests SET status = 'waiting', decided_at = NULL WHERE id = $1 AND status = 'applying'",
          [id]
        );
        throw err;
      }
    }
  }
}

async function dropAbout(tags) {
  if (!tags || tags.length === 0) return;
  await pool.query(
    `UPDATE change_requests SET status = 'dropped', decided_at = now()
     WHERE status = 'waiting' AND about && $1::text[]`,
    [tags]
  );
}

// ---------- Answering ----------

// Applies a request once everyone who still counts has said yes. Only one
// caller can claim it, so it is never applied twice. Returns 'approved',
// 'dropped' (it could no longer be made), or null (still waiting).
async function finishIfAgreed(id) {
  const { rows } = await pool.query(
    `UPDATE change_requests r SET status = 'applying', decided_at = now()
     WHERE r.id = $1 AND r.status = 'waiting' AND NOT EXISTS (${NOT_YET_AGREED})
     RETURNING r.kind, r.payload, r.asked_by`,
    [id]
  );
  if (rows.length === 0) return null;
  const { kind, payload, asked_by: askedBy } = rows[0];
  try {
    if (!KINDS[kind]) throw httpError(400, 'This kind of change is no longer made');
    await applyNow(KINDS[kind], await rebase(kind, payload), askedBy);
    await pool.query("UPDATE change_requests SET status = 'approved', decided_at = now() WHERE id = $1", [id]);
    return 'approved';
  } catch (err) {
    if (err.status && err.status < 500) {
      await pool.query("UPDATE change_requests SET status = 'dropped', decided_at = now() WHERE id = $1", [id]);
      return 'dropped';
    }
    // Something went wrong on our side: it waits again, and the next tap retries.
    await pool.query(
      "UPDATE change_requests SET status = 'waiting', decided_at = NULL WHERE id = $1 AND status = 'applying'",
      [id]
    );
    throw err;
  }
}

async function answer(id, userId, value) {
  checkUser(userId);
  checkId(id);
  await tidy({ finish: false });
  await inTransaction(async (client) => {
    const { rows } = await client.query('SELECT status FROM change_requests WHERE id = $1 FOR UPDATE', [id]);
    if (rows.length === 0) throw httpError(404, 'That request does not exist');
    if (rows[0].status !== 'waiting') throw httpError(409, 'That request is no longer waiting');
    // Saying yes twice is fine; changing an answer is not.
    const { rowCount } = await client.query(
      `UPDATE change_request_answers a SET answer = $3, answered_at = COALESCE(a.answered_at, now())
       FROM users w
       WHERE a.request_id = $1 AND a.user_id = $2 AND w.id = a.user_id
         AND (a.answer IS NULL OR a.answer = $3) AND ${STILL_COUNTS}`,
      [id, userId, value]
    );
    if (rowCount === 0) throw httpError(403, 'This request is not waiting for you');
    if (value === 'decline') {
      await client.query(
        "UPDATE change_requests SET status = 'declined', decided_at = now() WHERE id = $1",
        [id]
      );
    }
  });
}

async function approve(id, userId) {
  await answer(id, userId, 'approve');
  return { id, status: (await finishIfAgreed(id)) || 'waiting' };
}

async function decline(id, userId) {
  await answer(id, userId, 'decline');
  return { id, status: 'declined' };
}

// Edit and send back: an approver answers a plan, or a pass asked for, with
// changes of their own. body for a plan: { lines, plannedSavings, totalChange };
// for a pass: { until }. Returns { id, status: 'countered', request }.
async function counter(id, userId, body = {}) {
  checkUser(userId);
  checkId(id);
  await tidy({ finish: false });
  const { rows } = await pool.query(
    `SELECT r.id, r.kind, r.status, r.payload, r.lines, r.asked_by,
            EXISTS (SELECT 1 FROM change_request_answers a JOIN users w ON w.id = a.user_id
                    WHERE a.request_id = r.id AND a.user_id = $2 AND a.answer IS NULL AND ${STILL_COUNTS}) AS for_me
     FROM change_requests r WHERE r.id = $1`,
    [id, userId]
  );
  if (rows.length === 0) throw httpError(404, 'That request does not exist');
  const r = rows[0];
  if (r.status !== 'waiting') throw httpError(409, 'That request is no longer waiting');
  if (!r.for_me) throw httpError(403, 'This request is not waiting for you');

  let kindName;
  let payload;
  if (r.kind === 'budget_plan') {
    kindName = 'budget_plan';
    payload = {
      plan: r.payload.plan === true,
      main: r.payload.main,
      lines: body.lines,
      plannedSavings: body.plannedSavings,
      totalChange: body.totalChange === undefined ? 0 : body.totalChange,
      asked: Object.fromEntries((r.lines || []).map((l) => [l.tag, l.now])),
      counterOf: id,
    };
  } else if (r.kind === 'pass') {
    kindName = 'pass_grant';
    payload = { holderId: r.asked_by, until: body.until, suggested: true, asked: r.payload.until, counterOf: id };
  } else {
    throw httpError(400, 'This request cannot be sent back with changes');
  }
  // Test-run before anything changes, so a broken edit leaves the request as it was.
  const info = await KINDS[kindName].check(payload, userId);
  if (info.needsOk === false) throw httpError(400, 'Nothing would change');

  const { rowCount } = await pool.query(
    `UPDATE change_requests SET status = 'countered', decided_at = now() WHERE id = $1 AND status = 'waiting'`,
    [id]
  );
  if (rowCount === 0) throw httpError(409, 'That request is no longer waiting');
  return { id, status: 'countered', request: await store(kindName, payload, info, userId) };
}

// The person who asked takes a waiting request back.
async function cancel(id, userId) {
  checkUser(userId);
  checkId(id);
  const { rowCount } = await pool.query(
    `UPDATE change_requests SET status = 'cancelled', decided_at = now()
     WHERE id = $1 AND asked_by = $2 AND status = 'waiting'`,
    [id, userId]
  );
  if (rowCount === 0) throw httpError(409, 'That request is no longer waiting');
  return { id, status: 'cancelled' };
}

// Got it, on a declined request: it leaves the list.
async function markSeen(id, userId) {
  checkUser(userId);
  checkId(id);
  await pool.query(
    `UPDATE change_requests SET seen_at = now()
     WHERE id = $1 AND asked_by = $2 AND status = 'declined' AND seen_at IS NULL`,
    [id, userId]
  );
  return { id, seen: true };
}

// ---------- Reading ----------

// Lapses requests from a month that has ended, drops those from someone who
// left or is no longer an approver, and applies any that everyone who still
// counts has agreed to (for example after the last approver unticked themselves).
async function tidy({ finish = true } = {}) {
  await pool.query(
    `UPDATE change_requests r SET status = 'lapsed', decided_at = now()
     FROM household_settings s
     WHERE s.id = 1 AND r.status = 'waiting'
       AND r.month < date_trunc('month', now() AT TIME ZONE s.time_zone)::date`
  );
  await pool.query(
    `UPDATE change_requests r SET status = 'dropped', decided_at = now()
     FROM users u
     WHERE u.id = r.asked_by AND r.status = 'waiting'
       AND (u.left_at IS NOT NULL OR u.role <> 'approver')`
  );
  await refreshWaiting();
  if (!finish) return;
  const { rows } = await pool.query(
    `SELECT r.id FROM change_requests r WHERE r.status = 'waiting' AND NOT EXISTS (${NOT_YET_AGREED})`
  );
  for (const r of rows) {
    try {
      await finishIfAgreed(r.id);
    } catch (err) {
      console.error(`Applying request ${r.id} failed:`, err.message);
    }
  }
}

// Waiting budget changes are checked again against today's budgets, so what
// the card says is what approving would do: a move made from amounts that
// have since changed shows (and makes) the same move from where things stand
// now (rebase); one that could no longer be made, such as a budget going
// below $0 or an out-of-date month plan, is dropped and leaves the lists.
// JSON with keys in a fixed order, to compare with what the database gives back.
const canon = (v) =>
  Array.isArray(v) ? `[${v.map(canon).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`
  : JSON.stringify(v);

async function refreshWaiting() {
  const { rows } = await pool.query(
    `SELECT id, kind, payload, asked_by, title, detail, lines FROM change_requests
     WHERE status = 'waiting' AND kind = 'budget_plan'`
  );
  for (const r of rows) {
    try {
      const info = await KINDS[r.kind].check(await rebase(r.kind, r.payload), r.asked_by);
      if (info.needsOk === false) throw httpError(400, 'Nothing would change');
      const lines = JSON.stringify(info.lines || []);
      if (info.title !== r.title || (info.detail || '') !== r.detail || canon(info.lines || []) !== canon(r.lines || [])) {
        await pool.query(
          `UPDATE change_requests SET title = $2, detail = $3, lines = $4, payload = $5
           WHERE id = $1 AND status = 'waiting'`,
          [r.id, info.title, info.detail || '', lines, JSON.stringify(info.payload || r.payload)]
        );
      }
    } catch (err) {
      if (err.status && err.status < 500) {
        await pool.query(
          "UPDATE change_requests SET status = 'dropped', decided_at = now() WHERE id = $1 AND status = 'waiting'",
          [r.id]
        );
      } else {
        console.error(`Checking request ${r.id} again failed:`, err.message);
      }
    }
  }
}

// Requests with who asked, who is still to answer, and who declined.
// $1 is the person reading; more conditions use $2 on.
async function readRequests(userId, where, params = []) {
  const { rows } = await pool.query(
    `SELECT r.id, r.kind, r.title, r.detail, r.payload, r.about, r.status, r.lines,
            to_char(r.month, 'YYYY-MM-DD') AS month, r.created_at,
            r.asked_by, u.name AS asked_by_name,
            COALESCE(array_agg(w.name ORDER BY w.id)
              FILTER (WHERE a.answer IS NULL AND ${STILL_COUNTS}), '{}') AS waiting_for,
            COALESCE(array_agg(w.name ORDER BY w.id)
              FILTER (WHERE a.answer = 'decline'), '{}') AS declined_by,
            COALESCE(bool_or(a.user_id = $1 AND a.answer IS NULL AND ${STILL_COUNTS}), false) AS for_me
     FROM change_requests r
     JOIN users u ON u.id = r.asked_by
     LEFT JOIN change_request_answers a ON a.request_id = r.id
     LEFT JOIN users w ON w.id = a.user_id
     WHERE ${where}
     GROUP BY r.id, u.name
     ORDER BY r.created_at, r.id`,
    [userId, ...params]
  );
  return rows;
}

function shape(r) {
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    detail: r.detail,
    payload: r.payload,
    about: r.about,
    lines: r.lines || [],
    status: r.status,
    month: r.month,
    createdAt: r.created_at,
    askedBy: { id: r.asked_by, name: r.asked_by_name },
    waitingFor: r.waiting_for,
    declinedBy: r.declined_by,
  };
}

// The Requests sheet for one person:
//   forYou    waiting for this person's OK
//   yours     this person's own requests, still waiting for someone
//   declined  this person's requests that were declined, until Got it
//   passes    { others, mine } (passes.js listFor)
//   gifts     { received, reactions } (splits.js listGifts)
async function listRequests(userId) {
  checkUser(userId);
  await tidy();
  const rows = await readRequests(
    userId,
    `r.status = 'waiting' OR (r.status = 'declined' AND r.asked_by = $1 AND r.seen_at IS NULL)`
  );
  return {
    forYou: rows.filter((r) => r.status === 'waiting' && r.for_me).map(shape),
    yours: rows.filter((r) => r.status === 'waiting' && r.asked_by === userId).map(shape),
    declined: rows.filter((r) => r.status === 'declined').map(shape),
    passes: await passes.listFor(userId),
    gifts: await splits.listGifts(userId),
  };
}

module.exports = {
  changeOrAsk, listRequests, approve, decline, counter, cancel, markSeen,
  endPass: (id, userId) => passes.end(id, checkUser(userId)),
  passSeen: (id, userId) => passes.markSeen(id, checkUser(userId)),
  // for checks
  _approversToAsk: (userId) => approversToAsk(pool, userId),
  _tidy: tidy,
};
