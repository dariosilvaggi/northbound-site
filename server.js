const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const Stripe = require('stripe');
const { Pool } = require('pg');
const { quote, parseStay } = require('./lib/pricing');
const { create, Refused, nightsOf, todayInWindsor, addDays } = require('./lib/store');
const mail = require('./lib/mail');
const promos = require('./lib/promo');

const PORT = process.env.PORT || 3000;
const stripe = process.env.STRIPE_SECRET_KEY ? Stripe(process.env.STRIPE_SECRET_KEY) : null;
const promo = stripe ? promos.create(stripe) : null;
// The publishable key must match the secret key's mode, or the payment page stays off.
const mode = k => (/^[a-z]+_(live|test)_/.exec(k || '') || [])[1];
const PAY_KEY = mode(process.env.STRIPE_PUBLISHABLE_KEY) && mode(process.env.STRIPE_PUBLISHABLE_KEY) === mode(process.env.STRIPE_SECRET_KEY) ? process.env.STRIPE_PUBLISHABLE_KEY : '';
const PAY_API = '2026-12-16.endive'; // matches the Stripe.js version in public/pay.html

// Apple Pay and Google Pay only appear on domains registered with Stripe. Done once.
let wallets;
function registerWallets() {
  wallets = wallets || (async () => {
    const domain_name = new URL(SITE_URL).hostname;
    const found = (await stripe.paymentMethodDomains.list({ domain_name })).data[0];
    if (!found) await stripe.paymentMethodDomains.create({ domain_name });
    else if (!found.enabled) console.error('Apple Pay is switched off for', domain_name, 'in Stripe.');
  })().catch(e => { wallets = null; console.error('Apple Pay domain not registered:', e.message); });
}
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false } })
  : null;
if (pool) pool.on('error', err => console.error('Database connection dropped:', err.message));
const store = pool ? create(pool) : null;
let ready = false;

// Stripe must return customers to the www host: the bare domain 404s on inner pages.
const SITE_URL = (process.env.SITE_URL || 'https://www.northboundweekends.com')
  .replace(/\/+$/, '')
  .replace(/^https?:\/\/northboundweekends\.com/i, 'https://www.northboundweekends.com');

const app = express();
app.set('trust proxy', 1); // Railway's reverse proxy
app.disable('x-powered-by');

// Async errors become a response instead of an unhandled rejection.
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const needStore = (req, res, next) => ready ? next() : res.status(503).json({ error: 'The booking system is starting or offline. Please try again shortly.' });

async function confirmByEmail(b, who) {
  let error = '';
  try { await mail.sendConfirmation(b, addDays(b.checkIn, b.nights)); } catch (e) { error = e.message || 'Unknown error'; console.error('Confirmation email failed:', error); }
  return store.noteEmail(b.id, error, who);
}

// ── Stripe webhook (raw body, so it comes before the parsers) ────
app.post('/api/webhook/stripe', express.raw({ type: 'application/json' }), wrap(async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(400).json({ error: 'Stripe not configured' });
  let event;
  try { event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET); }
  catch (err) { console.error('Webhook signature error:', err.message); return res.status(400).send(`Webhook Error: ${err.message}`); }
  // A 5xx makes Stripe retry, so a payment is never lost while the database is down.
  if (!ready) return res.status(503).json({ error: 'Not ready' });

  if (event.type === 'checkout.session.completed') {
    const s = event.data.object, m = s.metadata || {}, who = s.customer_details || {};
    if (s.payment_status === 'unpaid') return res.json({ received: true });
    const field = (s.custom_fields || []).find(f => f.key === 'guestname');
    const nights = parseInt(m.nights), guests = parseInt(m.travelers);
    const discountCents = (s.total_details && s.total_details.amount_discount) || 0;
    let promoCode = discountCents ? m.promo || '' : '';
    if (discountCents && !promoCode) try { promoCode = await promo.usedOn(s.id); } catch (e) { console.error('Promo code lookup failed:', e.message); }
    const saved = await store.recordPaid({
      id: s.id, source: 'stripe', method: 'stripe',
      name: ((field && field.text && field.text.value) || who.name || `${m.firstName || ''} ${m.lastName || ''}`).trim() || 'Name not given',
      email: s.customer_email || who.email || '', phone: who.phone || m.phone || '',
      checkIn: m.checkIn || '', nights: nights || 1, guests: guests || 1,
      totalCents: s.amount_total || 0, paidCents: s.amount_total || 0, currency: s.currency || 'usd',
      promo: promoCode, discountCents,
      paymentIntent: typeof s.payment_intent === 'string' ? s.payment_intent : '',
      rep: m.rep || '', notes: m.checkIn ? '' : (m.weekend || '')
    }, m.holdId);
    if (!saved) return res.json({ received: true, duplicate: true });
    console.log('Booking recorded:', s.id);
    if (saved.email && saved.checkIn) await confirmByEmail(saved, 'Website');
  }
  res.json({ received: true });
}));

