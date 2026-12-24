#!/usr/bin/env node
'use strict';
// Create an admin account, or reset the password of an existing user and make them admin.
//   node scripts/create-admin.js <username> <password> [email]
const auth = require('../src/auth');
const store = require('../src/store');
const { pool } = require('../src/database');

const [username, password, email] = process.argv.slice(2);
if (!username || !password || password.length < 8) {
  console.error('Usage: node scripts/create-admin.js <username> <password (min 8 chars)> [email]');
  process.exit(1);
}
(async () => {
  await store.initialize();
  await auth.initialize();
  const user = await auth.findByUsername(username);
  if (user) {
    await auth.updateUser(user.id, {
      password_hash: auth.hashPassword(password), role: 'admin', status: 'active',
      ...(email ? { email } : {}),
    });
    console.log(`Updated existing user "${user.username}" -> admin, password reset.`);
  } else {
    await auth.createUser({
      username, name: username, email: email || `${username}@cinenova.local`,
      password, role: 'admin', plan: 'Free', status: 'active',
    });
    console.log(`Created admin "${username}".`);
  }
  await pool.end();
})().catch((error) => {
  console.error('Could not create admin:', error);
  pool.end().catch((closeError) => console.error('Could not close PostgreSQL pool:', closeError));
  process.exitCode = 1;
});
