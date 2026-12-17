'use strict';

/*
 * صفحة رفع طلبات وإثباتات الشيفتات
 * تطوير أحمد مسعد - كل الحقوق محفوظة (c) 2026
 *
 * Env vars:
 *   DATABASE_URL  - Postgres connection string (Neon)
 *   ADMIN_KEY     - secret key for the admin page (/admin?key=...)
 *   CLOSE_AT      - ISO timestamp when the public link closes (default: next Tuesday 17:00 Cairo)
 *   PORT          - provided by the host
 */

const express = require('express');
const { Pool } = require('pg');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const DEFAULT_CLOSE_AT = process.env.CLOSE_AT || '2026-12-22T17:00:00+02:00';
const TZ = 'Africa/Cairo';
const MAX_PER_IP_PER_HOUR = 25;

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
      active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reqs (
      id serial PRIMARY KEY,
      agent_name text NOT NULL,
      emp_code text NOT NULL,
      leader_id integer,
      leader_name text,
      req_type text,
      details text,
      proof_mime text,
      proof_data bytea,
      created_at timestamptz NOT NULL DEFAULT now(),
      ip text
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key text PRIMARY KEY,
      value text
    );
  `);
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('close_at', $1), ('manual', 'auto')
     ON CONFLICT (key) DO NOTHING`,
    [DEFAULT_CLOSE_AT]
  );
  const { rows } = await pool.query('SELECT count(*)::int AS c FROM leaders');
  if (rows[0].c === 0) {
    const seed = ['تيم ١', 'تيم ٢', 'تيم ٣', 'تيم ٤'];
    for (const name of seed) {
      await pool.query('INSERT INTO leaders (name) VALUES ($1) ON CONFLICT DO NOTHING', [name]);
    }
  }
}

async function getSettings() {
  const { rows } = await pool.query('SELECT key, value FROM settings');
  const out = { close_at: DEFAULT_CLOSE_AT, manual: 'auto' };
  for (const r of rows) out[r.key] = r.value;
  return out;
}

function isOpenNow(s) {
  if (s.manual === 'open') return true;
  if (s.manual === 'closed') return false;
  const t = Date.parse(s.close_at);
  if (isNaN(t)) return true;
  return Date.now() < t;
}

async function activeLeaders() {
  const { rows } = await pool.query(
    'SELECT id, name FROM leaders WHERE active = true ORDER BY id ASC'
  );
  return rows;
}

/* -------------------------------- helpers -------------------------------- */

function arDate(iso) {
  try {
    return new Intl.DateTimeFormat('ar-EG-u-nu-latn', {
      timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
      hour: '2-digit', minute: '2-digit'
    }).format(new Date(iso));
  } catch (e) {
    return iso;
  }
}

