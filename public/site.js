/* NorthBound Weekends front end. Prices here are for display only:
 * the server prices every booking from lib/pricing.js. Keep the two in step. */
(function () {
  'use strict';
  var RATES = { 1: { 1: 155, 2: 99, 3: 79, 4: 69 }, 2: { 1: 399, 2: 219, 3: 169, 4: 149 } }; // USD per person
  var ADMIN = { 2: 2, 3: 3, 4: 4 };
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return [].slice.call((r || document).querySelectorAll(s)); };
  var usd = function (n) { return '$' + n.toFixed(2); };
  var guests = 4;

  function quote(nights, g) {
    var base = RATES[nights][g] * g;
    var mat = Math.round(base * 6) / 100;
    var hst = Math.round((base + mat) * 13) / 100;
    var adm = ADMIN[g] || 0;
    return { pp: RATES[nights][g], base: base, mat: mat, hst: hst, adm: adm, total: Math.round((base + mat + hst + adm) * 100) / 100 };
  }

  /* ── Home story ── */
  function story() {
    var stage = $('.stage'); if (!stage) return;
    var slides = $$('.slide', stage), scenes = $$('.stage>.scene'), dots = $$('.dots button'), label = $('.label');
    var cur = -1, paused = false, lock = 0;

    function video() {
      scenes.forEach(function (s, i) {
        var v = $('video', s); if (!v) return;
        if (i === cur && !paused) { v.preload = 'auto'; var p = v.play(); if (p) p.catch(function () {}); } else v.pause();
      });
    }
    function go(n) {
      n = Math.max(0, Math.min(slides.length - 1, n)); if (n === cur) return; cur = n;
      slides.forEach(function (s, i) { s.classList.toggle('on', i === n); });
      scenes.forEach(function (s, i) { s.classList.toggle('on', i === n); });
      dots.forEach(function (d, i) { if (i === n) d.setAttribute('aria-current', 'true'); else d.removeAttribute('aria-current'); });
      label.textContent = slides[n].dataset.label; slides[n].scrollTop = 0; video();
    }
    dots.forEach(function (d, i) { d.addEventListener('click', function () { go(i); }); });
    document.addEventListener('keydown', function (e) {
      if ($('dialog[open]') || !stage.offsetParent && stage.getClientRects().length === 0) return;
      if (e.key === 'ArrowRight') go(cur + 1); else if (e.key === 'ArrowLeft') go(cur - 1);
    });
    var x, y;
    stage.addEventListener('touchstart', function (e) { x = e.touches[0].clientX; y = e.touches[0].clientY; }, { passive: true });
    stage.addEventListener('touchend', function (e) {
      var dx = e.changedTouches[0].clientX - x, dy = e.changedTouches[0].clientY - y;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) return go(cur + (dx < 0 ? 1 : -1));
      var s = slides[cur];
      if (Math.abs(dy) > 60 && s.scrollHeight <= s.clientHeight + 2) go(cur + (dy < 0 ? 1 : -1));
    }, { passive: true });
    stage.addEventListener('wheel', function (e) {
      var s = slides[cur], now = Date.now();
      if (Math.abs(e.deltaY) < 24 || now < lock) return;
      if (s.scrollHeight > s.clientHeight + 2 && (e.deltaY > 0 ? s.scrollTop + s.clientHeight < s.scrollHeight - 2 : s.scrollTop > 0)) return;
      lock = now + 900; go(cur + (e.deltaY > 0 ? 1 : -1));
    }, { passive: true });

    var pb = $('.pause');
    function setPaused(v) { paused = v; stage.classList.toggle('paused', v); pb.textContent = v ? '\u25B6' : 'II'; pb.setAttribute('aria-label', v ? 'Play background motion' : 'Pause background motion'); video(); }
    pb.addEventListener('click', function () { setPaused(!paused); });

    /* Reviews */
    var qs = $$('.quotes blockquote'), qd = $$('.qnav [data-q]'), qp = $('.qnav .txt'), q = 0, qPaused = false;
    function showQ(n) { q = n; qs.forEach(function (e, i) { e.classList.toggle('on', i === n); }); qd.forEach(function (e, i) { if (i === n) e.setAttribute('aria-current', 'true'); else e.removeAttribute('aria-current'); }); }
    qd.forEach(function (d, i) { d.addEventListener('click', function () { qPaused = true; qp.textContent = 'Play'; showQ(i); }); });
    qp.addEventListener('click', function () { qPaused = !qPaused; qp.textContent = qPaused ? 'Play' : 'Pause'; });
    setInterval(function () { if (!qPaused && slides[cur] && slides[cur].contains(qs[0])) showQ((q + 1) % qs.length); }, 5500);
    if (window.matchMedia('(prefers-reduced-motion:reduce)').matches) { setPaused(true); qPaused = true; qp.textContent = 'Play'; }
    showQ(0); go(0);
  }

  /* Real footage/photos replace the drawn lights whenever the file exists in /media */
  function media() {
    $$('[data-video],[data-photo]').forEach(function (s) {
      if (s.dataset.photo) { var i = new Image(); i.alt = ''; i.onload = function () { s.appendChild(i); }; i.src = s.dataset.photo; }
      if (s.dataset.video) {
        var v = document.createElement('video'); v.muted = v.loop = v.playsInline = true; v.setAttribute('aria-hidden', 'true'); v.preload = 'metadata';
        v.addEventListener('loadeddata', function () { s.appendChild(v); if (s.classList.contains('on')) { var p = v.play(); if (p) p.catch(function () {}); } }, { once: true });
        v.src = s.dataset.video;
      }
    });
  }

  /* ── Prices ── */
  function paint() {
    $$('[data-pp]').forEach(function (e) { e.textContent = '$' + RATES[e.dataset.pp][guests]; });
    $$('[data-room]').forEach(function (e) { e.textContent = '$' + RATES[e.dataset.room][guests] * guests; });
    $$('[data-diff]').forEach(function (e) { e.textContent = '$' + (RATES[2][guests] - RATES[1][guests]); });
    $$('[data-guests]').forEach(function (e) { e.textContent = guests + (guests === 1 ? ' guest' : ' guests'); });
    $$('.seg input').forEach(function (r) { r.checked = +r.value === guests; });
  }

  /* ── Booking ── */
  function booking() {
    var d = $('#book'); if (!d) return;
    var nights = 1, date = '', view, f = $('form', d), pay = $('[data-pay]', d), msg = $('.msg', d);
    var iso = function (t) { return t.getFullYear() + '-' + ('0' + (t.getMonth() + 1)).slice(-2) + '-' + ('0' + t.getDate()).slice(-2); };
    var human = function (s) { return new Date(s + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }); };
    function sel() { var c = quote(nights, guests); return { id: 'weekend-' + nights + 'n-' + guests + 'g', weekend: 'NorthBound Weekend' + (date ? ' \u2014 ' + human(date) : ''), packageName: nights + ' Night \u00b7 ' + guests + ' Guest', price: c.base, value: c.total, travelers: guests }; }
    function track(fn) { try { if (window.NBTrack) window.NBTrack[fn](sel()); } catch (e) {} }

    function summary() {
      var c = quote(nights, guests);
      $('h2', d).textContent = nights + (nights === 1 ? ' night' : ' nights') + ' \u00b7 ' + guests + (guests === 1 ? ' guest' : ' guests');
      var rows = [['$' + c.pp + ' \u00d7 ' + guests, usd(c.base)], ['Accommodation tax (6%)', usd(c.mat)], ['HST (13%)', usd(c.hst)]];
      if (c.adm) rows.push(['Admin fee', usd(c.adm)]);
      var box = $('.sum', d); box.textContent = '';
      rows.concat([['Total USD', usd(c.total)]]).forEach(function (r, i) {
        var e = document.createElement('div'); if (i === rows.length) e.className = 't';
        r.forEach(function (t) { var s = document.createElement('span'); s.textContent = t; e.appendChild(s); }); box.appendChild(e);
      });
      pay.textContent = date ? 'Pay ' + usd(c.total) : 'Choose a date';
      pay.disabled = !date;
      $('[data-dinner]', d).textContent = nights === 2 ? 'Dinner included.' : 'Dinner not included.';
    }
    function cal() {
      var now = new Date(), y = view.getFullYear(), m = view.getMonth(), grid = $('.days', d), today = iso(now);
      $('[data-month]', d).textContent = view.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
      var off = (y - now.getFullYear()) * 12 + m - now.getMonth();
      $('[data-prev]', d).disabled = off <= 0; $('[data-next]', d).disabled = off >= 11;
      grid.textContent = '';
      ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].forEach(function (n) { var b = document.createElement('b'); b.textContent = n; grid.appendChild(b); });
      for (var i = 0; i < new Date(y, m, 1).getDay(); i++) grid.appendChild(document.createElement('span'));
      for (var k = 1; k <= new Date(y, m + 1, 0).getDate(); k++) {
        var t = new Date(y, m, k), s = iso(t), open = t.getDay() >= 5 && s > today;
        var c = document.createElement(open ? 'button' : 'span'); c.textContent = k;
        if (open) { c.type = 'button'; c.dataset.date = s; c.setAttribute('aria-label', human(s)); c.setAttribute('aria-pressed', s === date); }
        grid.appendChild(c);
      }
    }
    document.addEventListener('click', function (e) {
      var b = e.target.closest('[data-book]'); if (!b) return;
      nights = +b.dataset.book; date = ''; msg.textContent = ''; view = new Date(); view.setDate(1); view.setHours(12, 0, 0, 0);
      summary(); cal(); d.showModal(); d.scrollTop = 0; track('viewItem');
    });
    $('.x', d).addEventListener('click', function () { d.close(); });
    d.addEventListener('click', function (e) {
      if (e.target === d) return d.close();
      if (e.target.closest('[data-prev]')) { view.setMonth(view.getMonth() - 1); cal(); }
      if (e.target.closest('[data-next]')) { view.setMonth(view.getMonth() + 1); cal(); }
      var b = e.target.closest('[data-date]');
      if (b) { date = b.dataset.date; cal(); summary(); var n = $('[data-date="' + date + '"]', d); if (n) n.focus(); track('addToCart'); }
    });
    var began = false; f.addEventListener('focusin', function (e) { if (!began && e.target.name) { began = true; track('beginCheckout'); } });
    f.addEventListener('submit', function (e) {
      e.preventDefault(); if (!date) return;
      if (window.NB_PREVIEW) { msg.className = 'msg ok'; msg.textContent = 'Preview only. On the live site this opens Stripe checkout.'; return; }
      var body = { date: date, nights: nights, guests: guests };
      new FormData(f).forEach(function (v, k) { body[k] = v; });
      msg.className = 'msg'; msg.textContent = ''; pay.disabled = true; pay.textContent = 'Opening secure checkout\u2026'; track('addPaymentInfo');
      fetch('/api/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        .then(function (r) { return r.json(); })
        .then(function (r) { if (!r.url) throw new Error(r.error || 'Payment could not start. Please try again.'); location.href = r.url; })
        .catch(function (err) { msg.textContent = err.message; summary(); });
    });
  }

  /* ── Rep form ── */
  function rep() {
    var f = $('#rep-form'); if (!f) return;
    f.addEventListener('submit', function (e) {
      e.preventDefault(); var m = $('.msg', f), b = $('button', f), data = {};
      if (window.NB_PREVIEW) { m.className = 'msg ok'; m.textContent = 'Preview only. On the live site this sends the application.'; return; }
      new FormData(f).forEach(function (v, k) { data[k] = v; }); b.disabled = true; m.textContent = '';
      fetch('/api/rep-application', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
        .then(function (r) { if (!r.ok) throw 0; f.reset(); m.className = 'msg ok'; m.textContent = 'Application sent. We\u2019ll be in touch within 48 hours.'; })
        .catch(function () { m.className = 'msg'; m.textContent = 'That didn\u2019t send. Please try again or email northboundweekends@gmail.com.'; })
        .then(function () { b.disabled = false; });
    });
  }

  document.addEventListener('change', function (e) { if (e.target.closest('.seg')) { guests = +e.target.value; paint(); } });
  story(); media(); booking(); rep(); paint();
})();
