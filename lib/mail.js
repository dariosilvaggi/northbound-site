const nodemailer = require('nodemailer');

const REPLY_TO = 'hello@northboundweekends.com';
const TEAM = 'northboundweekends@gmail.com';
const user = process.env.SMTP_USER || process.env.GMAIL_USER;
const pass = process.env.SMTP_PASS || process.env.GMAIL_APP_PASS;
// Customers see SMTP_FROM. It must be an address the SMTP provider is verified to send for.
const from = process.env.SMTP_FROM && process.env.SMTP_FROM.includes('<') ? process.env.SMTP_FROM : { name: 'NorthBound Weekends', address: process.env.SMTP_FROM || user || '' };
const transport = user && pass ? nodemailer.createTransport({ host: process.env.SMTP_HOST || 'smtp.gmail.com', port: Number(process.env.SMTP_PORT) || 587, secure: false, auth: { user, pass } }) : null;

const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pretty = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const money = c => '$' + ((c || 0) / 100).toFixed(2) + ' USD';

async function send(message) {
  if (!transport) throw new Error('Email isn’t set up on this server');
  await transport.sendMail({ from, ...message });
}

function sendConfirmation(b, checkOut) {
  const row = (k, v) => v ? `<tr><td style="padding:7px 16px 7px 0;color:#c9c0d6;vertical-align:top">${k}</td><td style="padding:7px 0;color:#fff;font-weight:bold">${v}</td></tr>` : '';
  const due = b.totalCents - b.paidCents;
  return send({
    to: b.email, replyTo: REPLY_TO, subject: `Booking confirmed: ${pretty(b.checkIn)}`,
    html: `<div style="max-width:600px;margin:0 auto;font-family:Arial,Helvetica,sans-serif;background:#0b0714;color:#fff;padding:36px 28px;border-radius:12px">
<p style="margin:0;color:#ff68d1;font-weight:bold;letter-spacing:2px;font-size:13px">NORTHBOUND WEEKENDS</p>
<h1 style="margin:8px 0 22px;font-size:32px">You’re booked, ${esc(b.name.split(/\s+/)[0])}.</h1>
<table style="width:100%;border-collapse:collapse;font-size:16px;background:#1a1026;border-radius:10px"><tbody><tr><td style="padding:18px 20px"><table>
${row('Check in', esc(pretty(b.checkIn)))}${row('Check out', esc(pretty(checkOut)))}
${row('Stay', `${b.nights} night${b.nights > 1 ? 's' : ''}, ${b.guests} guest${b.guests > 1 ? 's' : ''}${b.rooms > 1 ? `, ${b.rooms} rooms` : ''}`)}
${row('Hotel', 'Four Points by Sheraton Windsor Downtown')}${row('Booked by', esc(b.name))}
${b.promo ? row('Promo code', esc(`${b.promo}, ${money(b.discountCents)} off`)) : ''}${row('Paid', money(b.paidCents))}${due > 0 ? row('Still to pay', money(due)) : ''}
</table></td></tr></tbody></table>
<p style="color:#e2dcec;line-height:1.6;margin:22px 0 0">Everyone must be 19 or older on check-in day. Bring valid government-issued photo ID and the documents you need to cross the border. All sales are final.</p>
<p style="color:#c9c0d6;line-height:1.6;margin:16px 0 0">Questions? Just reply to this email.</p></div>`
  });
}

function sendRepAlert(r) {
  return send({
    to: TEAM, replyTo: r.email, subject: 'New rep application: ' + r.name.replace(/[\r\n]+/g, ' '),
    html: '<h2>New rep application</h2>' + [['Name', r.name], ['Email', r.email], ['Phone', r.phone], ['School', r.school], ['Instagram', r.instagram], ['TikTok', r.tiktok]].map(([k, v]) => `<p><strong>${k}:</strong> ${esc(v || 'Not given')}</p>`).join('') + '<p>Approve or decline them in the admin, under Reps.</p>'
  });
}

module.exports = { sendConfirmation, sendRepAlert };
