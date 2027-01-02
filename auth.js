// auth.js
// Accounts, signing in, and invite codes.
//
// Passwords are kept only as scrypt hashes. Signing in gives the phone a long
// random key; only a SHA-256 hash of that key is stored, so the database never
// holds anything that could be used to sign in. Passwords and keys are never
// logged or sent back in an error.
//
// A rehearsal (dryRun) does everything and then undoes it, so the answer is
// real but nothing is kept.

const crypto = require('crypto');
const { promisify } = require('util');
const pool = require('./db');

const scrypt = promisify(crypto.scrypt);

const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const HASH_BYTES = 64;
const NAME_MAX = 50;
const EMAIL_MAX = 254;
const PASSWORD_MIN = 10;
const PASSWORD_MAX = 200;

// Invite codes: no 0/O or 1/I, so a code read out loud cannot be misheard.
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;

// Wrong tries: at most 10 in 15 minutes, per kind and per address. A try is
// counted before it is checked, so many at once cannot slip past the limit.
const TRY_WINDOW_MS = 15 * 60 * 1000;
const TRY_LIMIT = 10;
const failures = new Map();

const HAS_ACCOUNT = 'This household already has an account. Sign in, or join with a code.';

function httpError(status, message, code = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

async function inTransaction(dryRun, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return { ...result, dryRun: Boolean(dryRun) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    // The same email already belongs to someone.
    if (err.code === '23505') throw httpError(409, 'That email is already in use');
    throw err;
  } finally {
    client.release();
  }
}

// ---------- Checking what people type ----------

function cleanName(name) {
  const clean = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > NAME_MAX) throw httpError(400, 'Enter a name of up to 50 characters');
  return clean;
}

// Optional: only its first letter is shown, on the account circle.
function cleanLastName(lastName) {
  const clean = String(lastName == null ? '' : lastName).replace(/\s+/g, ' ').trim();
  if (clean.length > NAME_MAX) throw httpError(400, 'Enter a last name of up to 50 characters');
  return clean || null;
}

function cleanEmail(email) {
  const clean = String(email == null ? '' : email).trim().toLowerCase();
  if (clean.length > EMAIL_MAX || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) {
    throw httpError(400, 'Enter a valid email');
  }
  return clean;
}

function checkPassword(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw httpError(400, 'Use at least 10 characters');
  }
  return password;
}

function cleanCode(code) {
  return String(code == null ? '' : code).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function checkRole(role) {
  if (role !== 'approver' && role !== 'viewer') throw httpError(400, 'Choose Approver or View only');
  return role;
}

// ---------- Passwords and keys ----------

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, HASH_BYTES, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltText, hashText] = parts;
  const expected = Buffer.from(hashText, 'base64');
  const actual = await scrypt(String(password), Buffer.from(saltText, 'base64'), expected.length, {
    N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
  });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// When an email is unknown, a made-up hash is still checked, so the answer
// takes as long as for a known email and reveals nothing.
let dummyHash = null;
async function checkUnknown(password) {
  if (!dummyHash) dummyHash = await hashPassword(crypto.randomBytes(16).toString('hex'));
  await verifyPassword(password, dummyHash);
  return false;
}

function hashKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

async function startSession(db, userId) {
  const key = crypto.randomBytes(32).toString('base64url');
  await db.query('INSERT INTO sessions (user_id, key_hash) VALUES ($1, $2)', [userId, hashKey(key)]);
  return key;
}

function newCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)];
  return code;
}

// ---------- Wrong tries ----------

function triesKey(kind, who) {
  return `${kind}:${who || 'unknown'}`;
}

// Forget entries whose 15 minutes are over, so the list cannot keep growing.
function forgetOldTries() {
  const now = Date.now();
  for (const [key, entry] of failures) {
    if (now - entry.first >= TRY_WINDOW_MS) failures.delete(key);
  }
}

function takeTry(kind, who) {
  if (failures.size > 1000) forgetOldTries();
  const key = triesKey(kind, who);
  const entry = failures.get(key);
  if (!entry || Date.now() - entry.first >= TRY_WINDOW_MS) {
    failures.set(key, { first: Date.now(), count: 1 });
    return;
  }
  if (entry.count >= TRY_LIMIT) throw httpError(429, 'Too many tries. Try again in 15 minutes.');
  entry.count += 1;
}

