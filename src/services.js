'use strict';
// Analytics, updates, newsletter, uploads — ports of the matching PHP services.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { env } = require('./env');
const store = require('./store');

// ---------- analytics ----------
const MAX_ROWS = 5000;
const guessDevice = (ua) => { ua = ua.toLowerCase(); if (ua.includes('ipad') || ua.includes('tablet')) return 'Tablet'; if (ua.includes('mobi') || ua.includes('android') || ua.includes('iphone')) return 'Mobile'; return ua === '' ? 'Unknown' : 'Desktop'; };
const guessBrowser = (ua) => { ua = ua.toLowerCase(); if (ua.includes('edg/')) return 'Edge'; if (ua.includes('chrome/') && !ua.includes('chromium')) return 'Chrome'; if (ua.includes('firefox/')) return 'Firefox'; if (ua.includes('safari/') && !ua.includes('chrome')) return 'Safari'; return ua === '' ? 'Unknown' : 'Other'; };

function trackVisit(req, visitPath) {
  const rows = store.readJson('visits.json', []);
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const ua = String(req.headers['user-agent'] || '');
  let ref = null;
  try { ref = req.headers.referer ? new URL(req.headers.referer).host : null; } catch { /* ignore */ }
  rows.push({
    id: store.nextId(rows), path: visitPath,
    ip_hash: ip ? crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16) : null,
    device: guessDevice(ua), browser: guessBrowser(ua), referrer: ref, timestamp: store.isoDate(),
  });
  store.writeJson('visits.json', rows.length > MAX_ROWS ? rows.slice(-MAX_ROWS) : rows);
}
const visits = () => store.readJson('visits.json', []);
function analyticsSummary(days = 30) {
  const rows = visits(), cutoff = Date.now() - days * 864e5;
  const byDay = {}, byDevice = {}, byPath = {}; let total = 0;
  for (const r of rows) {
    const ts = Date.parse(r.timestamp || '');
    if (isNaN(ts) || ts < cutoff) continue;
    total++;
    const day = new Date(ts).toISOString().slice(0, 10);
    byDay[day] = (byDay[day] || 0) + 1;
    const dv = r.device || 'Unknown'; byDevice[dv] = (byDevice[dv] || 0) + 1;
    const p = r.path || '/'; byPath[p] = (byPath[p] || 0) + 1;
  }
  const sortedDays = Object.fromEntries(Object.entries(byDay).sort(([a], [b]) => (a < b ? -1 : 1)));
  const top = Object.fromEntries(Object.entries(byPath).sort((a, b) => b[1] - a[1]).slice(0, 10));
  return {
    total_visits: total, by_day: sortedDays, by_device: byDevice, top_pages: top,
    unique_ip_hashes: new Set(rows.map((r) => r.ip_hash).filter(Boolean)).size,
  };
}
const recentVisits = (limit = 100) => visits().slice().reverse().slice(0, limit);

// ---------- newsletter ----------
const SUBS = 'subscribers.json';
function subscribe(email) {
  email = String(email).trim().toLowerCase();
  const rows = store.readJson(SUBS, []);
  const ex = rows.find((r) => String(r.email || '').toLowerCase() === email && (r.status || 'active') === 'active');
  if (ex) return { created: false, subscriber: ex };
  const item = { id: store.nextId(rows), email, status: 'active', subscribed_at: store.isoDate(), last_sent_at: null };
  rows.unshift(item);
  if (!store.writeJson(SUBS, rows.slice(0, 10000))) throw new Error('Could not save your subscription.');
  return { created: true, subscriber: item };
}
const mailFrom = () => { const f = String(env('MAIL_FROM', '') || '').trim(); return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f) ? f : 'noreply@cinenova.example'; };
function sendMail(to, subject, body) {
  // Same transport PHP mail() uses on Linux: the local sendmail binary. Best-effort.
  return new Promise((resolve) => {
    try {
      const p = spawn('sendmail', ['-t', '-i'], { stdio: ['pipe', 'ignore', 'ignore'] });
      p.on('error', () => resolve(false));
      p.on('close', (code) => resolve(code === 0));
      p.stdin.on('error', () => {});
      p.stdin.end([`To: ${to}`, `From: ${mailFrom()}`, `Reply-To: ${mailFrom()}`, `Subject: ${subject}`, 'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=UTF-8', 'X-Mailer: CineNova Newsletter', '', body].join('\r\n'));
    } catch { resolve(false); }
  });
}
async function sendUpdate(update) {
  const rows = store.readJson(SUBS, []);
  const active = rows.filter((r) => (r.status || 'active') === 'active' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(r.email || '').trim()));
  let body = 'CineNova — New Movie Update\n\n';
  if (update.movie_title) body += `Movie: ${update.movie_title}\n\n`;
  body += (update.message || 'New update from CineNova.') + '\n\nStay tuned for more movies and updates from CineNova.\n';
  let sent = 0, failed = 0;
  for (const s of active) (await sendMail(s.email, 'New Movie Update — CineNova', body)) ? sent++ : failed++;
  if (sent > 0) {
    const set = new Set(active.map((s) => s.email.toLowerCase())), now = store.isoDate();
    store.writeJson(SUBS, store.readJson(SUBS, []).map((r) => (set.has(String(r.email || '').toLowerCase()) ? { ...r, last_sent_at: now } : r)));
  }
  return { recipients: active.length, sent, failed, mail_configured: String(env('MAIL_FROM', '') || '').trim() !== '' };
}

