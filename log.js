// log.js
// Writes a problem to the log without anyone's data in it.
//
// A database error carries the row it was working on, which can hold names
// and amounts. Only its message, its code and the place in our own code are
// written. Values quoted inside a "bad value" message are left out too.

const path = require('path');

const HERE = __dirname + path.sep;

// The first line of our own code the error passed through: "spending.js:120".
function whereFrom(err) {
  const lines = String((err && err.stack) || '').split('\n').slice(1);
  for (const line of lines) {
    const at = line.indexOf(HERE);
    if (at === -1 || line.includes('node_modules')) continue;
    const found = line.slice(at + HERE.length).match(/^(.+?):(\d+)(?::\d+)?\)?$/);
    if (found) return `${found[1]}:${found[2]}`;
  }
  return null;
}

function describe(err) {
  if (!err) return 'unknown problem';
  let message = String(err.message || 'unknown problem').split('\n')[0];
  // Postgres class 22 is "bad value": its message repeats the value.
  if (/^22/.test(String(err.code || ''))) message = message.replace(/"[^"]*"/g, '"…"');
  const where = whereFrom(err);
  return `${message}${err.code ? ` [${err.code}]` : ''}${where ? ` at ${where}` : ''}`;
}

function logProblem(label, err) {
  console.error(`${label}: ${describe(err)}`);
}

module.exports = { logProblem, describe };
