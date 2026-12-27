'use strict';
// Request parsing (query, urlencoded, JSON, streaming multipart) + response helpers.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('Body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Streaming multipart/form-data parser: text fields in memory, files streamed to temp files.
function parseMultipart(req, boundary, maxFileSize = Infinity) {
  return new Promise((resolve, reject) => {
    const delim = Buffer.from('\r\n--' + boundary);
    let buf = Buffer.from('\r\n');
    let state = 'preamble';
    const fields = {}, files = {}, pendingWrites = [];
    let cur = null, failed = false;
    let fileTooLarge = false;

    const fail = (e) => { if (!failed) { failed = true; reject(e); } };

    function write(chunk) {
      if (!chunk.length || !cur) return;
      if (cur.skip) return;
      if (cur.stream && cur.size + chunk.length > maxFileSize) {
        fileTooLarge = true;
        const tmp = cur.tmp, stream = cur.stream;
        stream.once('close', () => fs.unlink(tmp, (error) => {
          if (error && error.code !== 'ENOENT') console.error('Could not remove oversized upload:', error.message);
        }));
        stream.destroy();
        cur = { name: cur.name, skip: true };
        return;
      }
      if (cur.stream) { cur.size += chunk.length; cur.stream.write(chunk); }
      else { cur.len += chunk.length; if (cur.len > 1024 * 1024) return fail(new Error('Field too large')); cur.chunks.push(Buffer.from(chunk)); }
    }
    function finish() {
      if (!cur) return;
      if (cur.stream) {
        const stream = cur.stream;
        const finished = new Promise((done, fail) => {
          stream.once('finish', done);
          stream.once('error', fail);
        });
        finished.catch(() => {});
        pendingWrites.push(finished);
        stream.end();
        files[cur.name] = { name: cur.filename, tmp_name: cur.tmp, size: cur.size, type: cur.type, error: 0 };
      } else fields[cur.name] = Buffer.concat(cur.chunks).toString('utf8');
      cur = null;
    }
    function step() {
      for (;;) {
        if (state === 'preamble') {
          const i = buf.indexOf(delim);
          if (i < 0) { buf = buf.subarray(Math.max(0, buf.length - delim.length)); return; }
          buf = buf.subarray(i + delim.length); state = 'after';
        } else if (state === 'after') {
          if (buf.length < 2) return;
          if (buf[0] === 45 && buf[1] === 45) { state = 'end'; return; }
          const i = buf.indexOf('\r\n');
          if (i < 0) return;
          buf = buf.subarray(i + 2); state = 'headers';
        } else if (state === 'headers') {
          const i = buf.indexOf('\r\n\r\n');
          if (i < 0) return;
          const head = buf.subarray(0, i).toString('utf8'); buf = buf.subarray(i + 4);
          const disp = /content-disposition:[^\r\n]*/i.exec(head)?.[0] || '';
          const name = /\bname="([^"]*)"/i.exec(disp)?.[1] || '';
          const filename = /\bfilename="([^"]*)"/i.exec(disp)?.[1];
          const type = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1] || '';
          if (filename !== undefined) {
            if (filename === '') cur = { name, skip: true, stream: null, chunks: [], len: 0 }; // empty file input
            else {
              const tmp = path.join(os.tmpdir(), 'cn-' + crypto.randomBytes(8).toString('hex'));
              cur = { name, filename, type, tmp, size: 0, stream: fs.createWriteStream(tmp) };
            }
          } else cur = { name, chunks: [], len: 0, stream: null };
          state = 'body';
        } else if (state === 'body') {
          const i = buf.indexOf(delim);
          if (i >= 0) {
            write(buf.subarray(0, i)); buf = buf.subarray(i + delim.length);
            if (cur && cur.skip) cur = null; else finish();
            state = 'after';
          } else {
            const keep = delim.length - 1;
            if (buf.length > keep) { write(buf.subarray(0, buf.length - keep)); buf = buf.subarray(buf.length - keep); }
            return;
          }
        } else return;
      }
    }
    req.on('data', (c) => {
      if (failed) return;
      buf = Buffer.concat([buf, c]);
      step();
      if (cur && cur.stream && cur.stream.writableNeedDrain) { req.pause(); cur.stream.once('drain', () => req.resume()); }
    });
    req.on('end', async () => {
      if (failed) return;
      if (cur && cur.stream) { cur.stream.end(); fs.unlink(cur.tmp, () => {}); }
      try {
        await Promise.all(pendingWrites);
      } catch (error) {
        return fail(error);
      }
      if (fileTooLarge) return fail(new ApiError('File size exceeds the 2MB limit.', 400, { message: 'File size exceeds the 2MB limit.' }));
      resolve({ fields, files });
    });
    req.on('error', fail);
  });
}

async function parseRequest(req, url) {
  const query = Object.fromEntries(url.searchParams);
  let body = {}, files = {};
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const ct = String(req.headers['content-type'] || '');
    if (ct.startsWith('multipart/form-data')) {
      const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
      if (m) {
        const maxFileSize = url.pathname === '/api/auth/profile' ? 2 * 1024 * 1024 : Infinity;
        ({ fields: body, files } = await parseMultipart(req, m[1] || m[2], maxFileSize));
      }
    } else if (ct.includes('application/json')) {
      try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { body = {}; }
    } else {
      body = Object.fromEntries(new URLSearchParams((await readBody(req)).toString('utf8')));
    }
  }
  return { query, body, files };
}

function sendJson(res, payload, status = 200) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

class ApiError extends Error { constructor(message, status = 400, extra = {}) { super(message); this.status = status; this.extra = extra; } }

module.exports = { parseCookies, parseRequest, sendJson, ApiError };
