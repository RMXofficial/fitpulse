import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

const key = () => createHash('sha256').update('fitpulse-enc:' + config.appSecret).digest();

/** AES-256-GCM. Output: base64(iv | tag | ciphertext) */
export function encrypt(obj) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}

export function decrypt(str) {
  const buf = Buffer.from(str, 'base64');
  const d = createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
}

const sign = (s) => createHmac('sha256', 'fitpulse-session:' + config.appSecret).update(s).digest('base64url');

export function makeSession(days = 90) {
  const payload = `${Date.now() + days * 86400e3}.${randomBytes(8).toString('hex')}`;
  return `${payload}.${sign(payload)}`;
}

export function checkSession(token) {
  if (!token) return false;
  const i = token.lastIndexOf('.');
  if (i < 0) return false;
  const payload = token.slice(0, i);
  if (!safeEqual(token.slice(i + 1), sign(payload))) return false;
  return Number(payload.split('.')[0]) > Date.now();
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export const randomToken = () => randomBytes(24).toString('base64url');