// The try was not a wrong one after all.
function giveTryBack(kind, who) {
  const key = triesKey(kind, who);
  const entry = failures.get(key);
  if (!entry) return;
  entry.count -= 1;
  if (entry.count <= 0) failures.delete(key);
}

function clearFailures(kind, who) {
  failures.delete(triesKey(kind, who));
}

function publicUser(row) {
  return { id: row.id, name: row.name, lastName: row.last_name || null, email: row.email, role: row.role };
}

// ---------- Creating an account, signing in, joining ----------

// The first account. It takes over the household's first person without an
// email (user 1, Hyun), so every charge, split and saving stays theirs.
async function createAccount({ name, lastName, email, password, dryRun = false } = {}) {
  const cleanedName = cleanName(name);
  const cleanedLastName = cleanLastName(lastName);
  const cleanedEmail = cleanEmail(email);
  checkPassword(password);
  // Checked first, so this cannot be used to keep the backend busy hashing.
  const { rows: already } = await pool.query('SELECT 1 FROM users WHERE email IS NOT NULL LIMIT 1');
  if (already.length) throw httpError(409, HAS_ACCOUNT);
  const hash = await hashPassword(password);

  return inTransaction(dryRun, async (db) => {
    const { rows: taken } = await db.query('SELECT 1 FROM users WHERE email IS NOT NULL LIMIT 1');
    if (taken.length) {
      throw httpError(409, HAS_ACCOUNT);
    }
    const user = await claimPerson(db, { name: cleanedName, lastName: cleanedLastName, email: cleanedEmail, hash, role: 'approver' });
    const key = await startSession(db, user.id);
    return { user: publicUser(user), key };
  });
}

// A new person starts from now: months that closed before they came count as
// seen, so they are not greeted with an old month's sheet.
async function claimPerson(db, person) {
  const user = await claimPlace(db, person);
  await db.query(
    `INSERT INTO month_close_seen (month, user_id)
     SELECT month, $1 FROM month_closes
     ON CONFLICT DO NOTHING`,
    [user.id]
  );
  return user;
}

// Takes over the first person in the household without an email, or adds a new one.
async function claimPlace(db, { name, lastName, email, hash, role }) {
  const { rows: open } = await db.query(
    'SELECT id FROM users WHERE email IS NULL AND left_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE'
  );
  const values = [name, email, hash, role, role === 'approver', lastName];
  if (open.length) {
    const { rows } = await db.query(
      `UPDATE users SET name = $1, email = $2, password_hash = $3, role = $4, approval_needed = $5, last_name = $6
       WHERE id = $7 RETURNING id, name, last_name, email, role`,
      [...values, open[0].id]
    );
    return rows[0];
  }
  const { rows } = await db.query(
    `INSERT INTO users (name, email, password_hash, role, approval_needed, last_name)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, last_name, email, role`,
    values
  );
  return rows[0];
}

async function signIn({ email, password, from } = {}) {
  takeTry('signin', from);
  let cleanedEmail = null;
  try { cleanedEmail = cleanEmail(email); } catch (_) { /* treated as a wrong try below */ }

  const { rows } = cleanedEmail
    ? await pool.query(
        'SELECT id, name, last_name, email, role, password_hash FROM users WHERE lower(email) = $1 AND left_at IS NULL',
        [cleanedEmail]
      )
    : { rows: [] };
  const ok = rows.length
    ? await verifyPassword(password, rows[0].password_hash)
    : await checkUnknown(password);

  if (!ok) throw httpError(401, 'Email or password does not match');
  clearFailures('signin', from);
  const key = await startSession(pool, rows[0].id);
  return { user: publicUser(rows[0]), key };
}

