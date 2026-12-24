#!/usr/bin/env node
'use strict';
// Create an admin account, or reset the password of an existing user and make them admin.
//   node scripts/create-admin.js <username> <password> [email]
const auth = require('../src/auth');
const store = require('../src/store');

const [username, password, email] = process.argv.slice(2);
if (!username || !password || password.length < 8) {
  console.error('Usage: node scripts/create-admin.js <username> <password (min 8 chars)> [email]');
  process.exit(1);
}
(async () => {
  await store.initialize();
  const users = await auth.readUsers();
  let user = users.find((u) => String(u.username).toLowerCase() === username.toLowerCase());
  if (user) {
    user.password_hash = auth.hashPassword(password);
    user.role = 'admin'; user.status = 'active';
    if (email) user.email = email;
    console.log(`Updated existing user "${user.username}" -> admin, password reset.`);
  } else {
    user = {
      id: users.reduce((m, u) => Math.max(m, Number(u.id) || 0), 0) + 1, username, name: username,
      email: email || `${username}@cinenova.local`, password_hash: auth.hashPassword(password),
      role: 'admin', plan: 'Free', status: 'active', joined: new Date().toISOString().slice(0, 10),
    };
    users.push(user);
    console.log(`Created admin "${username}".`);
  }
  await auth.writeUsers(users);
})().catch((error) => {
  console.error('Could not create admin:', error);
  process.exitCode = 1;
});
