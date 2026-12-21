// supabase/functions/qbo-sync/index.ts
//
// PSC CRM to QuickBooks Online, slice 1 (0.10.0). The CRM is the master; QuickBooks gets:
//   new contract      -> Customer (found or made) + the job as a sub customer
//   items             -> Service items, made when first needed (or all at once: sync_products)
//   invoices          -> Invoice on the job, kept in step when the CRM invoice changes
//   money received    -> Payment against the invoice (Stripe: the Stripe clearing account)
//   credit notes      -> CreditMemo applied to its invoice
//   void in the CRM   -> void in QuickBooks; an invoice deleted in the CRM is voided too
// Rules and record shapes: _shared/qboSyncPlan.js.
//
// POST { action }:
//   cron                       (no login; pg_cron every 15 minutes) a background pass when auto sync is on
//   status                     owners + editors: settings, last pass, errors, test records
//   sync_now                   owners + editors: a pass now
//   sync_one  { type, id, force }  owners + editors: one invoice or credit note now (after a save)
//   retry     { linkId }       owners: clear the tries on a failed record, then a pass
//   settings  { ... }          owners: accounts, auto sync, test mode, start date
//   accounts                   owners: QuickBooks accounts to choose from
//   make_stripe_account        owners: make "Stripe Clearing" (Other Current Asset) and choose it
//   sync_products              owners: every active product as a QuickBooks item
//   delete_test_records        owners: remove every record sent in test mode
// Deploy with --no-verify-jwt (cron calls it with no login; every other action checks the caller).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { accessFor, qboApi, qboQueryAll, QboError } from '../_shared/qbo.ts';
import {
  STAGE_ITEM, round2, cleanName, qboEsc, personName, jobName, customerBody, jobBody, itemBody,
  itemNameForLine, itemKey, invoiceReady, invoiceBody, paymentPlan, paymentBody, creditMemoBody,
  creditApplyBody, hashOf, requestId, cleanupPlan, testSummary, QBO_ENTITY,
} from '../_shared/qboSyncPlan.js';

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const sb = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { autoRefreshToken: false, persistSession: false } });

const MAX_TRIES = 10;
const PASS_MS = 110_000;
const MAX_WRITES = 60;

async function caller(req: Request): Promise<{ userId: string; role: string } | null> {
  const token = (req.headers.get('Authorization') || '').replace('Bearer ', '').trim();
  if (!token || token === Deno.env.get('SUPABASE_ANON_KEY')) return null;
  const { data: { user } } = await sb.auth.getUser(token);
  if (!user) return null;
  const { data: prof } = await sb.from('profiles').select('role').eq('id', user.id).maybeSingle();
  return { userId: user.id, role: prof?.role || 'viewer' };
}

const lower = (entity: string) => entity.toLowerCase();

// ── One pass ─────────────────────────────────────────────────────────────────
type Ctx = {
  conn: any; token: string; settings: any; by: string | null; started: number; writes: number;
  links: Map<string, any>; sent: string[]; skipped: number; errors: string[]; force: boolean;
};
const lk = (type: string, key: string) => `${type}|${key}`;
const outOfTime = (c: Ctx) => Date.now() - c.started > PASS_MS || c.writes >= MAX_WRITES;

async function log(c: Ctx | null, kind: string, outcome: 'ok' | 'error' | 'skipped', message: string, crmType?: string | null, crmKey?: string | null, qboId?: string | null, tid?: string | null) {
  const { error } = await sb.from('qbo_sync_log').insert({ kind, outcome, message: message.slice(0, 2000), crm_type: crmType || null, crm_key: crmKey || null, qbo_id: qboId || null, tid: tid || null, by_user: c?.by || null });
  if (error) console.warn('[qbo-sync] log', error.message);
}

async function saveLink(c: Ctx, type: string, key: string, patch: Record<string, unknown>) {
  const prev = c.links.get(lk(type, key));
  const row = { crm_type: type, crm_key: key, qbo_type: QBO_ENTITY[type as keyof typeof QBO_ENTITY], ...(prev ? { id: prev.id } : {}), ...patch, updated_at: new Date().toISOString() };
  const { data, error } = await sb.from('qbo_links').upsert(row, { onConflict: 'crm_type,crm_key' }).select('*').single();
  if (error) throw new Error(`Could not save the QuickBooks link: ${error.message}`);
  c.links.set(lk(type, key), data);
  return data;
}

async function failLink(c: Ctx, type: string, key: string, label: string, e: unknown) {
  const msg = (e as Error)?.message || String(e);
  const prev = c.links.get(lk(type, key));
  c.errors.push(`${label}: ${msg}`);
  try {
    // state 'error' with a QuickBooks id means "sent before, the last change failed": the next pass sends it again.
    await saveLink(c, type, key, { state: 'error', last_error: msg, tries: (prev?.tries || 0) + 1, label });
  } catch (e2) { console.warn('[qbo-sync] failLink', (e2 as Error).message); }
  await log(c, type, 'error', `${label}: ${msg}`, type, key, prev?.qbo_id || null, e instanceof QboError ? e.tid : null);
}

