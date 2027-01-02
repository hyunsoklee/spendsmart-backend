// authRoutes.js
// The routes for accounts and the household.
//
// open:      creating an account, signing in, joining, and looking up a code. These come before the
//            phone's key is checked, so an old key on the phone never blocks them.
// signedIn:  everything that needs to know who is asking.
// viewersRead: stops a view-only person from changing anything.
//
// Only the fields each route needs are passed on. Errors send their message,
// never what was typed; a failure is logged by its message only.

const express = require('express');
const auth = require('./auth');
const household = require('./household');
const cards = require('./cards');
const requests = require('./requests');
const sameCharge = require('./sameCharge');
const members = require('./members');
const linking = require('./linking');
const assistants = require('./assistants');
const { ADDRESS } = require('./assistantAuth');

function send(label, work, { needsUser = true } = {}) {
  return async (req, res) => {
    if (needsUser && !req.user) return res.status(401).json({ error: 'Signed out', code: 'signed_out' });
    try {
      res.json(await work(req, req.body || {}));
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) console.error(`${label} failed:`, err.message);
      res.status(status).json({ error: status >= 500 ? 'Something went wrong' : err.message, code: err.code || null });
    }
  };
}

const open = express.Router();

open.post('/api/auth/create', send('Create account', (req, b) =>
  auth.createAccount({ name: b.name, lastName: b.lastName, email: b.email, password: b.password }), { needsUser: false }));

open.post('/api/auth/signin', send('Sign in', (req, b) =>
  auth.signIn({ email: b.email, password: b.password, from: req.ip }), { needsUser: false }));

open.post('/api/auth/invite', send('Invite preview', (req, b) =>
  auth.previewInvite({ code: b.code, from: req.ip }), { needsUser: false }));

open.post('/api/auth/join', send('Join', (req, b) =>
  auth.join({ code: b.code, name: b.name, lastName: b.lastName, email: b.email, password: b.password, from: req.ip }), { needsUser: false }));

open.post('/api/auth/reset', send('New password', (req, b) =>
  auth.resetPassword({ email: b.email, code: b.code, password: b.password, from: req.ip }), { needsUser: false }));

const signedIn = express.Router();

signedIn.post('/api/auth/signout', send('Sign out', (req) => auth.signOut(req.sessionKey)));

signedIn.get('/api/me', send('Me', (req) => ({ user: req.user })));

signedIn.get('/api/household', send('Household', async (req) => ({
  ...(await auth.listHousehold()),
  timeZone: await household.getTimeZone(),
  waiting: await requests.waitingForHousehold(req.user.id),
})));

// Waits for an OK when other approvers must agree (answers 202 then).
function ask(label, kind, payloadOf) {
  return async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Signed out', code: 'signed_out' });
    try {
      const out = await requests.changeOrAsk(kind, payloadOf(req, req.body || {}), req.user.id);
      if (out.waiting) return res.status(202).json({ waiting: true, request: out.request });
      res.json(out.result);
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) console.error(`${label} failed:`, err.message);
      res.status(status).json({ error: status >= 500 ? 'Something went wrong' : err.message, code: err.code || null });
    }
  };
}

signedIn.post('/api/household/time-zone', ask('Time zone', 'time_zone', (req, b) => ({ timeZone: b.timeZone })));

// The people in the household (members.js).
const personId = (req) => Number(req.params.id);
signedIn.post('/api/household/people/:id/role', ask('Role', 'person_role', (req, b) => ({ id: personId(req), role: b.role })));
signedIn.post('/api/household/people/:id/remove', ask('Remove person', 'person_remove', (req, b) => ({
  id: personId(req), keepCharges: b.keepCharges !== false,
})));
signedIn.get('/api/household/people/:id/charges', send('Charges of a person', (req) => members.chargesOf(personId(req), req.user.id)));
signedIn.post('/api/household/approvals', ask('Approvals', 'approvals', (req, b) => ({ ids: b.ids })));
signedIn.post('/api/household/people/:id/password-code', send('Password code', (req) =>
  auth.createPasswordCode(req.user.id, personId(req))));
// Anyone may leave, and no one has to agree.
signedIn.post('/api/household/leave', send('Leave', (req, b) =>
  members.takeOut(req.user.id, { keepCharges: b.keepCharges !== false })));

