// db.js
// One shared Postgres connection pool for the whole backend.
// Every file that needs the database does: const pool = require('./db');

require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: parseInt(process.env.DB_PORT, 10) || 5432,
});

// Postgres restarts now and then, for example after an update. Without this,
// a waiting connection that closes would stop the whole backend.
pool.on('error', (err) => console.error('A database connection closed:', err.message));

module.exports = pool;