// ── Security ─────────────────────────────────────────────────────
// Only the inline scripts that ship in our own pages may run. Anything injected is blocked.
const pageScripts = ['public', 'admin'].flatMap(dir => fs.readdirSync(path.join(__dirname, dir)).filter(f => f.endsWith('.html')).flatMap(f =>
  [...fs.readFileSync(path.join(__dirname, dir, f), 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => `'sha256-${crypto.createHash('sha256').update(m[1].replace(/\r\n?/g, '\n')).digest('base64')}'`)));

const secure = pay => helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc:           ["'self'"],
      scriptSrc:            ["'self'", ...new Set(pageScripts), 'www.googletagmanager.com', 'connect.facebook.net', ...(pay ? ['js.stripe.com', '*.js.stripe.com'] : [])],
      styleSrc:             ["'self'", "'unsafe-inline'", 'fonts.googleapis.com'],
      fontSrc:              ["'self'", 'fonts.gstatic.com'],
      imgSrc:               ["'self'", 'data:', 'https:'],
      connectSrc:           ["'self'", 'api.stripe.com', 'www.googletagmanager.com', '*.google-analytics.com', '*.analytics.google.com', '*.g.doubleclick.net', 'www.facebook.com', 'connect.facebook.net'],
      frameSrc:             pay ? ['js.stripe.com', '*.js.stripe.com', 'hooks.stripe.com'] : ["'none'"],
      upgradeInsecureRequests: [],
        formAction: ["'self'", "https://checkout.stripe.com"],
    },
  },
  hsts:           { maxAge: 31536000, includeSubDomains: true, preload: true },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
});
// Only the payment page may load Stripe's card form.
const secureSite = secure(false), securePay = secure(true);
app.use((req, res, next) => (/^\/pay(\.html)?\/?$/.test(req.path) ? securePay : secureSite)(req, res, next));

const limit = (max, extra) => rateLimit({ windowMs: 15 * 60 * 1000, max, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many tries. Please wait a few minutes.' }, ...extra });
app.use('/api/', limit(300));
app.use('/api/checkout', limit(20, { skip: req => req.method !== 'POST' }));
app.use('/api/rep-application', limit(10));
app.use('/api/promo', limit(20));
app.use('/admin/', limit(1500));

// Benny Benassi (Aug 2026) and SYNC Festival (Jul 2026) are over.
app.get(['/benny-benassi', '/benny-benassi.html', '/sync-fest', '/sync-fest.html'], (req, res) => res.redirect(302, '/packages.html'));

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.use(express.urlencoded({ extended: false, limit: '50kb' }));
app.use(express.json({ limit: '200kb' }));

// ── Booking ──────────────────────────────────────────────────────
app.get('/api/availability', needStore, wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await store.availability());
}));

// Shows a guest what a promo code takes off before they go to Stripe.
app.post('/api/promo', wrap(async (req, res) => {
  const q = quote(Number(req.body.nights), Number(req.body.guests));
  if (!promo || !q) return res.status(400).json({ error: 'Please choose a package again.' });
  const { code, label, offCents, totalCents } = await promo.find(req.body.code, q.totalCents);
  res.json({ code, label, offCents, totalCents });
}));

// Frees a held room when a guest backs out, but only once Stripe agrees the session can't be paid.
async function dropHold(id) {
  if (!/^[0-9a-f-]{36}$/.test(String(id))) return;
  const h = await store.holdSession(id);
  if (!h) return;
  if (h.session_id) { try { await stripe.checkout.sessions.expire(h.session_id); } catch (e) { return; } }
  await store.release(id);
}

// Scrambled, so no IP address is stored. Limits how many rooms one visitor can hold without paying.
const visitorKey = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const visitor = req => crypto.createHmac('sha256', visitorKey).update(String(req.ip)).digest('hex').slice(0, 24);

