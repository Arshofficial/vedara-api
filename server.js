// Vedara Resort booking API: availability, booking requests with holds, Razorpay orders, payment verification,
// webhooks and a small admin page. Plain Node 18+, one dependency (pg). Without DATABASE_URL it keeps data in memory.
import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';

const PORT = +process.env.PORT || 8080;
const ORIGINS = [...new Set(['https://aangan-estate.onrender.com', 'https://arshofficial.github.io', 'http://127.0.0.1:8766', 'http://localhost:8766', ...(process.env.ALLOWED_ORIGINS || '').split(',')].map(s => s.trim()).filter(Boolean))];
const RZP_KEY = process.env.RAZORPAY_KEY_ID || '', RZP_SECRET = process.env.RAZORPAY_KEY_SECRET || '', RZP_WEBHOOK = process.env.RAZORPAY_WEBHOOK_SECRET || '';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const SEED = process.env.SEED_SAMPLE !== '0';
const HOLD_HOURS = 48, GST = 0.18, ADVANCE = 0.25, MONTHS_AHEAD = 12, MAX_DAYS = 3;

// The server's rate card is the one that counts. Keep it in step with booking.js on the site. PLACEHOLDER rates in rupees.
const SPACES = {
  hall: { name: 'Marriage hall', max: 220, rate: { morning: 75000, evening: 125000, full: 180000 } },
  puja: { name: 'Puja and havan hall', max: 40, rate: { morning: 15000, evening: 15000, full: 25000 } },
  lawns: { name: 'Pool deck and lawns', max: 150, rate: { morning: 40000, evening: 60000, full: 90000 } },
  estate: { name: 'Whole estate', max: 300, rate: { morning: 250000, evening: 350000, full: 500000 } },
};
const ADDONS = { decor: { name: 'Décor and flowers', price: 60000, per: 'event' }, catering: { name: 'Catering, veg buffet', price: 950, per: 'plate' }, rooms: { name: 'Residences for the family', price: 45000, per: 'day' }, dj: { name: 'DJ, sound and lights', price: 25000, per: 'event' } };
const SLOTS = ['morning', 'evening', 'full'];
const STATUSES = ['held', 'confirmed', 'cancelled', 'blackout', 'expired'];

