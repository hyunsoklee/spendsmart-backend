// household.js
// Household-wide settings shown on the Account sheet. For now: the home time zone,
// which decides when each month begins and closes for the household.

const pool = require('./db');
const { refreshHomeTimeZone } = require('./spending');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function getTimeZone() {
  const { rows } = await pool.query('SELECT time_zone FROM household_settings WHERE id = 1');
  return rows.length ? rows[0].time_zone : null;
}

// Applies straight away for now; once approvals exist, a change waits for the
// approvers ticked on the Approvals screen.
async function setTimeZone(timeZone) {
  // The database decides each month by this name, so it must know it.
  const { rows: known } = typeof timeZone === 'string' && timeZone.length <= 64
    ? await pool.query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [timeZone])
    : { rows: [] };
  if (!known.length) throw httpError(400, 'Choose a time zone from the list');
  await pool.query(
    'UPDATE household_settings SET time_zone = $1, updated_at = now() WHERE id = 1',
    [timeZone]
  );
  await refreshHomeTimeZone();
  return { timeZone };
}

module.exports = { getTimeZone, setTimeZone };
