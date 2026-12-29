'use strict';
// Analytics, updates, newsletter, uploads — ports of the matching PHP services.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { env } = require('./env');
const store = require('./store');
const { pool } = require('./database');

// ---------- analytics ----------
const MAX_ROWS = 5000;
const guessDevice = (ua) => { ua = ua.toLowerCase(); if (ua.includes('ipad') || ua.includes('tablet')) return 'Tablet'; if (ua.includes('mobi') || ua.includes('android') || ua.includes('iphone')) return 'Mobile'; return ua === '' ? 'Unknown' : 'Desktop'; };
const guessBrowser = (ua) => { ua = ua.toLowerCase(); if (ua.includes('edg/')) return 'Edge'; if (ua.includes('chrome/') && !ua.includes('chromium')) return 'Chrome'; if (ua.includes('firefox/')) return 'Firefox'; if (ua.includes('safari/') && !ua.includes('chrome')) return 'Safari'; return ua === '' ? 'Unknown' : 'Other'; };
function locationHeader(req, names) {
  for (const name of names) {
    const value = req.headers[name];
    if (typeof value !== 'string' || !value.trim()) continue;
    let normalized = value.trim();
    try { normalized = decodeURIComponent(normalized); } catch { /* use the original header value */ }
    normalized = normalized.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (normalized) return normalized.slice(0, 100);
  }
  return null;
}
function visitorLocation(req) {
  const city = locationHeader(req, ['cf-ipcity', 'x-vercel-ip-city', 'x-appengine-city']);
  let country = locationHeader(req, ['cf-ipcountry', 'x-vercel-ip-country', 'x-appengine-country']);
  if (country && /^[a-z]{2}$/i.test(country) && !['XX', 'T1'].includes(country.toUpperCase())) {
    try { country = new Intl.DisplayNames(['en'], { type: 'region' }).of(country.toUpperCase()) || country; }
    catch { /* keep the country code when the runtime lacks a display name */ }
  } else if (country && ['XX', 'T1'].includes(country.toUpperCase())) country = null;
  return { city, country };
}

