'use strict';
// Sessions, CSRF, users store, password hashing (PHP bcrypt-compatible).
const crypto = require('crypto');
const store = require('./store');
const { ApiError } = require('./http');

const COOKIE = 'cinenova_sid';
const IDLE_TIMEOUT = 12 * 60 * 60;
const MAX_ATTEMPTS = 5, LOCKOUT = 5 * 60;

let bcrypt = null;
try { bcrypt = require('bcryptjs'); } catch { /* optional: scrypt fallback below */ }

// ---------- password hashing ----------
function hashPassword(pw) {
  if (bcrypt) return bcrypt.hashSync(pw, 10).replace(/^\$2[ab]\$/, '$2y$'); // PHP-compatible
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

// ---------- users ----------
const readUsers = async () => { const u = await store.readJson('users.json', []); return Array.isArray(u) ? u : []; };
const writeUsers = (u) => store.writeJson('users.json', u);
const findByUsername = async (n) => (await readUsers()).find((u) => String(u.username || '').toLowerCase() === String(n).toLowerCase()) || null;
const findByEmail = async (e) => (await readUsers()).find((u) => String(u.email || '').toLowerCase() === String(e).toLowerCase()) || null;
const findById = async (id) => (await readUsers()).find((u) => Number(u.id) === Number(id)) || null;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const validEmail = (e) => EMAIL_RE.test(String(e)) && String(e).length <= 254;

async function register(username, email, password) {
  username = String(username).trim(); email = String(email).trim();
  const errors = [];
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) errors.push('Username must be 3–20 characters: letters, numbers, and underscores only.');
  if (!validEmail(email)) errors.push('Please enter a valid email address.');
  if (Buffer.byteLength(password) < 8) errors.push('Password must be at least 8 characters long.');
  if (!errors.length && await findByUsername(username)) errors.push('That username is already taken.');
  if (!errors.length && await findByEmail(email)) errors.push('An account with that email already exists.');
  if (errors.length) return { ok: false, errors };
  const users = await readUsers();
  const user = {
    id: users.reduce((m, u) => Math.max(m, Number(u.id) || 0), 0) + 1,
    username, name: username, email, password_hash: hashPassword(password),
    role: 'user', plan: 'Free', status: 'active', joined: new Date().toISOString().slice(0, 10),
  };
  users.push(user); await writeUsers(users);
  return { ok: true, user };
}

const publicUser = (u) => ({
  id: Number(u.id), username: u.username || '', name: u.name || u.username || '',
  email: u.email || '', role: u.role || 'user', plan: u.plan || 'Free', joined: u.joined || null,
});

// ---------- sessions (in memory) ----------
const sessions = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.touched > 7 * 864e5) sessions.delete(id);
}, 3600e3).unref();

function startSession(ctx) {
  let s = ctx.sid && sessions.get(ctx.sid);
  if (!s) {
    ctx.sid = crypto.randomBytes(24).toString('hex');
    s = { data: {}, touched: Date.now() };
    sessions.set(ctx.sid, s);
    const secure = ctx.req.headers['x-forwarded-proto'] === 'https' || ctx.req.socket.encrypted;
    ctx.setCookie = `${COOKIE}=${ctx.sid}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  }
  s.touched = Date.now();
  ctx.session = s.data;
  return s.data;
}
function regenerate(ctx) {
  const old = sessions.get(ctx.sid);
  if (ctx.sid) sessions.delete(ctx.sid);
  ctx.sid = null; startSession(ctx);
  if (old) Object.assign(ctx.session, old.data);
}
function destroySession(ctx) {
  if (ctx.sid) sessions.delete(ctx.sid);
  ctx.setCookie = `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
  ctx.sid = null; ctx.session = {};
}

const now = () => Math.floor(Date.now() / 1000);

async function currentUser(ctx) {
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
  const user = await findByUsername(String(username).trim());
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

// ---------- guards ----------
async function requireLogin(ctx) { const u = await currentUser(ctx); if (!u) throw new ApiError('Authentication required.', 401); return u; }
async function requireAdmin(ctx) { const u = await requireLogin(ctx); if ((u.role || 'user') !== 'admin') throw new ApiError('Admin access required.', 403); return u; }
function requireCsrf(ctx) {
  const token = ctx.body.csrf_token || ctx.req.headers['x-csrf-token'] || '';
  if (!csrfValid(ctx, String(token))) throw new ApiError('Invalid or missing CSRF token.', 419);
}

module.exports = {
  hashPassword, verifyPassword, readUsers, writeUsers, findByUsername, findByEmail, findById, validEmail,
  register, publicUser, startSession, currentUser, loginRecord, destroySession, lockoutRemaining,
  attemptLogin, csrfToken, csrfValid, safeReturnUrl, requireLogin, requireAdmin, requireCsrf, COOKIE,
};
