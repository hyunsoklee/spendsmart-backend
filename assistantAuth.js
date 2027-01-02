// assistantAuth.js
// The sign-in for AI assistants (OAuth 2.1, as the MCP standard asks for).
//
//   1. The assistant registers itself. It is accepted only with an address of
//      its own company to return to (assistants.js).
//   2. It opens the page below in the person's browser. They type the code the
//      Sprinkles app shows: no password is ever typed here, and there is no
//      code without the household's OK.
//   3. The browser goes back to the assistant with a grant, good for a minute,
//      once, and only together with a secret the assistant kept (PKCE).
//   4. It trades the grant for a key that lasts an hour and one to renew it,
//      which changes every time. Only hashes of these are stored.
//
// Nothing here says whether a code was wrong, old or another assistant's.

const express = require('express');
const crypto = require('crypto');
const pool = require('./db');
const { logProblem } = require('./log');
const { takeTry, giveTryBack, inTransaction } = require('./auth');
const { PLATFORMS, HOLDS, isAgreed, hash } = require('./assistants');

const HOME = (process.env.PUBLIC_URL || 'https://api.sidetreat.com').replace(/\/$/, '');
const ADDRESS = `${HOME}/assistants`; // what is pasted into the assistant
const SCOPE = 'read';

const MINUTE = 60;
const LASTS = { grant: MINUTE, access: 60 * MINUTE, refresh: 90 * 24 * 60 * MINUTE }; // seconds
// An answer can get lost on the way. A renewal asked again within this time is
// answered; later, someone else may have the key, so the connection ends.
const AGAIN_SECONDS = 60;

const secret = () => crypto.randomBytes(32).toString('base64url');

function oauthError(status, error, description) {
  const err = new Error(description);
  err.status = status;
  err.oauth = error;
  return err;
}

// ---------- 1. Registering ----------

const MAX_NEW_CLIENTS_A_DAY = 500;

async function register(body) {
  const asked = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u) => typeof u === 'string').slice(0, 20) : [];
  // Some register test addresses along with the real one: only the real one is kept.
  const platform = Object.keys(PLATFORMS).find((k) => asked.some(PLATFORMS[k].returnsTo));
  if (!platform) throw oauthError(400, 'invalid_redirect_uri', 'This assistant is not one Sprinkles connects to');
  const returnTo = asked.filter(PLATFORMS[platform].returnsTo);

  await pool.query(
    `DELETE FROM assistant_clients c WHERE created_at < now() - interval '1 day'
       AND NOT EXISTS (SELECT 1 FROM assistant_links l WHERE l.client_id = c.id AND l.ended_at IS NULL)`);
  const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM assistant_clients WHERE created_at > now() - interval '1 day'");
  if (rows[0].n >= MAX_NEW_CLIENTS_A_DAY) throw oauthError(429, 'temporarily_unavailable', 'Try again later');

  const id = crypto.randomUUID();
  await pool.query('INSERT INTO assistant_clients (id, platform, return_to) VALUES ($1, $2, $3)', [id, platform, returnTo]);
  return {
    client_id: id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: PLATFORMS[platform].name,
    redirect_uris: returnTo,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope: `${SCOPE} offline_access`,
  };
}

// ---------- 2. The page ----------

const sameAddress = (given) => given === undefined || given === '' || String(given).replace(/\/$/, '') === ADDRESS;