async function initialize() {
  const migrations = [
    { key: 'legacy-visits-v1', name: 'visits.json' },
    { key: 'legacy-subscribers-v1', name: 'subscribers.json' },
    { key: 'legacy-updates-v1', name: 'updates.json' },
  ];
  for (const migration of migrations) {
    const applied = await pool.query(
      'SELECT 1 FROM cinenova_schema_migrations WHERE migration_key = $1', [migration.key],
    );
    if (applied.rowCount) continue;
    const legacy = await store.readLegacyJson(migration.name, []);
    if (!Array.isArray(legacy)) throw new Error(`Legacy ${migration.name} data must be a JSON array.`);

    if (migration.name === 'visits.json') {
      for (const row of legacy) {
        const pathName = String(row.path || '/').slice(0, 200);
        const visitedAt = Number.isFinite(Date.parse(row.timestamp || '')) ? new Date(row.timestamp) : new Date();
        const values = [
          pathName, row.ip_hash ? String(row.ip_hash).slice(0, 16) : null,
          String(row.device || 'Unknown').slice(0, 20), String(row.browser || 'Unknown').slice(0, 20),
          row.referrer ? String(row.referrer).slice(0, 255) : null, visitedAt,
        ];
        if (Number.isSafeInteger(Number(row.id)) && Number(row.id) > 0) {
          await pool.query(
            `INSERT INTO cinenova_visits (id, path, ip_hash, device, browser, referrer, visited_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
            [Number(row.id), ...values],
          );
        } else {
          await pool.query(
            `INSERT INTO cinenova_visits (path, ip_hash, device, browser, referrer, visited_at)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            values,
          );
        }
      }
      await pool.query(`SELECT setval(pg_get_serial_sequence('cinenova_visits', 'id'),
        COALESCE((SELECT MAX(id) FROM cinenova_visits), 1), EXISTS (SELECT 1 FROM cinenova_visits))`);
    } else if (migration.name === 'subscribers.json') {
      for (const row of legacy) {
        const email = String(row.email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 190) continue;
        const status = row.status === 'unsubscribed' ? 'unsubscribed' : 'active';
        const subscribedAt = Number.isFinite(Date.parse(row.subscribed_at || '')) ? new Date(row.subscribed_at) : new Date();
        const lastSentAt = Number.isFinite(Date.parse(row.last_sent_at || '')) ? new Date(row.last_sent_at) : null;
        if (Number.isSafeInteger(Number(row.id)) && Number(row.id) > 0) {
          await pool.query(
            `INSERT INTO cinenova_newsletter_subscribers (id, email, status, subscribed_at, last_sent_at)
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
            [Number(row.id), email, status, subscribedAt, lastSentAt],
          );
        } else {
          await pool.query(
            `INSERT INTO cinenova_newsletter_subscribers (email, status, subscribed_at, last_sent_at)
             VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
            [email, status, subscribedAt, lastSentAt],
          );
        }
      }
      await pool.query(`SELECT setval(pg_get_serial_sequence('cinenova_newsletter_subscribers', 'id'),
        COALESCE((SELECT MAX(id) FROM cinenova_newsletter_subscribers), 1),
        EXISTS (SELECT 1 FROM cinenova_newsletter_subscribers))`);
    } else {
      for (const row of legacy) {
        const message = String(row.message || '').trim().slice(0, 300);
        if (!message) continue;
        const createdAt = Number.isFinite(Date.parse(row.created_at || '')) ? new Date(row.created_at) : new Date();
        const values = [message, row.movie_slug || null, row.movie_title ? String(row.movie_title).slice(0, 255) : null, createdAt];
        if (Number.isSafeInteger(Number(row.id)) && Number(row.id) > 0) {
          await pool.query(
            `INSERT INTO cinenova_updates (id, message, movie_slug, movie_title, created_at)
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
            [Number(row.id), ...values],
          );
        } else {
          await pool.query(
            `INSERT INTO cinenova_updates (message, movie_slug, movie_title, created_at)
             VALUES ($1, $2, $3, $4)`,
            values,
          );
        }
      }
      await pool.query(`SELECT setval(pg_get_serial_sequence('cinenova_updates', 'id'),
        COALESCE((SELECT MAX(id) FROM cinenova_updates), 1), EXISTS (SELECT 1 FROM cinenova_updates))`);
    }

    await pool.query(
      'INSERT INTO cinenova_schema_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING',
      [migration.key],
    );
  }
}

async function trackVisit(req, visitPath, userId = null) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const ua = String(req.headers['user-agent'] || '');
  const location = visitorLocation(req);
  let ref = null;
  try { ref = req.headers.referer ? new URL(req.headers.referer).host : null; } catch { /* ignore */ }
  await pool.query(
    `INSERT INTO cinenova_visits (path, ip_hash, device, browser, referrer, user_id, city, country)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      String(visitPath || '/').slice(0, 200),
      ip ? crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16) : null,
      guessDevice(ua), guessBrowser(ua), ref ? ref.slice(0, 255) : null,
      Number.isSafeInteger(Number(userId)) && Number(userId) > 0 ? Number(userId) : null,
      location.city, location.country,
    ],
  );
  await pool.query(
    `DELETE FROM cinenova_visits WHERE id IN (
       SELECT id FROM cinenova_visits ORDER BY visited_at DESC, id DESC OFFSET $1
     )`,
    [MAX_ROWS],
  );
}
const visits = async () => (await pool.query(
  `SELECT id, path, ip_hash, device, browser, referrer, visited_at
   FROM cinenova_visits ORDER BY visited_at, id`,
)).rows.map((row) => ({
  id: Number(row.id), path: row.path, ip_hash: row.ip_hash, device: row.device,
  browser: row.browser, referrer: row.referrer, timestamp: new Date(row.visited_at).toISOString(),
}));
async function analyticsSummary(days = 30) {
  const rows = await visits(), cutoff = Date.now() - days * 864e5;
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
const recentVisits = async (limit = 100) => (await pool.query(
  `SELECT id, path, ip_hash, device, browser, referrer, city, country, visited_at
   FROM cinenova_visits ORDER BY visited_at DESC, id DESC LIMIT $1`,
  [Math.max(1, Math.min(500, Number(limit) || 100))],
)).rows.map((row) => ({
  id: Number(row.id), path: row.path, ip_hash: row.ip_hash, device: row.device,
  browser: row.browser, referrer: row.referrer, city: row.city, country: row.country,
  location: [row.city, row.country].filter(Boolean).join(', ') || 'Unknown',
  timestamp: new Date(row.visited_at).toISOString(),
}));
const visitCount = async () => Number((await pool.query('SELECT count(*)::integer AS total FROM cinenova_visits')).rows[0].total);
const deleteVisit = async (id) => (await pool.query('DELETE FROM cinenova_visits WHERE id = $1', [Number(id)])).rowCount > 0;
const userVisits = async (userId) => (await pool.query(
  `SELECT id, path, visited_at FROM cinenova_visits
   WHERE user_id = $1 ORDER BY visited_at DESC, id DESC`,
  [Number(userId)],
)).rows.map((row) => ({ id: Number(row.id), path: row.path, timestamp: new Date(row.visited_at).toISOString() }));

async function listUserMessages(userId) {
  return (await pool.query(
    `SELECT m.id, m.sender_role, m.message, m.created_at, m.user_read_at
     FROM cinenova_user_messages m
     LEFT JOIN cinenova_user_dismissals d
       ON d.user_id = m.user_id AND d.item_type = 'message' AND d.item_id = m.id
     WHERE m.user_id = $1 AND d.item_id IS NULL
     ORDER BY m.created_at, m.id`,
    [Number(userId)],
  )).rows.map((row) => ({
    id: Number(row.id), sender: row.sender_role, message: row.message,
    timestamp: new Date(row.created_at).toISOString(),
    unread: row.sender_role === 'admin' && !row.user_read_at,
  }));
}
async function addUserMessage(userId, senderRole, message) {
  const result = await pool.query(
    `INSERT INTO cinenova_user_messages (user_id, sender_role, message, admin_read_at, user_read_at)
     VALUES ($1, $2, $3,
       CASE WHEN $2 = 'user' THEN NULL ELSE now() END,
       CASE WHEN $2 = 'admin' THEN NULL ELSE now() END)
     RETURNING id, sender_role, message, created_at, user_read_at`,
    [Number(userId), senderRole, message],
  );
  const row = result.rows[0];
  return {
    id: Number(row.id), sender: row.sender_role, message: row.message,
    timestamp: new Date(row.created_at).toISOString(),
    unread: row.sender_role === 'admin' && !row.user_read_at,
  };
}
const userUnreadMessageCount = async (userId) => Number((await pool.query(
  `SELECT count(*)::integer AS total FROM cinenova_user_messages
   WHERE user_id = $1 AND sender_role = 'admin' AND user_read_at IS NULL`,
  [Number(userId)],
)).rows[0].total);
const markUserMessagesRead = async (userId) => (await pool.query(
  `UPDATE cinenova_user_messages SET user_read_at = now()
   WHERE user_id = $1 AND sender_role = 'admin' AND user_read_at IS NULL`,
  [Number(userId)],
)).rowCount;
async function dismissUserItem(userId, itemType, itemId) {
  const id = Number(itemId);
  const exists = itemType === 'update'
    ? await pool.query('SELECT 1 FROM cinenova_updates WHERE id = $1', [id])
    : await pool.query('SELECT 1 FROM cinenova_user_messages WHERE id = $1 AND user_id = $2', [id, Number(userId)]);
  if (!exists.rowCount) return false;
  await pool.query(
    `INSERT INTO cinenova_user_dismissals (user_id, item_type, item_id)
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [Number(userId), itemType, id],
  );
  if (itemType === 'message') {
    await pool.query(
      `UPDATE cinenova_user_messages SET user_read_at = COALESCE(user_read_at, now())
       WHERE id = $1 AND user_id = $2 AND sender_role = 'admin'`,
      [id, Number(userId)],
    );
  }
  return true;
}

async function adminInbox() {
  const messageRows = (await pool.query(
    `SELECT m.id, m.user_id, u.username, u.name AS user_name,
            m.sender_role, m.message, m.created_at, m.admin_read_at
     FROM cinenova_user_messages m
     JOIN cinenova_users u ON u.id = m.user_id
     ORDER BY m.created_at DESC, m.id DESC`,
  )).rows;
  const threadMap = new Map();
  for (const row of messageRows) {
    const userId = Number(row.user_id);
    if (!threadMap.has(userId)) {
      threadMap.set(userId, {
        user: { id: userId, username: row.username, name: row.user_name },
        messages: [],
      });
    }
    threadMap.get(userId).messages.push({
      id: Number(row.id), sender: row.sender_role, message: row.message,
      timestamp: new Date(row.created_at).toISOString(),
      unread: row.sender_role === 'user' && !row.admin_read_at,
    });
  }
  const threads = [...threadMap.values()].sort((a, b) => (
    Date.parse(b.messages[0]?.timestamp || '') - Date.parse(a.messages[0]?.timestamp || '')
  ));

  const commentRows = (await pool.query(
    `SELECT c.id, c.client_id, c.parent_id, c.user_id, u.username,
            c.author_name, c.author_role, c.media_type, c.item_id,
            c.body, c.created_at, c.admin_read_at
     FROM cinenova_comments c
     LEFT JOIN cinenova_users u ON u.id = c.user_id
     ORDER BY c.created_at, c.id`,
  )).rows;
  const commentClientIds = new Map(commentRows.map((row) => [Number(row.id), row.client_id]));
  const commentMap = new Map(commentRows.map((row) => [Number(row.id), {
    id: Number(row.id), client_id: row.client_id,
    parent_client_id: row.parent_id ? commentClientIds.get(Number(row.parent_id)) || null : null,
    user_id: row.user_id ? Number(row.user_id) : null,
    username: row.username || null, name: row.author_name, sender: row.author_role,
    media_type: row.media_type, item_id: row.item_id, message: row.body,
    timestamp: new Date(row.created_at).toISOString(),
    unread: row.author_role === 'user' && !row.admin_read_at,
    replies: [],
  }]));
  const comments = [];
  for (const row of commentRows) {
    const comment = commentMap.get(Number(row.id));
    if (row.parent_id) commentMap.get(Number(row.parent_id))?.replies.push(comment);
    else comments.push(comment);
  }
  return { threads, comments };
}
const adminUnreadCount = async () => Number((await pool.query(
  `SELECT
     (SELECT count(*) FROM cinenova_user_messages WHERE sender_role = 'user' AND admin_read_at IS NULL)
     + (SELECT count(*) FROM cinenova_comments WHERE parent_id IS NULL AND author_role = 'user' AND admin_read_at IS NULL)
     AS total`,
)).rows[0].total);
async function markAdminInboxRead() {
  await pool.query(
    `UPDATE cinenova_user_messages SET admin_read_at = now()
     WHERE sender_role = 'user' AND admin_read_at IS NULL`,
  );
  await pool.query(
    `UPDATE cinenova_comments SET admin_read_at = now()
     WHERE parent_id IS NULL AND author_role = 'user' AND admin_read_at IS NULL`,
  );
}
const deleteUserMessage = async (id) => (await pool.query(
  'DELETE FROM cinenova_user_messages WHERE id = $1', [Number(id)],
)).rowCount > 0;
const deleteComment = async (id) => (await pool.query(
  'DELETE FROM cinenova_comments WHERE id = $1', [Number(id)],
)).rowCount > 0;

// ---------- newsletter ----------
async function subscribe(email) {
  email = String(email).trim().toLowerCase();
  const existing = await pool.query(
    'SELECT * FROM cinenova_newsletter_subscribers WHERE lower(email) = lower($1)', [email],
  );
  if (existing.rowCount && existing.rows[0].status === 'active') return { created: false, subscriber: existing.rows[0] };
  if (existing.rowCount) {
    const reactivated = await pool.query(
      `UPDATE cinenova_newsletter_subscribers SET status = 'active', subscribed_at = now()
       WHERE id = $1 RETURNING *`,
      [existing.rows[0].id],
    );
    return { created: true, subscriber: reactivated.rows[0] };
  }
  try {
    const inserted = await pool.query(
      `INSERT INTO cinenova_newsletter_subscribers (email) VALUES ($1) RETURNING *`, [email],
    );
    return { created: true, subscriber: inserted.rows[0] };
  } catch (error) {
    if (error.code !== '23505') throw error;
    const raced = await pool.query(
      'SELECT * FROM cinenova_newsletter_subscribers WHERE lower(email) = lower($1)', [email],
    );
    if (raced.rowCount && raced.rows[0].status === 'active') return { created: false, subscriber: raced.rows[0] };
    throw error;
  }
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
  const active = (await pool.query(
    `SELECT id, email FROM cinenova_newsletter_subscribers
     WHERE status = 'active' AND email ~ '^[^[:space:]@]+@[^[:space:]@]+\\.[^[:space:]@]+$'`,
  )).rows;
  let body = 'CineNova — New Movie Update\n\n';
  if (update.movie_title) body += `Movie: ${update.movie_title}\n\n`;
  body += (update.message || 'New update from CineNova.') + '\n\nStay tuned for more movies and updates from CineNova.\n';
  let sent = 0, failed = 0;
  for (const s of active) (await sendMail(s.email, 'New Movie Update — CineNova', body)) ? sent++ : failed++;
  if (sent > 0) {
    await pool.query(
      `UPDATE cinenova_newsletter_subscribers SET last_sent_at = now()
       WHERE id = ANY($1::integer[])`,
      [active.map((s) => Number(s.id))],
    );
  }
  return { recipients: active.length, sent, failed, mail_configured: String(env('MAIL_FROM', '') || '').trim() !== '' };
}

// ---------- updates ----------
async function latestUpdates(limit = 5, userId = null) {
  return (await pool.query(
    `SELECT u.id, u.message, u.movie_slug, u.movie_title, u.created_at
     FROM cinenova_updates u
     WHERE $2::integer IS NULL OR NOT EXISTS (
       SELECT 1 FROM cinenova_user_dismissals d
       WHERE d.user_id = $2 AND d.item_type = 'update' AND d.item_id = u.id
     )
     ORDER BY u.created_at DESC, u.id DESC LIMIT $1`,
    [Math.max(1, Math.min(limit, 20)), userId === null ? null : Number(userId)],
  )).rows.map((row) => ({ ...row, id: Number(row.id), created_at: new Date(row.created_at).toISOString() }));
}
async function addUpdate(message, movieSlug = null, movieTitle = null) {
  const result = await pool.query(
    `INSERT INTO cinenova_updates (message, movie_slug, movie_title)
     VALUES ($1, $2, $3) RETURNING id, message, movie_slug, movie_title, created_at`,
    [message.trim(), movieSlug, movieTitle],
  );
  const item = { ...result.rows[0], id: Number(result.rows[0].id), created_at: new Date(result.rows[0].created_at).toISOString() };
  try { item.delivery = await sendUpdate(item); }
  catch (e) { item.delivery = { recipients: 0, sent: 0, failed: 0, mail_configured: false, error: e.message }; }
  return item;
}
const deleteUpdate = async (id) => (await pool.query(
  'DELETE FROM cinenova_updates WHERE id = $1', [Number(id)],
)).rowCount > 0;

// ---------- account media ----------
async function listWatchlist(userId) {
  const result = await pool.query(
    `SELECT media_type, item_id, title, poster_url, watch_url, created_at, updated_at
     FROM cinenova_watchlist WHERE user_id = $1 ORDER BY updated_at DESC, item_id`,
    [userId],
  );
  return result.rows.map((row) => ({ ...row, id: row.item_id }));
}
async function saveWatchlistItem(userId, item) {
  const result = await pool.query(
    `INSERT INTO cinenova_watchlist (user_id, media_type, item_id, title, poster_url, watch_url)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id, media_type, item_id) DO UPDATE SET
       title = EXCLUDED.title, poster_url = EXCLUDED.poster_url, watch_url = EXCLUDED.watch_url,
       updated_at = now()
     RETURNING media_type, item_id, title, poster_url, watch_url, created_at, updated_at`,
    [userId, item.media_type, item.item_id, item.title, item.poster_url, item.watch_url],
  );
  return { ...result.rows[0], id: result.rows[0].item_id };
}
async function syncWatchlist(userId, items) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const item of items) {
      await client.query(
        `INSERT INTO cinenova_watchlist (user_id, media_type, item_id, title, poster_url, watch_url)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (user_id, media_type, item_id) DO UPDATE SET
           title = EXCLUDED.title, poster_url = EXCLUDED.poster_url, watch_url = EXCLUDED.watch_url,
           updated_at = now()`,
        [userId, item.media_type, item.item_id, item.title, item.poster_url, item.watch_url],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return listWatchlist(userId);
}
async function deleteWatchlistItem(userId, mediaType, itemId) {
  const result = await pool.query(
    'DELETE FROM cinenova_watchlist WHERE user_id = $1 AND media_type = $2 AND item_id = $3',
    [userId, mediaType, itemId],
  );
  return result.rowCount > 0;
}

async function listWatchProgress(userId) {
  return (await pool.query(
    `SELECT media_type, item_id, title, poster_url, watch_url, season_number, episode_number,
      position_seconds, duration_seconds, updated_at
     FROM cinenova_watch_progress WHERE user_id = $1 ORDER BY updated_at DESC`,
    [userId],
  )).rows.map((row) => ({ ...row, id: row.item_id }));
}
async function saveWatchProgress(userId, progress) {
  const result = await pool.query(
    `INSERT INTO cinenova_watch_progress
       (user_id, media_type, item_id, title, poster_url, watch_url, season_number, episode_number, position_seconds, duration_seconds)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (user_id, media_type, item_id, season_number, episode_number) DO UPDATE SET
       title = EXCLUDED.title, poster_url = EXCLUDED.poster_url, watch_url = EXCLUDED.watch_url,
       position_seconds = EXCLUDED.position_seconds, duration_seconds = EXCLUDED.duration_seconds, updated_at = now()
     RETURNING media_type, item_id, title, poster_url, watch_url, season_number, episode_number,
       position_seconds, duration_seconds, updated_at`,
    [
      userId, progress.media_type, progress.item_id, progress.title, progress.poster_url, progress.watch_url,
      progress.season_number, progress.episode_number, progress.position_seconds, progress.duration_seconds,
    ],
  );
  return { ...result.rows[0], id: result.rows[0].item_id };
}
async function syncWatchProgress(userId, items) {
  for (const progress of items) await saveWatchProgress(userId, progress);
  return listWatchProgress(userId);
}
async function deleteWatchProgress(userId, mediaType, itemId, seasonNumber, episodeNumber) {
  const result = await pool.query(
    `DELETE FROM cinenova_watch_progress
     WHERE user_id = $1 AND media_type = $2 AND item_id = $3
       AND season_number = $4 AND episode_number = $5`,
    [userId, mediaType, itemId, seasonNumber, episodeNumber],
  );
  return result.rowCount > 0;
}
async function clearWatchProgress(userId) {
  await pool.query('DELETE FROM cinenova_watch_progress WHERE user_id = $1', [userId]);
}

async function listComments(mediaType, itemId) {
  const rows = (await pool.query(
    `WITH recent_roots AS (
       SELECT id FROM cinenova_comments
       WHERE media_type = $1 AND item_id = $2 AND parent_id IS NULL
       ORDER BY created_at DESC, id DESC LIMIT 200
     )
     SELECT c.id, c.client_id, c.parent_id, c.media_type, c.item_id,
            c.author_name, c.author_role, c.body, c.created_at
     FROM cinenova_comments c
     WHERE c.media_type = $1 AND c.item_id = $2
       AND (c.id IN (SELECT id FROM recent_roots) OR c.parent_id IN (SELECT id FROM recent_roots))
     ORDER BY c.created_at, c.id`,
    [mediaType, itemId],
  )).rows;
  const commentMap = new Map(rows.map((row) => [Number(row.id), {
    client_id: row.client_id, media_type: row.media_type, item_id: row.item_id,
    name: row.author_name, sender: row.author_role, text: row.body,
    date: new Date(row.created_at).toISOString(), replies: [],
  }]));
  const threaded = [];
  for (const row of rows) {
    const item = commentMap.get(Number(row.id));
    if (row.parent_id) commentMap.get(Number(row.parent_id))?.replies.push(item);
    else threaded.push(item);
  }
  return threaded.reverse().map((comment) => ({
    ...comment,
    replies: comment.replies.reverse(),
  }));
}
async function addComment({ clientId, userId, mediaType, itemId, name, text, authorRole = 'user', parentId = null }) {
  const result = await pool.query(
    `INSERT INTO cinenova_comments (client_id, parent_id, user_id, media_type, item_id, author_name, author_role, body, admin_read_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $7 = 'user' THEN NULL ELSE now() END)
     ON CONFLICT (client_id) DO NOTHING
     RETURNING client_id, parent_id, media_type, item_id, author_name, author_role, body, created_at`,
    [clientId, parentId, userId, mediaType, itemId, name, authorRole, text],
  );
  if (result.rowCount) {
    const row = result.rows[0];
    return {
      created: true, comment: {
        client_id: row.client_id, parent_id: row.parent_id,
        media_type: row.media_type, item_id: row.item_id,
        name: row.author_name, sender: row.author_role, text: row.body, date: new Date(row.created_at).toISOString(),
      },
    };
  }
  const existing = await pool.query(
    `SELECT client_id, parent_id, media_type, item_id, author_name, author_role, body, created_at
     FROM cinenova_comments WHERE client_id = $1 AND media_type = $2 AND item_id = $3`,
    [clientId, mediaType, itemId],
  );
  if (!existing.rowCount) return { created: false, comment: null };
  const row = existing.rows[0];
  return {
    created: false, comment: {
      client_id: row.client_id, parent_id: row.parent_id,
      media_type: row.media_type, item_id: row.item_id,
      name: row.author_name, sender: row.author_role, text: row.body, date: new Date(row.created_at).toISOString(),
    },
  };
}

async function addAdminCommentReply({ parentId, clientId, userId, name, text }) {
  const parentResult = await pool.query(
    `SELECT id, parent_id, media_type, item_id FROM cinenova_comments WHERE id = $1`,
    [Number(parentId)],
  );
  if (!parentResult.rowCount) return null;
  const parent = parentResult.rows[0];
  const rootId = parent.parent_id || parent.id;
  const rootResult = await pool.query(
    'SELECT media_type, item_id FROM cinenova_comments WHERE id = $1 AND parent_id IS NULL',
    [rootId],
  );
  if (!rootResult.rowCount) return null;
  const root = rootResult.rows[0];
  return addComment({
    clientId, userId, mediaType: root.media_type, itemId: root.item_id,
    name, text, authorRole: 'admin', parentId: Number(rootId),
  });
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
  initialize, trackVisit, visitorLocation, analyticsSummary, recentVisits, visitCount, deleteVisit, userVisits,
  listUserMessages, addUserMessage, userUnreadMessageCount, markUserMessagesRead, dismissUserItem,
  adminInbox, adminUnreadCount, markAdminInboxRead, deleteUserMessage, deleteComment,
  visits, subscribe, latestUpdates, addUpdate, deleteUpdate,
  listWatchlist, saveWatchlistItem, syncWatchlist, deleteWatchlistItem,
  listWatchProgress, saveWatchProgress, syncWatchProgress, deleteWatchProgress, clearWatchProgress,
  listComments, addComment, addAdminCommentReply,
  handleVideo, handlePoster, resolvePoster, fmtBytes,
};
