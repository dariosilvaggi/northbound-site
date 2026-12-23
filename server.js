const express = require('express');
const path = require('path');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const multer = require('multer');
const fs = require('fs');
const crypto = require('crypto');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const Stripe = require('stripe');
const { Pool } = require('pg');
const nodemailer = require('nodemailer');

const stripe = process.env.STRIPE_SECRET_KEY ? Stripe(process.env.STRIPE_SECRET_KEY) : null;
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  : null;

// Stripe must return customers to the www host: the bare domain 404s on inner pages.
const SITE_URL = (process.env.SITE_URL || 'https://www.northboundweekends.com')
  .replace(/\/+$/, '')
  .replace(/^https?:\/\/northboundweekends\.com/i, 'https://www.northboundweekends.com');

const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const app = express();
const PORT = process.env.PORT || 3000;

// ── Directory setup ──────────────────────────────────────────────
const DATA_DIR        = path.join(__dirname, 'data');
const BANNERS_DIR     = path.join(__dirname, 'public', 'banners');
const WEEKENDS_IMG_DIR = path.join(__dirname, 'public', 'weekends-images');
const BANNERS_JSON    = path.join(DATA_DIR, 'banners.json');
const BOOKINGS_JSON   = path.join(DATA_DIR, 'bookings.json');

[DATA_DIR, BANNERS_DIR, WEEKENDS_IMG_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});
if (!fs.existsSync(BANNERS_JSON))  fs.writeFileSync(BANNERS_JSON,  '[]');
if (!fs.existsSync(BOOKINGS_JSON)) fs.writeFileSync(BOOKINGS_JSON, '[]');

// ── Default seed data ────────────────────────────────────────────
const DEFAULT_PACKAGES = [
  {
    id: 'eddfb976bcfa',
    name: '4 Guest 1 Night Stay',
    price: 276,
    featured: true,
    features: [
      { text: 'Round-trip chartered coach',           included: true },
      { text: 'Border crossing coordination',          included: true },
      { text: '1-night hotel stay (downtown Detroit)', included: true },
      { text: 'Tour staff on-site',                   included: true }
    ],
    active: true
  }
];

