// assistantRoutes.js
// The address an AI assistant is given: https://api.sidetreat.com/assistants.
// Nothing is answered without a key from the sign-in (assistantAuth.js).

const express = require('express');
const pool = require('./db');
const { logProblem } = require('./log');
const { router: signIn, whoReads, HOME } = require('./assistantAuth');
const { answerOne } = require('./assistantTools');

const router = express.Router();
router.use(signIn);

// At most this many questions a minute for one connection.
const A_MINUTE = 120;
const asked = new Map();
function tooMany(linkId) {
  const minute = Math.floor(Date.now() / 60000);
  const a = asked.get(linkId);
  if (!a || a.minute !== minute) {
    if (asked.size > 1000) asked.clear();
    asked.set(linkId, { minute, n: 1 });
    return false;
  }
  a.n += 1;
  return a.n > A_MINUTE;
}

router.all('/assistants', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const who = await whoReads(req.get('Authorization'));
    if (!who) {
      const again = req.get('Authorization') ? ', error="invalid_token"' : '';
      res.set('WWW-Authenticate', `Bearer resource_metadata="${HOME}/.well-known/oauth-protected-resource/assistants", scope="read"${again}`);
      return res.status(401).json({ error: 'invalid_token', error_description: 'Connect Sprinkles first' });
    }
    // Every answer comes at once, so there is nothing to listen for.
    if (req.method !== 'POST') return res.set('Allow', 'POST').status(405).json({ error: 'Use POST' });
    if (tooMany(who.linkId)) return res.set('Retry-After', '60').status(429).json({ error: 'Too many questions. Try again in a minute.' });

    // When something was last read shows in the app. What was read is not kept.
    const onRead = () => pool.query('UPDATE assistant_links SET last_read_at = now() WHERE id = $1', [who.linkId]);
    const many = Array.isArray(req.body);
    if (many && (req.body.length === 0 || req.body.length > 20)) return res.status(400).json({ error: 'Not a request' });
    const answers = [];
    for (const msg of many ? req.body : [req.body]) {
      const a = await answerOne(msg, onRead);
      if (a) answers.push(a);
    }
    if (answers.length === 0) return res.status(202).end();
    res.json(many ? answers : answers[0]);
  } catch (err) {
    logProblem('Assistant question failed', err);
    const id = req.body && !Array.isArray(req.body) ? req.body.id ?? null : null;
    res.status(500).json({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Sprinkles could not answer' } });
  }
});

module.exports = router;