/** May this record be tried now? Failed ones stop after MAX_TRIES until Retry (or a forced send). */
function mayTry(c: Ctx, type: string, key: string) {
  const l = c.links.get(lk(type, key));
  if (!l) return true;
  if (l.state === 'test_removed') return c.force;
  if (l.state === 'error' && l.tries >= MAX_TRIES) return c.force;
  return true;
}

async function create(c: Ctx, entity: string, body: unknown, rid: string) {
  c.writes++;
  const r = await qboApi(c.conn, c.token, `/${lower(entity)}`, { method: 'POST', body, requestId: rid });
  return r[entity];
}
async function readOne(c: Ctx, entity: string, id: string) {
  const r = await qboApi(c.conn, c.token, `/${lower(entity)}/${encodeURIComponent(id)}`);
  return r[entity];
}
async function update(c: Ctx, entity: string, id: string, body: Record<string, unknown>, sparse = false) {
  const cur = await readOne(c, entity, id);
  c.writes++;
  const r = await qboApi(c.conn, c.token, `/${lower(entity)}`, { method: 'POST', body: { ...body, Id: id, SyncToken: cur.SyncToken, ...(sparse ? { sparse: true } : {}) } });
  return r[entity];
}
async function operation(c: Ctx, entity: string, id: string, op: 'delete' | 'void') {
  const cur = await readOne(c, entity, id);
  c.writes++;
  await qboApi(c.conn, c.token, `/${lower(entity)}`, { method: 'POST', params: { operation: op }, body: { Id: id, SyncToken: cur.SyncToken } });
}

/** A master link was made in test mode but is now used for real: it is real from now on. */
async function promote(c: Ctx, type: string, key: string) {
  const l = c.links.get(lk(type, key));
  if (l?.test && !c.settings.test_mode) await saveLink(c, type, key, { test: false });
}

async function findActiveOrInactive(c: Ctx, entity: string, field: string, value: string) {
  const rows = await qboQueryAll(c.conn, c.token, entity, `${field} = '${qboEsc(value)}' and Active in (true, false)`);
  return rows;
}

async function ensureCustomer(c: Ctx, contact: any): Promise<string> {
  const key = String(contact.id);
  const l = c.links.get(lk('customer', key));
  if (l?.qbo_id && l.state === 'ok') { await promote(c, 'customer', key); return l.qbo_id; }
  const name = personName(contact);
  const label = `Customer ${name}`;
  let found = (await findActiveOrInactive(c, 'Customer', 'DisplayName', name)).find((x: any) => !x.Job);
  if (!found && contact.email) {
    try { found = (await qboQueryAll(c.conn, c.token, 'Customer', `PrimaryEmailAddr = '${qboEsc(String(contact.email).trim())}'`)).find((x: any) => !x.Job); }
    catch { /* email search not available: carry on and make one */ }
  }
  let made = false;
  if (found && found.Active === false) found = await update(c, 'Customer', found.Id, { Active: true }, true);
  if (!found) { found = await create(c, 'Customer', customerBody(contact, c.settings.test_mode), requestId('cu', key, hashOf(name))); made = true; }
  await saveLink(c, 'customer', key, { qbo_id: found.Id, sync_token: found.SyncToken, state: 'ok', last_error: null, tries: 0, label, test: made && !!c.settings.test_mode, last_synced_at: new Date().toISOString() });
  if (made) c.sent.push(label);
  await log(c, 'customer', 'ok', `${made ? 'Made' : 'Found'} ${label}`, 'customer', key, found.Id);
  return found.Id;
}

async function ensureJob(c: Ctx, quote: any, parentId: string, loc: any): Promise<string> {
  const key = String(quote.id);
  const l = c.links.get(lk('job', key));
  if (l?.qbo_id && l.state === 'ok') { await promote(c, 'job', key); return l.qbo_id; }
  const jobNo = quote.job_number ?? quote.quote_number;
  const name = jobName(jobNo, loc);
  const label = `Job ${jobNo}`;
  let found = (await findActiveOrInactive(c, 'Customer', 'DisplayName', name)).find((x: any) => x.Job && String(x.ParentRef?.value) === String(parentId));
  let made = false;
  if (found && found.Active === false) found = await update(c, 'Customer', found.Id, { Active: true }, true);
  if (!found) { found = await create(c, 'Customer', jobBody(parentId, jobNo, loc, c.settings.test_mode), requestId('jb', key, hashOf(name))); made = true; }
  await saveLink(c, 'job', key, { qbo_id: found.Id, sync_token: found.SyncToken, state: 'ok', last_error: null, tries: 0, label, test: made && !!c.settings.test_mode, last_synced_at: new Date().toISOString() });
  if (made) c.sent.push(label);
  await log(c, 'job', 'ok', `${made ? 'Made' : 'Found'} ${label} (${name})`, 'job', key, found.Id);
  return found.Id;
}