// Joining with an invite code. The role comes from the invite.
async function join({ code, name, lastName, email, password, from, dryRun = false } = {}) {
  const cleanedCode = cleanCode(code);
  const cleanedName = cleanName(name);
  const cleanedLastName = cleanLastName(lastName);
  const cleanedEmail = cleanEmail(email);
  checkPassword(password);
  takeTry('join', from);
  let wrongCode = false;

  try {
    const hash = await hashPassword(password);
    return await inTransaction(dryRun, async (db) => {
      const { rows: invites } = cleanedCode.length === CODE_LENGTH
        ? await db.query(
            `SELECT i.id, i.role FROM invites i
             JOIN users u ON u.id = i.created_by AND u.left_at IS NULL
             WHERE i.code = $1 AND i.used_at IS NULL AND i.cancelled_at IS NULL AND i.expires_at > now()
             FOR UPDATE OF i`,
            [cleanedCode]
          )
        : { rows: [] };
      if (!invites.length) {
        wrongCode = true;
        throw httpError(404, 'That code does not work. Ask for a new one.');
      }
      const invite = invites[0];
      const user = await claimPerson(db, { name: cleanedName, lastName: cleanedLastName, email: cleanedEmail, hash, role: invite.role });
      await db.query('UPDATE invites SET used_by = $1, used_at = now() WHERE id = $2', [user.id, invite.id]);
      clearFailures('join', from);
      const key = await startSession(db, user.id);
      return { user: publicUser(user), key };
    });
  } catch (err) {
    // Only a wrong code counts. An email already in use, say, does not.
    if (!wrongCode) giveTryBack('join', from);
    throw err;
  }
}

async function signOut(key) {
  if (!key) return { signedOut: false };
  await pool.query('UPDATE sessions SET ended_at = now() WHERE key_hash = $1 AND ended_at IS NULL', [hashKey(key)]);
  return { signedOut: true };
}

// Who a key belongs to, or null. Notes the last use at most once an hour.
async function whoIsAsking(key) {
  if (!key) return null;
  const { rows } = await pool.query(
    `SELECT s.id AS session_id, u.id, u.name, u.last_name, u.email, u.role
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.key_hash = $1 AND s.ended_at IS NULL AND u.left_at IS NULL`,
    [hashKey(key)]
  );
  if (!rows.length) return null;
  await pool.query(
    `UPDATE sessions SET last_used_at = now() WHERE id = $1 AND last_used_at < now() - interval '1 hour'`,
    [rows[0].session_id]
  );
  return publicUser(rows[0]);
}

