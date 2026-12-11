// Email through Resend. Optional: with no RESEND_API_KEY every send is skipped and logged.
import { config } from './config.js';

export const mailEnabled = () => !!config.resendApiKey;

// `outbox` collects messages in tests. Set `outbox.fail` to true (every send fails)
// or to a list of addresses (sends to those fail).
export const outbox = [];

// Returns true when every message went out, false when any failed, and null when
// nothing was attempted (no recipients, or email is not turned on).
export async function sendMail({ to, subject, text }) {
  const recipients = [].concat(to).filter(Boolean);
  if (!recipients.length) return null;
  if (process.env.NODE_ENV === 'test') { if (outbox.fail === true || (Array.isArray(outbox.fail) && recipients.some((r) => outbox.fail.includes(r)))) return false; outbox.push({ to: recipients, subject, text }); return true; }
  if (!mailEnabled()) { console.log(JSON.stringify({ msg: 'mail skipped (no RESEND_API_KEY)', subject, count: recipients.length })); return null; }
  let ok = true;
  // One message per recipient so stations never see each other's addresses.
  for (const rcpt of recipients) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + config.resendApiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: config.emailFrom, to: [rcpt], subject, text })
      });
      if (!r.ok) { ok = false; console.error(JSON.stringify({ msg: 'mail failed', status: r.status, subject })); }
    } catch (e) { ok = false; console.error(JSON.stringify({ msg: 'mail error', error: String(e), subject })); }
  }
  return ok;
}
