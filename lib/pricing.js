// Single source of truth for weekend package prices: USD per guest for the whole stay.
// public/packages.html and public/included.html show the same numbers. Change them together.
const RATES = {
  1: { 1: 155, 2: 99, 3: 79, 4: 69 },
  2: { 1: 399, 2: 219, 3: 169, 4: 149 }
};

// Off: guests pay exactly the advertised price (four guests, two nights = $596).
// Set ADD_TAXES=true in Railway to add MAT 6% and HST 13% on top at checkout.
const ADD_TAXES = process.env.ADD_TAXES === 'true';

function quote(nights, guests, addTaxes = ADD_TAXES) {
  const perPerson = RATES[nights] && RATES[nights][guests];
  if (!perPerson) return null;
  const baseCents = perPerson * guests * 100;
  const matCents = addTaxes ? Math.round(baseCents * 0.06) : 0;
  const hstCents = addTaxes ? Math.round((baseCents + matCents) * 0.13) : 0;
  return { perPerson, baseCents, matCents, hstCents, totalCents: baseCents + matCents + hstCents };
}

const fmt = d => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

// One night starts Friday or Saturday. Two nights start Friday. Dates are Windsor dates.
function parseStay(value, nights, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return null;
  const d = new Date(value + 'T12:00:00Z');
  if (isNaN(d) || d.toISOString().slice(0, 10) !== value) return null;
  const day = d.getUTCDay();
  if (!(day === 5 || (nights === 1 && day === 6))) return null;
  if (value < now.toLocaleDateString('en-CA', { timeZone: 'America/Toronto' })) return null;
  const out = new Date(d);
  out.setUTCDate(out.getUTCDate() + nights);
  return { checkIn: value, checkOut: out.toISOString().slice(0, 10), inLabel: fmt(d), outLabel: fmt(out) };
}

module.exports = { quote, parseStay };
