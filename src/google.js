// Google OAuth 2.0 + Google Health API v4 client.
// Docs: https://developers.google.com/health
import { config } from './config.js';
import { kvGet, kvSet } from './db.js';
import { encrypt, decrypt } from './crypto.js';

export const API = 'https://health.googleapis.com/v4';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

const S = 'https://www.googleapis.com/auth/googlehealth.';
export const SCOPES = [
  S + 'activity_and_fitness.readonly',            // steps, distance, floors, calories, AZM, exercise, VO2 max
  S + 'health_metrics_and_measurements.readonly', // heart rate, HRV, resting HR, SpO2, breathing rate, temperature
  S + 'sleep.readonly',                           // sleep sessions + stages
  S + 'profile.readonly',                         // age (for heart-rate zones)
  S + 'settings.readonly',                        // time zone + paired devices (battery, last sync)
];

export class ApiError extends Error {
  constructor(status, body, path) {
    const reason = body?.error?.details?.find((d) => d.reason)?.reason;
    super(`${status} ${body?.error?.status || ''} ${reason || ''} ${body?.error?.message || ''}`.replace(/\s+/g, ' ').trim());
    this.status = status;
    this.reason = reason || body?.error?.status;
    this.path = path;
  }
}

export function redirectUri() {
  return `${config.publicUrl}/auth/google/callback`;
}

export function authUrl(state) {
  const q = new URLSearchParams({
    client_id: config.googleClientId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',          // always ask so Google returns a refresh token
    include_granted_scopes: 'true',
    scope: SCOPES.join(' '),
    state,
  });
  return `${AUTH_URL}?${q}`;
}

async function tokenRequest(params) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.googleClientId,
      client_secret: config.googleClientSecret,
      ...params,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`token ${res.status}: ${body.error || ''} ${body.error_description || ''}`.trim());
    err.code = body.error;
    throw err;
  }
  return body;
}

function saveTokens(t, prev = {}) {
  const tokens = {
    access_token: t.access_token,
    refresh_token: t.refresh_token || prev.refresh_token,
    expires_at: Date.now() + (Number(t.expires_in) || 3599) * 1000,
    scope: t.scope || prev.scope,
    refresh_expires_at: t.refresh_token_expires_in
      ? Date.now() + Number(t.refresh_token_expires_in) * 1000
      : prev.refresh_expires_at || null,
  };
  kvSet('google_tokens', encrypt(tokens));
  return tokens;
}

export function loadTokens() {
  const enc = kvGet('google_tokens');
  if (!enc) return null;
  try { return decrypt(enc); } catch { return null; }
}

export async function exchangeCode(code) {
  const t = await tokenRequest({ code, grant_type: 'authorization_code', redirect_uri: redirectUri() });
  if (!t.refresh_token) throw new Error('Google did not return a refresh token. Remove the app at myaccount.google.com/permissions and connect again.');
  return saveTokens(t);
}

let refreshing = null;
export async function accessToken() {
  const t = loadTokens();
  if (!t) throw new ApiError(401, { error: { status: 'NOT_CONNECTED', message: 'Google account not connected' } });
  if (t.expires_at - Date.now() > 60_000) return t.access_token;
  refreshing ||= (async () => {
    try {
      const n = await tokenRequest({ refresh_token: t.refresh_token, grant_type: 'refresh_token' });
      return saveTokens(n, t).access_token;
    } catch (e) {
      if (e.code === 'invalid_grant') {
        // Refresh token expired (7 days in "Testing" mode) or access was revoked.
        kvSet('google_tokens', null);
        kvSet('google_disconnected_reason', `Google refused the refresh token (${e.message}). Connect again.`);
      }
      throw e;
    } finally { setTimeout(() => { refreshing = null; }, 0); }
  })();
  return refreshing;
}

export async function disconnect() {
  const t = loadTokens();
  kvSet('google_tokens', null);
  if (t?.refresh_token) {
    await fetch(REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: t.refresh_token }),
    }).catch(() => {});
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Low-level call. path is relative to /v4, e.g. "/users/me/identity". */
export async function api(path, { method = 'GET', query, body } = {}) {
  const url = new URL(API + path);
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${await accessToken()}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.ok) return res.json();
    const errBody = await res.json().catch(() => ({}));
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await sleep(1000 * 2 ** attempt + Math.random() * 500);
      continue;
    }
    if (res.status === 401 && attempt === 0) {
      // access token may have just been revoked/expired: force a refresh once
      const t = loadTokens();
      if (t) { t.expires_at = 0; kvSet('google_tokens', encrypt(t)); continue; }
    }
    throw new ApiError(res.status, errBody, path);
  }
}

/** Iterate all pages of a list/reconcile call (GET with pageToken). */
export async function listAll(dataType, { filter, reconcile = false, pageSize } = {}) {
  const out = [];
  let pageToken;
  const path = `/users/me/dataTypes/${dataType}/dataPoints${reconcile ? ':reconcile' : ''}`;
  for (let i = 0; i < 500; i++) {
    const r = await api(path, { query: { filter, pageSize, pageToken } });
    out.push(...(r.dataPoints || []));
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

/** rollUp over physical time (POST, pageToken must repeat the same body). */
export async function rollUpAll(dataType, { startTime, endTime, windowSize }) {
  const out = [];
  let pageToken;
  for (let i = 0; i < 500; i++) {
    const r = await api(`/users/me/dataTypes/${dataType}/dataPoints:rollUp`, {
      method: 'POST',
      body: { range: { startTime, endTime }, windowSize, pageSize: 10000, pageToken },
    });
    out.push(...(r.rollupDataPoints || []));
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

const civil = (d) => {
  const [year, month, day] = d.split('-').map(Number);
  return { date: { year, month, day }, time: { hours: 0, minutes: 0, seconds: 0, nanos: 0 } };
};

/** dailyRollUp over civil days [from, toExclusive). Max 14 days per call for some types. */
export async function dailyRollUp(dataType, from, toExclusive) {
  const out = [];
  let pageToken;
  for (let i = 0; i < 50; i++) {
    const r = await api(`/users/me/dataTypes/${dataType}/dataPoints:dailyRollUp`, {
      method: 'POST',
      body: { range: { start: civil(from), end: civil(toExclusive) }, windowSizeDays: 1, pageToken },
    });
    out.push(...(r.rollupDataPoints || []));
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}