function keyFrom(req) {
  const header = req.get('Authorization') || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

// Paths under /api answered without a sign-in key: the Mac-only link page
// (guarded by its own check) and the health check, which shows no data.
// Creating an account, signing in and joining are answered before this runs.
function openWithoutKey(path) {
  return path === '/health' || path === '/link' || path.startsWith('/link/');
}

// Works out who is asking. Every other request needs a valid sign-in key.
async function identify(req, res, next) {
  try {
    const key = keyFrom(req);
    req.user = null;
    if (!key) {
      if (openWithoutKey(req.path)) return next();
      return res.status(401).json({ error: 'Signed out', code: 'signed_out' });
    }
    const user = await whoIsAsking(key);
    if (!user) return res.status(401).json({ error: 'Signed out', code: 'signed_out' });
    req.user = user;
    req.sessionKey = key;
    next();
  } catch (err) {
    console.error('Working out who is asking failed:', err.message);
    res.status(500).json({ error: 'Something went wrong' });
  }
}

// ---------- Invites ----------

// A new code. Any earlier open code from the same person stops working.
async function createInvite(userId, { role, agreed = false, dryRun = false } = {}) {
  checkRole(role);
  return inTransaction(dryRun, async (db) => {
    const { rows: me } = await db.query(
      "SELECT id FROM users WHERE id = $1 AND role = 'approver' AND left_at IS NULL",
      [userId]
    );
    if (!me.length) throw httpError(403, 'Only approvers can invite');

    // Adding a second approver needs no OK. After that, the other approvers
    // must agree first (the invite_approver request, which sets agreed).
    if (role === 'approver' && !agreed) {
      const { rows: others } = await db.query(
        `SELECT 1 FROM users
         WHERE id <> $1 AND role = 'approver' AND email IS NOT NULL AND left_at IS NULL LIMIT 1`,
        [userId]
      );
      if (others.length) {
        throw httpError(409, 'Adding another approver needs the other approvers to agree');
      }
    }

    // A new code replaces this person's last one for the same role.
    await db.query(
      'UPDATE invites SET cancelled_at = now() WHERE created_by = $1 AND role = $2 AND used_at IS NULL AND cancelled_at IS NULL',
      [userId, role]
    );
    let code = null;
    for (let i = 0; i < 5 && !code; i++) {
      const candidate = newCode();
      const { rows: clash } = await db.query(
        'SELECT 1 FROM invites WHERE code = $1 AND used_at IS NULL AND cancelled_at IS NULL',
        [candidate]
      );
      if (!clash.length) code = candidate;
    }
    if (!code) throw httpError(503, 'Could not make a code. Try again.');

    const { rows } = await db.query(
      'INSERT INTO invites (code, role, created_by) VALUES ($1, $2, $3) RETURNING code, role, expires_at',
      [code, role, userId]
    );
    return { invite: { code: rows[0].code, role: rows[0].role, expiresAt: rows[0].expires_at } };
  });
}

// The codes this person shared that still work, newest first, at most one for
// each role. invite: the newest, for the app before December 31.
async function currentInvite(userId) {
  const { rows } = await pool.query(
    `SELECT code, role, expires_at FROM invites
     WHERE created_by = $1 AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > now()
     ORDER BY id DESC`,
    [userId]
  );
  const invites = rows.map((r) => ({ code: r.code, role: r.role, expiresAt: r.expires_at }));
  return { invite: invites[0] || null, invites };
}

// ---------- The household and your own account ----------

async function listHousehold() {
  const { rows } = await pool.query(
    `SELECT id, name, role, approval_needed, email IS NOT NULL AS joined
     FROM users WHERE left_at IS NULL ORDER BY id`
  );
  return {
    people: rows.map((r) => ({
      id: r.id, name: r.name, role: r.role, approvalNeeded: r.approval_needed, joined: r.joined,
    })),
  };
}

// Without a lastName field (the app before the new look) the last name stays.
async function changeName(userId, { name, lastName } = {}) {
  const cleaned = cleanName(name);
  const { rows } = await pool.query(
    `UPDATE users SET name = $1, last_name = CASE WHEN $3 THEN $4 ELSE last_name END
     WHERE id = $2 AND left_at IS NULL RETURNING id, name, last_name, email, role`,
    [cleaned, userId, lastName !== undefined, cleanLastName(lastName)]
  );
  if (!rows.length) throw httpError(404, 'That person is not in the household');
  return { user: publicUser(rows[0]) };
}

async function checkOwnPassword(userId, password) {
  takeTry('password', userId);
  const { rows } = await pool.query(
    'SELECT password_hash FROM users WHERE id = $1 AND left_at IS NULL',
    [userId]
  );
  if (!rows.length || !(await verifyPassword(password, rows[0].password_hash))) {
    throw httpError(401, 'Password does not match');
  }
  clearFailures('password', userId);
}

async function changeEmail(userId, { email, password } = {}) {
  const cleaned = cleanEmail(email);
  await checkOwnPassword(userId, password);
  return inTransaction(false, async (db) => {
    const { rows } = await db.query(
      'UPDATE users SET email = $1 WHERE id = $2 RETURNING id, name, last_name, email, role',
      [cleaned, userId]
    );
    return { user: publicUser(rows[0]) };
  });
}

// A new password signs out every other phone; this one stays signed in.
async function changePassword(userId, { currentPassword, newPassword, currentKey } = {}) {
  checkPassword(newPassword);
  await checkOwnPassword(userId, currentPassword);
  const hash = await hashPassword(newPassword);
  return inTransaction(false, async (db) => {
    await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, userId]);
    await db.query(
      'UPDATE sessions SET ended_at = now() WHERE user_id = $1 AND ended_at IS NULL AND key_hash <> $2',
      [userId, hashKey(currentKey || '')]
    );
    return { changed: true };
  });
}

// ---------- A forgotten password ----------