// ---------- storage: Postgres when DATABASE_URL is set, memory otherwise ----------
let db = null; const mem = { bookings: [], payments: [] };
async function initDb() {
  if (!process.env.DATABASE_URL) { console.log('No DATABASE_URL: keeping data in memory (lost on restart).'); if (SEED) seedMem(); return; }
  const { default: pg } = await import('pg');
  db = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: /render\.com|sslmode=require/.test(process.env.DATABASE_URL) ? { rejectUnauthorized: false } : false, max: 5 });
  await db.query(`create table if not exists bookings(
    ref text primary key, space text not null, slot text not null, start_date date not null, days int not null default 1,
    status text not null, name text, phone text, email text, guests int, occasion text, addons text[] not null default '{}', note text,
    quote jsonb, hold_until timestamptz, source text not null default 'web', created_at timestamptz not null default now(), updated_at timestamptz not null default now());
    create index if not exists bookings_date on bookings(start_date);
    create table if not exists payments(order_id text primary key, ref text not null references bookings(ref), amount int not null, status text not null,
      payment_id text, raw jsonb, created_at timestamptz not null default now(), updated_at timestamptz not null default now());`);
  if (SEED) { const { rows } = await db.query('select count(*)::int n from bookings'); if (!rows[0].n) for (const b of sample()) await insertBooking(b); }
  console.log('Postgres ready.');
}
function sample() {
  try { return JSON.parse(readFileSync(new URL('./sample.json', import.meta.url))).bookings.map((b, i) => ({ ref: `SAMPLE-${i + 1}`, space: b.space, slot: b.slot, start_date: b.date, days: 1, status: b.status === 'hold' ? 'held' : 'confirmed', hold_until: b.status === 'hold' ? new Date(Date.now() + 3650 * 864e5).toISOString() : null, source: 'sample', addons: [] })); }
  catch { return []; }
}
function seedMem() { mem.bookings.push(...sample().map(b => ({ ...b, created_at: new Date().toISOString() }))); }
async function insertBooking(b) {
  if (!db) { mem.bookings.push({ ...b, created_at: new Date().toISOString() }); return; }
  await db.query(`insert into bookings(ref,space,slot,start_date,days,status,name,phone,email,guests,occasion,addons,note,quote,hold_until,source)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`, [b.ref, b.space, b.slot, b.start_date, b.days, b.status, b.name || null, b.phone || null, b.email || null, b.guests || null, b.occasion || null, b.addons || [], b.note || null, b.quote ? JSON.stringify(b.quote) : null, b.hold_until || null, b.source || 'web']);
}
async function getBooking(ref) {
  if (!db) return mem.bookings.find(b => b.ref === ref) || null;
  const { rows } = await db.query('select *, to_char(start_date, \'YYYY-MM-DD\') start_date from bookings where ref=$1', [ref]); return rows[0] || null;
}
async function setStatus(ref, status) {
  if (!db) { const b = mem.bookings.find(x => x.ref === ref); if (b) { b.status = status; b.updated_at = new Date().toISOString(); } return !!b; }
  const r = await db.query('update bookings set status=$2, updated_at=now() where ref=$1', [ref, status]); return r.rowCount > 0;
}
async function listBookings(fromIso, toIso) {
  if (!db) return mem.bookings.filter(b => addDays(b.start_date, b.days - 1) >= fromIso && b.start_date <= toIso);
  const { rows } = await db.query(`select *, to_char(start_date,'YYYY-MM-DD') start_date from bookings where start_date <= $2 and start_date + (days - 1) >= $1 order by bookings.start_date`, [fromIso, toIso]);
  return rows;
}
async function savePayment(p) {
  if (!db) { const i = mem.payments.findIndex(x => x.order_id === p.order_id); if (i >= 0) Object.assign(mem.payments[i], p); else mem.payments.push(p); return; }
  await db.query(`insert into payments(order_id,ref,amount,status,payment_id,raw) values($1,$2,$3,$4,$5,$6)
    on conflict(order_id) do update set status=excluded.status, payment_id=coalesce(excluded.payment_id,payments.payment_id), raw=coalesce(excluded.raw,payments.raw), updated_at=now()`, [p.order_id, p.ref, p.amount, p.status, p.payment_id || null, p.raw ? JSON.stringify(p.raw) : null]);
}
async function paymentByOrder(orderId) {
  if (!db) return mem.payments.find(p => p.order_id === orderId) || null;
  const { rows } = await db.query('select * from payments where order_id=$1', [orderId]); return rows[0] || null;
}
// one booking decision at a time, so two guests can never take the same slot
let chain = Promise.resolve();
function serial(fn) {
  if (db) return (async () => { const c = await db.connect(); try { await c.query('begin'); await c.query('select pg_advisory_xact_lock(7240)'); const r = await fn(); await c.query('commit'); return r; } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); } })();
  const p = chain.then(fn); chain = p.catch(() => {}); return p;
}