async function ensureItem(c: Ctx, name: string): Promise<string> {
  const key = itemKey(name);
  const l = c.links.get(lk('item', key));
  if (l?.qbo_id && l.state === 'ok') { await promote(c, 'item', key); return l.qbo_id; }
  if (!c.settings.income_account_id) throw new Error('Choose the income account for new items in Settings, QuickBooks first.');
  const clean = cleanName(name, 100);
  let found = (await findActiveOrInactive(c, 'Item', 'Name', clean))[0];
  let made = false;
  if (found && found.Active === false) found = await update(c, 'Item', found.Id, { Active: true }, true);
  if (!found) { found = await create(c, 'Item', itemBody(clean, c.settings.income_account_id, c.settings.test_mode), requestId('it', hashOf(key), '')); made = true; }
  await saveLink(c, 'item', key, { qbo_id: found.Id, sync_token: found.SyncToken, state: 'ok', last_error: null, tries: 0, label: `Item ${clean}`, test: made && !!c.settings.test_mode, last_synced_at: new Date().toISOString() });
  if (made) c.sent.push(`Item ${clean}`);
  return found.Id;
}

async function itemsFor(c: Ctx, lines: any[], isStage: boolean) {
  const ids = new Map<string, string>();
  for (const l of lines) {
    if (!cleanName(l.name)) continue;
    const name = itemNameForLine(l, isStage);
    if (!ids.has(itemKey(name))) ids.set(itemKey(name), await ensureItem(c, name));
  }
  return (k: string) => ids.get(k);
}

type World = { quotes: Map<string, any>; contacts: Map<string, any>; locations: Map<string, any>; lines: Map<string, any[]> };

/** Customer (and job) for an invoice: its contact, else its quote's contact. */
async function customerFor(c: Ctx, w: World, inv: any): Promise<{ customerId: string; jobNumber: number | null }> {
  const quote = inv.quote_id ? w.quotes.get(inv.quote_id) : null;
  const contactId = inv.contact_id || quote?.contact_id;
  const contact = contactId ? w.contacts.get(contactId) : null;
  if (!contact) throw new Error('No contact on this invoice or its quote, so there is no QuickBooks customer for it.');
  const parent = await ensureCustomer(c, contact);
  if (!quote) return { customerId: parent, jobNumber: null };
  const loc = w.locations.get(quote.location_id || inv.location_id || '') || null;
  const jobId = await ensureJob(c, quote, parent, loc);
  return { customerId: jobId, jobNumber: quote.job_number ?? quote.quote_number };
}

async function syncInvoice(c: Ctx, w: World, inv: any) {
  const key = String(inv.id);
  const label = `INV-${inv.invoice_number}`;
  const link = c.links.get(lk('invoice', key));
  if (!mayTry(c, 'invoice', key)) { c.skipped++; return; }

  if (inv.status === 'void') {
    if (link?.qbo_id && link.state !== 'voided' && link.state !== 'test_removed') await voidInvoice(c, key, label);
    return;
  }
  const lines = w.lines.get(key) || [];
  const ready = invoiceReady(inv, lines, c.settings.start_date);
  if (!ready.send) {
    if (ready.error && !link?.qbo_id) await failLink(c, 'invoice', key, label, new Error(ready.error));
    return;
  }
  try {
    const { customerId, jobNumber } = await customerFor(c, w, inv);
    const itemIdOf = await itemsFor(c, lines, !!inv.stage_id);
    const body = invoiceBody({ inv, lines, customerId, itemIdOf, test: link?.qbo_id ? link.test : !!c.settings.test_mode, jobNumber });
    const hash = hashOf(body);
    let qboId = link?.qbo_id || null;
    if (!(link?.qbo_id && link.sent_hash === hash && link.state === 'ok')) {
      const saved = qboId ? await update(c, 'Invoice', qboId, body) : await create(c, 'Invoice', body, requestId('in', key, hash.slice(0, 8)));
      qboId = saved.Id;
      const crmTotal = round2(inv.total);
      const qbTotal = round2(saved.TotalAmt);
      await saveLink(c, 'invoice', key, { qbo_id: saved.Id, sync_token: saved.SyncToken, sent_hash: hash, state: 'ok', last_error: null, tries: 0, label,
        ...(link?.qbo_id ? {} : { test: !!c.settings.test_mode }), last_synced_at: new Date().toISOString() });
      c.sent.push(label);
      await log(c, 'invoice', 'ok', `${link?.qbo_id ? 'Updated' : 'Sent'} ${label}${crmTotal !== qbTotal ? ` (QuickBooks total ${qbTotal}, CRM ${crmTotal}: rounding)` : ''}`, 'invoice', key, saved.Id);
    }
    await syncPayment(c, inv, customerId, qboId!);
  } catch (e) {
    await failLink(c, 'invoice', key, label, e);
  }
}