app.post('/api/checkout', needStore, wrap(async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Booking is unavailable right now. Please email northboundweekends@gmail.com.' });
  const nights = Number(req.body.nights), guests = Number(req.body.guests);
  // Price, dates and room availability are all checked here, never taken from the browser.
  const q = quote(nights, guests);
  if (!q) return res.status(400).json({ error: 'Please choose a package again.' });
  const stay = parseStay(req.body.date, nights);
  if (!stay) return res.status(400).json({ error: 'Please choose one of the pink dates.' });

  const code = String(req.body.promo || '').trim();
  const deal = code ? await promo.find(code, q.totalCents) : null;

  if (req.body.previousHold) await dropHold(req.body.previousHold);
  const holdId = await store.hold(nightsOf({ checkIn: stay.checkIn, nights }), visitor(req));

  const packageName = `${nights} night${nights > 1 ? 's' : ''} · ${guests} guest${guests > 1 ? 's' : ''}`;
  const weekend = `Northbound Weekend — ${stay.inLabel}`;
  const line = (name, cents, description) => ({ price_data: { currency: 'usd', product_data: { name, ...(description && { description }) }, unit_amount: cents }, quantity: 1 });
  const lineItems = [line(weekend, q.baseCents, `${packageName}, one room at Four Points by Sheraton Windsor Downtown. Check out ${stay.outLabel}.`)];
  if (q.matCents) lineItems.push(line('Municipal Accommodation Tax (6%)', q.matCents));
  if (q.hstCents) lineItems.push(line('HST (13%)', q.hstCents));

  const metadata = {
    tripId: `weekend-${nights}n-${guests}g`, holdId, rep: await store.activeRep(req.body.rep),
    checkIn: stay.checkIn, checkOut: stay.checkOut, nights: String(nights), promo: deal ? deal.code : '',
    weekend, packageName, packagePrice: String(q.baseCents / 100), travelers: String(guests),
    baseCents: String(q.baseCents), matCents: String(q.matCents), hstCents: String(q.hstCents)
  };
  const expires_at = Math.floor(Date.now() / 1000) + 31 * 60; // the held room is released after this
  const dueCents = deal ? deal.totalCents : q.totalCents;

  // Our own payment page, when it's on or being tested. Free bookings need no card, and any
  // problem here falls through to Stripe's page, so a guest can always pay.
  if (dueCents > 0 && PAY_KEY && !req.body.hosted && (req.body.pay === 'site' || await store.onsitePay())) {
    try {
      registerWallets();
      const s = await stripe.checkout.sessions.create({
        ui_mode: 'elements', mode: 'payment', line_items: lineItems, expires_at, metadata,
        allowed_payment_method_types: ['card'], // includes Apple Pay and Google Pay
        adaptive_pricing: { enabled: false },
        phone_number_collection: { enabled: true },
        ...(deal && { discounts: [{ promotion_code: deal.id }] }),
        return_url: `${SITE_URL}/booking-success.html?session_id={CHECKOUT_SESSION_ID}`
      }, { apiVersion: PAY_API });
      if (!s.client_secret) throw new Error('No client secret returned');
      await store.attachSession(holdId, s.id);
      return res.json({ pay: {
        key: PAY_KEY, secret: s.client_secret, session: s.id, hold: holdId, expiresAt: expires_at, dueCents, fullCents: q.totalCents,
        checkIn: stay.checkIn, checkOut: stay.checkOut, nights, guests, packageName, promo: metadata.promo, promoLabel: deal ? deal.label : '', rep: metadata.rep
      }, hold: holdId });
    } catch (err) { console.error('On-site payment unavailable, using Stripe’s page:', err.message); }
  }

  try {
    const s = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      ...(deal ? { discounts: [{ promotion_code: deal.id }] } : { allow_promotion_codes: true }),
      line_items: lineItems,
      mode: 'payment',
      expires_at,
      phone_number_collection: { enabled: true },
      custom_fields: [{ key: 'guestname', label: { type: 'custom', custom: 'Lead guest full name' }, type: 'text' }],
      custom_text: { submit: { message: `All sales are final. Everyone must be 19+ on check-in day with valid ID and border documents. [Booking policy](${SITE_URL}/faq#policy)` } },
      metadata,
      success_url: `${SITE_URL}/booking-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE_URL}/checkout-cancelled?hold=${holdId}&guests=${guests}`
    });
    await store.attachSession(holdId, s.id);
    res.json({ url: s.url, hold: holdId });
  } catch (err) {
    await store.release(holdId).catch(() => {});
    console.error('Stripe checkout error:', err.message);
    res.status(502).json({ error: 'Checkout didn’t open. Please try again.' });
  }
}));