// ---------- rules ----------
const isoToday = () => new Date().toISOString().slice(0, 10);
function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const lastBookable = () => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() + MONTHS_AHEAD + 1, 0); return d.toISOString().slice(0, 10); };
function active(b, now = Date.now()) { return b.status === 'confirmed' || b.status === 'blackout' || (b.status === 'held' && b.hold_until && new Date(b.hold_until).getTime() > now); }
function clash(a, b) {
  const spaceHit = a.space === b.space || a.space === 'estate' || b.space === 'estate';
  const slotHit = a.slot === b.slot || a.slot === 'full' || b.slot === 'full';
  if (!spaceHit || !slotHit) return false;
  return a.start_date <= addDays(b.start_date, b.days - 1) && b.start_date <= addDays(a.start_date, a.days - 1);
}
function quote(space, slot, days, guests, addons) {
  const sp = SPACES[space], lines = [[`${sp.name}, ${slot}${days > 1 ? ` × ${days} days` : ''}`, sp.rate[slot] * days]];
  for (const k of addons) { const a = ADDONS[k]; lines.push([a.name, a.per === 'plate' ? a.price * guests * days : a.per === 'day' ? a.price * days : a.price]); }
  const sub = lines.reduce((s, l) => s + l[1], 0), tax = Math.round(sub * GST), total = sub + tax;
  return { lines, sub, tax, total, advance: Math.round(total * ADVANCE), currency: 'INR' };
}
function makeRef(dateIso) { return `VR-${dateIso.slice(2).replace(/-/g, '')}-${crypto.randomBytes(3).toString('base64url').toUpperCase().replace(/[^A-Z0-9]/g, 'X').slice(0, 4)}`; }
function clean(s, n) { return typeof s === 'string' ? s.trim().slice(0, n) : ''; }

