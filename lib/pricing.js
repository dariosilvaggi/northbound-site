// Single source of truth for weekend package prices (USD per person).
// public/site.js shows the same numbers. Change both together.
const RATES = {
  1: { 1: 155, 2: 99, 3: 79, 4: 69 },
  2: { 1: 399, 2: 219, 3: 169, 4: 149 }
};
const ADMIN_FEE_CENTS = { 2: 200, 3: 300, 4: 400 };

function quote(nights, guests) {
  const perPerson = RATES[nights] && RATES[nights][guests];
  if (!perPerson) return null;
  const baseCents = perPerson * guests * 100;
  const matCents = Math.round(baseCents * 0.06);
  const hstCents = Math.round((baseCents + matCents) * 0.13);
  const adminCents = ADMIN_FEE_CENTS[guests] || 0;
  return { perPerson, baseCents, matCents, hstCents, adminCents, totalCents: baseCents + matCents + hstCents + adminCents };
}

// Check-in must be a Friday or Saturday, after today (Windsor time) and within 12 months.
function parseCheckIn(value, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return null;
  const d = new Date(value + 'T12:00:00Z');
  if (isNaN(d) || d.toISOString().slice(0, 10) !== value) return null;
  if (![5, 6].includes(d.getUTCDay())) return null;
  const today = now.toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
  if (value <= today || d - now > 366 * 864e5) return null;
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

module.exports = { quote, parseCheckIn };