// The request the page was opened with. Until the client and the address to
// return to are known to be good, nobody is sent anywhere.
async function readAsk(q) {
  const str = (k) => (typeof q[k] === 'string' ? q[k] : '');
  const { rows } = await pool.query('SELECT id, platform, return_to FROM assistant_clients WHERE id = $1', [str('client_id')]);
  const client = rows[0];
  if (!client || !client.return_to.includes(str('redirect_uri'))) {
    throw oauthError(400, 'invalid_request', 'This page was not opened by an assistant Sprinkles knows. Start again from the assistant.');
  }
  const ask = {
    clientId: client.id, platform: client.platform, returnTo: str('redirect_uri'), state: str('state').slice(0, 4000),
    challenge: str('code_challenge'),
  };
  if (str('response_type') !== 'code') return { ...ask, refuse: 'unsupported_response_type' };
  if (str('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(ask.challenge)) return { ...ask, refuse: 'invalid_request' };
  if (!sameAddress(q.resource)) return { ...ask, refuse: 'invalid_target' };
  return ask;
}

// Back to the assistant, saying who sent it (iss), as RFC 9207 asks.
function wayBack(ask, answer) {
  const url = new URL(ask.returnTo);
  for (const [k, v] of Object.entries({ ...answer, ...(ask.state ? { state: ask.state } : {}), iss: HOME })) url.searchParams.set(k, v);
  return url.toString();
}

// The code from the app, for a grant. Throws 400 when it does not work.
async function useCode(ask, typed, from) {
  const code = String(typed || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const wrong = () => oauthError(400, 'wrong_code', 'That code does not work. Codes last ten minutes and work once.');
  takeTry('assistant', from);
  takeTry('assistant-all', `minute:${Math.floor(Date.now() / 60000)}`); // whoever asks, ten a minute
  if (code.length !== 6) throw wrong();
  const grant = secret();
  await inTransaction(false, async (db) => {
    const { rows } = await db.query(
      `UPDATE assistant_codes c SET ended_at = now() FROM users u
       WHERE c.code_hash = $1 AND c.platform = $2 AND c.ended_at IS NULL AND c.expires_at > now()
         AND u.id = c.user_id AND u.left_at IS NULL
       RETURNING c.user_id`,
      [hash(code), ask.platform]
    );
    if (!rows.length || !(await isAgreed(db, ask.platform))) throw wrong();
    const { rows: link } = await db.query(
      'INSERT INTO assistant_links (user_id, platform, client_id) VALUES ($1, $2, $3) RETURNING id', [rows[0].user_id, ask.platform, ask.clientId]);
    await keep(db, link[0].id, 'grant', grant, ask);
    return {};
  });
  giveTryBack('assistant', from);
  return grant;
}

async function keep(db, linkId, kind, value, { returnTo = null, challenge = null } = {}) {
  await db.query(
    `INSERT INTO assistant_tokens (hash, link_id, kind, expires_at, return_to, challenge)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4), $5, $6)`,
    [hash(value), linkId, kind, LASTS[kind], returnTo, challenge]
  );
}

// ---------- 4. Keys ----------

async function newPair(db, linkId) {
  const access = secret();
  const refresh = secret();
  await keep(db, linkId, 'access', access);
  await keep(db, linkId, 'refresh', refresh);
  await db.query("DELETE FROM assistant_tokens WHERE link_id = $1 AND (expires_at < now() OR used_at < now() - interval '1 day')", [linkId]);
  return { access_token: access, token_type: 'Bearer', expires_in: LASTS.access, refresh_token: refresh, scope: SCOPE };
}

// A connection that still stands: the person is in the household, and the OK holds.
const STANDS = `l.ended_at IS NULL
  AND EXISTS (SELECT 1 FROM users p WHERE p.id = l.user_id AND p.left_at IS NULL)
  AND EXISTS (SELECT 1 FROM assistant_oks o WHERE o.platform = l.platform AND ${HOLDS})`;

async function find(db, value, kind, clientId) {
  const { rows } = await db.query(
    `SELECT t.*, t.expires_at > now() AS alive, t.used_at < now() - make_interval(secs => $4) AS long_used
     FROM assistant_tokens t JOIN assistant_links l ON l.id = t.link_id
     WHERE t.hash = $1 AND t.kind = $2 AND l.client_id = $3 AND ${STANDS} FOR UPDATE OF t, l`,
    [hash(value), kind, String(clientId || ''), AGAIN_SECONDS]
  );
  return rows[0];
}

const endLink = async (linkId) => {
  await pool.query('UPDATE assistant_links SET ended_at = now() WHERE id = $1 AND ended_at IS NULL', [linkId]);
  await pool.query('DELETE FROM assistant_tokens WHERE link_id = $1', [linkId]);
};

async function token(b) {
  const no = (why) => oauthError(400, 'invalid_grant', why);
  if (!sameAddress(b.resource)) throw oauthError(400, 'invalid_target', 'That is not this address');
  let taken = null; // used a second time: the connection ends
  const pair = await inTransaction(false, async (db) => {
    if (b.grant_type === 'authorization_code') {
      const t = await find(db, b.code, 'grant', b.client_id);
      if (!t) throw no('That sign-in is no longer valid');
      if (t.used_at) { taken = t.link_id; return {}; }
      const proof = crypto.createHash('sha256').update(String(b.code_verifier || '')).digest('base64url');
      if (!t.alive || t.return_to !== b.redirect_uri || proof !== t.challenge) throw no('That sign-in is no longer valid');
      await db.query('UPDATE assistant_tokens SET used_at = now() WHERE hash = $1', [t.hash]);
      return newPair(db, t.link_id);
    }
    if (b.grant_type === 'refresh_token') {
      const t = await find(db, b.refresh_token, 'refresh', b.client_id);
      if (!t || !t.alive) throw no('That connection has ended');
      if (t.long_used) { taken = t.link_id; return {}; }
      await db.query('UPDATE assistant_tokens SET used_at = COALESCE(used_at, now()) WHERE hash = $1', [t.hash]);
      return newPair(db, t.link_id);
    }
    throw oauthError(400, 'unsupported_grant_type', 'Ask with a code or a refresh token');
  });
  if (taken !== null) {
    await endLink(taken);
    throw no('That connection has ended');
  }
  const { dryRun, ...out } = pair;
  return out;
}

// The assistant was told to disconnect on its side.
async function revoke(b) {
  const { rows } = await pool.query(
    'SELECT t.link_id FROM assistant_tokens t JOIN assistant_links l ON l.id = t.link_id WHERE t.hash = $1 AND l.client_id = $2',
    [hash(b.token), String(b.client_id || '')]
  );
  if (rows.length) await endLink(rows[0].link_id);
}

// Who is asking: { linkId, userId, platform }, or null.
async function whoReads(header) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/i.exec(String(header || ''));
  if (!m) return null;
  const { rows } = await pool.query(
    `SELECT l.id AS link_id, l.user_id, l.platform FROM assistant_tokens t JOIN assistant_links l ON l.id = t.link_id
     WHERE t.hash = $1 AND t.kind = 'access' AND t.expires_at > now() AND ${STANDS}`,
    [hash(m[1])]
  );
  return rows.length ? { linkId: rows[0].link_id, userId: rows[0].user_id, platform: rows[0].platform } : null;
}

// ---------- The page itself ----------

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `
:root{color-scheme:light dark;--page:#F8F6F1;--ink:#2A3152;--soft:#5F6688;--white:#fff;--dark:#2A3152;--ondark:#fff}
@media (prefers-color-scheme:dark){:root{--page:#14172B;--ink:#F2F4FC;--soft:#A9B0CE;--white:#282D4C;--dark:#F2F4FC;--ondark:#14172B}}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--ink);font:17px/24px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{max-width:420px;margin:0 auto;padding:64px 24px 48px}
h1{font-size:36px;line-height:42px;font-weight:400;letter-spacing:-.8px;color:var(--soft);margin:0}
p{color:var(--soft);margin:18px 0 0;font-size:15px;line-height:20px}
p.wrong{color:var(--ink)}
input{width:100%;height:66px;margin:26px 0;border:0;border-radius:16px;background:var(--white);color:var(--ink);font:600 30px/1 inherit;font-family:inherit;font-size:30px;font-weight:600;text-align:center;letter-spacing:.3em;text-indent:.3em;text-transform:uppercase}
input::placeholder{color:var(--soft);opacity:.45}
button{display:block;width:100%;height:54px;border:0;border-radius:27px;font:600 16px/1 inherit;font-family:inherit;font-size:16px;font-weight:600;background:var(--white);color:var(--ink);cursor:pointer;margin-top:10px}
button.main{background:var(--dark);color:var(--ondark)}
:focus-visible{outline:3px solid #7C8BD9;outline-offset:2px}`;

function page(body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Sprinkles</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

function askPage(ask, q, wrong = null) {
  const { name, company } = PLATFORMS[ask.platform];
  const kept = ['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'resource']
    .filter((k) => typeof q[k] === 'string')
    .map((k) => `<input type="hidden" name="${k}" value="${esc(q[k])}">`).join('');
  return page(`<h1>Let ${name} read Sprinkles?</h1>
<p>Enter the code shown in Sprinkles, under Account, ${name}.</p>
${wrong ? `<p class="wrong" role="alert">${esc(wrong)}</p>` : ''}
<form method="post" action="/assistants/sign-in" autocomplete="off">${kept}
<input name="code" aria-label="Code from Sprinkles" placeholder="ABC123" maxlength="7" autocapitalize="characters" autocorrect="off" spellcheck="false" autofocus>
<button class="main" name="answer" value="allow">Allow</button>
<button name="answer" value="cancel" formnovalidate>Cancel</button></form>
<p>${name} can read your household's categories, savings and charges, with store names. It cannot change anything. What it reads goes to ${company}.</p>
<p>Continue only if you opened this page from your own ${name}. You go back to ${esc(new URL(ask.returnTo).hostname)}.</p>`);
}

// ---------- Routes ----------

const router = express.Router();
const form = express.urlencoded({ extended: false, limit: '20kb' });

const resourceInfo = {
  resource: ADDRESS, resource_name: 'Sprinkles', authorization_servers: [HOME], scopes_supported: [SCOPE], bearer_methods_supported: ['header'],
};
const serverInfo = {
  issuer: HOME,
  authorization_endpoint: `${ADDRESS}/sign-in`,
  token_endpoint: `${ADDRESS}/token`,
  registration_endpoint: `${ADDRESS}/register`,
  revocation_endpoint: `${ADDRESS}/revoke`,
  scopes_supported: [SCOPE, 'offline_access'],
  response_types_supported: ['code'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  revocation_endpoint_auth_methods_supported: ['none'],
  authorization_response_iss_parameter_supported: true,
};
router.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/assistants'], (req, res) => res.json(resourceInfo));
router.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/assistants'], (req, res) => res.json(serverInfo));

// Answers as OAuth asks for. Nothing about these may be kept by a browser.
function answer(label, work, good = 200) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const out = await work(req.body || {});
      res.status(good).json(out || {});
    } catch (err) {
      if (!err.oauth) logProblem(`Assistant ${label} failed`, err);
      res.status(err.oauth ? err.status : 500).json({ error: err.oauth || 'server_error', error_description: err.oauth ? err.message : 'Something went wrong' });
    }
  };
}
router.post('/assistants/register', answer('registration', register, 201));
router.post('/assistants/token', form, answer('token', token));
router.post('/assistants/revoke', form, answer('ending', revoke));

// form-action is left out on purpose: a browser would also check it on the way
// back, where Google passes through a second address of its own.
function pageHeaders(res) {
  res.set({
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
}
function pageProblem(res, err) {
  if (!err.status) logProblem('Assistant sign-in page failed', err);
  res.status(err.status || 500).send(page(`<h1>This did not work</h1><p>${esc(err.status ? err.message : 'Something went wrong. Start again from the assistant.')}</p>`));
}

router.get('/assistants/sign-in', async (req, res) => {
  pageHeaders(res);
  try {
    const ask = await readAsk(req.query);
    if (ask.refuse) return res.redirect(303, wayBack(ask, { error: ask.refuse }));
    res.send(askPage(ask, req.query));
  } catch (err) {
    pageProblem(res, err);
  }
});

router.post('/assistants/sign-in', form, async (req, res) => {
  pageHeaders(res);
  const b = req.body || {};
  try {
    const ask = await readAsk(b);
    if (ask.refuse) return res.redirect(303, wayBack(ask, { error: ask.refuse }));
    if (b.answer === 'cancel') return res.redirect(303, wayBack(ask, { error: 'access_denied' }));
    try {
      const grant = await useCode(ask, b.code, req.ip);
      res.redirect(303, wayBack(ask, { code: grant }));
    } catch (err) {
      if (!err.status) throw err;
      res.status(err.status).send(askPage(ask, b, err.message)); // wrong code, or too many tries
    }
  } catch (err) {
    pageProblem(res, err);
  }
});

module.exports = { router, whoReads, ADDRESS, HOME };
