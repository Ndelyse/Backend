'use strict';
// Tiny .env loader (same semantics as the PHP load_env()): real environment wins.
const fs = require('fs');
const path = require('path');

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (let line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    const key = line.slice(0, i).trim();
    let value = line.slice(i + 1).trim();
    if (value.length >= 2 && ((value[0] === '"' && value.at(-1) === '"') || (value[0] === "'" && value.at(-1) === "'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

function env(key, def = null) {
  const v = process.env[key];
  if (v === undefined) return def;
  const l = v.toLowerCase();
  if (l === 'true' || l === '(true)') return true;
  if (l === 'false' || l === '(false)') return false;
  if (l === 'null' || l === '(null)') return null;
  return v;
}

const ROOT = path.resolve(__dirname, '..');
loadEnv(path.join(ROOT, '.env'));

module.exports = { env, ROOT };
