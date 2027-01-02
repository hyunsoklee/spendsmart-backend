// sync/plaidAdapter.js
// The only file that knows Plaid's field names.
// Returns accounts and transaction changes in a provider-neutral shape.

const plaid = require('../plaidClient');

const PROVIDER = 'plaid';

// Plaid amounts: positive = money leaving the account (a charge),
// negative = money coming in (a payment or refund). Same as our convention.
function toCents(amount) {
  return Math.round(amount * 100);
}

// Plaid transaction -> our neutral shape
function normalizeTransaction(t) {
  const pfc = t.personal_finance_category || {};
  return {
    providerTxnId: t.transaction_id,
    providerAccountId: t.account_id,
    amountCents: toCents(t.amount),
    currency: t.iso_currency_code || 'USD',
    date: t.date,
    authorizedDate: t.authorized_date || null,
    merchantName: t.merchant_name || null,
    rawDescription: t.name || null,
    merchantEntityId: t.merchant_entity_id || null,
    categoryPrimary: pfc.primary || null,
    categoryDetailed: pfc.detailed || null,
    pending: Boolean(t.pending),
    pendingOfProviderTxnId: t.pending_transaction_id || null,
    accountOwnerRaw: t.account_owner || null,
  };
}

// Credit-card accounts only. Checking, savings, loans never reach the app.
async function listCardAccounts(accessToken) {
  const { data } = await plaid.accountsGet({ access_token: accessToken });
  return data.accounts
    .filter((a) => a.type === 'credit' && a.subtype === 'credit card')
    .map((a) => ({
      providerAccountId: a.account_id,
      name: a.official_name || a.name,
      mask: a.mask || null,
    }));
}

// Everything that changed since `cursor` (null = full history).
// Plaid pages the results; we loop until has_more is false.
async function fetchChanges(accessToken, cursor) {
  const added = [];
  const modified = [];
  const removed = [];
  let nextCursor = cursor || undefined;
  let hasMore = true;

  while (hasMore) {
    const { data } = await plaid.transactionsSync({
      access_token: accessToken,
      cursor: nextCursor,
      count: 500,
    });

    added.push(...data.added.map(normalizeTransaction));
    modified.push(...data.modified.map(normalizeTransaction));
    removed.push(...data.removed.map((r) => r.transaction_id));

    nextCursor = data.next_cursor;
    hasMore = data.has_more;
  }

  return { added, modified, removed, nextCursor };
}

// How a login stands with its bank: whether the bank asks for a new sign-in,
// and when Plaid last got its charges from the bank.
async function loginState(accessToken) {
  const { data } = await plaid.itemGet({ access_token: accessToken });
  const error = data.item && data.item.error;
  const charges = data.status && data.status.transactions;
  return {
    signInNeeded: Boolean(error && error.error_code === SIGN_IN_AGAIN),
    bankUpdatedAt: (charges && charges.last_successful_update) || null,
  };
}

// Plaid refused a request because the bank asks for a new sign-in.
const SIGN_IN_AGAIN = 'ITEM_LOGIN_REQUIRED';
function needsSignIn(err) {
  return Boolean(err && err.response && err.response.data && err.response.data.error_code === SIGN_IN_AGAIN);
}

// How far back to fetch charges when a bank is first linked: Plaid's maximum.
// Plaid does not allow this to be changed after a connection is created.
const HISTORY_DAYS = 730;

const HOSTED = { completion_redirect_uri: 'sprinkles://linked', is_mobile_app: false, url_lifetime_seconds: 1800 };

// A short-lived token that lets the browser open Plaid's sign-in window.
// hosted: for linking from the app. Plaid shows its own page, opened in Safari,
// which then returns to Sprinkles (sprinkles://linked, in Info.plist).
async function createLinkToken(userId, { hosted = false } = {}) {
  const { data } = await plaid.linkTokenCreate({
    user: { client_user_id: `user-${userId}` },
    client_name: 'Sprinkles',
    products: ['transactions'],
    country_codes: ['US'],
    language: 'en',
    transactions: { days_requested: HISTORY_DAYS },
    // Cards only: checking, savings and loans are never offered.
    account_filters: { credit: { account_subtypes: ['credit card'] } },
    ...(hosted
      ? { hosted_link: HOSTED }
      : {}),
  });
  return hosted ? { token: data.link_token, url: data.hosted_link_url } : data.link_token;
}

// The same page for a login that is linked already: to sign in again, or
// (addCards) to choose another card at that bank. The login's lasting token
// stays the same, so there is nothing to trade afterwards.
async function createLoginPage(userId, accessToken, { addCards = false } = {}) {
  const { data } = await plaid.linkTokenCreate({
    user: { client_user_id: `user-${userId}` },
    client_name: 'Sprinkles',
    country_codes: ['US'],
    language: 'en',
    access_token: accessToken,
    ...(addCards
      ? { update: { account_selection_enabled: true }, account_filters: { credit: { account_subtypes: ['credit card'] } } }
      : {}),
    hosted_link: HOSTED,
  });
  return { token: data.link_token, url: data.hosted_link_url };
}

// What came of a page opened in Safari: each login it linked, and whether it
// was closed. Plaid keeps this for six hours.
async function readLink(linkToken) {
  const { data } = await plaid.linkTokenGet({ link_token: linkToken });
  const sessions = data.link_sessions || [];
  return {
    logins: sessions
      .flatMap((s) => (s.results && s.results.item_add_results) || [])
      .map((r) => ({
        publicToken: r.public_token,
        institutionId: (r.institution && r.institution.institution_id) || null,
        institutionName: (r.institution && r.institution.name) || null,
      })),
    ended: sessions.some((s) => s.finished_at),
  };
}

// Trades the one-time token from the sign-in window for the lasting one.
async function exchangePublicToken(publicToken) {
  const { data } = await plaid.itemPublicTokenExchange({ public_token: publicToken });
  return { accessToken: data.access_token, itemId: data.item_id };
}

module.exports = {
  PROVIDER,
  listCardAccounts,
  fetchChanges,
  loginState,
  needsSignIn,
  createLinkToken,
  createLoginPage,
  readLink,
  exchangePublicToken,
};