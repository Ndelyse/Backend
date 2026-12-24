'use strict';
const { Pool } = require('pg');
const { env } = require('./env');

function createPool() {
  const connectionString = env('DATABASE_URL');
  const ssl = { rejectUnauthorized: false };

  if (connectionString) {
    return new Pool({ connectionString, ssl });
  }

  const host = env('DB_HOST');
  const database = env('DB_DATABASE');
  const user = env('DB_USERNAME');
  const password = env('DB_PASSWORD');
  const port = Number(env('DB_PORT', 5432));
  if (!host || !database || !user || !password) {
    throw new Error('Set DATABASE_URL or DB_HOST, DB_DATABASE, DB_USERNAME, and DB_PASSWORD.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('DB_PORT must be a valid TCP port.');
  }

  return new Pool({ host, port, database, user, password, ssl });
}

const pool = createPool();
pool.on('error', (error) => console.error('Unexpected PostgreSQL pool error:', error));

module.exports = { pool };
