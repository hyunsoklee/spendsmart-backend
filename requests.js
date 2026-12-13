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

const pool = require('./db');
const KINDS = require('./requestKinds');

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

  if ((await approversToAsk(pool, userId)).length > 0) {
    const info = await kind.check(payload, userId);
    if (info.needsOk !== false) {
      return { waiting: true, request: await store(kindName, payload, info, userId) };
    }
  }
  return { waiting: false, result: await applyNow(kind, payload, userId) };
}

async function store(kindName, payload, info, userId) {
  const id = await inTransaction(async (client) => {
    const askNow = await approversToAsk(client, userId);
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
      `INSERT INTO change_requests (kind, replace_key, about, payload, title, detail, month, asked_by)
       SELECT $1, $2, $3, $4, $5, $6, date_trunc('month', now() AT TIME ZONE s.time_zone)::date, $7
       FROM household_settings s WHERE s.id = 1
       RETURNING id`,
      [kindName, info.key, info.about || [], JSON.stringify(payload), info.title, info.detail || '', userId]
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
  return result;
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
    await applyNow(KINDS[kind], payload, askedBy);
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

// Requests with who asked, who is still to answer, and who declined.
// $1 is the person reading; more conditions use $2 on.
async function readRequests(userId, where, params = []) {
  const { rows } = await pool.query(
    `SELECT r.id, r.kind, r.title, r.detail, r.payload, r.about, r.status,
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
  };
}

module.exports = {
  changeOrAsk, listRequests, approve, decline, cancel, markSeen,
  // for checks
  _approversToAsk: (userId) => approversToAsk(pool, userId),
  _tidy: tidy,
};