// ---------- updates ----------
function latestUpdates(limit = 5) {
  const rows = store.readJson('updates.json', []).slice().sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return rows.slice(0, Math.max(1, Math.min(limit, 20)));
}
async function addUpdate(message, movieSlug = null, movieTitle = null) {
  const rows = store.readJson('updates.json', []);
  const item = { id: store.nextId(rows), message: message.trim(), movie_slug: movieSlug, movie_title: movieTitle, created_at: store.isoDate() };
  rows.unshift(item);
  if (!store.writeJson('updates.json', rows.slice(0, 100))) throw new Error('Could not save the update.');
  try { item.delivery = await sendUpdate(item); }
  catch (e) { item.delivery = { recipients: 0, sent: 0, failed: 0, mail_configured: false, error: e.message }; }
  return item;
}

// ---------- uploads ----------
const MAX_VIDEO = 2 * 1024 ** 3, MAX_POSTER = 8 * 1024 ** 2;
const VIDEO_EXT = ['mp4', 'webm', 'mkv', 'mov', 'm4v'], POSTER_EXT = ['jpg', 'jpeg', 'png', 'webp'];
const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

function moveFile(src, dest) {
  try { fs.renameSync(src, dest); }
  catch { fs.copyFileSync(src, dest); fs.unlinkSync(src); }
  try { fs.chmodSync(dest, 0o644); } catch { /* ignore */ }
}
function looksLikeImage(file) {
  const b = Buffer.alloc(12); const fd = fs.openSync(file, 'r'); fs.readSync(fd, b, 0, 12, 0); fs.closeSync(fd);
  return (b[0] === 0xFF && b[1] === 0xD8) || b.subarray(1, 4).toString() === 'PNG' || (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP');
}
function fmtBytes(n) { if (n <= 0) return '0 B'; const u = ['B', 'KB', 'MB', 'GB']; const p = Math.min(Math.floor(Math.log(n) / Math.log(1024)), 3); return Math.round((n / 1024 ** p) * 100) / 100 + ' ' + u[p]; }
const fmtDuration = (s) => { const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60, p = (n) => String(n).padStart(2, '0'); return h > 0 ? `${h}:${p(m)}:${p(sec)}` : `${m}:${p(sec)}`; };
function probeDuration(file) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file], { timeout: 15000 }, (err, out) => {
      const s = parseFloat(String(out || '').trim());
      resolve(err || !(s > 0) ? null : fmtDuration(Math.round(s)));
    });
  });
}
async function handleVideo(file) {
  const dir = path.join(store.UPLOAD_ROOT, 'videos'); fs.mkdirSync(dir, { recursive: true });
  if (!file || file.error) return { ok: false, error: 'No file was uploaded.' };
  if (file.size > MAX_VIDEO) { fs.unlink(file.tmp_name, () => {}); return { ok: false, error: 'Video is larger than the 2GB limit.' }; }
  const ext = path.extname(file.name).slice(1).toLowerCase();
  if (!VIDEO_EXT.includes(ext)) { fs.unlink(file.tmp_name, () => {}); return { ok: false, error: 'Unsupported video format. Allowed: ' + VIDEO_EXT.join(', ') }; }
  const safe = `${stamp()}-${crypto.randomBytes(4).toString('hex')}.${ext}`, dest = path.join(dir, safe);
  try { moveFile(file.tmp_name, dest); } catch { return { ok: false, error: 'Could not save the uploaded video. Check that the uploads/videos folder is writable.' }; }
  return { ok: true, url: store.UPLOAD_VIDEO_URL_PREFIX + safe, filename: safe, size: fs.statSync(dest).size, duration: await probeDuration(dest) };
}
function handlePoster(file) {
  const dir = path.join(store.UPLOAD_ROOT, 'posters'); fs.mkdirSync(dir, { recursive: true });
  if (!file || file.error) return { ok: false, error: 'No file was uploaded.' };
  if (file.size > MAX_POSTER) { fs.unlink(file.tmp_name, () => {}); return { ok: false, error: 'Poster image is larger than the 8MB limit.' }; }
  const ext = path.extname(file.name).slice(1).toLowerCase();
  if (!POSTER_EXT.includes(ext)) { fs.unlink(file.tmp_name, () => {}); return { ok: false, error: 'Unsupported image format. Allowed: ' + POSTER_EXT.join(', ') }; }
  if (!looksLikeImage(file.tmp_name)) { fs.unlink(file.tmp_name, () => {}); return { ok: false, error: 'The uploaded file is not a valid image.' }; }
  const safe = `${stamp()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  try { moveFile(file.tmp_name, path.join(dir, safe)); } catch { return { ok: false, error: 'Could not save the uploaded poster.' }; }
  return { ok: true, url: store.UPLOAD_POSTER_URL_PREFIX + safe, filename: safe };
}
const resolvePoster = (pasted, uploaded) => uploaded || (String(pasted || '').trim() || null);

module.exports = {
  trackVisit, analyticsSummary, recentVisits, visits, subscribe, latestUpdates, addUpdate,
  handleVideo, handlePoster, resolvePoster, fmtBytes,
};
