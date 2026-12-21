// supabase/functions/_shared/qboPlan.js
//
// QuickBooks Online sign in rules for the PSC CRM (0.10.0). Pure: no network, no database.
// Taken from the ServOS POS QuickBooks connect (5.12.131 to 5.12.154), cut down to one
// QuickBooks company per CRM.
//
// Intuit's own pages (read 28 Nov 2026 for the POS build):
//   - Authorize https://appcenter.intuit.com/connect/oauth2 with client_id, scope, redirect_uri
//     (exact match), response_type=code, state. The redirect back carries code, state, realmId.
//   - Production API https://quickbooks.api.intuit.com, sandbox https://sandbox-quickbooks.api.intuit.com
//   - Access token 1 hour; refresh token 100 days rolling, and it may change on each refresh.

export const QBO_SCOPES = 'com.intuit.quickbooks.accounting';
export const QBO_AUTHORIZE = 'https://appcenter.intuit.com/connect/oauth2';
export const QBO_TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
export const QBO_REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
export const QBO_MINOR_VERSION = '75';

export const ENVIRONMENTS = ['production', 'sandbox'];
export function apiBase(environment) {
  return environment === 'sandbox' ? 'https://sandbox-quickbooks.api.intuit.com' : 'https://quickbooks.api.intuit.com';
}

/** The authorize URL, built by hand with %20 (some servers refuse '+'). */
export function authorizeUrl(clientId, redirectUri, state, scope = QBO_SCOPES) {
  const params = [['client_id', clientId], ['response_type', 'code'], ['scope', scope], ['redirect_uri', redirectUri], ['state', state]];
  return `${QBO_AUTHORIZE}?${params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
}

/** Which environments have keys. env: a getter (name) => string. */
export function keysFor(env) {
  const prod = { clientId: env('QBO_CLIENT_ID') || '', clientSecret: env('QBO_CLIENT_SECRET') || '' };
  const sandbox = { clientId: env('QBO_SANDBOX_CLIENT_ID') || '', clientSecret: env('QBO_SANDBOX_CLIENT_SECRET') || '' };
  return {
    production: prod.clientId && prod.clientSecret ? prod : null,
    sandbox: sandbox.clientId && sandbox.clientSecret ? sandbox : null,
  };
}

export function mayConnect(environment, keys, tokenKeySet) {
  if (!tokenKeySet) return { ok: false, why: 'The CRM cannot store QuickBooks sign ins yet (QBO_TOKEN_KEY is not set).' };
  if (!ENVIRONMENTS.includes(environment)) return { ok: false, why: 'Unknown QuickBooks environment.' };
  if (!keys[environment]) return { ok: false, why: environment === 'sandbox' ? 'No QuickBooks test keys are set up.' : 'The QuickBooks keys are not set up yet (QBO_CLIENT_ID and QBO_CLIENT_SECRET).' };
  return { ok: true };
}

/** The page to go back to after QuickBooks: only the CRM itself (or local development). */
export function safeReturnUrl(raw, fallback, allowedHosts = ['psc-crm.vercel.app']) {
  try {
    const u = new URL(String(raw || ''));
    const host = u.hostname.toLowerCase();
    const ok = (u.protocol === 'https:' && allowedHosts.includes(host))
      || ((u.protocol === 'http:' || u.protocol === 'https:') && (host === 'localhost' || host === '127.0.0.1'));
    return ok ? `${u.origin}/` : fallback;
  } catch { return fallback; }
}

export function withParam(u, k, v) {
  return u + (u.includes('?') ? '&' : '?') + `${k}=${encodeURIComponent(v)}`;
}

/** Token times from Intuit's token reply, as ISO strings. now in ms. */
export function tokenTimes(t, now = Date.now()) {
  const secs = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    access_expires_at: new Date(now + secs(t?.expires_in, 3600) * 1000).toISOString(),
    refresh_expires_at: t?.x_refresh_token_expires_in ? new Date(now + secs(t.x_refresh_token_expires_in, 0) * 1000).toISOString() : null,
    refresh_hard_expires_at: t?.x_refresh_token_hard_expires_in ? new Date(now + secs(t.x_refresh_token_hard_expires_in, 0) * 1000).toISOString() : null,
  };
}

/** The access token is used while it has more than 5 minutes left. */
export function accessFresh(expiresAt, now = Date.now()) {
  const t = new Date(expiresAt || 0).getTime();
  return Number.isFinite(t) && t > now + 5 * 60 * 1000;
}

/** Intuit's Fault in plain words, or null when there is none. */
export function faultWords(body) {
  const f = body?.Fault || body?.fault || body?.QueryResponse?.Fault;
  if (!f) return null;
  const errs = Array.isArray(f.Error) ? f.Error : Array.isArray(f.error) ? f.error : [];
  const first = errs[0] || {};
  const code = String(first.code ?? first.Code ?? '');
  const msg = String(first.Message ?? first.message ?? '').trim();
  const detail = String(first.Detail ?? first.detail ?? '').trim();
  const plain = {
    '6240': 'QuickBooks already has something with that name (it may be inactive). Make it active in QuickBooks, or rename it there.',
    '6190': 'This QuickBooks company\'s subscription has ended, so QuickBooks refuses changes.',
    '6200': 'That date is in a closed period in QuickBooks.',
    '6210': 'That date is in a closed period in QuickBooks.',
    '2500': 'QuickBooks could not find something the CRM refers to (it may have been deleted or made inactive).',
    '610': 'Something the CRM refers to is inactive in QuickBooks. Make it active there.',
    '5010': 'Someone changed this in QuickBooks a moment ago. The next sync tries again.',
    '6430': 'That QuickBooks account is the wrong type for this.',
  }[code];
  return { code, type: f.type || null, message: plain || [msg, detail].filter(Boolean).join(': ') || 'QuickBooks refused the request.', raw: [msg, detail].filter(Boolean).join(': ') };
}