// ---------- http ----------
function send(res, code, body, headers = {}) {
  const isStr = typeof body === 'string';
  res.writeHead(code, { 'content-type': isStr ? 'text/html; charset=utf-8' : 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(isStr ? body : JSON.stringify(body));
}
function cors(req, res) {
  const o = req.headers.origin;
  if (o && ORIGINS.includes(o)) { res.setHeader('access-control-allow-origin', o); res.setHeader('vary', 'origin'); res.setHeader('access-control-allow-headers', 'content-type, authorization'); res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS'); res.setHeader('access-control-max-age', '600'); }
}
function readBody(req, limit = 64 * 1024) {
  return new Promise((ok, no) => { let n = 0; const parts = []; req.on('data', c => { n += c.length; if (n > limit) { no(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); } else parts.push(c); }); req.on('end', () => ok(Buffer.concat(parts))); req.on('error', no); });
}
const json = buf => { try { return JSON.parse(buf.toString() || '{}'); } catch { throw Object.assign(new Error('bad json'), { code: 400 }); } };
function safeEq(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function isAdmin(req) { const h = req.headers.authorization || ''; return !!ADMIN_TOKEN && h.startsWith('Bearer ') && safeEq(h.slice(7), ADMIN_TOKEN); }
// a light per-IP limit on writes
const hits = new Map();
function limited(req, max = 20) { const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), now = Date.now(), h = (hits.get(ip) || []).filter(t => now - t < 600e3); h.push(now); hits.set(ip, h); return h.length > max; }

async function razorpay(path, body) {
  const r = await fetch(`https://api.razorpay.com/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from(`${RZP_KEY}:${RZP_SECRET}`).toString('base64') }, body: JSON.stringify(body) });
  const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j?.error?.description || 'razorpay error'), { code: 502 }); return j;
}

const routes = {
  'GET /': async (req, res) => send(res, 200, { service: 'vedara-api', ok: true }),
  'GET /api/health': async (req, res) => send(res, 200, { ok: true, db: db ? 'postgres' : 'memory', payments: !!(RZP_KEY && RZP_SECRET) }),
  'GET /api/config': async (req, res) => send(res, 200, { payments: !!(RZP_KEY && RZP_SECRET), keyId: RZP_KEY, holdHours: HOLD_HOURS, advance: ADVANCE, gst: GST }),
  'GET /api/availability': async (req, res, url) => {
    const from = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('from')) ? url.searchParams.get('from') : isoToday();
    const to = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('to')) ? url.searchParams.get('to') : lastBookable();
    const out = [];
    for (const b of await listBookings(from, to)) if (active(b)) for (let i = 0; i < b.days; i++) out.push({ date: addDays(b.start_date, i), space: b.space, slot: b.slot, status: b.status === 'held' ? 'hold' : 'booked' });
    send(res, 200, { updated: new Date().toISOString(), bookings: out });
  },
  'POST /api/requests': async (req, res) => {
    if (limited(req)) return send(res, 429, { error: 'Too many requests. Please call us instead.' });
    const b = json(await readBody(req)), d = b.details || {};
    const space = b.space, slot = b.slot, days = Math.max(1, Math.min(MAX_DAYS, parseInt(b.days, 10) || 1)), date = b.date;
    const guests = parseInt(d.guests, 10), addons = Array.isArray(d.addons) ? [...new Set(d.addons.filter(k => ADDONS[k]))] : [];
    const name = clean(d.name, 80), phone = clean(d.phone, 24), email = clean(d.email, 120);
    if (!SPACES[space] || !SLOTS.includes(slot) || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return send(res, 400, { error: 'Pick a space, a time of day and a date.' });
    if (date < isoToday() || addDays(date, days - 1) > lastBookable()) return send(res, 400, { error: 'That date cannot be booked online.' });
    if (!name || phone.replace(/\D/g, '').length < 10) return send(res, 400, { error: 'Add your name and a phone number.' });
    if (!(guests > 0) || guests > SPACES[space].max) return send(res, 400, { error: `${SPACES[space].name} takes up to ${SPACES[space].max} guests.` });
    const want = { space, slot, start_date: date, days };
    const result = await serial(async () => {
      // a guest who changes their details replaces their own earlier hold rather than clashing with it
      if (typeof b.replaces === 'string') { const old = await getBooking(b.replaces); if (old && old.status === 'held' && (old.phone || '').replace(/\D/g, '') === phone.replace(/\D/g, '')) await setStatus(old.ref, 'cancelled'); }
      const taken = (await listBookings(date, addDays(date, days - 1))).some(x => active(x) && clash(x, want));
      if (taken) return null;
      const rec = { ref: makeRef(date), ...want, status: 'held', name, phone, email, guests, occasion: clean(d.occasion, 60), addons, note: clean(d.note, 1000),
        quote: quote(space, slot, days, guests, addons), hold_until: new Date(Date.now() + HOLD_HOURS * 3600e3).toISOString(), source: 'web' };
      await insertBooking(rec); return rec;
    });
    if (!result) return send(res, 409, { error: 'Sorry, that slot was just taken. Please pick another date or slot.' });
    console.log(`[request] ${result.ref} ${space}/${slot} ${date} x${days} ${guests} guests`);
    send(res, 201, { ref: result.ref, quote: result.quote, holdUntil: result.hold_until, payments: !!(RZP_KEY && RZP_SECRET) });
  },
  'POST /api/orders': async (req, res) => {
    if (!(RZP_KEY && RZP_SECRET)) return send(res, 503, { error: 'Online payment is not switched on yet.' });
    if (limited(req)) return send(res, 429, { error: 'Too many requests.' });
    const { ref } = json(await readBody(req)), bk = ref && await getBooking(ref);
    if (!bk) return send(res, 404, { error: 'Request not found.' });
    if (bk.status !== 'held' || !active(bk)) return send(res, 409, { error: bk.status === 'confirmed' ? 'This booking is already confirmed.' : 'This hold has expired. Please send a new request.' });
    const q = typeof bk.quote === 'string' ? JSON.parse(bk.quote) : bk.quote, amount = q.advance * 100;
    const order = await razorpay('/orders', { amount, currency: 'INR', receipt: bk.ref, notes: { ref: bk.ref, space: bk.space, date: bk.start_date } });
    await savePayment({ order_id: order.id, ref: bk.ref, amount, status: 'created' });
    send(res, 201, { id: order.id, amount, currency: 'INR', keyId: RZP_KEY });
  },
  'POST /api/verify': async (req, res) => {
    const b = json(await readBody(req)), p = b.razorpay_order_id && await paymentByOrder(b.razorpay_order_id);
    if (!p || !RZP_SECRET) return send(res, 400, { ok: false });
    const expected = crypto.createHmac('sha256', RZP_SECRET).update(`${b.razorpay_order_id}|${b.razorpay_payment_id}`).digest('hex');
    if (!safeEq(expected, b.razorpay_signature || '')) return send(res, 400, { ok: false });
    await savePayment({ ...p, status: 'paid', payment_id: b.razorpay_payment_id }); await setStatus(p.ref, 'confirmed');
    console.log(`[paid] ${p.ref} ${b.razorpay_payment_id}`);
    send(res, 200, { ok: true, ref: p.ref });
  },
  'POST /api/webhooks/razorpay': async (req, res) => {
    const raw = await readBody(req, 512 * 1024);
    if (!RZP_WEBHOOK || !safeEq(crypto.createHmac('sha256', RZP_WEBHOOK).update(raw).digest('hex'), req.headers['x-razorpay-signature'] || '')) return send(res, 400, { ok: false });
    const ev = json(raw), pay = ev?.payload?.payment?.entity;
    if (pay?.order_id) {
      const p = await paymentByOrder(pay.order_id);
      if (p) {
        if (ev.event === 'payment.captured' || ev.event === 'order.paid') { await savePayment({ ...p, status: 'paid', payment_id: pay.id, raw: ev }); await setStatus(p.ref, 'confirmed'); }
        else if (ev.event === 'payment.failed') await savePayment({ ...p, status: 'failed', payment_id: pay.id, raw: ev });
      }
    }
    send(res, 200, { ok: true });
  },
  // ---- admin (needs ADMIN_TOKEN) ----
  'GET /admin': async (req, res) => send(res, 200, ADMIN_HTML, { 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'" }),
  'GET /api/admin/bookings': async (req, res, url) => {
    if (!isAdmin(req)) return send(res, 401, { error: 'unauthorised' });
    const rows = await listBookings(url.searchParams.get('from') || addDays(isoToday(), -30), url.searchParams.get('to') || lastBookable());
    send(res, 200, { bookings: rows.filter(b => b.source !== 'sample' || url.searchParams.get('sample')).map(b => ({ ...b, live: active(b) })) });
  },
  'POST /api/admin/status': async (req, res) => {
    if (!isAdmin(req)) return send(res, 401, { error: 'unauthorised' });
    const { ref, status } = json(await readBody(req));
    if (!STATUSES.includes(status)) return send(res, 400, { error: 'bad status' });
    send(res, (await setStatus(ref, status)) ? 200 : 404, { ok: true });
  },
  'POST /api/admin/block': async (req, res) => {
    if (!isAdmin(req)) return send(res, 401, { error: 'unauthorised' });
    const b = json(await readBody(req)), days = Math.max(1, Math.min(31, parseInt(b.days, 10) || 1));
    if (!SPACES[b.space] || !SLOTS.includes(b.slot) || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || '')) return send(res, 400, { error: 'space, slot and date are needed' });
    const status = b.kind === 'booking' ? 'confirmed' : 'blackout';
    const rec = { ref: makeRef(b.date), space: b.space, slot: b.slot, start_date: b.date, days, status, name: clean(b.name, 80), phone: clean(b.phone, 24), note: clean(b.note, 500), source: 'admin', addons: [] };
    await serial(() => insertBooking(rec)); send(res, 201, { ref: rec.ref });
  },
};

const ADMIN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Vedara bookings</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;background:#faf6f2;color:#22161a}header{background:#3d0c17;color:#fff;padding:14px 18px;display:flex;gap:12px;align-items:center;flex-wrap:wrap}h1{font-size:18px;margin:0;margin-right:auto}
main{padding:16px;max-width:1100px;margin:auto}input,select,button{font:inherit;padding:8px 10px;border-radius:8px;border:1px solid #d8c8c0;min-height:40px}button{background:#5c1426;color:#fff;border:0;cursor:pointer}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:12px;overflow:hidden;margin-top:14px}td,th{padding:8px 10px;border-bottom:1px solid #eee;text-align:left;vertical-align:top}th{background:#f3ebe6;font-weight:600}
.s-held{color:#a36a00}.s-confirmed{color:#1f7a44}.s-cancelled,.s-expired{color:#999}.s-blackout{color:#555}form{display:flex;flex-wrap:wrap;gap:8px;align-items:center;background:#fff;padding:12px;border-radius:12px;margin-top:14px}
.wrap{overflow-x:auto}</style></head><body><header><h1>Vedara Resort · bookings</h1><input id="tok" type="password" placeholder="Admin token" autocomplete="current-password"><button id="go">Open</button></header>
<main><p id="msg">Enter the admin token set in the API's ADMIN_TOKEN setting.</p>
<form id="blk" hidden><b>Block a date</b><select name="kind"><option value="blackout">Closed / maintenance</option><option value="booking">Offline booking</option></select>
<select name="space"><option value="hall">Marriage hall</option><option value="puja">Puja hall</option><option value="lawns">Pool deck and lawns</option><option value="estate">Whole estate</option></select>
<select name="slot"><option>full</option><option>morning</option><option>evening</option></select><input name="date" type="date" required><input name="days" type="number" min="1" max="31" value="1" style="width:70px"><input name="name" placeholder="Name / note"><button>Add</button></form>
<div class="wrap"><table id="t" hidden><thead><tr><th>Ref</th><th>Date</th><th>Space · slot</th><th>Guest</th><th>Estimate</th><th>Status</th><th></th></tr></thead><tbody></tbody></table></div></main>
<script>
const $=s=>document.querySelector(s);let T=sessionStorage.getItem('vt')||'';$('#tok').value=T;
const api=(p,o={})=>fetch(p,{...o,headers:{'content-type':'application/json',authorization:'Bearer '+T}}).then(async r=>{if(r.status===401)throw new Error('Wrong token');return r.json()});
const inr=n=>n==null?'':new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:0}).format(n);
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function load(){try{const j=await api('/api/admin/bookings');$('#msg').textContent=j.bookings.length+' bookings and requests (sample data hidden).';$('#t').hidden=$('#blk').hidden=false;
$('#t tbody').innerHTML=j.bookings.map(b=>{const q=typeof b.quote==='string'?JSON.parse(b.quote):b.quote;return '<tr><td>'+esc(b.ref)+'</td><td>'+esc(b.start_date)+(b.days>1?' +'+(b.days-1)+'d':'')+'</td><td>'+esc(b.space)+' · '+esc(b.slot)+'</td><td>'+esc(b.name)+'<br>'+esc(b.phone)+' '+esc(b.email||'')+'<br>'+esc(b.guests||'')+' '+esc(b.occasion||'')+(b.note?'<br><i>'+esc(b.note)+'</i>':'')+'</td><td>'+(q?inr(q.total)+'<br>adv '+inr(q.advance):'')+'</td><td class="s-'+esc(b.status)+'">'+esc(b.status)+(b.status==='held'&&!b.live?' (lapsed)':'')+'</td><td><select data-ref="'+esc(b.ref)+'"><option value="">Set…</option><option>confirmed</option><option>held</option><option>cancelled</option></select></td></tr>'}).join('')}catch(e){$('#msg').textContent=e.message}}
$('#go').onclick=()=>{T=$('#tok').value;sessionStorage.setItem('vt',T);load()};
$('#t').addEventListener('change',async e=>{const s=e.target.closest('select');if(s&&s.value){await api('/api/admin/status',{method:'POST',body:JSON.stringify({ref:s.dataset.ref,status:s.value})});load()}});
$('#blk').addEventListener('submit',async e=>{e.preventDefault();const f=Object.fromEntries(new FormData(e.target));await api('/api/admin/block',{method:'POST',body:JSON.stringify(f)});e.target.reset();load()});
if(T)load();
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://x'), fn = routes[`${req.method} ${url.pathname.replace(/\/$/, '') || '/'}`];
  if (!fn) return send(res, 404, { error: 'not found' });
  try { await fn(req, res, url); }
  catch (e) { console.error(e); if (!res.headersSent) send(res, e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.code === 400 ? 'Bad request.' : e.code === 413 ? 'Too large.' : e.code === 502 ? 'Payment provider error. Please try again.' : 'Something went wrong. Please call us.' }); }
});
initDb().then(() => server.listen(PORT, () => console.log(`vedara-api on :${PORT}`))).catch(e => { console.error('Startup failed:', e); process.exit(1); });