// The lead guest's name from our payment page, kept with their held room until they've paid.
app.post('/api/guest', needStore, wrap(async (req, res) => {
  const name = String(req.body.name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!/^[0-9a-f-]{36}$/.test(String(req.body.hold)) || !name) return res.status(400).json({ error: 'Please enter the lead guest’s name.' });
  await store.nameGuest(req.body.hold, name);
  res.json({ ok: true });
}));

app.get('/checkout-cancelled', wrap(async (req, res) => {
  if (ready && stripe) await dropHold(req.query.hold).catch(() => {});
  res.redirect(302, '/packages.html?guests=' + (parseInt(req.query.guests) || 4));
}));

app.post('/api/rep-application', needStore, wrap(async (req, res) => {
  const r = await store.addRep(req.body);
  mail.sendRepAlert(r).catch(e => console.error('Rep alert email failed:', e.message));
  res.json({ success: true });
}));

// Paid-session lookup for the analytics purchase event. Returns no personal details.
app.get('/api/checkout-session', async (req, res) => {
  const id = String(req.query.session_id || '');
  if (!stripe || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(id)) return res.status(400).json({ error: 'Invalid session' });
  try {
    const s = await stripe.checkout.sessions.retrieve(id);
    if (!['paid', 'no_payment_required'].includes(s.payment_status)) return res.status(402).json({ error: 'Not paid' });
    const m = s.metadata || {};
    res.json({
      transaction_id: s.id,
      value:        (s.amount_total || 0) / 100,
      currency:     (s.currency || 'usd').toUpperCase(),
      tax:          ((+m.matCents || 0) + (+m.hstCents || 0)) / 100,
      id:           m.tripId || undefined,
      packageName:  m.packageName || '',
      packagePrice: (+m.baseCents || 0) / 100,
      travelers:    parseInt(m.travelers, 10) || 1,
      checkIn:      m.checkIn || '',
      checkOut:     m.checkOut || '',
      coupon:       m.promo || '',
      livemode:     !!s.livemode
    });
  } catch (err) {
    res.status(404).json({ error: 'Session not found' });
  }
});

