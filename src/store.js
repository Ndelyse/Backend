'use strict';
// PostgreSQL JSONB store using the existing JSON document shapes.
const fs = require('fs');
const path = require('path');
const { ROOT } = require('./env');
const { pool } = require('./database');

const DEFAULT_STORE_DIR = path.join(ROOT, 'storage');
const STORE_DIR = path.resolve(process.env.CINENOVA_STORAGE_DIR || DEFAULT_STORE_DIR);
const UPLOAD_ROOT = process.env.CINENOVA_UPLOAD_DIR || path.join(ROOT, 'uploads');
const UPLOAD_VIDEO_URL_PREFIX = '/uploads/videos/';
const UPLOAD_POSTER_URL_PREFIX = '/uploads/posters/';
const SCHEMA_FILE = path.resolve(__dirname, '..', 'schema.sql');

if (STORE_DIR !== DEFAULT_STORE_DIR) {
  fs.mkdirSync(STORE_DIR, { recursive: true });
  for (const entry of fs.readdirSync(DEFAULT_STORE_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const target = path.join(STORE_DIR, entry.name);
    if (!fs.existsSync(target)) fs.copyFileSync(path.join(DEFAULT_STORE_DIR, entry.name), target);
  }
}

const keyFor = (name) => path.basename(name, '.json');

async function initialize() {
  const schema = fs.readFileSync(SCHEMA_FILE, 'utf8');
  await pool.query(schema);
  await pool.query('ALTER TABLE cinenova_store ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()');

  for (const entry of fs.readdirSync(STORE_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    let value;
    if (entry.name === 'movies-catalog.json') {
      value = [...readCatalogFromFile()];
    } else {
      value = JSON.parse(fs.readFileSync(path.join(STORE_DIR, entry.name), 'utf8'));
    }
    await pool.query(
      'INSERT INTO cinenova_store (store_key, store_value) VALUES ($1, $2::jsonb) ON CONFLICT (store_key) DO NOTHING',
      [keyFor(entry.name), JSON.stringify(value)],
    );
  }
}

async function readJson(name, def = []) {
  const result = await pool.query('SELECT store_value FROM cinenova_store WHERE store_key = $1', [keyFor(name)]);
  if (!result.rows.length) return def;
  const data = result.rows[0].store_value;
  return data !== null && typeof data === 'object' ? data : def;
}

async function readLegacyJson(name, def = []) {
  const result = await pool.query('SELECT store_value FROM cinenova_store WHERE store_key = $1', [keyFor(name)]);
  if (result.rows.length) {
    const data = result.rows[0].store_value;
    return data !== null && typeof data === 'object' ? data : def;
  }
  const file = path.join(STORE_DIR, path.basename(name));
  if (!fs.existsSync(file)) return def;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return data !== null && typeof data === 'object' ? data : def;
}

async function writeJson(name, data) {
  await pool.query(
    `INSERT INTO cinenova_store (store_key, store_value) VALUES ($1, $2::jsonb)
     ON CONFLICT (store_key) DO UPDATE SET store_value = EXCLUDED.store_value, updated_at = now()`,
    [keyFor(name), JSON.stringify(data)],
  );
  return true;
}

// ---- Order-preserving catalog objects -------------------------------------
// Plain JS objects reorder integer-like keys (e.g. a "1917" slug). The catalog
// order matters (it is the display order), so it is read/written as a Map.
function topLevelKeys(text) {
  const keys = []; let depth = 0, i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (depth === 1) {
        let k = j + 1; while (/\s/.test(text[k] || '')) k++;
        if (text[k] === ':') keys.push(JSON.parse(text.slice(i, j + 1)));
      }
      i = j + 1; continue;
    }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
    i++;
  }
  return keys;
}

function readCatalogFromFile() {
  try {
    const text = fs.readFileSync(path.join(STORE_DIR, 'movies-catalog.json'), 'utf8');
    const obj = JSON.parse(text);
    if (!obj || Array.isArray(obj)) return new Map();
    const m = new Map();
    for (const k of topLevelKeys(text)) if (k in obj) m.set(k, obj[k]);
    for (const k of Object.keys(obj)) if (!m.has(k)) m.set(k, obj[k]);
    return m;
  } catch { return new Map(); }
}

async function readCatalog() {
  const rows = await readJson('movies-catalog.json', []);
  if (Array.isArray(rows)) return new Map(rows);
  return new Map(Object.entries(rows));
}

async function writeCatalog(map) {
  return writeJson('movies-catalog.json', [...map]);
}

function nextId(rows) { return rows.reduce((m, r) => Math.max(m, parseInt(r && r.id, 10) || 0), 0) + 1; }

function slugify(text) {
  const s = String(text || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s || 'item-' + require('crypto').randomBytes(3).toString('hex');
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(str) {
  let c = 0xFFFFFFFF;
  for (const b of Buffer.from(str, 'utf8')) c = CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
const syntheticId = (slug) => 900000000 + (crc32(slug) % 99999999);

function isValidUrl(u) { try { const p = new URL(u); return p.protocol === 'http:' || p.protocol === 'https:'; } catch { return false; } }

// "Label | url" lines -> { Label: url }
function parseEpisodeLines(raw) {
  const episodes = {};
  for (let line of String(raw || '').split(/\r\n|\r|\n/)) {
    line = line.trim();
    if (!line || !line.includes('|')) continue;
    const i = line.indexOf('|');
    const label = line.slice(0, i).trim(), url = line.slice(i + 1).trim();
    if (!label || !url) continue;
    const validEmbed = isValidUrl(url);
    const localUpload = url.startsWith(UPLOAD_VIDEO_URL_PREFIX) && !url.includes('..');
    if (!validEmbed && !localUpload) continue;
    episodes[label] = url;
  }
  return episodes;
}
const episodesToLines = (eps) => Object.entries(eps || {}).map(([l, u]) => l + ' | ' + u).join('\n');

// PHP date('c') equivalent (UTC)
const isoDate = (d = new Date()) => d.toISOString().replace(/\.\d{3}Z$/, '+00:00');

module.exports = {
  STORE_DIR, UPLOAD_ROOT, UPLOAD_VIDEO_URL_PREFIX, UPLOAD_POSTER_URL_PREFIX,
  initialize, readJson, readLegacyJson, writeJson, readCatalog, writeCatalog, nextId, slugify, syntheticId,
  parseEpisodeLines, episodesToLines, isoDate, crc32,
};