async function syncPayment(c: Ctx, inv: any, customerId: string, invoiceQboId: string) {
  const key = String(inv.id);
  const label = `Payment for INV-${inv.invoice_number}`;
  if (!mayTry(c, 'payment', key)) return;
  const plan = paymentPlan(inv);
  if (!plan) return;
  const link = c.links.get(lk('payment', key));
  const body = paymentBody({ inv, plan, customerId, invoiceQboId, stripeAccountId: c.settings.stripe_account_id, test: link?.qbo_id ? link.test : !!c.settings.test_mode });
  const hash = hashOf(body);
  if (link?.qbo_id && link.sent_hash === hash && link.state === 'ok') return;
  try {
    const saved = link?.qbo_id ? await update(c, 'Payment', link.qbo_id, body) : await create(c, 'Payment', body, requestId('pa', key, hash.slice(0, 8)));
    await saveLink(c, 'payment', key, { qbo_id: saved.Id, sync_token: saved.SyncToken, sent_hash: hash, state: 'ok', last_error: null, tries: 0, label,
      ...(link?.qbo_id ? {} : { test: !!c.settings.test_mode }), last_synced_at: new Date().toISOString() });
    c.sent.push(label);
    await log(c, 'payment', 'ok', `${link?.qbo_id ? 'Updated' : 'Sent'} ${label}: ${plan.amount}${plan.viaStripe ? (c.settings.stripe_account_id ? ' to Stripe clearing' : ' (Stripe, to Undeposited Funds: no Stripe account chosen)') : ' to Undeposited Funds'}`, 'payment', key, saved.Id);
  } catch (e) {
    await failLink(c, 'payment', key, label, e);
  }
}

async function voidInvoice(c: Ctx, key: string, label: string) {
  try {
    const pay = c.links.get(lk('payment', key));
    if (pay?.qbo_id && pay.state === 'ok') {
      await operation(c, 'Payment', pay.qbo_id, 'delete');
      await saveLink(c, 'payment', key, { state: 'voided', last_synced_at: new Date().toISOString() });
    }
    const link = c.links.get(lk('invoice', key));
    await operation(c, 'Invoice', link.qbo_id, 'void');
    await saveLink(c, 'invoice', key, { state: 'voided', last_error: null, tries: 0, last_synced_at: new Date().toISOString() });
    c.sent.push(`${label} voided`);
    await log(c, 'invoice', 'ok', `Voided ${label}`, 'invoice', key, link.qbo_id);
  } catch (e) {
    await failLink(c, 'invoice', key, label, e);
  }
}

async function syncCreditNote(c: Ctx, w: World, cn: any, cnLines: any[], inv: any | null) {
  const key = String(cn.id);
  const label = `CN-${cn.credit_number}`;
  if (!mayTry(c, 'credit_note', key)) { c.skipped++; return; }
  const link = c.links.get(lk('credit_note', key));
  if (cn.status === 'void') {
    if (!link?.qbo_id || link.state === 'voided' || link.state === 'test_removed') return;
    try {
      const ap = c.links.get(lk('credit_apply', key));
      if (ap?.qbo_id && ap.state === 'ok') { await operation(c, 'Payment', ap.qbo_id, 'delete'); await saveLink(c, 'credit_apply', key, { state: 'voided' }); }
      await operation(c, 'CreditMemo', link.qbo_id, 'delete');
      await saveLink(c, 'credit_note', key, { state: 'voided', last_error: null, tries: 0, last_synced_at: new Date().toISOString() });
      c.sent.push(`${label} removed`);
      await log(c, 'credit_note', 'ok', `Removed ${label} (void in the CRM)`, 'credit_note', key, link.qbo_id);
    } catch (e) { await failLink(c, 'credit_note', key, label, e); }
    return;
  }
  if (!cnLines.length) return;
  if (inv && inv.issue_date && String(inv.issue_date) < String(c.settings.start_date) && !link) return;
  try {
    const base = inv || { contact_id: cn.contact_id, quote_id: cn.quote_id, location_id: null };
    const { customerId } = await customerFor(c, w, base);
    const itemIdOf = await itemsFor(c, cnLines, false);
    const body = creditMemoBody({ cn, lines: cnLines, customerId, itemIdOf, test: link?.qbo_id ? link.test : !!c.settings.test_mode, invoiceNumber: inv?.invoice_number });
    const hash = hashOf(body);
    let qboId = link?.qbo_id || null;
    if (!(link?.qbo_id && link.sent_hash === hash && link.state === 'ok')) {
      const saved = qboId ? await update(c, 'CreditMemo', qboId, body) : await create(c, 'CreditMemo', body, requestId('cm', key, hash.slice(0, 8)));
      qboId = saved.Id;
      await saveLink(c, 'credit_note', key, { qbo_id: saved.Id, sync_token: saved.SyncToken, sent_hash: hash, state: 'ok', last_error: null, tries: 0, label,
        ...(link?.qbo_id ? {} : { test: !!c.settings.test_mode }), last_synced_at: new Date().toISOString() });
      c.sent.push(label);
      await log(c, 'credit_note', 'ok', `${link?.qbo_id ? 'Updated' : 'Sent'} ${label}`, 'credit_note', key, saved.Id);
    }
    // Apply it to its invoice once, as far as the invoice's open balance allows.
    const invLink = inv ? c.links.get(lk('invoice', String(inv.id))) : null;
    const applied = c.links.get(lk('credit_apply', key));
    if (invLink?.qbo_id && invLink.state === 'ok' && !applied?.qbo_id) {
      const qInv = await readOne(c, 'Invoice', invLink.qbo_id);
      const amount = Math.min(round2(cn.total), round2(qInv?.Balance));
      if (amount > 0) {
        const pay = await create(c, 'Payment', creditApplyBody({ customerId, invoiceQboId: invLink.qbo_id, creditQboId: qboId!, amount, date: cn.issue_date, test: !!c.links.get(lk('credit_note', key))?.test, label: `${label} applied to INV-${inv.invoice_number}` }), requestId('ca', key, ''));
        await saveLink(c, 'credit_apply', key, { qbo_id: pay.Id, sync_token: pay.SyncToken, state: 'ok', label: `${label} applied`, test: !!c.links.get(lk('credit_note', key))?.test, last_synced_at: new Date().toISOString() });
        await log(c, 'credit_apply', 'ok', `Applied ${label} to INV-${inv.invoice_number}: ${amount}`, 'credit_apply', key, pay.Id);
      } else {
        await log(c, 'credit_apply', 'skipped', `${label} left as customer credit: INV-${inv.invoice_number} has nothing left to pay in QuickBooks.`, 'credit_apply', key, null);
      }
    }
  } catch (e) {
    await failLink(c, 'credit_note', key, label, e);
  }
}

