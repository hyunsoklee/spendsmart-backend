// assistants.js
// AI assistants that may read the household's numbers, such as Claude.
//
// What an assistant reads goes to the company that makes it, and includes
// everyone's charges. So the first connection to each company needs the OK of
// every other approver (requests.js, kind 'assistant'). One OK covers everyone
// in the household; each person then connects their own account there, with a
// code from the app. Anyone can disconnect an assistant for everyone, and
// connecting it again needs a new OK.
//
// assistantAuth.js is the sign-in, assistantTools.js what can be read.

const crypto = require('crypto');
const pool = require('./db');
const { httpError, inTransaction, CODE_LETTERS, CODE_LENGTH } = require('./auth');

const exact = (...urls) => (url) => urls.includes(url);

// returnsTo: the only addresses an assistant may be sent back to after signing
// in, each one the company's own. That is what ties an OK to one company.
// site and where: where its settings have "add your own", told to the person
// connecting it. These change from time to time.
// open: a link that opens its form with Sprinkles filled in, if it takes one
// (claude.com/docs/connectors/building/directory-vs-custom). It also works on
// the phone, so the app then shows a button instead of the address.
const PLATFORMS = {
  claude: {
    name: 'Claude',
    company: 'Anthropic',
    site: 'claude.ai',
    where: 'Plugins, Add, then Add custom connector',
    open: (address) =>
      'https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Sprinkles&connectorUrl=' +
      encodeURIComponent(address),
    returnsTo: exact('https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'),
  },
  chatgpt: {
    name: 'ChatGPT',
    company: 'OpenAI',
    site: 'chatgpt.com',
    where: 'Plugins, +, then Add custom MCP server',
    returnsTo: (url) =>
      url === 'https://chatgpt.com/connector_platform_oauth_redirect' ||
      /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,100}$/.test(url),
  },
  gemini: {
    name: 'Gemini',
    company: 'Google',
    site: 'gemini.google.com',
    where: 'Settings, Connected Apps, then Add a custom app',
    // Google sends other companies' sign-ins through this host too. Only
    // addresses of this form belong to a person's own Gemini.
    returnsTo: (url) => /^https:\/\/oauth-redirect\.googleusercontent\.com\/[ar]\/user_bound_custom-mcp-[A-Za-z0-9_-]{1,200}$/.test(url),
  },
  grok: {
    name: 'Grok',
    company: 'xAI',
    site: 'grok.com/connectors',
    where: 'New Connector, then Custom',
    returnsTo: exact('https://grok.com/connectors-oauth-exchange-code/', 'https://grok.com/connectors-oauth-exchange-code'),
  },
};

const hash = (secret) => crypto.createHash('sha256').update(String(secret)).digest('hex');

function platformOf(key) {
  const p = Object.prototype.hasOwnProperty.call(PLATFORMS, key) ? PLATFORMS[key] : null;
  if (!p) throw httpError(404, 'That assistant cannot be connected');
  return { key, ...p };
}

// The OK (o) still holds: every approver of today is one it covers.
const HOLDS = `NOT EXISTS (
  SELECT 1 FROM users w WHERE w.role = 'approver' AND w.left_at IS NULL AND w.email IS NOT NULL AND NOT (w.id = ANY(o.people)))`;

async function isAgreed(db, platform) {
  const { rows } = await db.query(`SELECT 1 FROM assistant_oks o WHERE o.platform = $1 AND ${HOLDS}`, [platform]);
  return rows.length > 0;
}

// For the app: every assistant, whether it was agreed to, and who connected it.
async function list(address) {
  const { rows: oks } = await pool.query(`SELECT o.platform, o.asked_by FROM assistant_oks o WHERE ${HOLDS}`);
  const { rows: links } = await pool.query(
    `SELECT l.platform, l.user_id, u.name, MIN(l.connected_at) AS since, MAX(l.last_read_at) AS last_read
     FROM assistant_links l JOIN users u ON u.id = l.user_id AND u.left_at IS NULL
     WHERE l.ended_at IS NULL
       AND EXISTS (SELECT 1 FROM assistant_tokens t WHERE t.link_id = l.id AND t.kind = 'refresh' AND t.used_at IS NULL AND t.expires_at > now())
     GROUP BY l.platform, l.user_id, u.name ORDER BY l.user_id`
  );
  const agreed = new Map(oks.map((r) => [r.platform, r.asked_by]));
  return {
    address,
    assistants: Object.entries(PLATFORMS).map(([key, p]) => ({
      key,
      name: p.name,
      company: p.company,
      site: p.site,
      where: p.where,
      open: p.open ? p.open(address) : null,
      agreed: agreed.has(key),
      askedBy: agreed.get(key) ?? null,
      people: agreed.has(key)
        ? links.filter((l) => l.platform === key).map((l) => ({ id: l.user_id, name: l.name, since: l.since, lastReadAt: l.last_read }))
        : [],
    })),
  };
}

// Everyone asked has agreed (requests.js), or there is no one to ask.
async function agree(key, userId) {
  const { key: platform } = platformOf(key);
  await pool.query(
    `INSERT INTO assistant_oks (platform, asked_by, people)
     SELECT $1, $2, COALESCE(array_agg(w.id ORDER BY w.id), '{}') FROM users w
     WHERE w.role = 'approver' AND w.left_at IS NULL AND w.email IS NOT NULL
     ON CONFLICT (platform) DO UPDATE SET asked_by = EXCLUDED.asked_by, people = EXCLUDED.people, agreed_at = now()`,
    [platform, userId]
  );
  return { agreed: true };
}

// The code one person types into the sign-in page. A new one ends the one before.
async function makeCode(key, userId) {
  const { key: platform } = platformOf(key);
  return inTransaction(false, async (db) => {
    if (!(await isAgreed(db, platform))) throw httpError(409, 'This needs an OK first');
    await db.query('UPDATE assistant_codes SET ended_at = now() WHERE user_id = $1 AND ended_at IS NULL', [userId]);
    const code = Array.from({ length: CODE_LENGTH }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join('');
    const { rows } = await db.query(
      'INSERT INTO assistant_codes (user_id, platform, code_hash) VALUES ($1, $2, $3) RETURNING expires_at', [userId, platform, hash(code)]);
    return { code, expiresAt: rows[0].expires_at };
  });
}

// Ends it for everyone at once, and with it the OK.
async function disconnect(key) {
  const { key: platform } = platformOf(key);
  await inTransaction(false, async (db) => {
    await db.query('DELETE FROM assistant_oks WHERE platform = $1', [platform]);
    await db.query('UPDATE assistant_codes SET ended_at = now() WHERE platform = $1 AND ended_at IS NULL', [platform]);
    await db.query('DELETE FROM assistant_tokens WHERE link_id IN (SELECT id FROM assistant_links WHERE platform = $1)', [platform]);
    await db.query('UPDATE assistant_links SET ended_at = now() WHERE platform = $1 AND ended_at IS NULL', [platform]);
    return {};
  });
  return { disconnected: true };
}

// Someone is leaving the household. Part of a larger change (db).
async function endPersons(db, userId) {
  await db.query('UPDATE assistant_codes SET ended_at = now() WHERE user_id = $1 AND ended_at IS NULL', [userId]);
  await db.query('DELETE FROM assistant_tokens WHERE link_id IN (SELECT id FROM assistant_links WHERE user_id = $1)', [userId]);
  await db.query('UPDATE assistant_links SET ended_at = now() WHERE user_id = $1 AND ended_at IS NULL', [userId]);
}

module.exports = { PLATFORMS, HOLDS, platformOf, isAgreed, hash, list, agree, makeCode, disconnect, endPersons };
