/* NorthBound Weekends: Google Analytics 4 (G-LNHYKVQ8YQ) and Meta Pixel (1139346938744071)
 *
 * Booking funnel (GA4 / Meta):
 *   view_item / ViewContent            a package is opened         packages.html
 *   add_to_cart / AddToCart            a date is picked            packages.html
 *   begin_checkout / InitiateCheckout  Continue to payment         packages.html
 *   add_payment_info / AddPaymentInfo  payment details entered     pay.html
 *   purchase / Purchase                booking completed           booking-success.html
 * When a guest pays on Stripe's own page our scripts can't run there, so add_payment_info is sent
 * when they come back instead. Free bookings ask for no payment details.
 * Also: checkout_error (checkout refused or failed) and generate_lead / Lead (rep application).
 */
(function (w, d) {
  'use strict';
  var GA_ID = 'G-LNHYKVQ8YQ', PIXEL_ID = '1139346938744071', CURRENCY = 'USD';

  // Rep referral links look like /?rep=CODE. Remember the code so the booking is credited.
  try { var rep = /[?&]rep=([A-Za-z0-9]{2,20})/.exec(w.location.search); if (rep) w.localStorage.setItem('nb_rep', rep[1].toUpperCase()); } catch (e) {}

  // Promo links look like /?promo=CODE. The packages page fills the code in for this visit.
  try { if (/[?&]pay=site\b/.test(w.location.search)) w.sessionStorage.setItem('nb_pay', 'site'); } catch (e) {} // tests our payment page before it's on for everyone
  try { var promo = /[?&]promo=([A-Za-z0-9_-]{2,40})/.exec(w.location.search); if (promo) w.sessionStorage.setItem('nb_promo', promo[1].toUpperCase()); } catch (e) {}

  // Take the Stripe session ID out of the address before Google or Meta can read it.
  var sid = /[?&]session_id=(cs_(?:test|live)_[A-Za-z0-9]+)/.exec(w.location.search);
  sid = sid ? sid[1] : '';
  try {
    if (sid) { w.sessionStorage.setItem('nb_sid', sid); w.history.replaceState(null, '', w.location.pathname); }
    else if (/^\/booking-success/.test(w.location.pathname)) sid = w.sessionStorage.getItem('nb_sid') || ''; // page refreshed
  } catch (e) {}

  // ── GA4 ─────────────────────────────────────────────────────────
  // Coming back from Stripe is the same visit, so Stripe must not take credit for the sale.
  var fromStripe = /^https:\/\/([a-z]+\.)?stripe\.com\//.test(d.referrer);
  w.dataLayer = w.dataLayer || [];
  w.gtag = function () { w.dataLayer.push(arguments); };
  w.gtag('js', new Date());
  w.gtag('config', GA_ID, fromStripe ? { ignore_referrer: 'true' } : {});
  var g = d.createElement('script');
  g.async = true;
  g.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA_ID;
  d.head.appendChild(g);

  // ── Meta Pixel ──────────────────────────────────────────────────
  !function (f, b, e, v, n, t, s) {
    if (f.fbq) return; n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); };
    if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = '2.0'; n.queue = [];
    t = b.createElement(e); t.async = !0; t.src = v; s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s);
  }(w, d, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
  w.fbq('init', PIXEL_ID);
  w.fbq('track', 'PageView');

  // ── Events ──────────────────────────────────────────────────────
  // sel = { id, packageName, price, value, travelers, checkIn, coupon }
  function num(n) { n = parseFloat(n); return isFinite(n) ? Math.round(n * 100) / 100 : 0; }

  function ga(name, sel, extra) {
    var p = {
      currency: CURRENCY, value: num(sel.value), travelers: parseInt(sel.travelers, 10) || 1,
      items: [{ item_id: sel.id, item_name: 'Northbound Weekend', item_category: 'Weekend Trip', item_variant: sel.packageName, price: num(sel.price), quantity: 1 }]
    };
    if (sel.checkIn) p.check_in_date = sel.checkIn;
    if (sel.coupon) p.coupon = sel.coupon;
    for (var k in (extra || {})) p[k] = extra[k];
    w.gtag('event', name, p);
  }

  function fb(name, sel, eventID) {
    var m = {
      content_type: 'product', content_ids: [sel.id], content_name: 'Northbound Weekend, ' + sel.packageName, content_category: 'Weekend Trip',
      currency: CURRENCY, value: num(sel.value), num_items: 1, contents: [{ id: sel.id, quantity: 1, item_price: num(sel.price) }]
    };
    if (eventID) w.fbq('track', name, m, { eventID: eventID }); else w.fbq('track', name, m);
  }

  w.NBTrack = {
    sessionId: sid,
    viewItem: function (sel) { ga('view_item', sel); fb('ViewContent', sel); },
    addToCart: function (sel) { ga('add_to_cart', sel); fb('AddToCart', sel); },
    // Once per Stripe session, the moment card details are complete or a wallet button is used.
    addPaymentInfo: function (sel, session, type) {
      var key = 'nb_payinfo_' + session;
      try { if (w.localStorage.getItem(key)) return; w.localStorage.setItem(key, '1'); } catch (e) {}
      ga('add_payment_info', sel, { payment_type: type || 'card' }); fb('AddPaymentInfo', sel, 'api_' + session);
    },
    beginCheckout: function (sel) { ga('begin_checkout', sel); fb('InitiateCheckout', sel); },
    checkoutError: function (reason) { w.gtag('event', 'checkout_error', { reason: String(reason || 'unknown').slice(0, 100) }); },
    repApplied: function () { w.gtag('event', 'generate_lead', { lead_source: 'rep_application' }); w.fbq('track', 'Lead', { content_name: 'Rep application' }); },

    // Once per completed booking, with what the guest really paid (0 when a promo code made it free).
    purchase: function (data) {
      if (!data.livemode) return;
      var key = 'nb_purchase_' + data.transaction_id;
      try { if (w.localStorage.getItem(key)) return; } catch (e) {}
      var sel = { id: data.id, packageName: data.packageName, price: data.packagePrice, value: data.value, travelers: data.travelers, checkIn: data.checkIn, coupon: data.coupon };
      if (data.value > 0) w.NBTrack.addPaymentInfo(sel, data.transaction_id, 'stripe');
      ga('purchase', sel, { transaction_id: data.transaction_id, tax: num(data.tax), currency: data.currency || CURRENCY });
      fb('Purchase', sel, data.transaction_id);
      try { w.localStorage.setItem(key, '1'); } catch (e) {}
    }
  };
})(window, document);
