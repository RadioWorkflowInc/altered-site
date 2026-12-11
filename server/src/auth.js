import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { config } from './config.js';

const b64 = (buf) => Buffer.from(buf).toString('base64url');

// Signed token: <payload>.<hmac>. Stateless, like a login cookie, but sent as a header
// because the pages (GitHub Pages) and this API live on different sites.
export function sign(payload, ttlSeconds) {
  const body = b64(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds }));
  const mac = crypto.createHmac('sha256', config.sessionSecret).update(body).digest('base64url');
  return body + '.' + mac;
}

export function verify(token, purpose) {
  if (typeof token !== 'string') return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', config.sessionSecret).update(body).digest();
  let got;
  try { got = Buffer.from(mac, 'base64url'); } catch { return null; }
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!data || data.p !== purpose || typeof data.exp !== 'number' || data.exp < Date.now() / 1000) return null;
  return data;
}

export const hashPassword = (pw) => bcrypt.hash(pw, 11);
export const checkPassword = (pw, hash) => bcrypt.compare(pw, hash || '');

export function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

export const stationId = (email) => b64(String(email).trim().toLowerCase());
