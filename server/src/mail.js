// Email through Resend. Optional: with no RESEND_API_KEY every send is skipped and logged.
import { config } from './config.js';

export const mailEnabled = () => !!config.resendApiKey;

// `outbox` collects messages in tests. Set `outbox.fail` to true (every send fails)
// or to a list of addresses (sends to those fail).
export const outbox = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Returns true when every message went out, false when any failed, and null when
// nothing was attempted (no recipients, or email is not turned on).
export async function sendMail({ to, subject, text }) {
  const recipients = [].concat(to).filter(Boolean);
  if (!recipients.length) return null;
  const cleanSubject = String(subject || '').replace(/[\r\n]+/g, ' ').trim();
  if (process.env.NODE_ENV === 'test') {
    if (outbox.fail === true || (Array.isArray(outbox.fail) && recipients.some((r) => outbox.fail.includes(r)))) return false;
    outbox.push({ to: recipients, subject: cleanSubject, text });
    return true;
  }
  if (!mailEnabled()) {
    console.log(JSON.stringify({ msg: 'mail skipped (no RESEND_API_KEY)', subject: cleanSubject, count: recipients.length }));
    return null;
  }
  let ok = true;
  // One message per recipient so stations never see each other's addresses.
  // Pace multi-recipient sends and retry once on 429 to respect Resend's 2 req/s default limit.
  for (let i = 0; i < recipients.length; i++) {
    const rcpt = recipients[i];
    if (i > 0) await sleep(550);
    let sent = false;
    for (let attempt = 0; attempt < 2 && !sent; attempt++) {
      try {
        const r = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + config.resendApiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: config.emailFrom, to: [rcpt], subject: cleanSubject, text }),
          signal: AbortSignal.timeout(15_000)
        });
        if (r.ok) {
          sent = true;
          break;
        }
        const errBody = (await r.text().catch(() => '')).slice(0, 200);
        if (r.status === 429 && attempt === 0) {
          const waitSec = parseInt(r.headers.get('retry-after') || '1', 10);
          await sleep(Math.min(5000, Math.max(1000, (Number.isFinite(waitSec) ? waitSec : 1) * 1000)));
          continue;
        }
        console.error(JSON.stringify({ msg: 'mail failed', status: r.status, detail: errBody, subject: cleanSubject }));
        break;
      } catch (e) {
        console.error(JSON.stringify({ msg: 'mail error', error: String(e), subject: cleanSubject }));
        break;
      }
    }
    if (!sent) ok = false;
  }
  return ok;
}
