'use strict';
// PostgreSQL-backed users and sessions, CSRF, and password hashing.
const crypto = require('crypto');
const store = require('./store');
const { pool } = require('./database');
const { ApiError } = require('./http');
const { env } = require('./env');

const COOKIE = 'cinenova_sid';
const IDLE_TIMEOUT = 12 * 60 * 60;
const SESSION_TTL_SECONDS = 7 * 86400;
const MAX_ATTEMPTS = 5, LOCKOUT = 5 * 60;

let bcrypt = null;
try { bcrypt = require('bcryptjs'); } catch { /* optional: scrypt fallback below */ }

function hashPassword(pw) {
  if (bcrypt) return bcrypt.hashSync(pw, 10).replace(/^\$2[ab]\$/, '$2y$');
  const salt = crypto.randomBytes(16);
  return 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function verifyPassword(pw, hash) {
  hash = String(hash || '');
  if (hash.startsWith('scrypt$')) {
    const [, salt, h] = hash.split('$');
    const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  if (/^\$2[abxy]\$/.test(hash)) {
    if (!bcrypt) { console.error('Install "bcryptjs" (npm install) to verify existing bcrypt passwords.'); return false; }
    return bcrypt.compareSync(pw, hash.replace(/^\$2y\$/, '$2a$'));
  }
  return false;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const validEmail = (e) => EMAIL_RE.test(String(e)) && String(e).length <= 254;
const dbUser = (row) => row ? ({
  id: Number(row.id), username: row.username, name: row.name, email: row.email,
  password_hash: row.password_hash, google_sub: row.google_sub, avatar_url: row.avatar_url,
  role: row.role, plan: row.plan, status: row.status,
  joined: row.joined instanceof Date ? row.joined.toISOString().slice(0, 10) : row.joined || null,
}) : null;

async function initialize() {
  await pool.query('DELETE FROM cinenova_sessions WHERE expires_at <= now()');
  const migrationKey = 'legacy-json-users-v1';
  const applied = await pool.query('SELECT 1 FROM cinenova_schema_migrations WHERE migration_key = $1', [migrationKey]);
  if (applied.rowCount) return;

  const legacyUsers = await store.readLegacyJson('users.json', []);
  if (!Array.isArray(legacyUsers)) throw new Error('Legacy users data must be a JSON array.');
  for (const legacy of legacyUsers) {
    const username = String(legacy.username || '').trim();
    const email = String(legacy.email || '').trim();
    const passwordHash = String(legacy.password_hash || '');
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username) || !validEmail(email) || !passwordHash) {
      console.warn(`Skipping invalid legacy user record (id: ${String(legacy.id || 'unknown')}).`);
      continue;
    }
    const joined = /^\d{4}-\d{2}-\d{2}$/.test(String(legacy.joined || '')) ? legacy.joined : null;
    try {
      const values = [
        username, String(legacy.name || username), email, passwordHash,
        legacy.role === 'admin' ? 'admin' : 'user', String(legacy.plan || 'Free'),
        legacy.status === 'suspended' ? 'suspended' : 'active', joined,
      ];
      if (Number.isSafeInteger(Number(legacy.id)) && Number(legacy.id) > 0) {
        await pool.query(
          `INSERT INTO cinenova_users (id, username, name, email, password_hash, role, plan, status, joined)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
          [Number(legacy.id), ...values],
        );
      } else {
        await pool.query(
          `INSERT INTO cinenova_users (username, name, email, password_hash, role, plan, status, joined)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
          values,
        );
      }
    } catch (error) {
      if (error.code === '23505') {
        console.warn(`Skipping duplicate legacy user record for "${username}".`);
        continue;
      }
      throw error;
    }
  }
  await pool.query(
    `SELECT setval(pg_get_serial_sequence('cinenova_users', 'id'),
      COALESCE((SELECT MAX(id) FROM cinenova_users), 1),
      EXISTS (SELECT 1 FROM cinenova_users))`,
  );
  await pool.query(
    'INSERT INTO cinenova_schema_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING',
    [migrationKey],
  );
}

const readUsers = async () => (await pool.query('SELECT * FROM cinenova_users ORDER BY id')).rows.map(dbUser);
const readUsersWithActivity = async () => (await pool.query(
  `SELECT u.*, EXISTS (
     SELECT 1 FROM cinenova_sessions s
     WHERE s.user_id = u.id AND s.expires_at > now()
       AND s.touched_at > now() - interval '5 minutes'
   ) AS is_online
   FROM cinenova_users u ORDER BY u.id`,
)).rows.map((row) => ({ ...dbUser(row), is_online: row.is_online }));
const findByUsername = async (username) => dbUser((await pool.query(
  'SELECT * FROM cinenova_users WHERE lower(username) = lower($1) LIMIT 1', [String(username)],
)).rows[0]);
const findByEmail = async (email) => dbUser((await pool.query(
  'SELECT * FROM cinenova_users WHERE lower(email) = lower($1) LIMIT 1', [String(email)],
)).rows[0]);
const findByGoogleSub = async (googleSub) => dbUser((await pool.query(
  'SELECT * FROM cinenova_users WHERE google_sub = $1 LIMIT 1', [String(googleSub)],
)).rows[0]);
const findById = async (id) => dbUser((await pool.query(
  'SELECT * FROM cinenova_users WHERE id = $1', [Number(id)],
)).rows[0]);

async function insertUser({
  username, name, email, password_hash, google_sub = null, avatar_url = null,
  role = 'user', plan = 'Free', status = 'active', joined = null,
}) {
  const result = await pool.query(
    `INSERT INTO cinenova_users (username, name, email, password_hash, google_sub, avatar_url, role, plan, status, joined)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [username, name || username, email, password_hash, google_sub, avatar_url, role, plan, status, joined],
  );
  return dbUser(result.rows[0]);
}

async function createUser({ username, name, email, password, role = 'user', plan = 'Free', status = 'active' }) {
  username = String(username || '').trim();
  email = String(email || '').trim();
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) throw new Error('Username must be 3–20 characters: letters, numbers, and underscores only.');
  if (!validEmail(email)) throw new Error('A valid email address is required.');
  if (Buffer.byteLength(String(password || '')) < 8) throw new Error('Password must be at least 8 characters long.');
  return insertUser({
    username, name: String(name || username), email, password_hash: hashPassword(password),
    role, plan, status, joined: new Date().toISOString().slice(0, 10),
  });
}

async function seedAdmin() {
  const username = String(env('ADMIN_USERNAME', 'elyse') || 'elyse').trim();
  const password = String(env('ADMIN_PASSWORD', '') || '');
  if (!password) {
    console.warn('ADMIN_PASSWORD is not configured; startup admin seeding is skipped.');
    return null;
  }
  if (!bcrypt) throw new Error('bcryptjs is required to seed the admin account.');
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) throw new Error('ADMIN_USERNAME must be 3–20 letters, numbers, or underscores.');
  if (Buffer.byteLength(password) < 8) throw new Error('ADMIN_PASSWORD must be at least 8 characters long.');

  const existing = await findByUsername(username);
  const password_hash = hashPassword(password);
  if (existing) {
    return updateUser(existing.id, {
      username, password_hash, role: 'admin', status: 'active',
    });
  }

  const email = String(env('ADMIN_EMAIL', `${username}@cinenova.local`) || '').trim();
  if (!validEmail(email)) throw new Error('ADMIN_EMAIL must be a valid email address.');
  return insertUser({
    username, name: username, email, password_hash,
    role: 'admin', plan: 'Free', status: 'active', joined: new Date().toISOString().slice(0, 10),
  });
}

async function updateUser(id, changes) {
  const columns = {
    username: 'username', name: 'name', email: 'email', password_hash: 'password_hash',
    google_sub: 'google_sub', avatar_url: 'avatar_url', role: 'role', plan: 'plan', status: 'status',
  };
  const fields = Object.keys(columns).filter((key) => Object.prototype.hasOwnProperty.call(changes, key));
  if (!fields.length) return findById(id);
  const values = fields.map((key) => changes[key]);
  values.push(Number(id));
  const assignments = fields.map((key, index) => `${columns[key]} = $${index + 1}`);
  assignments.push('updated_at = now()');
  const result = await pool.query(
    `UPDATE cinenova_users SET ${assignments.join(', ')} WHERE id = $${values.length} RETURNING *`,
    values,
  );
  return dbUser(result.rows[0]);
}
async function deleteUser(id) {
  const result = await pool.query('DELETE FROM cinenova_users WHERE id = $1', [Number(id)]);
  return result.rowCount > 0;
}

async function register(username, email, password) {
  username = String(username).trim(); email = String(email).trim();
  const errors = [];
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) errors.push('Username must be 3–20 characters: letters, numbers, and underscores only.');
  if (!validEmail(email)) errors.push('Please enter a valid email address.');
  if (Buffer.byteLength(password) < 8) errors.push('Password must be at least 8 characters long.');
  if (!errors.length && await findByUsername(username)) errors.push('That username is already taken.');
  if (!errors.length && await findByEmail(email)) errors.push('An account with that email already exists.');
  if (errors.length) return { ok: false, errors };
  try {
    const user = await insertUser({
      username, name: username, email, password_hash: hashPassword(password), role: 'user',
      plan: 'Free', status: 'active', joined: new Date().toISOString().slice(0, 10),
    });
    return { ok: true, user };
  } catch (error) {
    if (error.code !== '23505') throw error;
    const duplicate = error.constraint === 'cinenova_users_username_lower_uidx'
      ? 'That username is already taken.'
      : 'An account with that email already exists.';
    return { ok: false, errors: [duplicate] };
  }
}

function googleUsername(email) {
  const localPart = String(email).split('@')[0]
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = localPart.length >= 3 ? localPart.slice(0, 14) : 'googleuser';
  return `${base}_${crypto.randomBytes(2).toString('hex')}`;
}

async function getOrCreateGoogleUser({ google_sub, email, name, avatar_url, accept_terms = false }) {
  google_sub = String(google_sub || '').trim();
  email = String(email || '').trim().toLowerCase();
  name = String(name || '').trim().slice(0, 120);
  avatar_url = String(avatar_url || '').trim() || null;
  if (!google_sub || !validEmail(email)) throw new ApiError('Google did not return a valid account.', 401);

  const ensureActive = (user) => {
    if ((user.status || 'active') !== 'active') throw new ApiError('This account is suspended.', 403);
    return user;
  };
  const linkGoogleAccount = async (user) => {
    if (user.google_sub && user.google_sub !== google_sub) {
      throw new ApiError('This email is already linked to another Google account.', 409);
    }
    try {
      return ensureActive(await updateUser(user.id, {
        google_sub,
        ...(!user.avatar_url && avatar_url ? { avatar_url } : {}),
      }));
    } catch (error) {
      if (error.code !== '23505') throw error;
      const linked = await findByGoogleSub(google_sub);
      if (linked && Number(linked.id) === Number(user.id)) return ensureActive(linked);
      throw new ApiError('This Google account is already linked to another user.', 409);
    }
  };

  let user = await findByGoogleSub(google_sub);
  if (user) {
    return ensureActive(user.avatar_url || !avatar_url
      ? user
      : await updateUser(user.id, { avatar_url }));
  }
  user = await findByEmail(email);
  if (user) return linkGoogleAccount(user);
  if (!accept_terms) throw new ApiError('Please agree to the Terms of Service and Privacy Policy.', 422);

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await insertUser({
        username: googleUsername(email),
        name: (name || email.split('@')[0]).slice(0, 120),
        email,
        password_hash: null,
        google_sub,
        avatar_url,
        role: 'user',
        plan: 'Free',
        status: 'active',
        joined: new Date().toISOString().slice(0, 10),
      });
    } catch (error) {
      if (error.code !== '23505') throw error;
      user = await findByGoogleSub(google_sub) || await findByEmail(email);
      if (user) return linkGoogleAccount(user);
    }
  }
  throw new Error('Could not create a unique username for the Google account.');
}

const publicUser = (u) => ({
  id: Number(u.id), username: u.username || '', name: u.name || u.username || '',
  email: u.email || '', avatar_url: u.avatar_url || null,
  role: u.role || 'user', plan: u.plan || 'Free', status: u.status || 'active',
  has_password: Boolean(u.password_hash), joined: u.joined || null,
});

function secureCookie(ctx, maxAge = null) {
  const forwardedProto = String(ctx.req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = forwardedProto === 'https' || !!ctx.req.socket.encrypted;
  return `${COOKIE}=${ctx.sid || ''}; Path=/; HttpOnly; SameSite=Lax${maxAge === null ? '' : `; Max-Age=${maxAge}`}${secure ? '; Secure' : ''}`;
}

async function loadSession(ctx) {
  ctx.session = {};
  ctx.sessionLoaded = false;
  ctx.sessionsToDelete = [];
  if (!ctx.sid) { ctx.sessionLoaded = true; return; }
  if (!/^[a-f0-9]{48}$/.test(ctx.sid)) {
    ctx.sid = null;
    ctx.setCookie = secureCookie(ctx, 0);
    ctx.sessionLoaded = true;
    return;
  }
  const sessionHash = crypto.createHash('sha256').update(ctx.sid).digest('hex');
  const result = await pool.query(
    'SELECT session_data FROM cinenova_sessions WHERE session_hash = $1 AND expires_at > now()',
    [sessionHash],
  );
  if (!result.rowCount) {
    ctx.sid = null;
    ctx.setCookie = secureCookie(ctx, 0);
    ctx.sessionLoaded = true;
    return;
  }
  ctx.session = result.rows[0].session_data || {};
  ctx.sessionLoaded = true;
}

function startSession(ctx) {
  if (!ctx.sid) {
    ctx.sid = crypto.randomBytes(24).toString('hex');
    ctx.session = {};
    ctx.setCookie = secureCookie(ctx);
  }
  if (!ctx.session) ctx.session = {};
  return ctx.session;
}

async function saveSession(ctx) {
  if (!ctx.sessionLoaded) return;
  for (const oldId of ctx.sessionsToDelete || []) {
    const oldHash = crypto.createHash('sha256').update(oldId).digest('hex');
    await pool.query('DELETE FROM cinenova_sessions WHERE session_hash = $1', [oldHash]);
  }
  if (!ctx.sid) return;
  const sessionHash = crypto.createHash('sha256').update(ctx.sid).digest('hex');
  const parsedUserId = Number(ctx.session.user_id);
  const userId = Number.isSafeInteger(parsedUserId) && parsedUserId > 0 ? parsedUserId : null;
  await pool.query(
    `INSERT INTO cinenova_sessions (session_hash, user_id, session_data, touched_at, expires_at)
     VALUES ($1, $2, $3::jsonb, now(), now() + ($4 * interval '1 second'))
     ON CONFLICT (session_hash) DO UPDATE SET user_id = EXCLUDED.user_id,
       session_data = EXCLUDED.session_data, touched_at = now(), expires_at = EXCLUDED.expires_at`,
    [sessionHash, userId, JSON.stringify(ctx.session || {}), SESSION_TTL_SECONDS],
  );
}

function regenerate(ctx) {
  const previous = { ...(ctx.session || {}) };
  if (ctx.sid) (ctx.sessionsToDelete || (ctx.sessionsToDelete = [])).push(ctx.sid);
  ctx.sid = null;
  ctx.session = {};
  startSession(ctx);
  Object.assign(ctx.session, previous);
}
function destroySession(ctx) {
  if (ctx.sid) (ctx.sessionsToDelete || (ctx.sessionsToDelete = [])).push(ctx.sid);
  ctx.sid = null;
  ctx.session = {};
  ctx.setCookie = secureCookie(ctx, 0);
}

const now = () => Math.floor(Date.now() / 1000);

async function currentUser(ctx) {
  if (!ctx.sid) return null;
  const s = startSession(ctx);
  if (!s.user_id) return null;
  if (s.last_seen > 0 && now() - s.last_seen > IDLE_TIMEOUT) { destroySession(ctx); return null; }
  s.last_seen = now();
  const user = await findById(s.user_id);
  if (!user || (user.status || 'active') !== 'active') { destroySession(ctx); return null; }
  return user;
}
function loginRecord(ctx, user) {
  startSession(ctx); regenerate(ctx);
  ctx.session.user_id = Number(user.id); ctx.session.user_role = user.role || 'user'; ctx.session.last_seen = now();
}
function lockoutRemaining(ctx) { const s = startSession(ctx); return s.lockout_until > now() ? s.lockout_until - now() : 0; }
async function attemptLogin(ctx, username, password) {
  const login = String(username).trim();
  const user = await findByUsername(login) || (validEmail(login) ? await findByEmail(login) : null);
  if (user && (user.status || 'active') === 'active' && !user.password_hash) {
    throw new ApiError("This account uses Google Sign-In. Please click 'Continue with Google' below to log in.", 400);
  }
  if (user && (user.status || 'active') === 'active' && verifyPassword(password, user.password_hash)) {
    loginRecord(ctx, user);
    delete ctx.session.failed_attempts; delete ctx.session.lockout_until;
    return user;
  }
  const s = startSession(ctx);
  s.failed_attempts = (s.failed_attempts || 0) + 1;
  if (s.failed_attempts >= MAX_ATTEMPTS) { s.lockout_until = now() + LOCKOUT; s.failed_attempts = 0; }
  return null;
}
function csrfToken(ctx) { const s = startSession(ctx); if (!s.csrf_token) s.csrf_token = crypto.randomBytes(32).toString('hex'); return s.csrf_token; }
function csrfValid(ctx, token) {
  const s = startSession(ctx);
  if (!s.csrf_token || typeof token !== 'string' || token.length !== s.csrf_token.length) return false;
  return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(s.csrf_token));
}
function safeReturnUrl(url) {
  url = String(url || '').trim();
  return !url || url.startsWith('//') || /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? '' : url;
}

async function requireLogin(ctx) { const u = await currentUser(ctx); if (!u) throw new ApiError('Authentication required.', 401); return u; }
async function requireAdmin(ctx) { const u = await requireLogin(ctx); if ((u.role || 'user') !== 'admin') throw new ApiError('Admin access required.', 403); return u; }
function requireCsrf(ctx) {
  const token = ctx.body.csrf_token || ctx.req.headers['x-csrf-token'] || '';
  if (!csrfValid(ctx, String(token))) throw new ApiError('Invalid or missing CSRF token.', 419);
}

module.exports = {
  initialize, hashPassword, verifyPassword, readUsers, readUsersWithActivity, findByUsername, findByEmail, findByGoogleSub, findById,
  insertUser, createUser, seedAdmin, updateUser, deleteUser, validEmail, register, getOrCreateGoogleUser, publicUser,
  loadSession, saveSession, startSession, currentUser, loginRecord, destroySession, lockoutRemaining,
  attemptLogin, csrfToken, csrfValid, safeReturnUrl, requireLogin, requireAdmin, requireCsrf, COOKIE,
};