function arShort(iso) {
  try {
    return new Intl.DateTimeFormat('ar-EG-u-nu-latn', {
      timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
    }).format(new Date(iso));
  } catch (e) {
    return iso;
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
  if (!keyOk(given)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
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
label{display:block;font-size:14px;font-weight:700;margin:14px 0 6px;color:#1e293b}
input[type=text],input[type=tel],select,textarea{width:100%;padding:13px 14px;border:1.5px solid #cbd5e1;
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
.settings h3{margin:0 0 10px;font-size:15px}
.row2{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}
.row2 > div{flex:1;min-width:150px}
`;

/* ------------------------------ public page ------------------------------ */

function renderForm(leaders, settings, open) {
  const opts = leaders
    .map((l) => '<option value="' + l.id + '">' + esc(l.name) + '</option>')
    .join('');
  const closedBlock = open ? '' : `
    <div class="card" style="text-align:center">
      <div class="pill bad">اللينك مقفول</div>
      <h2 style="margin-top:14px">الوقت خلص</h2>
      <p style="color:#475569;font-size:14px;margin:0">
        اللينك ده كان مفتوح لاستقبال الطلبات وإثباتاتها، ومقفول دلوقتي.<br>
        لو محتاج تبعت طلب، كلم الليدر بتاعك.
      </p>
    </div>`;

  const formBlock = open ? `
    <div class="card">
      <h2>بيانات الطلب</h2>
      <label for="name">اسمك</label>
      <input id="name" type="text" placeholder="الاسم بالكامل" autocomplete="name">

      <label for="code">كود الموظف</label>
      <input id="code" type="tel" inputmode="numeric" placeholder="مثال: 12345" autocomplete="off">

      <label for="leader">الليدر / الفريق</label>
      <select id="leader"><option value="">اختار الليدر</option>${opts}</select>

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
    </div>` : closedBlock;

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
    <span class="pill warn">يقفل: ${esc(arDate(settings.close_at))}</span>
    ${open ? '<div id="cd" class="hint" style="color:#cbd5e1"></div>' : ''}
  </div>
  <div id="stage">${formBlock}</div>
  <div class="foot">تطوير <b>أحمد مسعد</b> — كل الحقوق محفوظة &copy; 2026</div>
</div>
<div class="wm">أحمد مسعد &copy; 2026</div>
<script>
(function(){
  var closeAt = ${JSON.stringify(settings.close_at)};
  var cd = document.getElementById('cd');
  function tick(){
    if(!cd) return;
    var t = Date.parse(closeAt) - Date.now();
    if(isNaN(t)) { cd.textContent=''; return; }
    if(t <= 0){ cd.textContent='اللينك اتقفل'; return; }
    var d = Math.floor(t/86400000), h = Math.floor(t%86400000/3600000), m = Math.floor(t%3600000/60000);
    cd.textContent = 'باقي ' + (d>0 ? d + ' يوم و ' : '') + h + ' ساعة و ' + m + ' دقيقة';
  }
  tick(); setInterval(tick, 30000);

  var send = document.getElementById('send');
  if(!send) return;
  var img = null, preview = document.getElementById('preview'), phint = document.getElementById('phint'), err = document.getElementById('err');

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
    var name = document.getElementById('name').value.trim();
    var code = document.getElementById('code').value.trim();
    var leader = document.getElementById('leader').value;
    var type = document.getElementById('type').value;
    var details = document.getElementById('details').value.trim();
    if(name.length < 3) return showErr('اكتب اسمك');
    if(!code) return showErr('اكتب كود الموظف');
    if(!leader) return showErr('اختار الليدر');
    if(!img) return showErr('لازم ترفع صورة الإثبات');
    send.disabled = true; send.textContent = 'بنرفع...';
    fetch('/api/submit', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({name:name, code:code, leaderId:leader, type:type, details:details, image:img})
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
    <h3>الإعدادات</h3>
    <div class="row2">
      <div>
        <label style="margin-top:0">اللينك يقفل امتى</label>
        <input id="closeAt" type="datetime-local">
      </div>
      <div>
        <label style="margin-top:0">حالة اللينك</label>
        <select id="manual">
          <option value="auto">تلقائي (يقفل في الميعاد)</option>
          <option value="open">مفتوح دايمًا</option>
          <option value="closed">مقفول دلوقتي</option>
        </select>
      </div>
      <div style="flex:0 0 auto"><button id="saveSet" class="btn small" type="button">حفظ</button></div>
    </div>
    <label for="leadersBox">أسماء الليدرز (اسم في كل سطر)</label>
    <textarea id="leadersBox" style="min-height:96px"></textarea>
    <div class="row2" style="margin-top:10px">
      <div style="flex:0 0 auto"><button id="saveLeaders" class="btn small" type="button">حفظ الأسماء</button></div>
      <div style="flex:0 0 auto"><a id="csv" class="btn small ghost" href="#">تنزيل Excel (CSV)</a></div>
      <div style="flex:0 0 auto"><button id="reload" class="btn small ghost" type="button">تحديث</button></div>
    </div>
    <div id="msg" class="hint"></div>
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
    var s = d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+'T'+pad(d.getHours())+':'+pad(d.getMinutes());
    return s;
  }

  function load(){
    fetch(q('/api/admin/data')).then(function(r){ return r.json(); }).then(function(j){
      if(j.error){ document.getElementById('list').innerHTML = '<div class="empty">مش مسموح: المفتاح غلط</div>'; return; }
      data = j;
      document.getElementById('closeAt').value = toLocalInput(j.settings.close_at);
      document.getElementById('manual').value = j.settings.manual;
      document.getElementById('leadersBox').value = j.leaders.map(function(l){ return l.name; }).join('\\n');
      document.getElementById('csv').href = q('/api/admin/export');
      var st = document.getElementById('status');
      st.innerHTML = (j.open ? '<span class="pill ok">اللينك مفتوح</span> ' : '<span class="pill bad">اللينك مقفول</span> ') +
        '<span class="pill warn">' + esc(j.closeAtText) + '</span> ' +
        '<span class="pill">' + j.total + ' طلب</span>';
      renderTabs(); renderList();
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
      return '<div class="req"><div class="hd"><div><div class="nm">' + esc(r.agent_name) + '</div>' +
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

  document.getElementById('saveSet').addEventListener('click', function(){
    var v = document.getElementById('closeAt').value;
    var iso = v ? new Date(v).toISOString() : '';
    fetch(q('/api/admin/settings'), {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({closeAt: iso, manual: document.getElementById('manual').value})})
      .then(function(r){ return r.json(); }).then(function(){
        document.getElementById('msg').textContent = 'اتحفظ';
        load();
      });
  });

  document.getElementById('saveLeaders').addEventListener('click', function(){
    var txt = document.getElementById('leadersBox').value;
    fetch(q('/api/admin/leaders'), {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({names: txt})}).then(function(r){ return r.json(); }).then(function(){
      document.getElementById('msg').textContent = 'أسماء الليدرز اتحدثت';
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
    const [leaders, settings] = await Promise.all([activeLeaders(), getSettings()]);
    res.set('Cache-Control', 'no-store');
    res.send(renderForm(leaders, settings, isOpenNow(settings)));
  } catch (e) {
    console.error(e);
    res.status(500).send('حصلت مشكلة في تحميل الصفحة');
  }
});

app.get('/api/state', async (req, res) => {
  try {
    const [leaders, settings] = await Promise.all([activeLeaders(), getSettings()]);
    res.json({ open: isOpenNow(settings), closeAt: settings.close_at, leaders });
  } catch (e) {
    res.status(500).json({ error: 'db' });
  }
});

app.post('/api/submit', async (req, res) => {
  try {
    const settings = await getSettings();
    if (!isOpenNow(settings)) {
      return res.status(403).json({ error: 'اللينك مقفول، مش بنقدر نستقبل طلبات دلوقتي' });
    }
    const ip = (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
    if (rateLimited(ip)) {
      return res.status(429).json({ error: 'حاول تاني بعد شوية' });
    }
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 80);
    const code = String(b.code || '').trim().slice(0, 40);
    const details = String(b.details || '').trim().slice(0, 500);
    const type = String(b.type || 'أخرى').trim().slice(0, 60);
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
      `INSERT INTO reqs (agent_name, emp_code, leader_id, leader_name, req_type, details, proof_mime, proof_data, ip)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [name, code, leaderId, lr.rows[0].name, type, details, m[1].toLowerCase(), buf, ip]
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
    const leaders = await activeLeaders();
    const { rows } = await pool.query(
      `SELECT id, agent_name, emp_code, leader_id, leader_name, req_type, details, created_at,
              (proof_data IS NOT NULL) AS has_proof
       FROM reqs ORDER BY id DESC LIMIT 2000`
    );
    const counts = {};
    for (const r of rows) counts[r.leader_id] = (counts[r.leader_id] || 0) + 1;
    res.json({
      leaders,
      counts,
      total: rows.length,
      open: isOpenNow(settings),
      closeAtText: 'يقفل: ' + arDate(settings.close_at),
      settings: { close_at: settings.close_at, manual: settings.manual },
      requests: rows.map((r) => ({
        id: r.id,
        agent_name: r.agent_name,
        emp_code: r.emp_code,
        leader_id: r.leader_id,
        leader_name: r.leader_name,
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
    if (b.closeAt) {
      const t = Date.parse(b.closeAt);
      if (!isNaN(t)) {
        await pool.query(
          `INSERT INTO settings (key, value) VALUES ('close_at', $1)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [new Date(t).toISOString()]
        );
      }
    }
    if (b.manual && ['auto', 'open', 'closed'].indexOf(b.manual) !== -1) {
      await pool.query(
        `INSERT INTO settings (key, value) VALUES ('manual', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [b.manual]
      );
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'db' });
  }
});

app.post('/api/admin/leaders', requireAdmin, async (req, res) => {
  try {
    const raw = String((req.body || {}).names || '');
    const names = raw.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 40);
    if (!names.length) return res.status(400).json({ error: 'اكتب اسم واحد على الأقل' });
    const existing = await activeLeaders();
    for (const l of existing) {
      if (names.indexOf(l.name) === -1) {
        await pool.query('UPDATE leaders SET active = false WHERE id = $1', [l.id]);
      }
    }
    for (const n of names) {
      await pool.query(
        `INSERT INTO leaders (name) VALUES ($1)
         ON CONFLICT (name) DO UPDATE SET active = true`,
        [n.slice(0, 80)]
      );
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'db' });
  }
});

app.get('/api/admin/export', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, agent_name, emp_code, leader_name, req_type, details, created_at
       FROM reqs ORDER BY leader_name, id`
    );
    const head = ['رقم', 'الاسم', 'الكود', 'الليدر', 'نوع الطلب', 'التفاصيل', 'الوقت'];
    const lines = [head.join(',')];
    for (const r of rows) {
      const cells = [r.id, r.agent_name, r.emp_code, r.leader_name, r.req_type, r.details, arDate(r.created_at)];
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

initDb()
  .then(() => {
    app.listen(PORT, () => console.log('listening on ' + PORT));
  })
  .catch((e) => {
    console.error('DB init failed', e);
    // still start so the host does not loop-restart silently; pages will error
    app.listen(PORT, () => console.log('listening on ' + PORT + ' (db init failed)'));
  });
