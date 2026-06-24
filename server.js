'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 4000;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DB_PATH = path.join(__dirname, 'waitlist.db');

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
const db = new DatabaseSync(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS waitlist (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    first_name TEXT NOT NULL,
    last_name  TEXT NOT NULL,
    email      TEXT NOT NULL,
    phone      TEXT NOT NULL,
    message    TEXT,
    created_at TEXT NOT NULL,
    ip         TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_email ON waitlist (email COLLATE NOCASE);
`);

const insertRow = db.prepare(
  `INSERT INTO waitlist (first_name, last_name, email, phone, message, created_at, ip)
   VALUES (?, ?, ?, ?, ?, ?, ?)`
);
const findByEmail = db.prepare(`SELECT id FROM waitlist WHERE email = ? COLLATE NOCASE`);
const listAll = db.prepare(`SELECT * FROM waitlist ORDER BY id DESC`);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function json(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(s);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) { reject(Object.assign(new Error('Too large'), { status: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveFile(req, res, urlPath) {
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  const filePath = path.join(PUBLIC_DIR, path.normalize(decodeURIComponent(rel)));
  if (path.relative(PUBLIC_DIR, filePath).startsWith('..')) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.ico': 'image/x-icon' };
    const ct = types[path.extname(filePath)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': ct + '; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  });
}

function csvEscape(v) {
  let s = String(v ?? '');
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
async function handleSubmit(req, res) {
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch (e) { return json(res, e.status || 400, { ok: false, error: 'Bad request.' }); }

  const first = String(body.firstName ?? '').trim();
  const last  = String(body.lastName  ?? '').trim();
  const email = String(body.email     ?? '').trim();
  const phone = String(body.phone     ?? '').trim();
  const msg   = String(body.message   ?? '').trim().slice(0, 1000);

  const errors = {};
  if (!first) errors.firstName = 'First name is required.';
  if (!last)  errors.lastName  = 'Last name is required.';
  if (!email)              errors.email = 'Email is required.';
  else if (!EMAIL_RE.test(email)) errors.email = 'Enter a valid email.';
  if (!phone)                           errors.phone = 'Phone is required.';
  else if (phone.replace(/\D/g,'').length < 7) errors.phone = 'Enter a valid phone number.';

  if (Object.keys(errors).length) return json(res, 400, { ok: false, errors });

  const ip = req.socket.remoteAddress || '';
  try {
    const r = insertRow.run(first, last, email, phone, msg || null, new Date().toISOString(), ip);
    return json(res, 201, { ok: true, id: Number(r.lastInsertRowid) });
  } catch (e) {
    if (String(e.message).toUpperCase().includes('UNIQUE')) {
      const row = findByEmail.get(email);
      return json(res, 200, { ok: true, id: row?.id ?? null, deduped: true });
    }
    console.error(e);
    return json(res, 500, { ok: false, error: 'Server error. Please try again.' });
  }
}

function handleList(req, res) {
  return json(res, 200, { ok: true, entries: listAll.all() });
}

function handleCsv(req, res) {
  const rows = listAll.all();
  const cols = ['id','first_name','last_name','email','phone','message','created_at'];
  const lines = [cols.join(','), ...rows.map(r => cols.map(c => csvEscape(r[c])).join(','))];
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="waitlist.csv"',
    'Cache-Control': 'no-store',
  });
  res.end(lines.join('\r\n'));
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { res.end(); return; }
  const p = url.pathname, m = req.method;

  if (m === 'POST' && p === '/api/signup')      return handleSubmit(req, res);
  if (m === 'GET'  && p === '/api/entries')     return handleList(req, res);
  if (m === 'GET'  && p === '/api/entries.csv') return handleCsv(req, res);
  if (m === 'GET'  || m === 'HEAD')             return serveFile(req, res, p);

  res.writeHead(405); res.end();
});

server.listen(PORT, HOST, () => {
  console.log(`\n  ✅  Fresh landing page running`);
  console.log(`  →  Page:    http://localhost:${PORT}`);
  console.log(`  →  Entries: http://localhost:${PORT}/admin.html`);
  console.log('');
});

process.on('SIGINT', () => { db.close(); process.exit(0); });