// ── Admin ────────────────────────────────────────────────────────
// ADMIN_USER / ADMIN_PASS, plus an optional second login: ADMIN_USER_2 / ADMIN_PASS_2
const logins = [[process.env.ADMIN_USER, process.env.ADMIN_PASS], [process.env.ADMIN_USER_2, process.env.ADMIN_PASS_2]].filter(([u, p]) => u && p);
if (!logins.length) console.error('Admin is locked: set ADMIN_USER and ADMIN_PASS.');
const same = (a, b) => { const h = v => crypto.createHash('sha256').update(String(v)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };

app.use(session({
  store: pool ? new pgSession({ pool, createTableIfMissing: true }) : undefined,
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false, saveUninitialized: false, name: 'nb.sid',
  cookie: { maxAge: 12 * 60 * 60 * 1000, httpOnly: true, sameSite: 'lax', secure: 'auto' }
}));
const page = f => (req, res) => res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex').sendFile(path.join(__dirname, 'admin', f));
const admin = (req, res, next) => {
  if (req.session.user) return next();
  if (req.originalUrl.startsWith('/admin/api/')) return res.status(401).json({ error: 'You’ve been signed out. Refresh the page to sign in.' });
  res.redirect('/admin/login');
};

app.get('/admin/login', page('login.html'));
app.post('/admin/login', limit(10, { skipSuccessfulRequests: true, requestWasSuccessful: (req, res) => res.locals.ok === true, handler: (req, res) => res.redirect('/admin/login?error=2') }), (req, res, next) => {
  const hit = logins.find(([u, p]) => same(u, req.body.username) & same(p, req.body.password));
  if (!hit) return res.redirect('/admin/login?error=1');
  req.session.regenerate(err => {
    if (err) return next(err);
    res.locals.ok = true;
    req.session.user = hit[0];
    req.session.save(e => e ? next(e) : res.redirect('/admin'));
  });
});
app.post('/admin/logout', (req, res) => req.session.destroy(() => res.redirect('/admin/login')));
app.get('/admin', admin, page('dashboard.html'));

const api = express.Router();
// Browsers can't send this type cross-site without permission, which blocks forged requests.
api.use((req, res, next) => req.method === 'GET' || req.is('application/json') ? next() : res.status(415).json({ error: 'JSON only' }));
api.get('/state', wrap(async (req, res) => {
  const [inv, bookings, reps, soonest, onsitePay] = await Promise.all([store.inventory(), store.allBookings(), store.reps(), store.soonest(), store.onsitePay()]);
  res.set('Cache-Control', 'no-store').json({
    user: req.session.user, today: todayInWindsor(), testMode: /^sk_test_/.test(process.env.STRIPE_SECRET_KEY || ''), siteUrl: SITE_URL,
    prices: [1, 2].map(n => [1, 2, 3, 4].map(g => quote(n, g).totalCents)), ...inv, bookings, reps, soonest, onsitePay, canPayOnsite: !!PAY_KEY
  });
}));
api.post('/rooms', wrap(async (req, res) => { await store.setDefaultRooms(req.body.rooms); res.json({ ok: true }); }));
api.post('/onsite-pay', wrap(async (req, res) => { await store.setOnsitePay(req.body.on); res.json({ ok: true }); }));
api.post('/soonest', wrap(async (req, res) => { await store.setSoonest(req.body.on); res.json({ ok: true }); }));
api.post('/nights', wrap(async (req, res) => { await store.setNights(req.body.dates, req.body); res.json({ ok: true }); }));
api.post('/bookings', wrap(async (req, res) => {
  let b = await store.addManual(req.body, req.session.user);
  if (req.body.sendEmail && b.email) b = await confirmByEmail(b, req.session.user);
  res.json(b);
}));
api.post('/bookings/:id', wrap(async (req, res) => res.json(await store.edit(req.params.id, req.body, req.session.user))));
api.post('/bookings/:id/cancel', wrap(async (req, res) => res.json(await store.setStatus(req.params.id, 'cancelled', req.session.user))));
api.post('/bookings/:id/restore', wrap(async (req, res) => res.json(await store.setStatus(req.params.id, 'confirmed', req.session.user, req.body.force))));
api.post('/bookings/:id/email', wrap(async (req, res) => {
  const b = await store.get(req.params.id);
  if (!b.email || !b.checkIn) throw new Refused('Add an email address and check-in date first.');
  if (b.status === 'cancelled') throw new Refused('This booking is cancelled.');
  res.json(await confirmByEmail(b, req.session.user));
}));
api.post('/reps', wrap(async (req, res) => res.json(await store.addRep(req.body))));
api.post('/reps/:id', wrap(async (req, res) => res.json(await store.editRep(req.params.id, req.body))));
const needStripe = (req, res, next) => promo ? next() : res.status(503).json({ error: 'Stripe isn’t connected, so promo codes are unavailable.' });
api.get('/promos', needStripe, wrap(async (req, res) => res.set('Cache-Control', 'no-store').json(await promo.list())));
api.post('/promos', needStripe, wrap(async (req, res) => res.json(await promo.add(req.body))));
api.post('/promos/:id', needStripe, wrap(async (req, res) => { await promo.setActive(req.params.id, req.body.active); res.json({ ok: true }); }));
app.use('/admin/api', admin, needStore, api);

// ── SEO ──────────────────────────────────────────────────────────
app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(
    'User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /admin/*\n\nSitemap: https://www.northboundweekends.com/sitemap.xml'
  );
});
app.get('/sitemap.xml', (req, res) => {
  const base = 'https://www.northboundweekends.com';
  const urls = ['/', '/packages', '/included', '/clubs', '/travel', '/rep'];
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(u => `  <url><loc>${base}${u}</loc></url>`).join('\n')}
</urlset>`);
});

app.get('*', (req, res) => res.redirect(302, '/'));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof Refused) return res.status(409).json({ error: err.message, full: err.full });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request' });
  console.error(req.method, req.path, err.stack || err.message);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

// ── Boot ─────────────────────────────────────────────────────────
async function connect(tries = 0) {
  if (!store) return console.error('No DATABASE_URL: bookings are closed.');
  try { await store.init(); ready = true; console.log('Database ready'); }
  catch (e) { console.error('Database not ready:', e.message); setTimeout(() => connect(tries + 1), Math.min(30000, 2000 * (tries + 1))); }
}
connect();
const server = app.listen(PORT, '0.0.0.0', () => console.log(`NorthBound running on port ${PORT}`));

// On a new release, finish the requests already in progress before stopping.
process.on('SIGTERM', () => {
  setTimeout(() => process.exit(0), 8000).unref();
  server.close(() => process.exit(0));
  server.closeIdleConnections();
});
