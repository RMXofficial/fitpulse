import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const envFile = process.env.ENV_FILE || resolve(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
const demo = env.DEMO === '1' || env.DEMO === 'true';

export const config = {
  demo,
  port: Number(env.PORT || 3500),
  host: env.HOST || '127.0.0.1',
  publicUrl: (env.PUBLIC_URL || `http://localhost:${env.PORT || 3500}`).replace(/\/$/, ''),
  googleClientId: env.GOOGLE_CLIENT_ID || '',
  googleClientSecret: env.GOOGLE_CLIENT_SECRET || '',
  appPassword: env.APP_PASSWORD || (demo ? 'demo' : ''),
  appSecret: env.APP_SECRET || (demo ? 'demo-secret-not-for-production' : ''),
  syncEveryMin: Math.max(5, Number(env.SYNC_EVERY_MIN || 15)),
  backfillDays: Math.min(365, Math.max(7, Number(env.BACKFILL_DAYS || 60))),
  dbPath: resolve(ROOT, env.DB_PATH || (demo ? './data/demo.db' : './data/fitpulse.db')),
  webhookSecret: env.WEBHOOK_SECRET || '',
};

/** Settings without which the server must not start. */
export function checkConfig() {
  const missing = [];
  if (!config.appPassword) missing.push('APP_PASSWORD');
  if (!config.appSecret || config.appSecret.length < 16) missing.push('APP_SECRET (16+ chars)');
  return missing;
}

/** Google keys may be added later; until then the app runs but can't connect. */
export const googleConfigured = () => !!(config.googleClientId && config.googleClientSecret);
