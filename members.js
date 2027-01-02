// members.js
// The people in the household: changing a role, who must approve, removing
// someone, and leaving.
//
// Asking and agreeing is in requests.js; these functions make the change.
// A household always keeps at least one approver. Someone who leaves keeps
// their row, so the charges, budgets and closed months they were part of stay
// as they are; only their way in and their cards end.

const pool = require('./db');
const cards = require('./cards');
const assistants = require('./assistants');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function inTransaction(dryRun, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Everyone with a sign-in, held until the change is made, so two changes at
// the same moment cannot leave the household without an approver.
async function everyone(db) {
  const { rows } = await db.query(
    `SELECT id, name, role, approval_needed FROM users
     WHERE left_at IS NULL AND email IS NOT NULL ORDER BY id FOR UPDATE`
  );
  return rows;
}

function find(people, id) {
  const person = people.find((p) => p.id === id);
  if (!person) throw httpError(404, 'That person is not in the household');
  return person;
}

function keepAnApprover(people, without) {
  if (!people.some((p) => p.role === 'approver' && p.id !== without)) {
    throw httpError(409, 'The household needs at least one approver');
  }
}

// A new approver starts ticked under Approvals; a viewer approves nothing.
async function setRole(id, role, { dryRun = false } = {}) {
  if (!['approver', 'viewer'].includes(role)) throw httpError(400, 'Choose approver or view only');
  return inTransaction(dryRun, async (db) => {
    const people = await everyone(db);
    const person = find(people, id);
    if (role === 'viewer') keepAnApprover(people, id);
    if (person.role !== role) {
      await db.query('UPDATE users SET role = $2, approval_needed = $3 WHERE id = $1', [id, role, role === 'approver']);
      if (role === 'viewer') await endWhatApproversHold(db, id);
    }
    return { id, name: person.name, role, was: person.role };
  });
}

// What only an approver can have: a pass, and codes shared with others.
async function endWhatApproversHold(db, id) {
  await db.query('UPDATE passes SET ended_at = now() WHERE holder_id = $1 AND ended_at IS NULL', [id]);
  await db.query(
    'UPDATE invites SET cancelled_at = now() WHERE created_by = $1 AND used_at IS NULL AND cancelled_at IS NULL', [id]);
  await db.query(
    'UPDATE password_codes SET cancelled_at = now() WHERE created_by = $1 AND used_at IS NULL AND cancelled_at IS NULL', [id]);
}

// Who must agree to changes: the approvers in ids.
async function setApprovals(ids, { dryRun = false } = {}) {
  if (!Array.isArray(ids) || ids.length > 60 || !ids.every(Number.isInteger)) {
    throw httpError(400, 'ids must be a list of people');
  }
  return inTransaction(dryRun, async (db) => {
    const approvers = (await everyone(db)).filter((p) => p.role === 'approver');
    for (const id of ids) {
      if (!approvers.some((p) => p.id === id)) throw httpError(400, 'Only approvers can be chosen');
    }
    await db.query('UPDATE users SET approval_needed = (id = ANY($1::int[])) WHERE id = ANY($2::int[])', [
      ids, approvers.map((p) => p.id),
    ]);
    return { ids, approvers };
  });
}

// Removed by the others, or leaving. Their sign-ins end, their cards stop
// updating, and the charges so far stay, unless keepCharges is false. Deleting
// them is for the person whose cards they are to agree to: they are leaving, or
// they are an approver and must OK being removed. A viewer has no say, so a
// viewer's charges are never deleted by someone else.
async function takeOut(id, { keepCharges = true, by = id, dryRun = false } = {}) {
  const out = await inTransaction(dryRun, async (db) => {
    const people = await everyone(db);
    const person = find(people, id);
    keepAnApprover(people, id);
    if (!keepCharges && by !== id && person.role !== 'approver') {
      throw httpError(400, `${person.name} is view only, so the charges stay`);
    }
    const charges = await cards.countPersonsCharges(db, id);
    const connections = await cards.removePersonsCards(db, id, { keepCharges });
    await endWhatApproversHold(db, id);
    await db.query('UPDATE sessions SET ended_at = now() WHERE user_id = $1 AND ended_at IS NULL', [id]);
    await assistants.endPersons(db, id);
    await db.query(
      'UPDATE password_codes SET cancelled_at = now() WHERE user_id = $1 AND used_at IS NULL AND cancelled_at IS NULL', [id]);
    // New charges on someone else's card no longer go to them.
    await db.query('UPDATE accounts SET default_split_user_id = NULL WHERE default_split_user_id = $1', [id]);
    // The email is let go, so they can join again with a code.
    await db.query(
      `UPDATE users SET left_at = now(), email = NULL, password_hash = NULL, approval_needed = false WHERE id = $1`, [id]);
    return { id, name: person.name, connections, charges };
  });
  // Ending access at Plaid: after the change is kept. One that cannot be
  // reached now is tried again at the next fetch.
  if (!dryRun) for (const c of out.connections) await cards.disconnectIfEmpty(c).catch(() => {});
  return { id: out.id, name: out.name, cards: out.connections.length, charges: out.charges };
}

// What the sheet for leaving or removing shows: how many charges came from this
// person's cards, and whether the one asking may have them deleted too.
async function chargesOf(id, askedBy) {
  const { rows } = await pool.query('SELECT role FROM users WHERE id = $1 AND left_at IS NULL', [id]);
  if (!rows.length) throw httpError(404, 'That person is not in the household');
  return { charges: await cards.countPersonsCharges(pool, id), canRemove: id === askedBy || rows[0].role === 'approver' };
}

module.exports = { setRole, setApprovals, takeOut, chargesOf };
