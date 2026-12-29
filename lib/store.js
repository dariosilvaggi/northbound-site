// Bookings, room inventory, checkout holds and reps. PostgreSQL only: without a
// database we cannot promise a room, so checkout stays closed.
const crypto = require('crypto');

const LOCK = 727001;            // serialises anything that takes or frees a room
const MAX_HOLDS = 5;            // unpaid checkouts one visitor can have open at once
const HOLD_MINUTES = 36;        // outlives the 31-minute Stripe session it protects
const newId = () => crypto.randomBytes(8).toString('hex');
const todayInWindsor = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
const addDays = (date, n) => { const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const nightsOf = b => (b.checkIn && b.nights) ? Array.from({ length: b.nights }, (_, i) => addDays(b.checkIn, i)) : [];
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v)) && !isNaN(new Date(v + 'T12:00:00Z')) && new Date(v + 'T12:00:00Z').toISOString().slice(0, 10) === v;

class Refused extends Error {}  // message is safe to show

// Bookings made before this version have a different shape.
function normalise(b) {
  if (b.v === 2) return b;
  const m = b.metadata || {};
  let checkIn = m.checkIn || '';
  if (!checkIn) {
    const hit = /([A-Z][a-z]{2}) (\d{1,2}), (\d{4})/.exec(m.weekend || '');
    if (hit) { const d = new Date(`${hit[1]} ${hit[2]}, ${hit[3]} 12:00:00 UTC`); if (!isNaN(d)) checkIn = d.toISOString().slice(0, 10); }
  }
  const nights = parseInt(m.nights) || parseInt((/(\d+) night/i.exec(m.packageName || '') || [])[1]) || 1;
  return {
    v: 2, id: b.id, source: 'stripe', status: 'confirmed', createdAt: b.paidAt,
    name: `${m.firstName || ''} ${m.lastName || ''}`.trim(), email: b.email || '', phone: m.phone || '',
    checkIn, nights, guests: parseInt(m.travelers || m.guests) || 1, rooms: parseInt((/^(\d+) (?:Double|Quad)/.exec(m.packageName || '') || [])[1]) || 1,
    totalCents: b.amountPaid || 0, paidCents: b.amountPaid || 0, method: 'stripe',
    guestNames: [], notes: checkIn ? '' : (m.weekend || m.eventName || ''), rep: '', repPct: 0, history: []
  };
}