async function loadSettings() {
  const { data } = await sb.from('qbo_settings').select('*').eq('id', 1).maybeSingle();
  return data || { id: 1, test_mode: true, auto_sync: true, start_date: new Date().toISOString().slice(0, 10) };
}

async function loadLinks(): Promise<Map<string, any>> {
  const m = new Map<string, any>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('qbo_links').select('*').range(from, from + 999);
    if (error) throw new Error(`Could not read QuickBooks links: ${error.message}`);
    for (const l of data || []) m.set(lk(l.crm_type, l.crm_key), l);
    if (!data || data.length < 1000) break;
  }
  return m;
}

const byId = (rows: any[] | null) => new Map((rows || []).map((r) => [String(r.id), r]));

/**
 * One pass. only: { type, id } to send a single invoice or credit note. The pass lock stops two
 * passes (the timer and a button) making the same record twice.
 */
async function runPass(by: string | null, opts: { only?: { type: string; id: string }; force?: boolean } = {}) {
  const now = new Date();
  const lockUntil = new Date(now.getTime() + 3 * 60 * 1000).toISOString();
  const { data: claimed } = await sb.from('qbo_settings').update({ pass_lock_until: lockUntil })
    .eq('id', 1).or(`pass_lock_until.is.null,pass_lock_until.lt."${now.toISOString()}"`).select('*');
  if (!claimed?.length) return { ok: false, busy: true, message: 'A sync is already running. Try again in a minute.' };
  const settings = claimed[0];
  const result: any = { ok: true, sent: [], errors: [], skipped: 0 };
  try {
    const { token, conn } = await accessFor(sb);
    const c: Ctx = { conn, token, settings, by, started: Date.now(), writes: 0, links: await loadLinks(), sent: [], skipped: 0, errors: [], force: !!opts.force };

    // Invoices: issued from the start date on, plus any already linked (to follow voids and edits).
    let invQ = sb.from('invoices').select('*').neq('status', 'draft');
    if (opts.only?.type === 'invoice') invQ = invQ.eq('id', opts.only.id);
    else if (opts.only) invQ = invQ.eq('id', '00000000-0000-0000-0000-000000000000');
    else invQ = invQ.gte('issue_date', settings.start_date);
    const { data: invs, error: invErr } = await invQ.order('issue_date').limit(1000);
    if (invErr) throw new Error(`Could not read invoices: ${invErr.message}`);
    const invoices = new Map((invs || []).map((i: any) => [String(i.id), i]));
    if (!opts.only) {
      const linkedIds = [...c.links.values()].filter((l) => l.crm_type === 'invoice' && l.qbo_id && !invoices.has(l.crm_key)).map((l) => l.crm_key);
      for (let i = 0; i < linkedIds.length; i += 200) {
        const { data } = await sb.from('invoices').select('*').in('id', linkedIds.slice(i, i + 200));
        for (const r of data || []) invoices.set(String(r.id), r);
      }
    }

    // Credit notes.
    let cnQ = sb.from('credit_notes').select('*');
    if (opts.only?.type === 'credit_note') cnQ = cnQ.eq('id', opts.only.id);
    else if (opts.only) cnQ = cnQ.eq('id', '00000000-0000-0000-0000-000000000000');
    else cnQ = cnQ.gte('issue_date', settings.start_date);
    const { data: cns } = await cnQ.limit(1000);
    for (const cn of cns || []) if (cn.invoice_id && !invoices.has(String(cn.invoice_id))) {
      const { data } = await sb.from('invoices').select('*').eq('id', cn.invoice_id).maybeSingle();
      if (data) invoices.set(String(data.id), data);
    }

    // Contracts signed from the start date on: the customer and job are made even before an invoice.
    let contracts: any[] = [];
    if (!opts.only) {
      const { data } = await sb.from('quotes').select('*').not('job_number', 'is', null).gte('updated_at', settings.start_date).limit(500);
      contracts = data || [];
    }

    const invIds = [...invoices.keys()];
    const quoteIds = new Set<string>([...invoices.values()].map((i: any) => i.quote_id).filter(Boolean));
    for (const q of contracts) quoteIds.add(String(q.id));
    for (const cn of cns || []) if (cn.quote_id) quoteIds.add(String(cn.quote_id));
    const [{ data: lineRows }, { data: quoteRows }, { data: cnLineRows }] = await Promise.all([
      invIds.length ? sb.from('invoice_line_items').select('*').in('invoice_id', invIds) : Promise.resolve({ data: [] }),
      quoteIds.size ? sb.from('quotes').select('*').in('id', [...quoteIds]) : Promise.resolve({ data: [] }),
      (cns || []).length ? sb.from('credit_note_lines').select('*').in('credit_note_id', (cns || []).map((x: any) => x.id)) : Promise.resolve({ data: [] }),
    ]);
    const quotes = byId(quoteRows as any[]);
    const contactIds = new Set<string>();
    const locIds = new Set<string>();
    for (const i of invoices.values()) { if (i.contact_id) contactIds.add(i.contact_id); if (i.location_id) locIds.add(i.location_id); }
    for (const q of quotes.values()) { if (q.contact_id) contactIds.add(q.contact_id); if (q.location_id) locIds.add(q.location_id); }
    for (const cn of cns || []) if (cn.contact_id) contactIds.add(cn.contact_id);
    const [{ data: contactRows }, { data: locRows }] = await Promise.all([
      contactIds.size ? sb.from('contacts').select('id,first_name,last_name,email,phone').in('id', [...contactIds]) : Promise.resolve({ data: [] }),
      locIds.size ? sb.from('locations').select('id,name,address,city,postcode').in('id', [...locIds]) : Promise.resolve({ data: [] }),
    ]);
    const lines = new Map<string, any[]>();
    for (const l of (lineRows as any[]) || []) { const k = String(l.invoice_id); if (!lines.has(k)) lines.set(k, []); lines.get(k)!.push(l); }
    const w: World = { quotes, contacts: byId(contactRows as any[]), locations: byId(locRows as any[]), lines };

    // 1. New contracts: customer + job.
    for (const q of contracts) {
      if (outOfTime(c)) break;
      const contact = q.contact_id ? w.contacts.get(q.contact_id) : null;
      if (!contact || !mayTry(c, 'job', String(q.id))) continue;
      try {
        const parent = await ensureCustomer(c, contact);
        await ensureJob(c, q, parent, w.locations.get(q.location_id || '') || null);
      } catch (e) { await failLink(c, 'job', String(q.id), `Job ${q.job_number}`, e); }
    }
    // 2. Invoices and their payments.
    for (const inv of [...invoices.values()].sort((a, b) => String(a.issue_date).localeCompare(String(b.issue_date)))) {
      if (outOfTime(c)) break;
      await syncInvoice(c, w, inv);
    }
    // 3. Credit notes.
    const cnLines = new Map<string, any[]>();
    for (const l of (cnLineRows as any[]) || []) { const k = String(l.credit_note_id); if (!cnLines.has(k)) cnLines.set(k, []); cnLines.get(k)!.push(l); }
    for (const cn of cns || []) {
      if (outOfTime(c)) break;
      await syncCreditNote(c, w, cn, cnLines.get(String(cn.id)) || [], cn.invoice_id ? invoices.get(String(cn.invoice_id)) || null : null);
    }
    // 4. Invoices deleted in the CRM: void them in QuickBooks.
    if (!opts.only) {
      const gone = [...c.links.values()].filter((l) => l.crm_type === 'invoice' && l.qbo_id && l.state === 'ok' && !invoices.has(l.crm_key));
      if (gone.length) {
        const { data: still } = await sb.from('invoices').select('id').in('id', gone.map((g) => g.crm_key));
        const exists = new Set((still || []).map((r: any) => String(r.id)));
        for (const g of gone) {
          if (outOfTime(c)) break;
          if (!exists.has(g.crm_key)) await voidInvoice(c, g.crm_key, `${g.label || 'Invoice'} (deleted in the CRM)`);
        }
      }
    }

    result.sent = c.sent; result.errors = c.errors; result.skipped = c.skipped; result.writes = c.writes;
    result.partial = outOfTime(c);
  } catch (e) {
    result.ok = false;
    result.errors.push((e as Error).message);
    result.reconnect = e instanceof QboError ? e.reconnect : false;
    await log(null, 'pass', 'error', (e as Error).message);
  } finally {
    await sb.from('qbo_settings').update({ pass_lock_until: null, last_pass_at: new Date().toISOString(), last_pass_result: { ...result, sent: result.sent.slice(0, 50), errors: result.errors.slice(0, 50) } }).eq('id', 1);
  }
  return result;
}