// A code for someone in the household who cannot sign in, made by another
// approver on their own phone. Shown once; only its hash is kept.
async function createPasswordCode(userId, forId) {
  if (forId === userId) throw httpError(400, 'Change your own password under You');
  return inTransaction(false, async (db) => {
    const { rows: me } = await db.query(
      "SELECT 1 FROM users WHERE id = $1 AND role = 'approver' AND left_at IS NULL", [userId]);
    if (!me.length) throw httpError(403, 'Only approvers can make a code');
    const { rows: them } = await db.query(
      'SELECT 1 FROM users WHERE id = $1 AND left_at IS NULL AND email IS NOT NULL', [forId]);
    if (!them.length) throw httpError(404, 'That person is not in the household');
    await db.query(
      'UPDATE password_codes SET cancelled_at = now() WHERE user_id = $1 AND used_at IS NULL AND cancelled_at IS NULL', [forId]);
    const code = newCode();
    await db.query('INSERT INTO password_codes (user_id, code_hash, created_by) VALUES ($1, $2, $3)', [forId, hashKey(code), userId]);
    return { code };
  });
}

// Email, the code and a new password. Every other phone signed in as this
// person is signed out, so a code used by someone else does not go unnoticed.
async function resetPassword({ email, code, password, from } = {}) {
  const WRONG = 'That email and code do not match. Ask for a new code.';
  checkPassword(password);
  takeTry('reset', from);
  let cleanedEmail = null;
  try { cleanedEmail = cleanEmail(email); } catch (_) { throw httpError(404, WRONG); }
  // Also counted by email, so many addresses cannot share out the tries.
  takeTry('reset', `email:${cleanedEmail}`);
  const cleanedCode = cleanCode(code);
  const hash = await hashPassword(password);
  const out = await inTransaction(false, async (db) => {
    const { rows } = await db.query(
      `SELECT p.id AS code_id, u.id, u.name, u.last_name, u.email, u.role
       FROM password_codes p
       JOIN users u ON u.id = p.user_id AND u.left_at IS NULL
       JOIN users m ON m.id = p.created_by AND m.left_at IS NULL
       WHERE lower(u.email) = $1 AND p.code_hash = $2
         AND p.used_at IS NULL AND p.cancelled_at IS NULL AND p.expires_at > now()
       FOR UPDATE OF p`,
      [cleanedEmail, hashKey(cleanedCode)]
    );
    if (!rows.length) throw httpError(404, WRONG);
    const user = rows[0];
    await db.query('UPDATE password_codes SET used_at = now() WHERE id = $1', [user.code_id]);
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, hash]);
    await db.query('UPDATE sessions SET ended_at = now() WHERE user_id = $1 AND ended_at IS NULL', [user.id]);
    const key = await startSession(db, user.id);
    return { user: publicUser(user), key };
  });
  clearFailures('reset', from);
  clearFailures('reset', `email:${cleanedEmail}`);
  clearFailures('signin', from);
  return out;
}

// Before joining: who shared this code, so the screen can say "Join Hyun".
// A wrong code counts as a wrong try, like joining.
async function previewInvite({ code, from } = {}) {
  takeTry('join', from);
  const cleanedCode = cleanCode(code);
  const { rows } = cleanedCode.length === CODE_LENGTH
    ? await pool.query(
        `SELECT u.name, i.role FROM invites i
         JOIN users u ON u.id = i.created_by AND u.left_at IS NULL
         WHERE i.code = $1 AND i.used_at IS NULL AND i.cancelled_at IS NULL AND i.expires_at > now()`,
        [cleanedCode]
      )
    : { rows: [] };
  if (!rows.length) throw httpError(404, 'That code does not work. Ask for a new one.');
  giveTryBack('join', from);
  return { invite: { from: rows[0].name, role: rows[0].role } };
}

module.exports = {
  // for assistants.js and assistantAuth.js
  httpError, inTransaction, CODE_LETTERS, CODE_LENGTH, takeTry, giveTryBack,
  createAccount,
  signIn,
  join,
  previewInvite,
  signOut,
  whoIsAsking,
  identify,
  createInvite,
  currentInvite,
  createPasswordCode,
  resetPassword,
  listHousehold,
  changeName,
  changeEmail,
  changePassword,
  // For the rehearsal check only.
  _hashPassword: hashPassword,
  _verifyPassword: verifyPassword,
};