function create(pool) {
  async function init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS bookings (id TEXT PRIMARY KEY, data JSONB NOT NULL, paid_at TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS rep_applications (id TEXT PRIMARY KEY, data JSONB NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS room_nights (night TEXT PRIMARY KEY, rooms INTEGER, closed BOOLEAN NOT NULL DEFAULT FALSE, note TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS holds (id TEXT PRIMARY KEY, nights TEXT[] NOT NULL, session_id TEXT, expires_at TIMESTAMPTZ NOT NULL);
      ALTER TABLE holds ADD COLUMN IF NOT EXISTS visitor TEXT;
      ALTER TABLE holds ADD COLUMN IF NOT EXISTS guest TEXT;
      CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL);
    `);
  }

  async function locked(fn) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock($1)', [LOCK]);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  }

  const allBookings = async (c = pool) => (await c.query('SELECT data FROM bookings ORDER BY paid_at DESC')).rows.map(r => normalise(r.data));
  const defaultRooms = async (c = pool) => { const r = await c.query("SELECT value FROM app_settings WHERE key = 'defaultRooms'"); return r.rowCount ? Number(r.rows[0].value) : null; };

  // On unless switched off: the booking calendar opens with the soonest available date chosen.
  const soonest = async () => { const r = await pool.query("SELECT value FROM app_settings WHERE key = 'soonest'"); return !r.rowCount || r.rows[0].value !== false; };
  // Off until switched on: take payment on our own page instead of Stripe's.
  const onsitePay = async () => { const r = await pool.query("SELECT value FROM app_settings WHERE key = 'onsitePay'"); return !!r.rowCount && r.rows[0].value === true; };
  const setOnsitePay = on => pool.query("INSERT INTO app_settings (key, value) VALUES ('onsitePay', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [JSON.stringify(!!on)]);
  // Lead guest typed on our payment page. The card or wallet may be in someone else's name.
  const nameGuest = (id, name) => pool.query('UPDATE holds SET guest = $2 WHERE id = $1', [id, name]);
  const setSoonest = on => pool.query("INSERT INTO app_settings (key, value) VALUES ('soonest', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [JSON.stringify(!!on)]);

  // { defaultRooms, nights: { date: { rooms, closed, note, booked, held } } } for every night that differs from the default
  async function inventory(c = pool, skipBooking) {
    const def = await defaultRooms(c), nights = {};
    const at = d => (nights[d] = nights[d] || { rooms: def || 0, custom: false, closed: false, note: '', booked: 0, held: 0 });
    for (const r of (await c.query('SELECT * FROM room_nights')).rows) Object.assign(at(r.night), { rooms: r.rooms == null ? def || 0 : r.rooms, custom: r.rooms != null, closed: r.closed, note: r.note });
    for (const b of await allBookings(c)) if (b.status !== 'cancelled' && b.id !== skipBooking) for (const d of nightsOf(b)) at(d).booked += b.rooms;
    for (const h of (await c.query('SELECT nights FROM holds WHERE expires_at > NOW()')).rows) for (const d of h.nights) at(d).held += 1;
    return { defaultRooms: def, nights };
  }
  const left = (inv, d) => { const n = inv.nights[d]; return !n ? inv.defaultRooms || 0 : n.closed ? 0 : n.rooms - n.booked - n.held; };

  // Public calendar: which nights can still be booked. No numbers leave the server.
  async function availability() {
    const inv = await inventory(), exceptions = {};
    for (const d of Object.keys(inv.nights)) exceptions[d] = left(inv, d) > 0;
    return { open: (inv.defaultRooms || 0) > 0, exceptions, soonest: await soonest() };
  }

  async function hold(nights, visitor) {
    return locked(async c => {
      await c.query('DELETE FROM holds WHERE expires_at <= NOW()');
      if (visitor && (await c.query('SELECT 1 FROM holds WHERE visitor = $1', [visitor])).rowCount >= MAX_HOLDS) throw new Refused('You have several checkouts open. Finish or cancel one, or try again in 30 minutes.');
      const inv = await inventory(c);
      if (nights.some(d => left(inv, d) < 1)) throw new Refused('That weekend just sold out. Please choose another date.');
      const id = crypto.randomUUID();
      await c.query("INSERT INTO holds (id, nights, expires_at, visitor) VALUES ($1, $2, NOW() + ($3 || ' minutes')::interval, $4)", [id, nights, String(HOLD_MINUTES), visitor || null]);
      return id;
    });
  }
  const attachSession = (id, sessionId) => pool.query('UPDATE holds SET session_id = $2 WHERE id = $1', [id, sessionId]);
  const holdSession = async id => ((await pool.query('SELECT session_id FROM holds WHERE id = $1', [id])).rows[0] || null);
  const release = id => pool.query('DELETE FROM holds WHERE id = $1', [id]);

  const stamp = (b, who, what) => { b.history = [...(b.history || []), { at: new Date().toISOString(), who, what }].slice(-60); return b; };
  const put = (c, b) => c.query('UPDATE bookings SET data = $2 WHERE id = $1', [b.id, JSON.stringify(b)]);
  async function get(id, c = pool) { const r = await c.query('SELECT data FROM bookings WHERE id = $1', [id]); if (!r.rowCount) throw new Refused('Booking not found.'); return normalise(r.rows[0].data); }

  // A paid booking is always recorded, even if the night is now over capacity: the money is real.
  // Returns null when Stripe delivers the same payment twice.
  async function recordPaid(b, holdId) {
    return locked(async c => {
      if (holdId) {
        const h = (await c.query('DELETE FROM holds WHERE id = $1 RETURNING guest', [holdId])).rows[0];
        if (h && h.guest) b = { ...b, name: h.guest };
      }
      const row = stamp({ v: 2, status: 'confirmed', rooms: 1, guestNames: [], notes: '', rep: '', repPct: 0, createdAt: new Date().toISOString(), ...b }, 'Website', 'Booked and paid online');
      if (row.rep) { const rep = (await reps(c)).find(r => r.code === row.rep && r.status === 'approved'); row.repPct = rep ? rep.commission : 0; if (!rep) row.rep = ''; }
      const r = await c.query('INSERT INTO bookings (id, data) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [row.id, JSON.stringify(row)]);
      return r.rowCount === 1 ? row : null;
    });
  }

  function clean(input, base = {}) {
    const b = { ...base }, s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    for (const [k, n] of [['name', 120], ['email', 160], ['phone', 40], ['notes', 2000], ['method', 20]]) if (k in input) b[k] = s(input[k], n);
    if ('checkIn' in input) b.checkIn = input.checkIn;
    for (const k of ['nights', 'guests', 'rooms']) if (k in input) b[k] = Number(input[k]);
    for (const k of ['totalCents', 'paidCents']) if (k in input) b[k] = Math.round(Number(input[k]));
    if ('guestNames' in input) b.guestNames = (Array.isArray(input.guestNames) ? input.guestNames : []).map(x => s(x, 120)).filter(Boolean).slice(0, 40);
    if (!b.name) throw new Refused('Add the lead guest’s name.');
    if (b.email && !/^\S+@\S+\.\S+$/.test(b.email)) throw new Refused('That email address doesn’t look right.');
    if (!isDate(b.checkIn)) throw new Refused('Choose a check-in date.');
    if (!(b.nights >= 1 && b.nights <= 7 && Number.isInteger(b.nights))) throw new Refused('Nights must be 1 to 7.');
    if (!(b.rooms >= 1 && b.rooms <= 50 && Number.isInteger(b.rooms))) throw new Refused('Rooms must be 1 to 50.');
    if (!(b.guests >= 1 && b.guests <= b.rooms * 4 && Number.isInteger(b.guests))) throw new Refused(`Up to 4 guests fit in each room.`);
    for (const k of ['totalCents', 'paidCents']) if (!(b[k] >= 0 && b[k] <= 1e8)) throw new Refused('Enter a valid amount.');
    return b;
  }
  function needRoom(inv, b, force) {
    const full = nightsOf(b).filter(d => left(inv, d) < b.rooms);
    if (full.length && !force) { const e = new Refused(`Not enough rooms on ${full.join(' and ')}.`); e.full = full; throw e; }
  }

  const addManual = (input, who) => locked(async c => {
    const b = clean(input, { totalCents: 0, paidCents: 0, rooms: 1, method: 'cash', email: '', phone: '', notes: '', guestNames: [] });
    needRoom(await inventory(c), b, input.force);
    let repPct = 0;
    const rep = String(input.rep || '');
    if (rep) { const r = (await reps(c)).find(x => x.code === rep && x.status === 'approved'); if (!r) throw new Refused('That rep isn’t active.'); repPct = r.commission; }
    const row = stamp({ v: 2, id: 'manual_' + newId(), source: 'manual', status: 'confirmed', createdAt: new Date().toISOString(), ...b, rep, repPct }, who, 'Added by hand' + (input.force ? ' (over the room limit)' : ''));
    await c.query('INSERT INTO bookings (id, data) VALUES ($1, $2)', [row.id, JSON.stringify(row)]);
    return row;
  });

  const edit = (id, input, who) => locked(async c => {
    const old = await get(id, c), b = clean(input, old);
    if (old.source === 'stripe') { b.paidCents = old.paidCents; b.method = old.method; }
    const moved = b.checkIn !== old.checkIn || b.nights !== old.nights || b.rooms !== old.rooms;
    if (moved && b.status !== 'cancelled') needRoom(await inventory(c, id), b, input.force);
    const label = { name: 'name', email: 'email', phone: 'phone', checkIn: 'check-in', nights: 'nights', guests: 'guests', rooms: 'rooms', totalCents: 'total', paidCents: 'amount paid', method: 'payment method', notes: 'notes', guestNames: 'guest names' };
    const money = k => k.endsWith('Cents');
    const show = (k, v) => money(k) ? '$' + (v / 100).toFixed(2) : v;
    const diff = Object.keys(label).filter(k => JSON.stringify(old[k]) !== JSON.stringify(b[k])).map(k => ['notes', 'guestNames'].includes(k) ? label[k] : `${label[k]} ${show(k, old[k]) || '(blank)'} → ${show(k, b[k]) || '(blank)'}`);
    if (diff.length) { stamp(b, who, 'Changed ' + diff.join(', ')); await put(c, b); }
    return b;
  });

  const setStatus = (id, status, who, force) => locked(async c => {
    const b = await get(id, c);
    if (b.status === status) return b;
    if (status === 'confirmed') needRoom(await inventory(c, id), b, force);
    b.status = status;
    await put(c, stamp(b, who, status === 'cancelled' ? 'Cancelled, room released' : 'Restored'));
    return b;
  });

  const noteEmail = (id, error, who) => locked(async c => {
    const b = await get(id, c);
    b.emailError = error || ''; if (!error) b.emailedAt = new Date().toISOString();
    await put(c, stamp(b, who, error ? 'Confirmation email failed' : 'Confirmation email sent'));
    return b;
  });

  const setDefaultRooms = n => {
    if (!(Number.isInteger(n) && n >= 0 && n <= 500)) throw new Refused('Rooms must be a whole number from 0 to 500.');
    return pool.query("INSERT INTO app_settings (key, value) VALUES ('defaultRooms', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [JSON.stringify(n)]);
  };
  const setNights = (dates, { rooms, closed, note }) => locked(async c => {
    if (!Array.isArray(dates) || !dates.length || dates.length > 60 || !dates.every(isDate)) throw new Refused('Choose at least one night.');
    if (rooms != null && !(Number.isInteger(rooms) && rooms >= 0 && rooms <= 500)) throw new Refused('Rooms must be a whole number from 0 to 500.');
    for (const d of dates) {
      if (rooms == null && !closed && !note) await c.query('DELETE FROM room_nights WHERE night = $1', [d]);
      else await c.query('INSERT INTO room_nights (night, rooms, closed, note) VALUES ($1,$2,$3,$4) ON CONFLICT (night) DO UPDATE SET rooms = $2, closed = $3, note = $4', [d, rooms == null ? null : rooms, !!closed, String(note || '').slice(0, 200)]);
    }
  });

  // Reps
  async function reps(c = pool) {
    return (await c.query('SELECT data FROM rep_applications ORDER BY created_at DESC')).rows.map(r => ({ code: '', commission: 0, paidCents: 0, notes: '', ...r.data }));
  }
  async function addRep(input) {
    const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    const r = { id: newId(), name: s(input.name, 90), email: s(input.email, 150), phone: s(input.phone, 40), school: s(input.school, 90), instagram: s(input.instagram, 65), tiktok: s(input.tiktok, 65), status: 'new', submittedAt: new Date().toISOString() };
    if (!r.name || !/^\S+@\S+\.\S+$/.test(r.email)) throw new Refused('Name and a valid email are required.');
    await pool.query('INSERT INTO rep_applications (id, data) VALUES ($1, $2)', [r.id, JSON.stringify(r)]);
    return r;
  }
  const editRep = (id, input) => locked(async c => {
    const all = await reps(c), r = all.find(x => x.id === id);
    if (!r) throw new Refused('Rep not found.');
    if ('status' in input) { if (!['new', 'approved', 'declined'].includes(input.status)) throw new Refused('Unknown status.'); r.status = input.status; }
    if ('commission' in input) { const n = Number(input.commission); if (!(n >= 0 && n <= 100)) throw new Refused('Commission must be 0 to 100%.'); r.commission = n; }
    if ('paidCents' in input) { const n = Math.round(Number(input.paidCents)); if (!(n >= 0 && n <= 1e8)) throw new Refused('Enter a valid amount.'); r.paidCents = n; }
    if ('notes' in input) r.notes = String(input.notes || '').slice(0, 1000);
    if ('code' in input) r.code = String(input.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20);
    if (r.status === 'approved' && !r.code) r.code = (r.name.split(/\s+/)[0].toUpperCase().replace(/[^A-Z]/g, '').slice(0, 10) || 'REP') + crypto.randomInt(100, 999);
    if (r.code && all.some(x => x.id !== id && x.code === r.code)) throw new Refused('Another rep already has that code.');
    await c.query('UPDATE rep_applications SET data = $2 WHERE id = $1', [id, JSON.stringify(r)]);
    return r;
  });
  const activeRep = async code => { code = String(code || '').toUpperCase(); return code && (await reps()).some(r => r.code === code && r.status === 'approved') ? code : ''; };

  return { init, inventory, availability, hold, attachSession, holdSession, release, recordPaid, allBookings, get, addManual, edit, setStatus, noteEmail, setDefaultRooms, setNights, soonest, setSoonest, onsitePay, setOnsitePay, nameGuest, reps, addRep, editRep, activeRep };
}

module.exports = { create, Refused, nightsOf, todayInWindsor, addDays };