// ── Test records ─────────────────────────────────────────────────────────────
async function deleteTestRecords(by: string | null) {
  const now = new Date();
  const { data: claimed } = await sb.from('qbo_settings').update({ pass_lock_until: new Date(now.getTime() + 3 * 60 * 1000).toISOString() })
    .eq('id', 1).or(`pass_lock_until.is.null,pass_lock_until.lt."${now.toISOString()}"`).select('*');
  if (!claimed?.length) return { ok: false, busy: true, message: 'A sync is running. Try again in a minute.' };
  const out = { ok: true, deleted: 0, inactive: 0, errors: [] as string[], left: 0 };
  try {
    const { token, conn } = await accessFor(sb);
    const links = await loadLinks();
    const c: Ctx = { conn, token, settings: claimed[0], by, started: Date.now(), writes: 0, links, sent: [], skipped: 0, errors: [], force: true };
    const plan = cleanupPlan([...links.values()]);
    for (const l of plan.deletes) {
      if (Date.now() - c.started > PASS_MS) break;
      const entity = QBO_ENTITY[l.crm_type as keyof typeof QBO_ENTITY];
      try {
        if (l.state !== 'voided') await operation(c, entity, l.qbo_id, 'delete');
        else {
          // A voided invoice is still a record: delete it too. A deleted credit memo or payment is already gone.
          if (entity === 'Invoice') await operation(c, entity, l.qbo_id, 'delete');
        }
        await sb.from('qbo_links').update({ state: 'test_removed', last_error: null, updated_at: new Date().toISOString() }).eq('id', l.id);
        await log(c, 'test_cleanup', 'ok', `Deleted test ${entity} ${l.label || l.qbo_id}`, l.crm_type, l.crm_key, l.qbo_id);
        out.deleted++;
      } catch (e) {
        const gone = e instanceof QboError && (e.code === '610' || e.code === '2500' || /deleted|not found/i.test(e.message));
        if (gone) { await sb.from('qbo_links').update({ state: 'test_removed' }).eq('id', l.id); out.deleted++; continue; }
        out.errors.push(`${l.label || l.qbo_id}: ${(e as Error).message}`);
        await log(c, 'test_cleanup', 'error', `${l.label || l.qbo_id}: ${(e as Error).message}`, l.crm_type, l.crm_key, l.qbo_id);
      }
    }
    if (!out.errors.length) {
      for (const l of plan.deactivate) {
        if (Date.now() - c.started > PASS_MS) break;
        const entity = QBO_ENTITY[l.crm_type as keyof typeof QBO_ENTITY];
        try {
          await update(c, entity, l.qbo_id, { Active: false }, true);
          // QuickBooks cannot delete customers or items, only make them inactive. The link goes, so a
          // real record later finds this one (inactive) and makes it active again instead of a duplicate.
          await sb.from('qbo_links').delete().eq('id', l.id);
          await log(c, 'test_cleanup', 'ok', `Made test ${entity} ${l.label || l.qbo_id} inactive`, l.crm_type, l.crm_key, l.qbo_id);
          out.inactive++;
        } catch (e) {
          out.errors.push(`${l.label || l.qbo_id}: ${(e as Error).message}`);
          await log(c, 'test_cleanup', 'error', `${l.label || l.qbo_id}: ${(e as Error).message}`, l.crm_type, l.crm_key, l.qbo_id);
        }
      }
    }
    out.left = testSummary([...(await loadLinks()).values()]).count;
    out.ok = !out.errors.length;
  } catch (e) {
    out.ok = false; out.errors.push((e as Error).message);
  } finally {
    await sb.from('qbo_settings').update({ pass_lock_until: null }).eq('id', 1);
  }
  return out;
}

