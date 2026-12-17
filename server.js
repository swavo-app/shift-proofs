'use strict';

/*
 * صفحة رفع طلبات وإثباتات الشيفتات
 * تطوير أحمد مسعد - كل الحقوق محفوظة (c) 2026
 *
 * Env vars:
 *   DATABASE_URL  - Postgres connection string (Neon)
 *   ADMIN_KEY     - secret key for the admin page (/admin?key=...)
 *   CLOSE_AT      - fallback datetime for "once" mode (default 2026-12-22T17:00:00+02:00)
 *   PORT          - provided by the host
 */

const express = require('express');
const { Pool } = require('pg');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const FALLBACK_CLOSE_AT = process.env.CLOSE_AT || '2026-12-22T17:00:00+02:00';
const TZ = 'Africa/Cairo';
const MAX_PER_IP_PER_HOUR = 25;
const CLOSE_WEEKDAY = 2; // Tuesday
const CLOSE_HOUR = 17;

if (!process.env.DATABASE_URL) {
  console.error('FATAL: DATABASE_URL is not set');
  process.exit(1);
}
if (!ADMIN_KEY) {
  console.error('FATAL: ADMIN_KEY is not set');
  process.exit(1);
}

const dbUrl = process.env.DATABASE_URL;
const pool = new Pool({
  connectionString: dbUrl,
  ssl: /neon\.tech|sslmode=require/.test(dbUrl) ? { rejectUnauthorized: false } : undefined,
  max: 5,
  idleTimeoutMillis: 30000
});

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '12mb' }));