signedIn.post('/api/invites', send('Invite', (req, b) => auth.createInvite(req.user.id, { role: b.role })));
// Another approver, once there are two: the others agree first, then the code is made.
signedIn.post('/api/invites/ask', ask('Ask to invite', 'invite_approver', () => ({})));

signedIn.get('/api/invites/current', send('Current invite', (req) => auth.currentInvite(req.user.id)));

signedIn.post('/api/account/name', send('Change name', (req, b) =>
  auth.changeName(req.user.id, { name: b.name, lastName: b.lastName })));

signedIn.post('/api/account/email', send('Change email', (req, b) =>
  auth.changeEmail(req.user.id, { email: b.email, password: b.password })));

signedIn.post('/api/account/password', send('Change password', (req, b) =>
  auth.changePassword(req.user.id, {
    currentPassword: b.currentPassword, newPassword: b.newPassword, currentKey: req.sessionKey,
  })));

// Cards. Only the person whose card login linked a card can remove it.
function cardId(req) {
  return Number(req.params.id);
}

signedIn.get('/api/cards', send('Cards', () => cards.listCards()));

signedIn.get('/api/cards/:id/removal', send('Card removal', (req) => cards.removalPreview(req.user.id, cardId(req))));

signedIn.post('/api/cards/:id/remove', send('Remove card', (req, b) =>
  cards.removeCard(req.user.id, cardId(req), {
    keepCharges: b.keepCharges !== false,
    returnSavings: b.returnSavings === true,
  })));

signedIn.post('/api/cards/:id/default-split', send('Card split', (req, b) =>
  cards.setDefaultSplit(req.user.id, cardId(req), b.splitUserId === null ? null : Number(b.splitUserId))));

// Linking a card login from the app: Plaid's page opens in Safari (linking.js).
signedIn.post('/api/cards/link', send('Link', (req) => linking.startLink(req.user.id)));
signedIn.post('/api/cards/link/finish', send('Finish link', (req) => linking.finishLink(req.user.id)));
signedIn.post('/api/cards/link/fetch', send('Fetch new cards', (req) => linking.fetchNewCards(req.user.id)));

// A card login that is linked already: signing in again, or another card.
signedIn.post('/api/cards/:id/sign-in', send('Sign in again', (req) => linking.openLogin(req.user.id, cardId(req))));
signedIn.post('/api/cards/:id/sign-in/finish', send('Finish sign-in', (req) => linking.finishLogin(req.user.id, cardId(req))));
signedIn.post('/api/cards/:id/add', send('Add a card', (req) => linking.openLogin(req.user.id, cardId(req), { addCards: true })));
signedIn.post('/api/cards/:id/add/finish', send('Finish adding', (req) => linking.finishLogin(req.user.id, cardId(req), { addCards: true })));

// AI assistants (assistants.js). The first connection to each needs an OK.
signedIn.get('/api/assistants', send('Assistants', () => assistants.list(ADDRESS)));
signedIn.post('/api/assistants/:key/ask', ask('Ask for an assistant', 'assistant', (req) => ({ platform: assistants.platformOf(req.params.key).key })));
signedIn.post('/api/assistants/:key/code', send('Assistant code', (req) => assistants.makeCode(req.params.key, req.user.id)));
signedIn.post('/api/assistants/:key/disconnect', send('Disconnect an assistant', (req) => assistants.disconnect(req.params.key)));

// A charge that may be the same as one from a removed card.
signedIn.get('/api/transactions/:id/same', send('Same charge', (req) => sameCharge.getPair(req.params.id)));

signedIn.post('/api/transactions/:id/same', send('Settle same charge', (req, b) =>
  sameCharge.settle(req.params.id, { keep: b.keep })));

// Mounted on /api, after identify. A viewer may read, sign out and change
// their own name, email and password, sign in to their own bank again, and
// leave; nothing else that changes data.
const OPEN_TO_VIEWERS = /^\/((auth|account)\/|household\/leave$|cards\/\d+\/sign-in(\/finish)?$)/;
function viewersRead(req, res, next) {
  if (req.user && req.user.role !== 'approver' && req.method !== 'GET' && !OPEN_TO_VIEWERS.test(req.path)) {
    return res.status(403).json({ error: 'View only', code: 'view_only' });
  }
  next();
}

module.exports = { open, signedIn, viewersRead };