// ── Requests ─────────────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }
  const action = String(body.action || 'cron');

  try {
    const { data: hasConn } = await sb.from('qbo_connection').select('id').eq('id', 1).maybeSingle();

    if (action === 'cron') {
      const settings = await loadSettings();
      if (!hasConn || !settings.auto_sync) return json({ ok: true, skipped: true });
      // A pass at most every 2 minutes from the timer, whoever calls it.
      if (settings.last_pass_at && Date.now() - new Date(settings.last_pass_at).getTime() < 120_000) return json({ ok: true, skipped: true });
      return json(await runPass(null));
    }

    const who = await caller(req);
    if (!who) return json({ error: 'Unauthorized' }, 401);
    const isOwner = who.role === 'owner';
    const canSend = isOwner || who.role === 'editor';
    if (!canSend) return json({ error: 'Only owners and editors can use QuickBooks.' }, 403);

    if (action === 'status') {
      const settings = await loadSettings();
      const links = [...(await loadLinks()).values()];
      const { data: recent } = await sb.from('qbo_sync_log').select('at,kind,outcome,message').order('at', { ascending: false }).limit(30);
      return json({
        connected: !!hasConn,
        settings: {
          income_account_id: settings.income_account_id, income_account_name: settings.income_account_name,
          stripe_account_id: settings.stripe_account_id, stripe_account_name: settings.stripe_account_name,
          auto_sync: settings.auto_sync, test_mode: settings.test_mode, start_date: settings.start_date,
          last_pass_at: settings.last_pass_at, last_pass_result: settings.last_pass_result,
        },
        counts: {
          sent: links.filter((l) => l.qbo_id && l.state === 'ok').length,
          invoices: links.filter((l) => l.crm_type === 'invoice' && l.qbo_id && l.state === 'ok').length,
        },
        errors: links.filter((l) => l.state === 'error').map((l) => ({ id: l.id, type: l.crm_type, label: l.label, error: l.last_error, tries: l.tries, at: l.updated_at, stopped: l.tries >= MAX_TRIES })),
        test: testSummary(links),
        recent: recent || [],
        isOwner,
      });
    }

    if (!hasConn) return json({ error: 'Connect QuickBooks first.' }, 400);

    if (action === 'sync_now') return json(await runPass(who.userId));

    if (action === 'sync_one') {
      const type = body.type === 'credit_note' ? 'credit_note' : 'invoice';
      if (!body.id) return json({ error: 'id required' }, 400);
      return json(await runPass(who.userId, { only: { type, id: String(body.id) }, force: !!body.force && isOwner }));
    }

    if (!isOwner) return json({ error: 'Only owners can change QuickBooks settings.' }, 403);

    if (action === 'retry') {
      if (body.linkId) await sb.from('qbo_links').update({ tries: 0 }).eq('id', String(body.linkId));
      else await sb.from('qbo_links').update({ tries: 0 }).eq('state', 'error');
      return json(await runPass(who.userId));
    }

    if (action === 'accounts') {
      const { token, conn } = await accessFor(sb);
      const rows = await qboQueryAll(conn, token, 'Account', "Active = true");
      const slim = (a: any) => ({ id: a.Id, name: a.FullyQualifiedName || a.Name, type: a.AccountType, sub: a.AccountSubType });
      return json({
        income: rows.filter((a: any) => a.AccountType === 'Income').map(slim),
        clearing: rows.filter((a: any) => ['Bank', 'Other Current Asset'].includes(a.AccountType)).map(slim),
      });
    }

    if (action === 'make_stripe_account') {
      const { token, conn } = await accessFor(sb);
      const name = 'Stripe Clearing';
      let acct = (await qboQueryAll(conn, token, 'Account', `Name = '${qboEsc(name)}'`))[0];
      if (!acct) acct = (await qboApi(conn, token, '/account', { method: 'POST', body: { Name: name, AccountType: 'Other Current Asset', AccountSubType: 'OtherCurrentAssets', Description: 'Stripe payments waiting to be paid out to the bank (PSC CRM)' }, requestId: 'acct-stripe-clearing' })).Account;
      await sb.from('qbo_settings').update({ stripe_account_id: acct.Id, stripe_account_name: acct.Name, updated_at: new Date().toISOString() }).eq('id', 1);
      await log(null, 'settings', 'ok', `Stripe payments go to ${acct.Name}`);
      return json({ ok: true, id: acct.Id, name: acct.Name });
    }

    if (action === 'settings') {
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if ('income_account_id' in body) { patch.income_account_id = body.income_account_id || null; patch.income_account_name = body.income_account_name || null; }
      if ('stripe_account_id' in body) { patch.stripe_account_id = body.stripe_account_id || null; patch.stripe_account_name = body.stripe_account_name || null; }
      if ('auto_sync' in body) patch.auto_sync = !!body.auto_sync;
      if ('test_mode' in body) patch.test_mode = !!body.test_mode;
      if ('start_date' in body && /^\d{4}-\d{2}-\d{2}$/.test(String(body.start_date))) patch.start_date = body.start_date;
      const { error } = await sb.from('qbo_settings').update(patch).eq('id', 1);
      if (error) return json({ error: error.message }, 400);
      await log(null, 'settings', 'ok', `Settings changed: ${Object.keys(patch).filter((k) => k !== 'updated_at').join(', ')}`);
      return json({ ok: true });
    }

    if (action === 'sync_products') {
      const settings = await loadSettings();
      const { token, conn } = await accessFor(sb);
      const c: Ctx = { conn, token, settings, by: who.userId, started: Date.now(), writes: 0, links: await loadLinks(), sent: [], skipped: 0, errors: [], force: false };
      const [{ data: qp }, { data: pr }] = await Promise.all([
        sb.from('quote_config_products').select('name').eq('active', true),
        sb.from('products').select('name').eq('active', true),
      ]);
      const names = [...new Set([STAGE_ITEM, ...(qp || []).map((p: any) => p.name), ...(pr || []).map((p: any) => p.name)].map((n) => cleanName(n, 100)).filter(Boolean))];
      let done = 0;
      for (const n of names) {
        if (Date.now() - c.started > PASS_MS) break;
        try { await ensureItem(c, n); done++; } catch (e) { c.errors.push(`${n}: ${(e as Error).message}`); }
      }
      return json({ ok: !c.errors.length, items: done, of: names.length, made: c.sent, errors: c.errors });
    }

    if (action === 'delete_test_records') return json(await deleteTestRecords(who.userId));

    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    const q = e instanceof QboError ? e : null;
    return json({ error: (e as Error).message || 'QuickBooks request failed', reconnect: q?.reconnect || false }, q?.status && q.status < 500 ? q.status : 500);
  }
});