/* ---------------------------------- db ---------------------------------- */

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS leaders (
      id serial PRIMARY KEY,
      name text NOT NULL UNIQUE,
      lead_name text,
      active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`ALTER TABLE leaders ADD COLUMN IF NOT EXISTS lead_name text`);
  await pool.query(`ALTER TABLE leaders ADD COLUMN IF NOT EXISTS sort int`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS agents (
      id serial PRIMARY KEY,
      leader_id integer NOT NULL REFERENCES leaders(id) ON DELETE CASCADE,
      name text NOT NULL,
      active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (leader_id, name)
    );
  `);
  await pool.query(`ALTER TABLE agents ADD COLUMN IF NOT EXISTS sort int`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reqs (
      id serial PRIMARY KEY,
      agent_name text NOT NULL,
      emp_code text NOT NULL,
      leader_id integer,
      leader_name text,
      role text,
      req_type text,
      details text,
      proof_mime text,
      proof_data bytea,
      created_at timestamptz NOT NULL DEFAULT now(),
      ip text
    );
  `);
  await pool.query(`ALTER TABLE reqs ADD COLUMN IF NOT EXISTS role text`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key text PRIMARY KEY,
      value text
    );
  `);
  await pool.query(
    `INSERT INTO settings (key, value) VALUES
       ('close_mode', 'weekly'),
       ('close_at', $1),
       ('reopen_hours', '7')
     ON CONFLICT (key) DO NOTHING`,
    [FALLBACK_CLOSE_AT]
  );
  const { rows } = await pool.query('SELECT count(*)::int AS c FROM leaders WHERE active = true');
  if (rows[0].c === 0) {
    const seed = ['تيم ١', 'تيم ٢', 'تيم ٣', 'تيم ٤'];
    for (const name of seed) {
      await pool.query('INSERT INTO leaders (name) VALUES ($1) ON CONFLICT DO NOTHING', [name]);
    }
  }
}

async function getSettings() {
  const { rows } = await pool.query('SELECT key, value FROM settings');
  const out = { close_mode: 'weekly', close_at: FALLBACK_CLOSE_AT, reopen_hours: '7' };
  for (const r of rows) out[r.key] = r.value;
  return out;
}

async function structure() {
  const { rows: leaders } = await pool.query(
    'SELECT id, name, lead_name FROM leaders WHERE active = true ORDER BY sort NULLS LAST, id ASC'
  );
  const { rows: agents } = await pool.query(
    'SELECT id, leader_id, name FROM agents WHERE active = true ORDER BY sort NULLS LAST, name ASC'
  );
  return leaders.map((l) => ({
    id: l.id,
    name: l.name,
    lead_name: l.lead_name || '',
    agents: agents.filter((a) => a.leader_id === l.id).map((a) => ({ id: a.id, name: a.name }))
  }));
}

/* ----------------------------- cairo time ------------------------------- */

function cairoParts(date) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  });
  const o = {};
  for (const p of f.formatToParts(date)) {
    if (p.type !== 'literal') o[p.type] = parseInt(p.value, 10);
  }
  return { y: o.year, m: o.month, d: o.day, h: o.hour % 24, mi: o.minute };
}

// UTC instant for a Cairo wall-clock time
function cairoToUtc(y, m, d, h, mi) {
  let ts = Date.UTC(y, m - 1, d, h, mi, 0);
  for (let i = 0; i < 3; i++) {
    const p = cairoParts(new Date(ts));
    const want = Date.UTC(y, m - 1, d, h, mi, 0);
    const got = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, 0);
    const diff = got - want;
    if (diff === 0) break;
    ts -= diff;
  }
  return ts;
}

// most recent Tuesday 17:00 Cairo at or before `now`
function lastCloseInstant(now) {
  const p = cairoParts(new Date(now));
  const dow = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
  let back = (dow - CLOSE_WEEKDAY + 7) % 7;
  let cand = cairoToUtc(p.y, p.m, p.d - back, CLOSE_HOUR, 0);
  if (cand > now) cand = cairoToUtc(p.y, p.m, p.d - back - 7, CLOSE_HOUR, 0);
  return cand;
}

function computeState(settings, now) {
  now = now || Date.now();
  const mode = settings.close_mode || 'weekly';
  if (mode === 'open') {
    return { open: true, mode, nextClose: null, reopenAt: null };
  }
  if (mode === 'closed') {
    return { open: false, mode, nextClose: null, reopenAt: null };
  }
  if (mode === 'once') {
    const t = Date.parse(settings.close_at);
    if (isNaN(t)) return { open: true, mode, nextClose: null, reopenAt: null };
    return { open: now < t, mode, nextClose: t, reopenAt: null };
  }
  // weekly
  const reopenHours = Math.max(0, Math.min(168, parseInt(settings.reopen_hours, 10) || 0));
  const last = lastCloseInstant(now);
  const reopenAt = last + reopenHours * 3600 * 1000;
  const open = now >= reopenAt;
  const nextClose = open ? last + 7 * 24 * 3600 * 1000 : null;
  return { open, mode, nextClose, reopenAt: open ? null : reopenAt };
}

/* -------------------------------- helpers -------------------------------- */

function arDate(iso) {
  try {
    return new Intl.DateTimeFormat('ar-EG-u-nu-latn', {
      timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
      hour: '2-digit', minute: '2-digit'
    }).format(new Date(iso));
  } catch (e) {
    return String(iso);
  }
}

function arShort(iso) {
  try {
    return new Intl.DateTimeFormat('ar-EG-u-nu-latn', {
      timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
    }).format(new Date(iso));
  } catch (e) {
    return String(iso);
  }
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function keyOk(given) {
  if (!given || !ADMIN_KEY) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(ADMIN_KEY);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function requireAdmin(req, res, next) {
  const given = req.query.key || req.get('x-admin-key') || '';
  if (!keyOk(given)) return res.status(401).json({ error: 'unauthorized' });
  next();
}

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const win = 3600 * 1000;
  const arr = (hits.get(ip) || []).filter((t) => now - t < win);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > MAX_PER_IP_PER_HOUR;
}

/* ------------------------------ shared css ------------------------------- */

const CSS = `
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0}
body{font-family:"Segoe UI","Tahoma","Noto Kufi Arabic","Cairo",system-ui,-apple-system,sans-serif;
  background:#0f172a;color:#0f172a;direction:rtl;text-align:right;line-height:1.6;
  background-image:radial-gradient(1200px 500px at 100% -10%,#1e3a8a 0%,transparent 60%),
                   radial-gradient(900px 400px at 0% 110%,#0f766e 0%,transparent 55%);
  background-attachment:fixed;min-height:100vh}
.wrap{max-width:640px;margin:0 auto;padding:18px 14px 40px}
.wrap.wide{max-width:1080px}
.card{background:#fff;border-radius:18px;padding:18px;box-shadow:0 12px 30px rgba(2,6,23,.28)}
.top{display:flex;align-items:center;gap:12px;margin:6px 0 16px}
.logo{width:46px;height:46px;border-radius:14px;background:linear-gradient(135deg,#2563eb,#0d9488);
  display:flex;align-items:center;justify-content:center;color:#fff;font-weight:800;font-size:20px;flex:0 0 auto}
h1{font-size:20px;margin:0;color:#fff;font-weight:800}
.sub{color:#cbd5e1;font-size:13px;margin:2px 0 0}
h2{font-size:17px;margin:0 0 12px}
h3{font-size:15px;margin:0 0 10px}
label{display:block;font-size:14px;font-weight:700;margin:14px 0 6px;color:#1e293b}
input[type=text],input[type=tel],input[type=number],input[type=datetime-local],select,textarea{width:100%;padding:13px 14px;border:1.5px solid #cbd5e1;
  border-radius:12px;font-size:16px;font-family:inherit;background:#f8fafc;color:#0f172a;outline:none}
input:focus,select:focus,textarea:focus{border-color:#2563eb;background:#fff;box-shadow:0 0 0 3px rgba(37,99,235,.15)}
textarea{min-height:84px;resize:vertical}
.btn{display:block;width:100%;padding:15px;border:0;border-radius:14px;font-size:17px;font-weight:800;
  font-family:inherit;color:#fff;background:linear-gradient(135deg,#2563eb,#1d4ed8);cursor:pointer;
  box-shadow:0 8px 18px rgba(37,99,235,.3);margin-top:18px}
.btn:active{transform:translateY(1px)}
.btn:disabled{opacity:.55;box-shadow:none}
.btn.ghost{background:#fff;color:#1e293b;border:1.5px solid #cbd5e1;box-shadow:none;font-size:15px;padding:12px}
.btn.small{width:auto;padding:10px 16px;font-size:14px;margin-top:0}
.pill{display:inline-flex;align-items:center;gap:6px;background:#e0f2fe;color:#075985;border-radius:999px;
  padding:6px 12px;font-size:13px;font-weight:700}
.pill.warn{background:#fef3c7;color:#92400e}
.pill.bad{background:#fee2e2;color:#991b1b}
.pill.ok{background:#dcfce7;color:#166534}
.roles{display:flex;gap:8px;margin-top:2px}
.role{flex:1;text-align:center;padding:11px 8px;border-radius:12px;border:1.5px solid #cbd5e1;background:#f8fafc;
  font-weight:800;font-size:14px;color:#475569;cursor:pointer;user-select:none}
.role.on{background:#1d4ed8;border-color:#1d4ed8;color:#fff}
.photo{border:2px dashed #cbd5e1;border-radius:14px;padding:14px;text-align:center;background:#f8fafc}
.photo .row{display:flex;gap:10px;margin-top:10px}
.photo .row label{flex:1;margin:0;display:block}
.filebtn{display:block;padding:13px;border-radius:12px;background:#fff;border:1.5px solid #93c5fd;
  color:#1d4ed8;font-weight:800;font-size:14px;cursor:pointer;text-align:center}
.filebtn input{display:none}
#preview{max-width:100%;border-radius:12px;margin-top:12px;display:none;border:1px solid #e2e8f0}
.hint{font-size:12.5px;color:#64748b;margin-top:6px}
.err{background:#fee2e2;color:#991b1b;border-radius:12px;padding:12px;font-size:14px;font-weight:700;margin-top:14px;display:none}
.ok-box{text-align:center;padding:22px 8px}
.ok-box .tick{width:74px;height:74px;border-radius:50%;background:#dcfce7;color:#16a34a;font-size:40px;
  display:flex;align-items:center;justify-content:center;margin:0 auto 14px}
.foot{text-align:center;color:#94a3b8;font-size:12px;margin-top:22px;line-height:1.9}
.foot b{color:#cbd5e1}
.wm{position:fixed;bottom:10px;left:12px;color:rgba(255,255,255,.25);font-size:11px;pointer-events:none}
.tabs{display:flex;gap:8px;overflow-x:auto;padding:4px 2px 12px;-webkit-overflow-scrolling:touch}
.tab{flex:0 0 auto;padding:10px 16px;border-radius:999px;background:#fff;border:1.5px solid #e2e8f0;
  font-size:14px;font-weight:800;color:#334155;cursor:pointer;white-space:nowrap}
.tab.active{background:#1d4ed8;border-color:#1d4ed8;color:#fff}
.tab .n{background:rgba(0,0,0,.08);border-radius:999px;padding:1px 7px;font-size:12px;margin-inline-start:6px}
.tab.active .n{background:rgba(255,255,255,.25)}
.req{background:#fff;border-radius:16px;padding:14px;margin-bottom:12px;box-shadow:0 6px 18px rgba(2,6,23,.18)}
.req .hd{display:flex;justify-content:space-between;align-items:flex-start;gap:10px}
.req .nm{font-weight:800;font-size:16px}
.req .meta{font-size:12.5px;color:#64748b}
.req .det{font-size:14px;margin-top:8px;color:#1e293b;white-space:pre-wrap;word-break:break-word}
.req .thumb{margin-top:10px;display:block}
.req .thumb img{width:100%;max-height:230px;object-fit:cover;border-radius:12px;border:1px solid #e2e8f0}
.empty{background:#fff;border-radius:16px;padding:26px;text-align:center;color:#64748b;font-size:14px}
.settings{background:#fff;border-radius:16px;padding:16px;margin-bottom:16px}
.row2{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}
.row2 > div{flex:1;min-width:150px}
.lblock{border:1.5px solid #e2e8f0;border-radius:14px;padding:12px;margin-bottom:10px;background:#f8fafc}
.lblock .lhead{display:flex;gap:8px;align-items:center}
.lblock .flab{font-size:12px;font-weight:700;color:#64748b;margin-bottom:4px}
.lblock .del{flex:0 0 auto;background:#fee2e2;color:#991b1b;border:0;border-radius:10px;padding:10px 12px;
  font-weight:800;cursor:pointer;font-family:inherit}
.lblock textarea{min-height:70px;margin-top:8px;font-size:14px}
`;

/* ------------------------------ public page ------------------------------ */

function renderForm(leaders, state, settings) {
  const open = state.open;
  let when = '';
  if (state.mode === 'weekly') {
    when = state.nextClose
      ? 'يقفل: ' + arDate(state.nextClose)
      : 'مقفول لحد ' + arDate(state.reopenAt);
  } else if (state.mode === 'once') {
    when = state.nextClose ? 'يقفل: ' + arDate(state.nextClose) : '';
  }

  const closedBlock = `
    <div class="card" style="text-align:center">
      <div class="pill bad">اللينك مقفول</div>
      <h2 style="margin-top:14px">الوقت خلص</h2>
      <p style="color:#475569;font-size:14px;margin:0">
        اللينك ده بيقفل يوم التلات الساعة ٥ العصر، ويرجع يفتح تاني لوحده.<br>
        ${state.reopenAt ? 'هيفتح تاني: ' + esc(arDate(state.reopenAt)) : 'لو محتاج تبعت طلب، كلم الليدر بتاعك.'}
      </p>
    </div>`;

  const formBlock = `
    <div class="card">
      <h2>بيانات الطلب</h2>

      <label for="leader">الليدر / الفريق</label>
      <select id="leader"><option value="">اختار الليدر</option></select>

      <label>الصفة</label>
      <div class="roles">
        <div class="role on" id="rAgent" data-role="agent">إيجنت</div>
        <div class="role" id="rLeader" data-role="leader">تيم ليدر</div>
      </div>

      <div id="nameWrap">
        <label for="name">اسمك</label>
        <input id="name" type="text" placeholder="الاسم بالكامل" autocomplete="name">
      </div>

      <label for="code">كود الموظف</label>
      <input id="code" type="tel" inputmode="numeric" placeholder="مثال: 12345" autocomplete="off">

      <label for="type">نوع الطلب</label>
      <select id="type">
        <option value="يوم راحة">يوم راحة</option>
        <option value="تبديل شيفت">تبديل شيفت</option>
        <option value="تغيير شيفت">تغيير شيفت</option>
        <option value="استئذان / تأخير">استئذان / تأخير</option>
        <option value="أخرى">أخرى</option>
      </select>

      <label for="details">تفاصيل الطلب <span style="font-weight:400;color:#64748b">(اختياري)</span></label>
      <textarea id="details" maxlength="500" placeholder="اكتب الطلب باختصار... مثال: عايز يوم ٢٤ بدل ٢٥"></textarea>

      <label>صورة الإثبات</label>
      <div class="photo">
        <div class="hint" style="margin:0 0 4px">صوّر الورقة أو السكرين شوت من الكاميرا</div>
        <div class="row">
          <label class="filebtn">صوّر الإثبات
            <input id="cam" type="file" accept="image/*" capture="environment">
          </label>
          <label class="filebtn">من الملفات
            <input id="file" type="file" accept="image/*">
          </label>
        </div>
        <img id="preview" alt="معاينة الإثبات">
        <div id="phint" class="hint">مفيش صورة لسه</div>
      </div>

      <div id="err" class="err"></div>
      <button id="send" class="btn" type="button">ارفع الطلب</button>
      <div class="hint" style="text-align:center">الطلب بيظهر لأحمد ولليدر على طول بعد الرفع</div>
    </div>`;

  const body = open ? formBlock : closedBlock;

  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<meta name="theme-color" content="#0f172a">
<title>رفع طلبات الشيفتات</title>
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div class="logo">ش</div>
    <div>
      <h1>رفع طلبات الشيفتات</h1>
      <div class="sub">ارفع طلبك مع صورة الإثبات قبل ما اللينك يقفل</div>
    </div>
  </div>
  <div style="text-align:center;margin-bottom:14px">
    <span class="pill ${open ? '' : 'bad'}">${open ? 'مفتوح لاستقبال الطلبات' : 'مقفول'}</span>
    ${when ? '<span class="pill warn">' + esc(when) + '</span>' : ''}
    ${open && state.nextClose ? '<div id="cd" class="hint" style="color:#cbd5e1"></div>' : ''}
  </div>
  <div id="stage">${body}</div>
  <div class="foot">تطوير <b>أحمد مسعد</b> — كل الحقوق محفوظة &copy; 2026</div>
</div>
<div class="wm">أحمد مسعد &copy; 2026</div>
<script>
(function(){
  var LEADERS = ${JSON.stringify(leaders).replace(/</g, '\\u003c')};
  var nextClose = ${state.nextClose ? state.nextClose : 'null'};
  var cd = document.getElementById('cd');
  function tick(){
    if(!cd || !nextClose) return;
    var t = nextClose - Date.now();
    if(t <= 0){ cd.textContent='اللينك بيقفل دلوقتي'; return; }
    var d = Math.floor(t/86400000), h = Math.floor(t%86400000/3600000), m = Math.floor(t%3600000/60000);
    cd.textContent = 'باقي ' + (d>0 ? d + ' يوم و ' : '') + h + ' ساعة و ' + m + ' دقيقة';
  }
  tick(); setInterval(tick, 30000);

  var send = document.getElementById('send');
  if(!send) return;

  var role = 'agent';
  var leaderSel = document.getElementById('leader');
  var nameWrap = document.getElementById('nameWrap');
  var err = document.getElementById('err');

  LEADERS.forEach(function(l){
    var o = document.createElement('option');
    o.value = String(l.id);
    o.textContent = l.name;
    leaderSel.appendChild(o);
  });

  function currentLeader(){
    var id = leaderSel.value;
    for(var i=0;i<LEADERS.length;i++){ if(String(LEADERS[i].id) === id) return LEADERS[i]; }
    return null;
  }

  function renderName(){
    var l = currentLeader();
    nameWrap.innerHTML = '';
    var lab = document.createElement('label');
    lab.setAttribute('for','name');
    lab.textContent = role === 'leader' ? 'اسمك (تيم ليدر)' : 'اسمك';
    nameWrap.appendChild(lab);
    if(role === 'agent' && l && l.agents && l.agents.length){
      var sel = document.createElement('select');
      sel.id = 'name';
      var o0 = document.createElement('option');
      o0.value = '';
      o0.textContent = 'اختار اسمك';
      sel.appendChild(o0);
      l.agents.forEach(function(a){
        var o = document.createElement('option');
        o.value = a.name;
        o.textContent = a.name;
        sel.appendChild(o);
      });
      nameWrap.appendChild(sel);
    } else {
      var inp = document.createElement('input');
      inp.id = 'name';
      inp.type = 'text';
      inp.autocomplete = 'name';
      inp.placeholder = 'الاسم بالكامل';
      if(role === 'leader' && l && l.lead_name) inp.value = l.lead_name;
      nameWrap.appendChild(inp);
    }
  }

  function setRole(r){
    role = r;
    document.getElementById('rAgent').classList.toggle('on', r === 'agent');
    document.getElementById('rLeader').classList.toggle('on', r === 'leader');
    renderName();
  }

  document.getElementById('rAgent').addEventListener('click', function(){ setRole('agent'); });
  document.getElementById('rLeader').addEventListener('click', function(){ setRole('leader'); });
  leaderSel.addEventListener('change', renderName);
  renderName();

  var img = null, preview = document.getElementById('preview'), phint = document.getElementById('phint');

  function shrink(file){
    return new Promise(function(res, rej){
      var url = URL.createObjectURL(file);
      var im = new Image();
      im.onload = function(){
        var w = im.naturalWidth, h = im.naturalHeight;
        var s = Math.min(1, 1400 / Math.max(w, h));
        w = Math.round(w*s); h = Math.round(h*s);
        var c = document.createElement('canvas');
        c.width = w; c.height = h;
        var ctx = c.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0,0,w,h);
        ctx.drawImage(im,0,0,w,h);
        URL.revokeObjectURL(url);
        res(c.toDataURL('image/jpeg', 0.78));
      };
      im.onerror = function(){ URL.revokeObjectURL(url); rej(new Error('img')); };
      im.src = url;
    });
  }

  function take(input){
    input.addEventListener('change', function(){
      var f = input.files && input.files[0];
      if(!f) return;
      phint.textContent = 'بنجهز الصورة...';
      shrink(f).then(function(d){
        img = d;
        preview.src = d; preview.style.display = 'block';
        phint.textContent = 'الصورة اتضافت (' + Math.round(d.length/1024) + ' كيلو)';
      }).catch(function(){
        phint.textContent = 'مش عارفين نقرا الصورة، جرب صورة تانية';
      });
    });
  }
  take(document.getElementById('cam'));
  take(document.getElementById('file'));

  function showErr(m){ err.textContent = m; err.style.display = 'block'; }

  send.addEventListener('click', function(){
    err.style.display = 'none';
    var nameEl = document.getElementById('name');
    var name = nameEl ? String(nameEl.value || '').trim() : '';
    var code = document.getElementById('code').value.trim();
    var leader = leaderSel.value;
    var type = document.getElementById('type').value;
    var details = document.getElementById('details').value.trim();
    if(name.length < 3) return showErr('اكتب اسمك');
    if(!code) return showErr('اكتب كود الموظف');
    if(!leader) return showErr('اختار الليدر');
    if(!img) return showErr('لازم ترفع صورة الإثبات');
    send.disabled = true; send.textContent = 'بنرفع...';
    fetch('/api/submit', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({name:name, code:code, leaderId:leader, role:role, type:type, details:details, image:img})
    }).then(function(r){ return r.json().then(function(j){ return {ok:r.ok, j:j}; }); })
      .then(function(res){
        if(!res.ok){ throw new Error(res.j && res.j.error || 'حصلت مشكلة'); }
        document.getElementById('stage').innerHTML =
          '<div class="card ok-box"><div class="tick">&#10003;</div>' +
          '<h2>تم رفع طلبك</h2>' +
          '<p style="color:#475569;font-size:14px;margin:6px 0 0">الطلب وصل لـ' + (res.j.leader || 'الليدر') +
          ' وهيتشاف على الجدول.<br>رقم الطلب: ' + res.j.id + '</p>' +
          '<p style="color:#64748b;font-size:13px;margin-top:14px">تقدر تقفل الصفحة.</p></div>';
      })
      .catch(function(e){
        send.disabled = false; send.textContent = 'ارفع الطلب';
        showErr(e.message || 'حصلت مشكلة، جرب تاني');
      });
  });
})();
</script>
</body>
</html>`;
}

/* ------------------------------- admin page ------------------------------ */

function renderAdmin(key) {
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#0f172a">
<title>الطلبات - أحمد مسعد</title>
<style>${CSS}</style>
</head>
<body>
<div class="wrap wide">
  <div class="top">
    <div class="logo">ش</div>
    <div>
      <h1>طلبات الشيفتات</h1>
      <div class="sub">كل الطلبات متقسمة تاب لكل ليدر</div>
    </div>
  </div>

  <div class="settings">
    <h3>القفل</h3>
    <div class="row2">
      <div>
        <label style="margin-top:0">نظام القفل</label>
        <select id="mode">
          <option value="weekly">كل تلات ٥ العصر (أسبوعي)</option>
          <option value="once">مرة واحدة في تاريخ محدد</option>
          <option value="open">مفتوح دايمًا</option>
          <option value="closed">مقفول دلوقتي</option>
        </select>
      </div>
      <div>
        <label style="margin-top:0">تاريخ القفل (لو «مرة واحدة»)</label>
        <input id="closeAt" type="datetime-local">
      </div>
      <div>
        <label style="margin-top:0">يفتح تاني بعد (ساعات)</label>
        <input id="reopen" type="number" min="0" max="168" step="1">
      </div>
      <div style="flex:0 0 auto"><button id="saveSet" class="btn small" type="button">حفظ</button></div>
    </div>
    <div id="msg" class="hint"></div>
  </div>

  <div class="settings">
    <h3>الليدرز والإيجنتس</h3>
    <div id="leaders"></div>
    <div class="row2" style="margin-top:8px">
      <div style="flex:0 0 auto"><button id="addLeader" class="btn small ghost" type="button">+ إضافة ليدر</button></div>
      <div style="flex:0 0 auto"><button id="saveLeaders" class="btn small" type="button">حفظ الأسماء</button></div>
      <div style="flex:0 0 auto"><a id="csv" class="btn small ghost" href="#">تنزيل Excel (CSV)</a></div>
      <div style="flex:0 0 auto"><button id="reload" class="btn small ghost" type="button">تحديث</button></div>
    </div>
    <div id="msg2" class="hint"></div>
  </div>

  <div id="status" style="text-align:center;margin-bottom:10px"></div>
  <div class="tabs" id="tabs"></div>
  <div id="list"></div>
  <div class="foot">تطوير <b>أحمد مسعد</b> — كل الحقوق محفوظة &copy; 2026</div>
</div>
<div class="wm">أحمد مسعد &copy; 2026</div>
<script>
(function(){
  var KEY = ${JSON.stringify(key)};
  var data = null, cur = 'all';

  function q(p){ return p + (p.indexOf('?') === -1 ? '?' : '&') + 'key=' + encodeURIComponent(KEY); }
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }

  function toLocalInput(iso){
    var d = new Date(iso);
    if(isNaN(d)) return '';
    var pad = function(n){ return (n<10?'0':'')+n; };
    return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+'T'+pad(d.getHours())+':'+pad(d.getMinutes());
  }

  function leaderBlock(l){
    var d = document.createElement('div');
    d.className = 'lblock';
    d.innerHTML =
      '<div class="lhead">' +
        '<div style="flex:1"><div class="flab">التيم / الليدر</div>' +
          '<input class="lname" type="text" placeholder="اسم التيم" value="' + esc(l.name || '') + '"></div>' +
        '<div style="flex:1"><div class="flab">اسم التيم ليدر</div>' +
          '<input class="llead" type="text" placeholder="اختياري" value="' + esc(l.lead_name || '') + '"></div>' +
        '<button class="del" type="button">حذف</button>' +
      '</div>' +
      '<div class="flab" style="margin-top:8px">أسماء الإيجنتس (اسم في كل سطر)</div>' +
      '<textarea class="lagents" placeholder="اسم الإيجنت في كل سطر">' +
        esc((l.agents || []).map(function(a){ return a.name; }).join('\\n')) + '</textarea>';
    d.setAttribute('data-id', l.id || '');
    d.querySelector('.del').addEventListener('click', function(){ d.remove(); });
    return d;
  }

  function renderLeaders(){
    var box = document.getElementById('leaders');
    box.innerHTML = '';
    data.leaders.forEach(function(l){ box.appendChild(leaderBlock(l)); });
  }

  function load(){
    fetch(q('/api/admin/data')).then(function(r){ return r.json(); }).then(function(j){
      if(j.error){ document.getElementById('list').innerHTML = '<div class="empty">مش مسموح: المفتاح غلط</div>'; return; }
      data = j;
      document.getElementById('mode').value = j.settings.close_mode;
      document.getElementById('closeAt').value = toLocalInput(j.settings.close_at);
      document.getElementById('reopen').value = j.settings.reopen_hours;
      document.getElementById('csv').href = q('/api/admin/export');
      var st = document.getElementById('status');
      st.innerHTML = (j.open ? '<span class="pill ok">اللينك مفتوح</span> ' : '<span class="pill bad">اللينك مقفول</span> ') +
        '<span class="pill warn">' + esc(j.stateText) + '</span> ' +
        '<span class="pill">' + j.total + ' طلب</span>';
      renderLeaders(); renderTabs(); renderList();
    });
  }

  function renderTabs(){
    var t = document.getElementById('tabs');
    var html = '<button class="tab ' + (cur==='all'?'active':'') + '" data-k="all">الكل<span class="n">' + data.total + '</span></button>';
    data.leaders.forEach(function(l){
      html += '<button class="tab ' + (cur===String(l.id)?'active':'') + '" data-k="' + l.id + '">' + esc(l.name) +
        '<span class="n">' + (data.counts[l.id] || 0) + '</span></button>';
    });
    t.innerHTML = html;
    Array.prototype.forEach.call(t.querySelectorAll('.tab'), function(b){
      b.addEventListener('click', function(){ cur = b.getAttribute('data-k'); renderTabs(); renderList(); });
    });
  }

  function renderList(){
    var rows = data.requests.filter(function(r){
      return cur === 'all' || String(r.leader_id) === cur;
    });
    var el = document.getElementById('list');
    if(!rows.length){ el.innerHTML = '<div class="empty">مفيش طلبات هنا لسه</div>'; return; }
    el.innerHTML = rows.map(function(r){
      var roleTag = r.role === 'leader' ? '<span class="pill warn" style="margin-inline-start:6px">تيم ليدر</span>' : '';
      return '<div class="req"><div class="hd"><div><div class="nm">' + esc(r.agent_name) + roleTag + '</div>' +
        '<div class="meta">كود ' + esc(r.emp_code) + ' &middot; ' + esc(r.leader_name || '-') + '</div></div>' +
        '<div style="text-align:left"><span class="pill">' + esc(r.req_type || '') + '</span>' +
        '<div class="meta" style="margin-top:6px">' + esc(r.created_at_text) + '</div></div></div>' +
        (r.details ? '<div class="det">' + esc(r.details) + '</div>' : '') +
        (r.has_proof ? '<a class="thumb" href="' + q('/api/admin/proof/' + r.id) + '" target="_blank" rel="noopener">' +
          '<img loading="lazy" src="' + q('/api/admin/proof/' + r.id) + '" alt="الإثبات"></a>' : '') +
        '</div>';
    }).join('');
  }

  document.getElementById('reload').addEventListener('click', load);
  document.getElementById('addLeader').addEventListener('click', function(){
    document.getElementById('leaders').appendChild(leaderBlock({ name:'', lead_name:'', agents:[] }));
  });

  document.getElementById('saveSet').addEventListener('click', function(){
    var v = document.getElementById('closeAt').value;
    var iso = v ? new Date(v).toISOString() : '';
    fetch(q('/api/admin/settings'), {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({
        closeAt: iso,
        mode: document.getElementById('mode').value,
        reopenHours: document.getElementById('reopen').value
      })}).then(function(r){ return r.json(); }).then(function(){
        document.getElementById('msg').textContent = 'اتحفظ';
        load();
      });
  });

  document.getElementById('saveLeaders').addEventListener('click', function(){
    var leaders = [];
    Array.prototype.forEach.call(document.querySelectorAll('#leaders .lblock'), function(b){
      var name = b.querySelector('.lname').value.trim();
      if(!name) return;
      leaders.push({
        id: b.getAttribute('data-id') || null,
        name: name,
        lead_name: b.querySelector('.llead').value.trim(),
        agents: b.querySelector('.lagents').value.split('\\n').map(function(s){ return s.trim(); }).filter(Boolean)
      });
    });
    fetch(q('/api/admin/structure'), {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ leaders: leaders })}).then(function(r){ return r.json(); }).then(function(j){
      document.getElementById('msg2').textContent = j.ok ? 'الأسماء اتحدثت' : ('مشكلة: ' + (j.error || ''));
      load();
    });
  });

  load();
})();
</script>
</body>
</html>`;
}

/* --------------------------------- routes -------------------------------- */

app.get('/', async (req, res) => {
  try {
    const [leaders, settings] = await Promise.all([structure(), getSettings()]);
    const state = computeState(settings);
    res.set('Cache-Control', 'no-store');
    res.send(renderForm(leaders, state, settings));
  } catch (e) {
    console.error(e);
    res.status(500).send('حصلت مشكلة في تحميل الصفحة');
  }
});

app.get('/api/state', async (req, res) => {
  try {
    const [leaders, settings] = await Promise.all([structure(), getSettings()]);
    const state = computeState(settings);
    res.json({
      open: state.open, mode: state.mode,
      nextClose: state.nextClose, reopenAt: state.reopenAt,
      leaders
    });
  } catch (e) {
    res.status(500).json({ error: 'db' });
  }
});

app.post('/api/submit', async (req, res) => {
  try {
    const settings = await getSettings();
    if (!computeState(settings).open) {
      return res.status(403).json({ error: 'اللينك مقفول، مش بنقدر نستقبل طلبات دلوقتي' });
    }
    const ip = (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
    if (rateLimited(ip)) return res.status(429).json({ error: 'حاول تاني بعد شوية' });

    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 80);
    const code = String(b.code || '').trim().slice(0, 40);
    const details = String(b.details || '').trim().slice(0, 500);
    const type = String(b.type || 'أخرى').trim().slice(0, 60);
    const role = b.role === 'leader' ? 'leader' : 'agent';
    const leaderId = parseInt(b.leaderId, 10);

    if (name.length < 3) return res.status(400).json({ error: 'اكتب اسمك' });
    if (!code) return res.status(400).json({ error: 'اكتب كود الموظف' });
    if (!leaderId) return res.status(400).json({ error: 'اختار الليدر' });

    const lr = await pool.query('SELECT id, name FROM leaders WHERE id = $1 AND active = true', [leaderId]);
    if (!lr.rows.length) return res.status(400).json({ error: 'الليدر مش موجود' });

    const img = String(b.image || '');
    const m = /^data:(image\/(png|jpeg|jpg|webp|heic|heif));base64,(.+)$/i.exec(img);
    if (!m) return res.status(400).json({ error: 'لازم ترفع صورة الإثبات' });
    const buf = Buffer.from(m[3], 'base64');
    if (buf.length < 200) return res.status(400).json({ error: 'الصورة صغيرة أوي، جرب تاني' });
    if (buf.length > 8 * 1024 * 1024) return res.status(400).json({ error: 'الصورة كبيرة أوي' });

    const ins = await pool.query(
      `INSERT INTO reqs (agent_name, emp_code, leader_id, leader_name, role, req_type, details, proof_mime, proof_data, ip)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [name, code, leaderId, lr.rows[0].name, role, type, details, m[1].toLowerCase(), buf, ip]
    );
    res.json({ ok: true, id: ins.rows[0].id, leader: lr.rows[0].name });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'حصلت مشكلة في الرفع، جرب تاني' });
  }
});

app.get('/admin', (req, res) => {
  if (!keyOk(req.query.key)) {
    res.status(401).send('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><body style="font-family:sans-serif;direction:rtl;text-align:center;padding:40px">اللينك مش صحيح</body></html>');
    return;
  }
  res.set('Cache-Control', 'no-store');
  res.send(renderAdmin(String(req.query.key)));
});

app.get('/api/admin/data', requireAdmin, async (req, res) => {
  try {
    const settings = await getSettings();
    const state = computeState(settings);
    const leaders = await structure();
    const { rows } = await pool.query(
      `SELECT id, agent_name, emp_code, leader_id, leader_name, role, req_type, details, created_at,
              (proof_data IS NOT NULL) AS has_proof
       FROM reqs ORDER BY id DESC LIMIT 2000`
    );
    const counts = {};
    for (const r of rows) counts[r.leader_id] = (counts[r.leader_id] || 0) + 1;

    let stateText = '';
    if (state.mode === 'weekly') {
      stateText = state.open
        ? 'يقفل: ' + arDate(state.nextClose)
        : 'مقفول لحد ' + arDate(state.reopenAt);
    } else if (state.mode === 'once') {
      stateText = state.nextClose ? 'يقفل: ' + arDate(state.nextClose) : '';
    } else if (state.mode === 'open') {
      stateText = 'مفتوح دايمًا';
    } else {
      stateText = 'مقفول يدويًا';
    }

    res.json({
      leaders,
      counts,
      total: rows.length,
      open: state.open,
      stateText,
      settings: { close_mode: state.mode, close_at: settings.close_at, reopen_hours: settings.reopen_hours },
      requests: rows.map((r) => ({
        id: r.id,
        agent_name: r.agent_name,
        emp_code: r.emp_code,
        leader_id: r.leader_id,
        leader_name: r.leader_name,
        role: r.role,
        req_type: r.req_type,
        details: r.details,
        has_proof: r.has_proof,
        created_at_text: arShort(r.created_at)
      }))
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'db' });
  }
});

app.get('/api/admin/proof/:id', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT proof_mime, proof_data FROM reqs WHERE id = $1', [req.params.id]);
    if (!rows.length || !rows[0].proof_data) return res.status(404).send('not found');
    res.set('Content-Type', rows[0].proof_mime || 'image/jpeg');
    res.set('Cache-Control', 'private, max-age=3600');
    res.send(rows[0].proof_data);
  } catch (e) {
    res.status(500).send('error');
  }
});

app.post('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const set = async (k, v) => {
      await pool.query(
        `INSERT INTO settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [k, String(v)]
      );
    };
    if (b.closeAt) {
      const t = Date.parse(b.closeAt);
      if (!isNaN(t)) await set('close_at', new Date(t).toISOString());
    }
    if (b.mode && ['weekly', 'once', 'open', 'closed'].indexOf(b.mode) !== -1) {
      await set('close_mode', b.mode);
    }
    if (b.reopenHours !== undefined && b.reopenHours !== '') {
      const h = Math.max(0, Math.min(168, parseInt(b.reopenHours, 10) || 0));
      await set('reopen_hours', h);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'db' });
  }
});

app.post('/api/admin/structure', requireAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const list = Array.isArray((req.body || {}).leaders) ? req.body.leaders.slice(0, 60) : [];
    const clean = list
      .map((l) => ({
        id: l && l.id ? parseInt(l.id, 10) : null,
        name: String((l && l.name) || '').trim().slice(0, 80),
        lead_name: String((l && l.lead_name) || '').trim().slice(0, 80),
        agents: (Array.isArray(l && l.agents) ? l.agents : [])
          .map((a) => String(a || '').trim().slice(0, 80))
          .filter(Boolean)
          .slice(0, 200)
      }))
      .filter((l) => l.name);

    await client.query('BEGIN');
    const keepIds = [];
    for (let li = 0; li < clean.length; li++) {
      const l = clean[li];
      let id = l.id;
      if (id) {
        const r = await client.query(
          'UPDATE leaders SET name = $1, lead_name = $2, active = true, sort = $4 WHERE id = $3 RETURNING id',
          [l.name, l.lead_name, id, li]
        );
        if (!r.rows.length) id = null;
      }
      if (!id) {
        const r = await client.query(
          `INSERT INTO leaders (name, lead_name, active, sort) VALUES ($1, $2, true, $3)
           ON CONFLICT (name) DO UPDATE SET lead_name = EXCLUDED.lead_name, active = true, sort = EXCLUDED.sort
           RETURNING id`,
          [l.name, l.lead_name, li]
        );
        id = r.rows[0].id;
      }
      keepIds.push(id);
      // agents: deactivate removed, upsert current
      await client.query(
        'UPDATE agents SET active = false WHERE leader_id = $1 AND NOT (name = ANY($2::text[]))',
        [id, l.agents.length ? l.agents : ['__none__']]
      );
      for (let ai = 0; ai < l.agents.length; ai++) {
        await client.query(
          `INSERT INTO agents (leader_id, name, active, sort) VALUES ($1, $2, true, $3)
           ON CONFLICT (leader_id, name) DO UPDATE SET active = true, sort = EXCLUDED.sort`,
          [id, l.agents[ai], ai]
        );
      }
    }
    if (keepIds.length) {
      await client.query('UPDATE leaders SET active = false WHERE NOT (id = ANY($1::int[]))', [keepIds]);
    }
    await client.query('COMMIT');
    res.json({ ok: true, leaders: clean.length });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (e2) {}
    console.error(e);
    res.status(500).json({ error: 'مش عارفين نحفظ الأسماء' });
  } finally {
    client.release();
  }
});

app.get('/api/admin/export', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, agent_name, emp_code, leader_name, role, req_type, details, created_at
       FROM reqs ORDER BY leader_name, id`
    );
    const head = ['رقم', 'الاسم', 'الكود', 'الليدر', 'الصفة', 'نوع الطلب', 'التفاصيل', 'الوقت'];
    const lines = [head.join(',')];
    for (const r of rows) {
      const cells = [r.id, r.agent_name, r.emp_code, r.leader_name,
        r.role === 'leader' ? 'تيم ليدر' : 'إيجنت', r.req_type, r.details, arDate(r.created_at)];
      lines.push(cells.map((c) => '"' + String(c == null ? '' : c).replace(/"/g, '""') + '"').join(','));
    }
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="shift-requests.csv"');
    res.send('\uFEFF' + lines.join('\r\n'));
  } catch (e) {
    res.status(500).send('error');
  }
});

app.get('/healthz', (req, res) => res.send('ok'));

/* --------------------------------- start --------------------------------- */

if (require.main === module) {
  initDb()
    .then(() => app.listen(PORT, () => console.log('listening on ' + PORT)))
    .catch((e) => {
      console.error('DB init failed', e);
      app.listen(PORT, () => console.log('listening on ' + PORT + ' (db init failed)'));
    });
}

module.exports = { computeState, cairoParts, cairoToUtc, lastCloseInstant };
