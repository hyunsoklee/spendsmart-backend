// serverMode.js
// How this copy of the backend is run.
//
// On the Mac: phones on the home Wi-Fi reach it directly.
// On the server (NODE_ENV=production in .env): only the HTTPS front on the
// same machine reaches it, and the link page gets a door of its own
// that the HTTPS front never uses.

require('dotenv').config();

const onServer = process.env.NODE_ENV === 'production';

const LOCAL_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isLocal(address) {
  return LOCAL_ADDRESSES.has(address);
}

// Whose word is taken for a visitor's real address: only the HTTPS front,
// which is on this machine, and only for the last step of the way here.
function trustProxy(address, hop) {
  return hop === 0 && isLocal(address);
}

// The HTTPS front adds these. A browser on this machine never does.
const PASSED_ON = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'via'];

function wasPassedOn(req) {
  return PASSED_ON.some((name) => req.headers[name] !== undefined);
}

module.exports = {
  onServer,
  host: process.env.LISTEN_ON || (onServer ? '127.0.0.1' : '0.0.0.0'),
  port: Number(process.env.PORT) || 3000,
  linkPort: Number(process.env.LINK_PORT) || 3001,
  isLocal,
  trustProxy,
  wasPassedOn,
};