// ── PostgreSQL helpers ───────────────────────────────────────────
async function initDB() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content (
      section TEXT PRIMARY KEY,
      data    JSONB NOT NULL DEFAULT '[]'
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS banners (
      id   TEXT PRIMARY KEY,
      data JSONB NOT NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bookings (
      id      TEXT PRIMARY KEY,
      data    JSONB NOT NULL,
      paid_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // Seed packages if table is empty for this section
  const pkgRow = await pool.query("SELECT 1 FROM content WHERE section = 'packages'");
  if (pkgRow.rowCount === 0) {
    await pool.query(
      'INSERT INTO content (section, data) VALUES ($1, $2)',
      ['packages', JSON.stringify(DEFAULT_PACKAGES)]
    );
    console.log('Seeded default packages into PostgreSQL');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS rep_applications (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS nightlife_photos (
        id SERIAL PRIMARY KEY, filename VARCHAR(255), caption VARCHAR(500),
        image_data TEXT NOT NULL, content_type VARCHAR(100) DEFAULT 'image/jpeg',
        sort_order INTEGER DEFAULT 0, created_at TIMESTAMP DEFAULT NOW()
      )
    `);

  console.log('PostgreSQL connected and tables ready');
}

async function loadContent(name) {
  if (pool) {
    const { rows } = await pool.query('SELECT data FROM content WHERE section = $1', [name]);
    return rows.length ? rows[0].data : [];
  }
  // Fallback: file system
  const fp = path.join(DATA_DIR, `${name}.json`);
  if (!fs.existsSync(fp)) return [];
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return []; }
}

async function saveContent(name, data) {
  if (pool) {
    await pool.query(
      'INSERT INTO content (section, data) VALUES ($1, $2) ON CONFLICT (section) DO UPDATE SET data = $2',
      [name, JSON.stringify(data)]
    );
    return;
  }
  fs.writeFileSync(path.join(DATA_DIR, `${name}.json`), JSON.stringify(data, null, 2));
}

async function loadBanners() {
  if (pool) {
    const { rows } = await pool.query('SELECT data FROM banners ORDER BY (data->>\'createdAt\') DESC');
    return rows.map(r => r.data);
  }
  try { return JSON.parse(fs.readFileSync(BANNERS_JSON, 'utf8')); } catch { return []; }
}

async function saveBanner(banner) {
  if (pool) {
    await pool.query(
      'INSERT INTO banners (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = $2',
      [banner.id, JSON.stringify(banner)]
    );
    return;
  }
  const banners = await loadBanners();
  banners.unshift(banner);
  fs.writeFileSync(BANNERS_JSON, JSON.stringify(banners, null, 2));
}

async function deleteBanner(id) {
  if (pool) {
    await pool.query('DELETE FROM banners WHERE id = $1', [id]);
    return;
  }
  let banners = await loadBanners();
  banners = banners.filter(b => b.id !== id);
  fs.writeFileSync(BANNERS_JSON, JSON.stringify(banners, null, 2));
}

async function updateBanner(id, patch) {
  const banners = await loadBanners();
  const b = banners.find(x => x.id === id);
  if (!b) return null;
  Object.assign(b, patch);
  await saveBanner(b);
  return b;
}

async function loadBookings() {
  if (pool) {
    const { rows } = await pool.query('SELECT data FROM bookings ORDER BY paid_at DESC');
    return rows.map(r => r.data);
  }
  try { return JSON.parse(fs.readFileSync(BOOKINGS_JSON, 'utf8')); } catch { return []; }
}

async function saveBooking(booking) {
  if (pool) {
    await pool.query(
      'INSERT INTO bookings (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = $2',
      [booking.id, JSON.stringify(booking)]
    );
    return;
  }
  const bookings = await loadBookings();
  bookings.unshift(booking);
  fs.writeFileSync(BOOKINGS_JSON, JSON.stringify(bookings, null, 2));
}

function newId() { return crypto.randomBytes(6).toString('hex'); }

// ── Stripe webhook (raw body — must be BEFORE express.json()) ────

// Email configuration
// MAIL_FROM is what customers see. It must be an address the SMTP provider is
// verified to send for, or the domain's DMARC policy sends the mail to spam.
const MAIL_REPLY_TO = 'hello@northboundweekends.com';
const MAIL_FROM = (() => {
  const f = process.env.SMTP_FROM || process.env.SMTP_USER || '';
  return f.includes('<') ? f : { name: 'NorthBound Weekends', address: f };
})();

const emailTransporter = process.env.SMTP_USER ? nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORT) || 587,
  secure: false,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
}) : null;

async function sendBookingConfirmation(booking) {
  if (!emailTransporter) { console.log('SMTP not configured - skipping confirmation email'); return; }
  var attendeeList = (booking.attendees || []).map(function(a) { return '<li>' + esc(a.first) + ' ' + esc(a.last) + '</li>'; }).join('');
  var totalFormatted = booking.amountTotal ? '$' + (booking.amountTotal / 100).toFixed(2) : ('$' + (booking.price || '0'));
  var emailHtml = '<div style="max-width:600px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;background:#0a0a14;color:#ffffff;padding:40px 30px;border-radius:12px;">'
    + '<div style="text-align:center;margin-bottom:30px;">'
    + '<h1 style="color:#d4a853;font-size:28px;margin:0;">Booking Confirmed</h1>'
    + '<p style="color:#ccc;margin-top:8px;">NorthBound Weekends</p></div>'
    + '<div style="background:#1a1a2e;padding:24px;border-radius:8px;margin-bottom:20px;">'
    + '<h2 style="color:#d4a853;font-size:20px;margin:0 0 16px;">' + esc(booking.eventName || 'Your weekend') + '</h2>'
    + '<p style="color:#ccc;margin:4px 0;"><strong style="color:#fff;">Guests:</strong> ' + esc(booking.guests) + '</p>'
    + (booking.packageName ? '<p style="color:#ccc;margin:4px 0;"><strong style="color:#fff;">Package:</strong> ' + esc(booking.packageName) + '</p>' : '')
    + '<p style="color:#ccc;margin:4px 0;"><strong style="color:#fff;">Total Paid:</strong> ' + totalFormatted + '</p>'
    + '<p style="color:#ccc;margin:4px 0;"><strong style="color:#fff;">Booked By:</strong> ' + esc(booking.firstName) + ' ' + esc(booking.lastName) + '</p></div>'
    + (attendeeList ? '<div style="background:#1a1a2e;padding:24px;border-radius:8px;margin-bottom:20px;">'
    + '<h3 style="color:#d4a853;font-size:16px;margin:0 0 12px;">Attendees</h3>'
    + '<ul style="color:#ccc;padding-left:20px;margin:0;">' + attendeeList + '</ul></div>' : '')
    + '<div style="background:#2a1a1a;padding:16px;border-radius:8px;border-left:4px solid #d4a853;margin-bottom:20px;">'
    + '<p style="color:#ccc;margin:0;font-size:14px;"><strong style="color:#d4a853;">Reminders:</strong></p>'
    + '<ul style="color:#ccc;padding-left:20px;margin:8px 0 0;font-size:14px;">'
    + '<li>Valid government-issued ID required at check-in</li>'
    + '<li>All attendees must be 19+</li>'
    + '<li>No refunds - all sales final</li></ul></div>'
    + '<p style="color:#888;font-size:13px;text-align:center;">Questions? Contact ' + MAIL_REPLY_TO + '</p></div>';
  try {
    await emailTransporter.sendMail({
      from: MAIL_FROM,
      replyTo: MAIL_REPLY_TO,
      to: booking.email,
      subject: 'Booking Confirmed - ' + (booking.eventName || 'NorthBound Weekends'),
      html: emailHtml
    });
    console.log('Confirmation email sent');
  } catch (err) {
    console.error('Email send failed:', err.message);
  }
}

app.post('/api/webhook/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(400).json({ error: 'Stripe not configured' });
  }
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }
  if (event.type === 'checkout.session.completed') {
    const s = event.data.object;
    await saveBooking({
      id:        s.id,
      email:     s.customer_email,
      amountPaid: s.amount_total,
      currency:  s.currency,
      metadata:  s.metadata || {},
      status:    'paid',
      paidAt:    new Date().toISOString()
    });
    console.log('Booking recorded:', s.id);
    // Two checkout flows, two metadata shapes: event pages and the weekend booking modal.
    const m = s.metadata || {};
    let attendees = [];
    try { attendees = JSON.parse(m.attendees || '[]'); } catch (e) {}
    await sendBookingConfirmation({
      eventName:   m.eventName || m.weekend,
      packageName: m.packageName || '',
      guests:      m.guests || m.travelers,
      firstName:   m.firstName,
      lastName:    m.lastName,
      email:       s.customer_email || (s.customer_details && s.customer_details.email) || m.email,
      amountTotal: s.amount_total,
      attendees
    });
  }
  res.json({ received: true });
});

// Trust Railway's reverse proxy (needed for express-rate-limit X-Forwarded-For)
app.set('trust proxy', 1);

// ── Security ─────────────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc:           ["'self'"],
      scriptSrc:            ["'self'", "'unsafe-inline'", 'js.stripe.com', 'cdnjs.cloudflare.com', 'www.googletagmanager.com', 'connect.facebook.net'],
      styleSrc:             ["'self'", "'unsafe-inline'", 'fonts.googleapis.com'],
      fontSrc:              ["'self'", 'fonts.gstatic.com'],
      imgSrc:               ["'self'", 'data:', 'https:'],
      connectSrc:           ["'self'", 'api.stripe.com', 'www.googletagmanager.com', '*.google-analytics.com', '*.analytics.google.com', '*.g.doubleclick.net', 'www.facebook.com', 'connect.facebook.net'],
      frameSrc:             ['js.stripe.com', 'hooks.stripe.com'],
      upgradeInsecureRequests: [],
        formAction: ["'self'", "https://checkout.stripe.com"],
    },
  },
  hsts:           { maxAge: 31536000, includeSubDomains: true, preload: true },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}));
app.disable('x-powered-by');

const apiLimiter      = rateLimit({ windowMs: 15*60*1000, max: 60,  standardHeaders: true, legacyHeaders: false });
const checkoutLimiter = rateLimit({ windowMs: 15*60*1000, max: 10,  standardHeaders: true, legacyHeaders: false });
const adminLimiter    = rateLimit({ windowMs: 15*60*1000, max: 30,  standardHeaders: true, legacyHeaders: false });
app.use('/api/',      apiLimiter);
app.use('/api/checkout', checkoutLimiter);
app.use('/admin/',   adminLimiter);

// ── Middleware ───────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(session({
  store:             pool ? new pgSession({ pool, createTableIfMissing: true }) : undefined,
  secret:            process.env.SESSION_SECRET || 'nb-admin-secret-change-me',
  resave:            false,
  saveUninitialized: false,
  cookie:            { maxAge: 8 * 60 * 60 * 1000 }
}));

// ── File upload ──────────────────────────────────────────────────
function makeUploader(dir) {
  return multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, dir),
      filename:    (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
      }
    }),
    limits:     { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (file.mimetype.startsWith('image/')) cb(null, true);
      else cb(new Error('Images only'));
    }
  });
}
const upload        = makeUploader(BANNERS_DIR);
const weekendUpload = makeUploader(WEEKENDS_IMG_DIR);
const memUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 }, fileFilter: (req, file, cb) => { if (file.mimetype.startsWith("image/")) cb(null, true); else cb(new Error("Images only")); } });

// ── Auth middleware ──────────────────────────────────────────────
function requireAdmin(req, res, next) {
  if (req.session && req.session.isAdmin) return next();
  // API routes get JSON 401; page routes get redirect
  if (req.path.startsWith('/admin/api/')) {
    return res.status(401).json({ error: 'Session expired. Please refresh and log in again.' });
  }
  res.redirect('/admin/login');
}

// ── Admin routes ─────────────────────────────────────────────────
app.get('/admin/login', (req, res) => {
  const fp = path.join(__dirname, 'admin', 'login.html');
  fs.readFile(fp, 'utf8', (err, html) => {
    if (err) return res.status(500).send('File error: ' + err.message);
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.send(html);
  });
});

app.post('/admin/login', (req, res) => {
  const { username, password } = req.body;
  if (username === (process.env.ADMIN_USER || 'admin') &&
      password === (process.env.ADMIN_PASS || 'changeme')) {
    req.session.isAdmin = true;
    return res.redirect('/admin');
  }
  res.redirect('/admin/login?error=1');
});

app.get('/admin/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/admin/login'));
});

app.get('/admin', requireAdmin, (req, res) => {
  const fp = path.join(__dirname, 'admin', 'dashboard.html');
  fs.readFile(fp, 'utf8', (err, html) => {
    if (err) return res.status(500).send('File error: ' + err.message);
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.send(html);
  });
});

// ── Banners ───────────────────────────────────────────────────────
app.get('/api/banners', async (req, res) => {
  const banners = await loadBanners();
  res.json(banners.filter(b => b.active));
});

app.get('/admin/api/banners', requireAdmin, async (req, res) => {
  res.json(await loadBanners());
});

app.post('/admin/upload', requireAdmin, upload.single('banner'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  await saveBanner({
    id:        crypto.randomBytes(8).toString('hex'),
    filename:  req.file.filename,
    url:       (req.body.url || '').trim(),
    active:    true,
    createdAt: new Date().toISOString()
  });
  res.redirect('/admin');
});

app.post('/admin/toggle/:id', requireAdmin, async (req, res) => {
  const banners = await loadBanners();
  const b = banners.find(x => x.id === req.params.id);
  if (b) {
    b.active = !b.active;
    await saveBanner(b);
  }
  res.json({ success: true, active: b ? b.active : null });
});

app.post('/admin/delete/:id', requireAdmin, async (req, res) => {
  const banners = await loadBanners();
  const b = banners.find(x => x.id === req.params.id);
  if (b) {
    const fp = path.join(BANNERS_DIR, b.filename);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    await deleteBanner(req.params.id);
  }
  res.json({ success: true });
});

// ── Content sections ──────────────────────────────────────────────
const CONTENT_SECTIONS = ['weekends', 'packages', 'cities', 'clubs', 'itinerary'];

// Public APIs
CONTENT_SECTIONS.forEach(section => {
  app.get(`/api/${section}`, async (req, res) => {
    const items = await loadContent(section);
    res.json(items.filter(x => x.active !== false));
  });
});

// Admin GET all (includes inactive)
CONTENT_SECTIONS.forEach(section => {
  app.get(`/admin/api/${section}`, requireAdmin, async (req, res) => {
    res.json(await loadContent(section));
  });
});

// ── Weekends CRUD ─────────────────────────────────────────────────
app.post('/admin/weekends/add', requireAdmin, async (req, res) => {
  const items = await loadContent('weekends');
  const item = { id: newId(), ...req.body, active: req.body.active !== 'false' };
  items.push(item);
  await saveContent('weekends', items);
  res.json({ success: true, item });
});
app.post('/admin/weekends/update/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('weekends');
  const idx = items.findIndex(x => x.id === req.params.id);
  if (idx !== -1) {
    const merged = { ...items[idx] };
    Object.keys(req.body).forEach(k => { if (req.body[k] !== '' && req.body[k] !== undefined) merged[k] = req.body[k]; });
    merged.active = req.body.active !== 'false';
    items[idx] = merged;
  }
  await saveContent('weekends', items);
  res.json({ success: true });
});
app.post('/admin/weekends/delete/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('weekends');
  await saveContent('weekends', items.filter(x => x.id !== req.params.id));
  res.json({ success: true });
});
app.post('/admin/weekends/upload-image/:id', requireAdmin, weekendUpload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image uploaded' });
  const items = await loadContent('weekends');
  const item = items.find(x => x.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Weekend not found' });
  if (item.image) {
    const oldPath = path.join(WEEKENDS_IMG_DIR, path.basename(item.image));
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }
  item.image = `/weekends-images/${req.file.filename}`;
  await saveContent('weekends', items);
  res.json({ success: true, image: item.image });
});
app.post('/admin/weekends/remove-image/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('weekends');
  const item = items.find(x => x.id === req.params.id);
  if (item && item.image) {
    const oldPath = path.join(WEEKENDS_IMG_DIR, path.basename(item.image));
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    delete item.image;
    await saveContent('weekends', items);
  }
  res.json({ success: true });
});
app.post('/admin/weekends/toggle/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('weekends');
  const item = items.find(x => x.id === req.params.id);
  if (item) item.active = !item.active;
  await saveContent('weekends', items);
  res.json({ success: true, active: item ? item.active : null });
});

// ── Packages CRUD ─────────────────────────────────────────────────
app.post('/admin/packages/add', requireAdmin, async (req, res) => {
  const items = await loadContent('packages');
  const features = (req.body.featuresRaw || '').split('\n')
    .map(l => l.trim()).filter(Boolean)
    .map(l => ({ text: l.replace(/^[-+] ?/, ''), included: !l.startsWith('-') }));
  const item = {
    id:       newId(),
    name:     req.body.name,
    price:    Number(req.body.price),
    featured: req.body.featured === 'true',
    features,
    active:   req.body.active !== 'false'
  };
  items.push(item);
  await saveContent('packages', items);
  res.json({ success: true, item });
});
app.post('/admin/packages/update/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('packages');
  const idx = items.findIndex(x => x.id === req.params.id);
  if (idx !== -1) {
    const features = (req.body.featuresRaw || '').split('\n')
      .map(l => l.trim()).filter(Boolean)
      .map(l => ({ text: l.replace(/^[-+] ?/, ''), included: !l.startsWith('-') }));
    const price = parseFloat(req.body.price);
    items[idx] = {
      ...items[idx],
      name:     req.body.name     || items[idx].name,
      price:    isNaN(price)      ? items[idx].price : price,
      featured: req.body.featured === 'true',
      features: features.length   ? features : items[idx].features,
      active:   req.body.active   !== 'false'
    };
  }
  await saveContent('packages', items);
  res.json({ success: true });
});
app.post('/admin/packages/delete/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('packages');
  await saveContent('packages', items.filter(x => x.id !== req.params.id));
  res.json({ success: true });
});
app.post('/admin/packages/toggle/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('packages');
  const item = items.find(x => x.id === req.params.id);
  if (item) item.active = !item.active;
  await saveContent('packages', items);
  res.json({ success: true, active: item ? item.active : null });
});

// ── Cities CRUD ───────────────────────────────────────────────────
app.post('/admin/cities/add', requireAdmin, async (req, res) => {
  const items = await loadContent('cities');
  items.push({ id: newId(), ...req.body, active: req.body.active !== 'false' });
  await saveContent('cities', items);
  res.json({ success: true });
});
app.post('/admin/cities/update/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('cities');
  const idx = items.findIndex(x => x.id === req.params.id);
  if (idx !== -1) items[idx] = { ...items[idx], ...req.body, active: req.body.active !== 'false' };
  await saveContent('cities', items);
  res.json({ success: true });
});
app.post('/admin/cities/delete/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('cities');
  await saveContent('cities', items.filter(x => x.id !== req.params.id));
  res.json({ success: true });
});
app.post('/admin/cities/toggle/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('cities');
  const item = items.find(x => x.id === req.params.id);
  if (item) item.active = !item.active;
  await saveContent('cities', items);
  res.json({ success: true, active: item ? item.active : null });
});

// ── Clubs CRUD ────────────────────────────────────────────────────
app.post('/admin/clubs/add', requireAdmin, async (req, res) => {
  const items = await loadContent('clubs');
  const perks = (req.body.perksRaw || '').split(',').map(p => p.trim()).filter(Boolean);
  items.push({ id: newId(), name: req.body.name, type: req.body.type,
    emoji: req.body.emoji || '🎵', description: req.body.description, perks, active: req.body.active !== 'false' });
  await saveContent('clubs', items);
  res.json({ success: true });
});
app.post('/admin/clubs/update/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('clubs');
  const idx = items.findIndex(x => x.id === req.params.id);
  if (idx !== -1) {
    const perks = (req.body.perksRaw || '').split(',').map(p => p.trim()).filter(Boolean);
    items[idx] = { ...items[idx], name: req.body.name, type: req.body.type,
      emoji: req.body.emoji || items[idx].emoji, description: req.body.description,
      perks, active: req.body.active !== 'false' };
  }
  await saveContent('clubs', items);
  res.json({ success: true });
});
app.post('/admin/clubs/delete/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('clubs');
  await saveContent('clubs', items.filter(x => x.id !== req.params.id));
  res.json({ success: true });
});
app.post('/admin/clubs/toggle/:id', requireAdmin, async (req, res) => {
  const items = await loadContent('clubs');
  const item = items.find(x => x.id === req.params.id);
  if (item) item.active = !item.active;
  await saveContent('clubs', items);
  res.json({ success: true, active: item ? item.active : null });
});

// ── Itinerary CRUD ────────────────────────────────────────────────
app.post('/admin/itinerary/day/add', requireAdmin, async (req, res) => {
  const days = await loadContent('itinerary');
  days.push({ id: newId(), day: req.body.day, active: true, items: [] });
  await saveContent('itinerary', days);
  res.json({ success: true });
});
app.post('/admin/itinerary/day/delete/:dayId', requireAdmin, async (req, res) => {
  const days = await loadContent('itinerary');
  await saveContent('itinerary', days.filter(d => d.id !== req.params.dayId));
  res.json({ success: true });
});
app.post('/admin/itinerary/day/rename/:dayId', requireAdmin, async (req, res) => {
  const days = await loadContent('itinerary');
  const day = days.find(d => d.id === req.params.dayId);
  if (day) day.day = req.body.day;
  await saveContent('itinerary', days);
  res.json({ success: true });
});
app.post('/admin/itinerary/item/add/:dayId', requireAdmin, async (req, res) => {
  const days = await loadContent('itinerary');
  const day = days.find(d => d.id === req.params.dayId);
  if (day) day.items.push({ id: newId(), time: req.body.time, title: req.body.title, description: req.body.description });
  await saveContent('itinerary', days);
  res.json({ success: true });
});
app.post('/admin/itinerary/item/update/:dayId/:itemId', requireAdmin, async (req, res) => {
  const days = await loadContent('itinerary');
  const day = days.find(d => d.id === req.params.dayId);
  if (day) {
    const idx = day.items.findIndex(i => i.id === req.params.itemId);
    if (idx !== -1) day.items[idx] = { ...day.items[idx], time: req.body.time, title: req.body.title, description: req.body.description };
  }
  await saveContent('itinerary', days);
  res.json({ success: true });
});
app.post('/admin/itinerary/item/delete/:dayId/:itemId', requireAdmin, async (req, res) => {
  const days = await loadContent('itinerary');
  const day = days.find(d => d.id === req.params.dayId);
  if (day) day.items = day.items.filter(i => i.id !== req.params.itemId);
  await saveContent('itinerary', days);
  res.json({ success: true });
});

// ── Stripe Checkout ───────────────────────────────────────────────
app.post('/api/checkout', async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe not configured — add STRIPE_SECRET_KEY to Railway env vars.' });
  const { tripId, weekend, packageName, packagePrice, travelers, firstName, lastName, email, phone, city } = req.body;
  if (!email || !weekend || !packageName) return res.status(400).json({ error: 'Missing required fields.' });

  const baseCents  = Math.round(parseFloat(packagePrice || 0) * 100);
  if (!baseCents)  return res.status(400).json({ error: 'Invalid package price.' });
  const matCents   = Math.round(baseCents * 0.06);
  const hstCents   = Math.round((baseCents + matCents) * 0.13);
  const numTravelers = parseInt(travelers) || 1;
  const adminFeeMap  = { 2: 200, 3: 300, 4: 400 };
  const adminCents   = adminFeeMap[numTravelers] || 0;
  const siteUrl      = SITE_URL;

  const lineItems = [
    { price_data: { currency: 'usd', product_data: { name: `NorthBound Weekends — ${weekend}`, description: `${packageName} Package · ${numTravelers} traveler(s) · No refunds` }, unit_amount: baseCents }, quantity: 1 },
    { price_data: { currency: 'usd', product_data: { name: 'Municipal Accommodation Tax (MAT 6%)' }, unit_amount: matCents }, quantity: 1 },
    { price_data: { currency: 'usd', product_data: { name: 'HST (13%)' }, unit_amount: hstCents }, quantity: 1 },
  ];
  if (adminCents > 0) {
    lineItems.push({ price_data: { currency: 'usd', product_data: { name: `Admin Fee (group of ${numTravelers})` }, unit_amount: adminCents }, quantity: 1 });
  }

  try {
    const s = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      allow_promotion_codes: true,
      line_items: lineItems,
      mode: 'payment',
      customer_email: email,
      metadata: { tripId: String(tripId || ''), weekend, packageName, packagePrice: String(packagePrice || ''), travelers: String(numTravelers), firstName, lastName, phone, city, baseCents: String(baseCents), matCents: String(matCents), hstCents: String(hstCents), adminCents: String(adminCents) },
      success_url: `${siteUrl}/booking-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:  `${siteUrl}/booking-cancel.html`,
    });
    res.json({ url: s.url });
  } catch (err) {
    console.error('Stripe checkout error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Admin: Bookings ───────────────────────────────────────────────
app.get('/admin/api/bookings', requireAdmin, async (req, res) => {
  res.json(await loadBookings());
});


// ── Rep Application ──────────────────────────────────────────────
app.post('/api/rep-application', async (req, res) => {
  const { name, email, phone, school, instagram, tiktok } = req.body;
  if (!name || !email) return res.status(400).json({ error: 'Name and email are required.' });

  const application = {
    id: newId(), name, email,
    phone: phone || '', school: school || '',
    instagram: instagram || '', tiktok: tiktok || '',
    status: 'new', submittedAt: new Date().toISOString()
  };

  if (pool) {
    try {
      await pool.query('INSERT INTO rep_applications (id, data) VALUES ($1, $2)',
        [application.id, JSON.stringify(application)]);
    } catch (dbErr) { console.error('DB save error:', dbErr.message); }
  }

  try {
    const smtpUser = process.env.SMTP_USER || process.env.GMAIL_USER;
    const smtpPass = process.env.SMTP_PASS || process.env.GMAIL_APP_PASS;
    if (smtpUser && smtpPass) {
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST || 'smtp.gmail.com',
        port: parseInt(process.env.SMTP_PORT || '587'),
        secure: false,
        auth: { user: smtpUser, pass: smtpPass }
      });
      await transporter.sendMail({
        from: process.env.SMTP_FROM ? MAIL_FROM : '"NorthBound Weekends" <' + smtpUser + '>',
        to: 'northboundweekends@gmail.com',
        subject: 'New Rep Application: ' + name,
        html: '<h2>New Rep Application</h2>' +
          '<p><strong>Name:</strong> ' + name + '</p>' +
          '<p><strong>Email:</strong> ' + email + '</p>' +
          '<p><strong>Phone:</strong> ' + (phone || 'N/A') + '</p>' +
          '<p><strong>School:</strong> ' + (school || 'N/A') + '</p>' +
          '<p><strong>Instagram:</strong> ' + (instagram || 'N/A') + '</p>' +
          '<p><strong>TikTok:</strong> ' + (tiktok || 'N/A') + '</p>' +
          '<hr><p style="color:#888">Submitted ' + new Date().toISOString() + '</p>'
      });
      console.log('Rep email sent for:', name);
    } else {
      console.log('SMTP not configured — rep saved to DB only');
    }
  } catch (emailErr) { console.error('Rep email error:', emailErr.message); }

  res.json({ success: true, message: 'Application submitted!' });
});

app.get('/admin/api/rep-applications', requireAdmin, async (req, res) => {
  if (pool) {
    const { rows } = await pool.query('SELECT data FROM rep_applications ORDER BY created_at DESC');
    return res.json(rows.map(r => r.data));
  }
  res.json([]);
});

// ── SEO: robots.txt + sitemap ────────────────────────────────────
app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(
    'User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /admin/*\n\nSitemap: https://northboundweekends.com/sitemap.xml'
  );
});
app.get('/sitemap.xml', (req, res) => {
  const base = 'https://northboundweekends.com';
  const now  = new Date().toISOString().split('T')[0];
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${base}/</loc><lastmod>${now}</lastmod><changefreq>weekly</changefreq><priority>1.0</priority></url>
  <url><loc>${base}/booking-success</loc><lastmod>${now}</lastmod><changefreq>monthly</changefreq><priority>0.3</priority></url>
</urlset>`);
});

// ── Catch-all ────────────────────────────────────────────────────
// Nightlife Photos API
app.get('/api/nightlife-photos', async (req, res) => {
  try {
    const r = await pool.query('SELECT id, filename, caption, sort_order FROM nightlife_photos ORDER BY sort_order ASC, created_at DESC');
    res.json({ photos: r.rows });
  } catch(e) { res.json({ photos: [] }); }
});

app.get('/api/nightlife-photos/:id/image', async (req, res) => {
  try {
    const r = await pool.query('SELECT image_data, content_type FROM nightlife_photos WHERE id = $1', [req.params.id]);
    if (r.rows.length === 0) return res.status(404).send('Not found');
    const p = r.rows[0];
    res.set('Content-Type', p.content_type || 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(Buffer.from(p.image_data, 'base64'));
  } catch(e) { res.status(500).send('Error'); }
});

app.post('/api/admin/nightlife-photos', memUpload.single('photo'), async (req, res) => {
  if (!req.session || !req.session.isAdmin) return res.status(401).json({ error: 'Unauthorized' });
  if (!req.file) return res.status(400).json({ error: 'No file' });
  try {
    const b64 = req.file.buffer.toString('base64');
    const r = await pool.query(
      'INSERT INTO nightlife_photos (filename, caption, image_data, content_type, sort_order) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [req.file.originalname, req.body.caption || '', b64, req.file.mimetype, parseInt(req.body.sort_order) || 0]
    );
    res.json({ success: true, id: r.rows[0].id });
  } catch(e) { console.error('PHOTO UPLOAD ERR:', e); res.status(500).json({ error: 'Upload failed: ' + e.message }); }
});

app.delete('/api/admin/nightlife-photos/:id', async (req, res) => {
  if (!req.session || !req.session.isAdmin) return res.status(401).json({ error: 'Unauthorized' });
  try { await pool.query('DELETE FROM nightlife_photos WHERE id = $1', [req.params.id]); res.json({ success: true }); }
  catch(e) { res.status(500).json({ error: 'Delete failed' }); }
});

app.put('/api/admin/nightlife-photos/:id', async (req, res) => {
  if (!req.session || !req.session.isAdmin) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { caption, sort_order } = req.body;
    await pool.query('UPDATE nightlife_photos SET caption = $1, sort_order = $2 WHERE id = $3',
      [caption || '', parseInt(sort_order) || 0, req.params.id]);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: 'Update failed' }); }
});


// Special Event Booking Pages
app.get('/benny-benassi', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'benny-benassi.html'));
});
app.get('/sync-fest', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'sync-fest.html'));
});

// Special Event Booking API
const eventPricing = { 'benny-benassi': {2:399,3:499,4:619}, 'sync-fest': {2:399,3:499,4:619} };
app.post('/api/book/:event', express.urlencoded({extended:true}), async (req, res) => {
  if (!stripe) return res.status(503).send('Stripe not configured.');
  const eventSlug = req.params.event;
  const guests = parseInt(req.body.package) || 2;
  const { firstName, lastName, email, phone } = req.body;
  if (!email || !firstName) return res.status(400).send('Missing required fields.');
  const eventPricing = {
    'benny-benassi': { 2: 399, 3: 499, 4: 619, name: 'Benny Benassi Party Weekend' },
    'sync-fest':     { 2: 399, 3: 499, 4: 619, name: 'SYNC Festival Weekend' }
  };
  const ev = eventPricing[eventSlug];
  if (!ev) return res.status(404).send('Event not found.');
  const price = ev[guests];
  if (!price) return res.status(400).send('Invalid package selection.');
  const baseCents = price * 100;
  const matCents = Math.round(baseCents * 0.06);
  const hstCents = Math.round((baseCents + matCents) * 0.13);
  const adminFeeMap = { 2: 200, 3: 300, 4: 400 };
  const adminCents = adminFeeMap[guests] || 0;
  const siteUrl = SITE_URL;
  const attendees = [];
  for (let i = 1; i <= guests; i++) {
    attendees.push({ first: req.body['guest' + i + 'First'] || '', last: req.body['guest' + i + 'Last'] || '' });
  }
  const lineItems = [
    { price_data: { currency: 'usd', product_data: { name: ev.name, description: guests + '-guest package - No refunds' }, unit_amount: baseCents }, quantity: 1 },
    { price_data: { currency: 'usd', product_data: { name: 'Municipal Accommodation Tax (MAT 6%)' }, unit_amount: matCents }, quantity: 1 },
    { price_data: { currency: 'usd', product_data: { name: 'HST (13%)' }, unit_amount: hstCents }, quantity: 1 },
  ];
  if (adminCents) {
    lineItems.push({ price_data: { currency: 'usd', product_data: { name: 'Admin Fee (group of ' + guests + ')' }, unit_amount: adminCents }, quantity: 1 });
  }
  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      allow_promotion_codes: true,
      line_items: lineItems,
      mode: 'payment',
      customer_email: email,
      metadata: {
        event: eventSlug, eventName: ev.name, guests: String(guests), price: String(price),
        firstName: firstName || '', lastName: lastName || '', phone: phone || '', email: email || '',
        attendees: JSON.stringify(attendees),
        baseCents: String(baseCents), matCents: String(matCents), hstCents: String(hstCents), adminCents: String(adminCents)
      },
      success_url: siteUrl + '/booking-success.html?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: siteUrl + '/' + eventSlug,
    });
    res.redirect(303, session.url);
  } catch (err) {
    console.error('Event checkout error:', err.message);
    res.status(500).send('Payment error. Please try again.');
  }
});

// ── Tracking: paid-session lookup for the GA4/Meta purchase event ─
// Works for both Stripe flows (/api/checkout and /api/book/:event). Returns no PII.
app.get('/api/checkout-session', async (req, res) => {
  const id = String(req.query.session_id || '');
  if (!stripe || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(id)) return res.status(400).json({ error: 'Invalid session' });
  try {
    const s = await stripe.checkout.sessions.retrieve(id);
    if (!['paid', 'no_payment_required'].includes(s.payment_status)) return res.status(402).json({ error: 'Not paid' });
    const m = s.metadata || {};
    const isEvent = !!m.event;
    const guests = parseInt(isEvent ? m.guests : m.travelers, 10) || 1;
    res.json({
      transaction_id: s.id,
      value:        (s.amount_total || 0) / 100,
      currency:     (s.currency || 'usd').toUpperCase(),
      tax:          ((+m.matCents || 0) + (+m.hstCents || 0)) / 100,
      id:           isEvent ? `${m.event}-${guests}-guests` : (m.tripId || undefined),
      weekend:      (isEvent ? m.eventName : m.weekend) || '',
      packageName:  isEvent ? `${guests}-guest package` : (m.packageName || ''),
      packagePrice: (+m.baseCents || 0) / 100,
      travelers:    guests,
      livemode:     !!s.livemode
    });
  } catch (err) {
    res.status(404).json({ error: 'Session not found' });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Boot ──────────────────────────────────────────────────────────
initDB()
  .then(() => {
    
app.listen(PORT, '0.0.0.0', () => {
      console.log(`NorthBound running on port ${PORT} | DB: ${pool ? 'PostgreSQL' : 'file system'}`);
    });
  })
  .catch(err => {
    console.error('DB init failed — starting without DB:', err.message);
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`NorthBound running on port ${PORT} | DB: file system (fallback)`);
    });
  });
