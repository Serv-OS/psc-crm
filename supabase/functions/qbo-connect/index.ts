// supabase/functions/qbo-connect/index.ts
//
// Connect the PSC CRM to its ONE QuickBooks Online company (0.10.0). Owners only.
//   POST { action }:
//     status                                   -> connected company (checked live), which keys are set
//     oauth_start  { returnUrl, environment }  -> { url } Intuit's sign in page
//     oauth_finish { code, realmId, state }    -> the SAME owner who started it finishes it: the code is
//                                                 exchanged once and the tokens stored sealed
//     disconnect                               -> revoke at Intuit and forget the tokens (links are kept,
//                                                 so reconnecting the same company carries on)
//     forget_links { confirm: 'FORGET' }       -> while disconnected: forget every link, to move to
//                                                 a different QuickBooks company
//   GET ?code&state&realmId -> Intuit's redirect: straight back to the CRM's Settings page with the code.
//                              Nothing is stored here; the signed in owner finishes it (oauth_finish).
//
// Secrets: QBO_CLIENT_ID + QBO_CLIENT_SECRET (production), optional QBO_SANDBOX_CLIENT_ID +
// QBO_SANDBOX_CLIENT_SECRET (test company), QBO_TOKEN_KEY (base64 of 32 random bytes), optional APP_URL.
// Redirect URI to add on the Intuit app (Production tab, and Development if a sandbox is used):
//   https://xxazlzkhwraqfeqjzviz.supabase.co/functions/v1/qbo-connect
// Deploy with --no-verify-jwt (the GET callback is public; POST checks the caller itself).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { QBO_SCOPES, authorizeUrl, mayConnect, safeReturnUrl, withParam } from '../_shared/qboPlan.js';
import { qboKeys, qboTokenKey, exchangeCode, sealedTokenFields, accessFor, companyFacts, revokeToken, QboError } from '../_shared/qbo.ts';
import { openToken } from '../_shared/qboCrypto.js';

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const redirect = (url: string) => new Response(null, { status: 302, headers: { ...cors, Location: url } });

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const APP_URL = safeReturnUrl(Deno.env.get('APP_URL') || 'https://psc-crm.vercel.app/', 'https://psc-crm.vercel.app/');
const REDIRECT_URI = `${SUPABASE_URL}/functions/v1/qbo-connect`;
const sb = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { autoRefreshToken: false, persistSession: false } });

// ── Signed state (HMAC SHA-256, key from the service role key) ───────────────
const enc = new TextEncoder();
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s: string) => { let t = s.replace(/-/g, '+').replace(/_/g, '/'); while (t.length % 4) t += '='; return Uint8Array.from(atob(t), (c) => c.charCodeAt(0)); };
let hmacKey: Promise<CryptoKey> | null = null;
const stateKey = () => (hmacKey ||= crypto.subtle.importKey('raw', enc.encode(`${SERVICE_ROLE}:qbo-state`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']));
async function signState(payload: Record<string, unknown>) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await stateKey(), enc.encode(body)));
  return `${body}.${b64url(sig)}`;
}
async function verifyState(state: string): Promise<any | null> {
  const [body, sig] = String(state || '').split('.');
  if (!body || !sig) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await stateKey(), fromB64url(sig), enc.encode(body));
    return ok ? JSON.parse(new TextDecoder().decode(fromB64url(body))) : null;
  } catch { return null; }
}

async function caller(req: Request): Promise<{ ok: true; userId: string; role: string } | { ok: false; res: Response }> {
  const token = (req.headers.get('Authorization') || '').replace('Bearer ', '').trim();
  if (!token) return { ok: false, res: json({ error: 'Unauthorized' }, 401) };
  const { data: { user } } = await sb.auth.getUser(token);
  if (!user) return { ok: false, res: json({ error: 'Unauthorized' }, 401) };
  const { data: prof } = await sb.from('profiles').select('role').eq('id', user.id).maybeSingle();
  return { ok: true, userId: user.id, role: prof?.role || 'viewer' };
}

async function log(kind: string, outcome: 'ok' | 'error', message: string, by: string | null, qboId: string | null = null) {
  const { error } = await sb.from('qbo_sync_log').insert({ kind, outcome, message, by_user: by, qbo_id: qboId });
  if (error) console.warn('[qbo-connect] log', error.message);
}

