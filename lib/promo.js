// Promo codes live in Stripe, which enforces use limits and end dates at payment.
// The admin adds them here; the packages page checks them here before checkout.
const { Refused, todayInWindsor } = require('./store');

const BAD = 'That promo code isn’t valid or has ended.';
const usd = c => '$' + (c / 100).toFixed(c % 100 ? 2 : 0);
const describe = c => c.percent_off ? `${c.percent_off}% off` : `${usd(c.amount_off)} off`;

// Last second of a Windsor calendar day, as a Unix time.
function endOfDay(date) {
  for (const zone of ['-04:00', '-05:00']) {
    const d = new Date(`${date}T23:59:59${zone}`);
    if (!isNaN(d) && d.toLocaleString('sv-SE', { timeZone: 'America/Toronto' }) === `${date} 23:59:59`) return Math.floor(d / 1000);
  }
  return null;
}

// "20%" or "$50" -> a Stripe coupon amount
function parseDiscount(kind, value) {
  const n = Number(value);
  if (kind === 'percent') {
    if (!(n > 0 && n <= 100)) throw new Refused('A percentage must be more than 0 and up to 100.');
    return { percent_off: Math.round(n * 100) / 100 };
  }
  if (!(n >= 1 && n <= 5000)) throw new Refused('A dollar amount must be from $1 to $5,000.');
  return { amount_off: Math.round(n * 100), currency: 'usd' };
}

// One code per line. A line can carry its own discount: "DETROIT 20%" or "VIP $50".
function parseList(text, fallback) {
  const rows = String(text || '').split(/[\n,;]+/).map(l => l.trim()).filter(Boolean), seen = new Set(), out = [];
  if (!rows.length) throw new Refused('Add at least one code.');
  if (rows.length > 100) throw new Refused('Add up to 100 codes at a time.');
  for (const row of rows) {
    const m = /^([A-Za-z0-9]{3,20})(?:\s+(?:\$\s*(\d+(?:\.\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s*%))?$/.exec(row);
    if (!m) throw new Refused(`“${row.slice(0, 40)}” won’t work. Use 3 to 20 letters and numbers with no spaces, then 20% or $50 if it has its own discount.`);
    const code = m[1].toUpperCase();
    if (seen.has(code)) continue;
    seen.add(code);
    out.push({ code, discount: m[2] ? parseDiscount('amount', m[2]) : m[3] ? parseDiscount('percent', m[3]) : fallback() });
  }
  return out;
}

function create(stripe) {
  async function find(code, totalCents) {
    code = String(code || '').trim();
    if (!/^[A-Za-z0-9_-]{2,40}$/.test(code)) throw new Refused(BAD);
    const p = (await stripe.promotionCodes.list({ code, active: true, limit: 1 })).data[0], c = p && p.coupon, r = (p && p.restrictions) || {};
    if (!p || !p.active || !c.valid || p.customer || (p.expires_at && p.expires_at * 1000 <= Date.now()) || (p.max_redemptions && p.times_redeemed >= p.max_redemptions) || (c.amount_off && c.currency !== 'usd')) throw new Refused(BAD);
    if (r.minimum_amount && totalCents < r.minimum_amount) throw new Refused(`That code needs a booking of ${usd(r.minimum_amount)} or more.`);
    const offCents = Math.min(totalCents, c.percent_off ? Math.round(totalCents * c.percent_off / 100) : c.amount_off);
    const left = totalCents - offCents;
    if (left > 0 && left < 50) throw new Refused('That code can’t be used on this package.'); // below Stripe's minimum charge
    return { id: p.id, code: p.code, label: describe(c), offCents, totalCents: left };
  }

  async function list() {
    const rows = [];
    for await (const p of stripe.promotionCodes.list({ limit: 100 })) { rows.push(p); if (rows.length >= 500) break; }
    return rows.map(p => {
      const used = p.times_redeemed || 0, max = p.max_redemptions || null, ends = p.expires_at || null;
      const status = ends && ends * 1000 <= Date.now() ? 'ended' : max && used >= max ? 'used up' : !p.coupon.valid ? 'ended' : p.active ? 'on' : 'off';
      return { id: p.id, code: p.code, label: describe(p.coupon), used, max, ends: ends ? new Date(ends * 1000).toLocaleDateString('en-CA', { timeZone: 'America/Toronto' }) : '', status };
    });
  }

  async function add({ codes, kind, value, max, ends }) {
    const rows = parseList(codes, () => parseDiscount(kind, value));
    if (max != null && max !== '' && !(Number.isInteger(Number(max)) && Number(max) >= 1 && Number(max) <= 100000)) throw new Refused('Uses must be a whole number, or blank for no limit.');
    let expires;
    if (ends) { expires = endOfDay(ends); if (!expires || ends < todayInWindsor()) throw new Refused('Choose an end date that hasn’t passed.'); }
    const coupons = {}, added = [], failed = [];
    for (const { code, discount } of rows) {
      try {
        const key = JSON.stringify(discount);
        coupons[key] = coupons[key] || (await stripe.coupons.create({ ...discount, duration: 'once', name: describe(discount) })).id;
        await stripe.promotionCodes.create({ coupon: coupons[key], code, ...(max ? { max_redemptions: Number(max) } : {}), ...(expires ? { expires_at: expires } : {}) });
        added.push(code);
      } catch (e) {
        console.error('Promo code', code, 'not added:', e.message);
        failed.push({ code, why: /already exists/i.test(e.message) ? 'already in use' : /permission/i.test(e.type + e.message) ? 'Stripe refused permission' : 'Stripe error' });
      }
    }
    return { added, failed };
  }

  const setActive = (id, active) => {
    if (!/^promo_[A-Za-z0-9]+$/.test(id)) throw new Refused('Code not found.');
    return stripe.promotionCodes.update(id, { active: !!active });
  };

  // Guests can also type a code on Stripe's own page. Find out which one it was.
  async function usedOn(sessionId) {
    const s = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['total_details.breakdown'] }, { timeout: 6000, maxNetworkRetries: 1 });
    const d = (((s.total_details || {}).breakdown || {}).discounts || [])[0], id = d && d.discount && d.discount.promotion_code;
    return id ? (await stripe.promotionCodes.retrieve(typeof id === 'string' ? id : id.id, {}, { timeout: 6000, maxNetworkRetries: 1 })).code : '';
  }

  return { find, list, add, setActive, usedOn };
}

module.exports = { create };