const publicConn = (c: any) => c ? {
  realmId: c.realm_id, environment: c.environment, companyName: c.company_name, country: c.country, homeCurrency: c.home_currency,
  connectedAt: c.connected_at, refreshExpiresAt: c.refresh_expires_at, lastError: c.last_error, lastErrorAt: c.last_error_at,
} : null;

async function oauthFinish(req: Request, body: any): Promise<Response> {
  const who = await caller(req);
  if (!who.ok) return who.res;
  if (who.role !== 'owner') return json({ error: 'Only owners can connect QuickBooks.' }, 403);
  const payload = await verifyState(String(body.state || ''));
  const code = String(body.code || '');
  const realmId = String(body.realmId || '');
  if (!payload || !code || !realmId) return json({ ok: false, result: 'invalid' });
  if (!payload.ts || Date.now() - Number(payload.ts) > 10 * 60 * 1000) return json({ ok: false, result: 'expired' });
  if (String(payload.uid || '') !== who.userId) {
    await log('connect', 'error', 'Refused: the sign in was started by another user.', who.userId);
    return json({ ok: false, result: 'other_user' });
  }
  const environment = payload.env === 'sandbox' ? 'sandbox' : 'production';
  try {
    const t = await exchangeCode(environment, code, REDIRECT_URI);
    // The company id came back in the address bar: prove the tokens open it before storing anything.
    let facts: any;
    try { facts = await companyFacts({ realm_id: realmId, environment }, t.access_token); }
    catch (e) {
      console.warn('[qbo-connect] tokens do not open company', realmId, (e as Error).message);
      await revokeToken(environment, t.refresh_token);
      return json({ ok: false, result: 'invalid' });
    }
    // The company the CRM's links belong to is kept in qbo_settings, and survives a disconnect.
    // A DIFFERENT company is refused while records are linked, so one company's ids are never
    // sent into another. (An owner can clear the links first: action forget_links.)
    const st = await sb.from('qbo_settings').select('last_realm_id,last_environment').eq('id', 1).maybeSingle();
    if (st.error) throw new Error(st.error.message);
    const lastRealm = st.data?.last_realm_id || null;
    const sameCompany = !lastRealm || (lastRealm === realmId && (st.data?.last_environment || environment) === environment);
    // Links stamped with another company, or (when the kept company differs) any link at all.
    let q = sb.from('qbo_links').select('id', { count: 'exact', head: true }).not('qbo_id', 'is', null);
    q = sameCompany ? q.not('realm_id', 'is', null).neq('realm_id', realmId) : q;
    const linked = await q;
    if (linked.error) throw new Error(linked.error.message);
    const otherLinks = linked.count || 0;
    if (otherLinks) {
      await revokeToken(environment, t.refresh_token);
      await log('connect', 'error', `Refused: ${otherLinks} CRM records are linked to another QuickBooks company (${lastRealm || 'unknown'}).`, who.userId);
      return json({ ok: false, result: 'other_company' });
    }
    const fields = await sealedTokenFields(t, QBO_SCOPES);
    const row = {
      id: 1, realm_id: realmId, environment, connected_by: who.userId, connected_at: new Date().toISOString(),
      company_name: facts.company_name, country: facts.country, home_currency: facts.home_currency, ...fields,
    };
    const { error } = await sb.from('qbo_connection').upsert(row, { onConflict: 'id' });
    if (error) throw new Error(error.message);
    const se = await sb.from('qbo_settings').update({ last_realm_id: realmId, last_environment: environment }).eq('id', 1);
    if (se.error) throw new Error(se.error.message);
    await log('connect', 'ok', `Connected to ${facts.company_name || realmId} (${environment}).`, who.userId);
    return json({ ok: true, result: 'connected', companyName: facts.company_name });
  } catch (e) {
    console.error('[qbo-connect] finish', (e as Error)?.message || e);
    return json({ ok: false, result: 'error', error: (e as Error)?.message || 'Connect failed' });
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const url = new URL(req.url);

  if (req.method === 'GET') {
    const payload = await verifyState(url.searchParams.get('state') || '');
    const ret = withParam(safeReturnUrl(payload?.ret, APP_URL), 'open', 'settings');
    if (url.searchParams.get('error')) return redirect(withParam(ret, 'qbo', url.searchParams.get('error') === 'access_denied' ? 'denied' : 'error'));
    const code = url.searchParams.get('code');
    const realmId = url.searchParams.get('realmId');
    if (!payload || !code || !realmId) return redirect(withParam(ret, 'qbo', 'invalid'));
    return redirect(withParam(withParam(withParam(withParam(ret, 'qbo', 'finish'), 'qbo_code', code), 'qbo_realm', realmId), 'qbo_state', url.searchParams.get('state') || ''));
  }

  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  let body: any = {};
  try { body = await req.json(); } catch { return json({ error: 'Bad request' }, 400); }
  if (body.action === 'oauth_finish') return await oauthFinish(req, body);

  const who = await caller(req);
  if (!who.ok) return who.res;
  if (who.role !== 'owner') return json({ error: 'Only owners can manage QuickBooks.' }, 403);

  try {
    const keys = qboKeys();
    const tokenKeySet = !!(await qboTokenKey());

    if (body.action === 'status') {
      const { data: conn } = await sb.from('qbo_connection').select('*').eq('id', 1).maybeSingle();
      let live: any = null;
      let current = conn;
      if (conn && body.check !== false) {
        try {
          const { token, conn: c2 } = await accessFor(sb);
          const facts = await companyFacts(c2, token);
          live = { ok: true, bookCloseDate: facts.bookCloseDate };
          current = { ...c2, company_name: facts.company_name || c2.company_name };
          if (facts.company_name && facts.company_name !== conn.company_name) {
            await sb.from('qbo_connection').update({ company_name: facts.company_name, country: facts.country, home_currency: facts.home_currency }).eq('id', 1);
          }
        } catch (e) {
          live = { ok: false, error: (e as Error).message, reconnect: e instanceof QboError ? e.reconnect : false };
        }
      }
      return json({
        connected: !!conn,
        connection: publicConn(current),
        live,
        setup: {
          production: !!keys.production, sandbox: !!keys.sandbox, tokenKey: tokenKeySet,
          missing: [
            ...(!keys.production ? ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET'] : []),
            ...(!tokenKeySet ? ['QBO_TOKEN_KEY'] : []),
          ],
          redirectUri: REDIRECT_URI,
        },
      });
    }

    if (body.action === 'oauth_start') {
      const environment = body.environment === 'sandbox' ? 'sandbox' : 'production';
      const may = mayConnect(environment, keys, tokenKeySet);
      if (!may.ok) return json({ error: may.why }, 400);
      const state = await signState({ env: environment, uid: who.userId, ret: safeReturnUrl(body.returnUrl, APP_URL), ts: Date.now(), n: crypto.randomUUID().slice(0, 8) });
      return json({ url: authorizeUrl((keys as any)[environment].clientId, REDIRECT_URI, state) });
    }

    if (body.action === 'disconnect') {
      const { data: conn } = await sb.from('qbo_connection').select('*').eq('id', 1).maybeSingle();
      if (!conn) return json({ ok: true, already: true });
      let revoked = false;
      try { revoked = await revokeToken(conn.environment, await openToken(await qboTokenKey(), conn.refresh_token_enc)); } catch { revoked = false; }
      await sb.from('qbo_connection').delete().eq('id', 1);
      await log('disconnect', 'ok', `Disconnected from ${conn.company_name || conn.realm_id}${revoked ? '' : ' (QuickBooks did not confirm the revoke)'}.`, who.userId);
      return json({ ok: true, revoked });
    }

    if (body.action === 'forget_links') {
      // Only to move the CRM to a different QuickBooks company: every link is forgotten, so the
      // next sync makes (or finds) everything again in whichever company is connected.
      if (body.confirm !== 'FORGET') return json({ error: 'Type FORGET to confirm.' }, 400);
      const { data: conn } = await sb.from('qbo_connection').select('id').eq('id', 1).maybeSingle();
      if (conn) return json({ error: 'Disconnect QuickBooks first.' }, 400);
      const d = await sb.from('qbo_links').delete().not('id', 'is', null);
      if (d.error) return json({ error: d.error.message }, 400);
      const u = await sb.from('qbo_settings').update({ last_realm_id: null, last_environment: null }).eq('id', 1);
      if (u.error) return json({ error: u.error.message }, 400);
      await log('forget_links', 'ok', 'All QuickBooks links were forgotten (to connect a different company).', who.userId);
      return json({ ok: true });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    const q = e instanceof QboError ? e : null;
    return json({ error: (e as Error).message || 'QuickBooks request failed', reconnect: q?.reconnect || false }, q?.status && q.status < 500 ? q.status : 500);
  }
});
