// supabase/functions/qbo-sync/index.ts
//
// PSC CRM to QuickBooks Online, slice 1 (0.10.1). The CRM is the master; QuickBooks gets:
//   new contract      -> Customer (found by email, else by name + same email, else made) + the job
//                        as a sub customer
//   items             -> Service items, made when first needed (or all at once: sync_products)
//   invoices          -> Invoice on the job, kept in step (sparse updates) when the CRM invoice changes
//   credit notes      -> CreditMemo, applied to its invoice BEFORE that invoice's payments are sent
//   money received    -> one Payment per money event (invoice_payments row), dated the day it came in
//                        (California), Stripe to the Stripe clearing account, others to Undeposited Funds
//   void in the CRM   -> void in QuickBooks. A real invoice with money on it in QuickBooks is NOT voided
//                        and its payments are never deleted: a "needs a person" item is raised instead.
// Rules and record shapes: _shared/qboSyncPlan.js.
//
// POST { action }:
//   cron                       pg_cron every 15 minutes, with the x-cron-secret header; runs a pass when auto sync is on
//   status                     owners + editors: settings, last pass, errors, needs a person, test records
//   sync_now                   owners + editors: a pass now
//   sync_one  { type, id, force }  owners + editors: one invoice or credit note now (after a save)
//   retry     { linkId }       owners: clear the tries on a failed record, then a pass
//   resolve   { logId }        owners: mark a "needs a person" item done
//   settings  { ... }          owners: accounts, auto sync, test mode, start date
//   accounts                   owners: QuickBooks accounts to choose from
//   make_stripe_account        owners: find or make "Stripe Clearing" (Other Current Asset) and choose it
//   sync_products              owners: every active product as a QuickBooks item
//   delete_test_records        owners: remove every record sent in test mode
//   make_fee_account           owners: find or make "Stripe Fees" (Expense) and choose it
//
// Slice 2 (0.11.0), on every full pass (rules: _shared/qboCostsPayouts.js):
//   job costs back    bills, expenses and vendor credits on a CRM job come back to qbo_job_costs
//   Stripe payouts    each paid payout becomes one QuickBooks Deposit: payments out of Stripe
//                     Clearing, fees as cash back to the fees account, total = what reached the bank
// Deploy with --no-verify-jwt (the timer has no login; every action checks its caller or the secret).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { accessFor, qboApi, qboQueryAll, QboError } from '../_shared/qbo.ts';
import {
  STAGE_ITEM, round2, cleanName, qboEsc, personName, jobName, customerBody, jobBody, itemBody,
  itemNameForLine, itemKey, invoiceReady, invoiceBody, paymentEvents, paymentBody, creditMemoBody,
  creditApplyBody, hashOf, requestId, cleanupPlan, testSummary, QBO_ENTITY, matchCustomer, suffixedName,
  marker, adoptByMarker, laDate, paymentHash, TEST_MARK,
} from '../_shared/qboSyncPlan.js';
import { COST_ENTITIES, costRows, cdcChanges, costsMode, readPayout, payoutPlan, depositBody, payoutDate, waitedTooLong, handDeposit } from '../_shared/qboCostsPayouts.js';

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const sb = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { autoRefreshToken: false, persistSession: false } });

const MAX_TRIES = 10;
const PASS_MS = 110_000;
const MAX_WRITES = 60;
const CHUNK = 200;

async function caller(req: Request): Promise<{ userId: string; role: string } | null> {
  const token = (req.headers.get('Authorization') || '').replace('Bearer ', '').trim();
  if (!token || token === Deno.env.get('SUPABASE_ANON_KEY')) return null;
  const { data: { user } } = await sb.auth.getUser(token);
  if (!user) return null;
  const { data: prof } = await sb.from('profiles').select('role').eq('id', user.id).maybeSingle();
  return { userId: user.id, role: prof?.role || 'viewer' };
}

/** A database reply, or a thrown error: a pass never carries on with half the facts. */
function must<T>(r: { data: T; error: any }, what: string): T {
  if (r.error) throw new Error(`Could not read ${what}: ${r.error.message}`);
  return r.data;
}
/** Rows whose col is in ids, 200 ids a query. extra adds filters. */
async function inChunks(table: string, cols: string, col: string, ids: string[], what: string, extra?: (q: any) => any): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    let q = sb.from(table).select(cols).in(col, ids.slice(i, i + CHUNK));
    if (extra) q = extra(q);
    out.push(...(must(await q, what) as any[] || []));
  }
  return out;
}
/** Every row of a query, 1,000 a page (at most 10 pages). */
async function pages(build: () => any, what: string): Promise<any[]> {
  const out: any[] = [];
  for (let p = 0; p < 10; p++) {
    const rows = must(await build().range(p * 1000, p * 1000 + 999), what) as any[] || [];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

const lower = (entity: string) => entity.toLowerCase();

// ── One pass ─────────────────────────────────────────────────────────────────
type Ctx = {
  conn: any; token: string; settings: any; by: string | null; started: number; writes: number;
  links: Map<string, any>; sent: string[]; skipped: number; errors: string[]; attention: string[]; force: boolean;
};
const lk = (type: string, key: string) => `${type}|${key}`;
const outOfTime = (c: Ctx) => Date.now() - c.started > PASS_MS || c.writes >= MAX_WRITES;
const childrenOf = (c: Ctx, type: string, parentKey: string) =>
  [...c.links.values()].filter((l) => l.crm_type === type && String(l.parent_key) === String(parentKey) && l.qbo_id && l.state !== 'voided' && l.state !== 'test_removed');

async function log(c: Ctx | null, kind: string, outcome: 'ok' | 'error' | 'skipped', message: string, crmType?: string | null, crmKey?: string | null, qboId?: string | null, tid?: string | null) {
  const { error } = await sb.from('qbo_sync_log').insert({ kind, outcome, message: message.slice(0, 2000), crm_type: crmType || null, crm_key: crmKey || null, qbo_id: qboId || null, tid: tid || null, by_user: c?.by || null });
  if (error) console.warn('[qbo-sync] log', error.message);
}

/** Something a person must do in QuickBooks. Raised once until someone presses Done. */
async function attention(c: Ctx, crmType: string, crmKey: string, message: string, qboId: string | null = null) {
  c.attention.push(message);
  const { data: open } = await sb.from('qbo_sync_log').select('id').eq('outcome', 'attention').eq('crm_key', crmKey).eq('message', message.slice(0, 2000)).is('resolved_at', null).limit(1);
  if (open?.length) return;
  const { error } = await sb.from('qbo_sync_log').insert({ kind: crmType, outcome: 'attention', message: message.slice(0, 2000), crm_type: crmType, crm_key: crmKey, qbo_id: qboId, by_user: c.by });
  if (error) console.warn('[qbo-sync] attention', error.message);
}

async function saveLink(c: Ctx, type: string, key: string, patch: Record<string, unknown>) {
  const prev = c.links.get(lk(type, key));
  const row = { crm_type: type, crm_key: key, qbo_type: QBO_ENTITY[type as keyof typeof QBO_ENTITY], realm_id: c.conn.realm_id, ...(prev ? { id: prev.id } : {}), ...patch, updated_at: new Date().toISOString() };
  const { data, error } = await sb.from('qbo_links').upsert(row, { onConflict: 'crm_type,crm_key' }).select('*').single();
  if (error) throw new Error(`Could not save the QuickBooks link: ${error.message}`);
  c.links.set(lk(type, key), data);
  return data;
}

async function failLink(c: Ctx, type: string, key: string, label: string, e: unknown, parentKey: string | null = null) {
  const msg = (e as Error)?.message || String(e);
  const prev = c.links.get(lk(type, key));
  c.errors.push(`${label}: ${msg}`);
  try {
    // state 'error' with a QuickBooks id means "sent before, the last change failed": the next pass sends it again.
    await saveLink(c, type, key, { state: 'error', last_error: msg, tries: (prev?.tries || 0) + 1, label, ...(parentKey ? { parent_key: parentKey } : {}) });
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

/**
 * Make a record. adopt: a query for rows that may already be it (a create whose reply was lost);
 * the one carrying our marker is used instead of making a second.
 */
async function create(c: Ctx, entity: string, body: unknown, rid: string, adopt?: { where: string; mark: string }) {
  if (adopt) {
    try {
      const test = String((body as any)?.PrivateNote || '').startsWith(TEST_MARK);
      const found = adoptByMarker(await qboQueryAll(c.conn, c.token, entity, adopt.where), adopt.mark, { test });
      if (found) return found;
    } catch (e) { console.warn('[qbo-sync] adopt query', entity, (e as Error).message); }
  }
  c.writes++;
  const r = await qboApi(c.conn, c.token, `/${lower(entity)}`, { method: 'POST', body, requestId: rid });
  return r[entity];
}
async function readOne(c: Ctx, entity: string, id: string) {
  const r = await qboApi(c.conn, c.token, `/${lower(entity)}/${encodeURIComponent(id)}`);
  return r[entity];
}
/** A sparse update: only the fields sent change, anything set in QuickBooks alone is kept. */
async function update(c: Ctx, entity: string, id: string, body: Record<string, unknown>) {
  const cur = await readOne(c, entity, id);
  c.writes++;
  const r = await qboApi(c.conn, c.token, `/${lower(entity)}`, { method: 'POST', body: { ...body, Id: id, SyncToken: cur.SyncToken, sparse: true } });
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

const anyActive = (field: string, value: string) => `${field} = '${qboEsc(value)}' and Active in (true, false)`;

async function ensureCustomer(c: Ctx, contact: any): Promise<string> {
  const key = String(contact.id);
  const l = c.links.get(lk('customer', key));
  if (l?.qbo_id && l.state === 'ok') { await promote(c, 'customer', key); return l.qbo_id; }
  let byEmail: any[] = [];
  if (contact.email) {
    try { byEmail = await qboQueryAll(c.conn, c.token, 'Customer', `PrimaryEmailAddr = '${qboEsc(String(contact.email).trim())}'`); }
    catch { /* email search refused: name rules below still keep different people apart */ }
  }
  const byName = await qboQueryAll(c.conn, c.token, 'Customer', anyActive('DisplayName', personName(contact)));
  let { match, name } = matchCustomer(contact, byEmail, byName) as any;
  if (!match && name !== personName(contact)) {
    // A second person with the same name: this contact may already have its suffixed customer.
    match = (await qboQueryAll(c.conn, c.token, 'Customer', anyActive('DisplayName', name))).find((x: any) => !x.Job) || null;
  }
  let made = false;
  if (match && match.Active === false) match = await update(c, 'Customer', match.Id, { Active: true });
  if (!match) {
    try { match = await create(c, 'Customer', customerBody(contact, c.settings.test_mode, name), requestId('cu', key, c.settings.cleanup_gen)); }
    catch (e) {
      if (!(e instanceof QboError && e.code === '6240')) throw e;
      // The name is taken (by another customer, a vendor or an employee): use the suffixed name.
      name = suffixedName(personName(contact), contact.id);
      match = await create(c, 'Customer', customerBody(contact, c.settings.test_mode, name), requestId('cu2', key, c.settings.cleanup_gen));
    }
    made = true;
  }
  const label = `Customer ${match.DisplayName || name}`;
  await saveLink(c, 'customer', key, { qbo_id: match.Id, sync_token: match.SyncToken, state: 'ok', last_error: null, tries: 0, label, test: made && !!c.settings.test_mode, last_synced_at: new Date().toISOString() });
  if (made) c.sent.push(label);
  await log(c, 'customer', 'ok', `${made ? 'Made' : 'Found'} ${label}`, 'customer', key, match.Id);
  return match.Id;
}

async function ensureJob(c: Ctx, quote: any, parentId: string, loc: any): Promise<string> {
  const key = String(quote.id);
  const l = c.links.get(lk('job', key));
  if (l?.qbo_id && l.state === 'ok') { await promote(c, 'job', key); return l.qbo_id; }
  const jobNo = quote.job_number ?? quote.quote_number;
  const name = jobName(jobNo, loc);
  const label = `Job ${jobNo}`;
  let found = (await qboQueryAll(c.conn, c.token, 'Customer', anyActive('DisplayName', name))).find((x: any) => x.Job && String(x.ParentRef?.value) === String(parentId));
  let made = false;
  if (found && found.Active === false) found = await update(c, 'Customer', found.Id, { Active: true });
  if (!found) { found = await create(c, 'Customer', jobBody(parentId, jobNo, loc, c.settings.test_mode), requestId('jb', key, c.settings.cleanup_gen)); made = true; }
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
  let found = (await qboQueryAll(c.conn, c.token, 'Item', anyActive('Name', clean)))[0];
  let made = false;
  if (found && found.Active === false) found = await update(c, 'Item', found.Id, { Active: true });
  if (!found) { found = await create(c, 'Item', itemBody(clean, c.settings.income_account_id, c.settings.test_mode), requestId('it', hashOf(key), c.settings.cleanup_gen)); made = true; }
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

type World = {
  quotes: Map<string, any>; contacts: Map<string, any>; locations: Map<string, any>; lines: Map<string, any[]>;
  payments: Map<string, any[]>; creditsByInvoice: Map<string, any[]>; cnLines: Map<string, any[]>; doneCredits: Set<string>;
};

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
    if (link?.qbo_id && link.state !== 'voided' && link.state !== 'test_removed') await voidInvoice(c, key, label, 'void in the CRM');
    return;
  }
  const lines = w.lines.get(key) || [];
  const ready = invoiceReady(inv, lines, c.settings.start_date);
  if (!ready.send) {
    if (ready.error) await failLink(c, 'invoice', key, label, new Error(ready.error));
    return;
  }
  try {
    const { customerId, jobNumber } = await customerFor(c, w, inv);
    const itemIdOf = await itemsFor(c, lines, !!inv.stage_id);
    const test = link?.qbo_id ? !!link.test : !!c.settings.test_mode;
    const body = invoiceBody({ inv, lines, customerId, itemIdOf, test, jobNumber });
    const hash = hashOf(body);
    let qboId = link?.qbo_id || null;
    if (!(link?.qbo_id && link.sent_hash === hash && link.state === 'ok')) {
      const saved = qboId ? await update(c, 'Invoice', qboId, body)
        : await create(c, 'Invoice', body, requestId('in', key, c.settings.cleanup_gen), { where: `DocNumber = '${qboEsc(body.DocNumber)}'`, mark: marker('inv', key) });
      qboId = saved.Id;
      await saveLink(c, 'invoice', key, { qbo_id: saved.Id, sync_token: saved.SyncToken, sent_hash: hash, state: 'ok', last_error: null, tries: 0, label, test, last_synced_at: new Date().toISOString() });
      c.sent.push(label);
      const crmTotal = round2(inv.total), qbTotal = round2(saved.TotalAmt);
      await log(c, 'invoice', 'ok', `${link?.qbo_id ? 'Updated' : 'Sent'} ${label}`, 'invoice', key, saved.Id);
      if (Math.abs(crmTotal - qbTotal) > 0.011) {
        await attention(c, 'invoice', key, `${label}: QuickBooks totals it ${qbTotal.toFixed(2)} but the CRM says ${crmTotal.toFixed(2)}. Check the invoice in QuickBooks (tax or a line set there?).`, saved.Id);
      }
    }
    // Credits first, so payments land on what is really owed.
    for (const cn of w.creditsByInvoice.get(key) || []) {
      if (outOfTime(c)) return;
      await syncCreditNote(c, w, cn, inv);
    }
    await syncPayments(c, w, inv, customerId, qboId!, test);
  } catch (e) {
    await failLink(c, 'invoice', key, label, e);
  }
}

async function syncPayments(c: Ctx, w: World, inv: any, customerId: string, invoiceQboId: string, test: boolean) {
  const invKey = String(inv.id);
  const events = paymentEvents(inv, w.payments.get(invKey) || []);
  if (events.length && !(round2(inv.amount_paid) > 0)) {
    // Money recorded, but the invoice now says nothing is paid: a person decides what happened.
    await attention(c, 'invoice', invKey, `INV-${inv.invoice_number} was paid but is now marked unpaid in the CRM. Check whether the money was refunded; QuickBooks still shows it as paid.`);
    return;
  }
  for (const ev of events) {
    if (outOfTime(c)) return;
    const key = ev.key;
    const label = `Payment ${ev.amount.toFixed(2)} on INV-${inv.invoice_number}`;
    if (!mayTry(c, 'payment', key)) continue;
    const link = c.links.get(lk('payment', key));
    const hash = paymentHash(ev, invoiceQboId);
    if (link?.qbo_id && link.state !== 'voided' && link.state !== 'test_removed') {
      // A sent Payment is fixed: it may already be in a bank deposit. Never rewritten by the CRM.
      if (link.sent_hash !== hash) {
        await attention(c, 'payment', key, `${label}: the CRM now shows a different amount, date or invoice than the payment sent to QuickBooks. Check it in QuickBooks by hand.`, link.qbo_id);
      }
      continue;
    }
    const body = paymentBody({ inv, ev, customerId, invoiceQboId, stripeAccountId: c.settings.stripe_account_id, test });
    try {
      const saved = await create(c, 'Payment', body, requestId('pa', key, c.settings.cleanup_gen), { where: `CustomerRef = '${qboEsc(customerId)}' and TxnDate = '${ev.date}'`, mark: marker('pay', key) });
      await saveLink(c, 'payment', key, { qbo_id: saved.Id, sync_token: saved.SyncToken, sent_hash: hash, state: 'ok', last_error: null, tries: 0, label, test, parent_key: invKey, last_synced_at: new Date().toISOString() });
      c.sent.push(label);
      await log(c, 'payment', 'ok', `Sent ${label} (${ev.date})${ev.viaStripe ? (c.settings.stripe_account_id ? ' to Stripe clearing' : ' (Stripe, to Undeposited Funds: no Stripe account chosen)') : ' to Undeposited Funds'}`, 'payment', key, saved.Id);
    } catch (e) {
      await failLink(c, 'payment', key, label, e, invKey);
    }
  }
  // Money in QuickBooks the CRM no longer shows (the invoice went back to unpaid): a person decides.
  const keys = new Set(events.map((e) => e.key));
  for (const p of childrenOf(c, 'payment', invKey)) {
    if (!keys.has(String(p.crm_key))) {
      await attention(c, 'payment', String(p.crm_key), `INV-${inv.invoice_number}: QuickBooks has a payment (${p.label || p.qbo_id}) the CRM no longer shows. If the money was refunded, record the refund in QuickBooks.`, p.qbo_id);
    }
  }
}

async function voidInvoice(c: Ctx, key: string, label: string, why: string) {
  const link = c.links.get(lk('invoice', key));
  if (!link?.qbo_id) return;
  try {
    const pays = childrenOf(c, 'payment', key);
    const applies = childrenOf(c, 'credit_apply', key);
    if (!link.test && pays.length) {
      // Real money is never deleted by the CRM.
      await attention(c, 'invoice', key, `${label} is ${why}, but QuickBooks has ${pays.length} payment${pays.length === 1 ? '' : 's'} on it. Refund or move ${pays.length === 1 ? 'it' : 'them'} in QuickBooks, then void the invoice there.`, link.qbo_id);
      return;
    }
    // Test records go entirely. For a real invoice only the $0 credit applies go (they move no
    // money); the credit memo stays as credit on the customer's account.
    for (const p of [...(link.test ? pays : []), ...applies]) {
      await operation(c, 'Payment', p.qbo_id, 'delete');
      await saveLink(c, p.crm_type, String(p.crm_key), { state: 'voided', last_synced_at: new Date().toISOString() });
    }
    if (!link.test && applies.length) {
      await attention(c, 'invoice', key, `${label} is ${why}: its credit note${applies.length === 1 ? ' is' : 's are'} now unapplied credit on the customer in QuickBooks. Use or remove ${applies.length === 1 ? 'it' : 'them'} there.`, link.qbo_id);
    }
    await operation(c, 'Invoice', link.qbo_id, 'void');
    await saveLink(c, 'invoice', key, { state: 'voided', last_error: null, tries: 0, last_synced_at: new Date().toISOString() });
    c.sent.push(`${label} voided`);
    await log(c, 'invoice', 'ok', `Voided ${label} (${why})`, 'invoice', key, link.qbo_id);
  } catch (e) {
    await failLink(c, 'invoice', key, label, e);
  }
}

async function syncCreditNote(c: Ctx, w: World, cn: any, inv: any | null) {
  const key = String(cn.id);
  if (w.doneCredits.has(key)) return;
  w.doneCredits.add(key);
  const label = `CN-${cn.credit_number}`;
  const invKey = inv ? String(inv.id) : (cn.invoice_id ? String(cn.invoice_id) : null);
  if (!mayTry(c, 'credit_note', key)) { c.skipped++; return; }
  const link = c.links.get(lk('credit_note', key));
  const invLink = invKey ? c.links.get(lk('invoice', invKey)) : null;
  if (cn.status === 'void') {
    if (!link?.qbo_id || link.state === 'voided' || link.state === 'test_removed') return;
    try {
      // The $0 apply moves no money: it goes first, then the credit memo itself.
      const ap = c.links.get(lk('credit_apply', key));
      if (ap?.qbo_id && ap.state === 'ok') { await operation(c, 'Payment', ap.qbo_id, 'delete'); await saveLink(c, 'credit_apply', key, { state: 'voided' }); }
      await operation(c, 'CreditMemo', link.qbo_id, 'delete');
      await saveLink(c, 'credit_note', key, { state: 'voided', last_error: null, tries: 0, last_synced_at: new Date().toISOString() });
      c.sent.push(`${label} removed`);
      await log(c, 'credit_note', 'ok', `Removed ${label} (void in the CRM)`, 'credit_note', key, link.qbo_id);
    } catch (e) { await failLink(c, 'credit_note', key, label, e, invKey); }
    return;
  }
  const cnLines = w.cnLines.get(key) || [];
  if (!cnLines.length) return;
  // A credit note follows its invoice: not before the invoice is in QuickBooks.
  if (inv && !(invLink?.qbo_id && invLink.state === 'ok')) return;
  try {
    const base = inv || { contact_id: cn.contact_id, quote_id: cn.quote_id, location_id: null };
    const { customerId } = await customerFor(c, w, base);
    const itemIdOf = await itemsFor(c, cnLines, false);
    const test = link?.qbo_id ? !!link.test : (invLink ? !!invLink.test : !!c.settings.test_mode);
    const body = creditMemoBody({ cn, lines: cnLines, customerId, itemIdOf, test, invoiceNumber: inv?.invoice_number });
    const hash = hashOf(body);
    let qboId = link?.qbo_id || null;
    if (!(link?.qbo_id && link.sent_hash === hash && link.state === 'ok')) {
      const saved = qboId ? await update(c, 'CreditMemo', qboId, body)
        : await create(c, 'CreditMemo', body, requestId('cm', key, c.settings.cleanup_gen), { where: `DocNumber = '${qboEsc(body.DocNumber)}'`, mark: marker('cn', key) });
      qboId = saved.Id;
      await saveLink(c, 'credit_note', key, { qbo_id: saved.Id, sync_token: saved.SyncToken, sent_hash: hash, state: 'ok', last_error: null, tries: 0, label, test, parent_key: invKey, last_synced_at: new Date().toISOString() });
      c.sent.push(label);
      await log(c, 'credit_note', 'ok', `${link?.qbo_id ? 'Updated' : 'Sent'} ${label}`, 'credit_note', key, saved.Id);
    }
    // Apply it to its invoice once, as far as the invoice's open balance allows.
    const applied = c.links.get(lk('credit_apply', key));
    if (inv && invLink?.qbo_id && !(applied?.qbo_id && applied.state === 'ok')) {
      const qInv = await readOne(c, 'Invoice', invLink.qbo_id);
      const amount = Math.min(round2(cn.total), round2(qInv?.Balance));
      if (amount > 0) {
        const date = laDate(cn.issue_date);
        const pay = await create(c, 'Payment', creditApplyBody({ customerId, invoiceQboId: invLink.qbo_id, creditQboId: qboId!, amount, date, test, label: `${label} applied to INV-${inv.invoice_number}`, key }),
          requestId('ca', key, c.settings.cleanup_gen), { where: `CustomerRef = '${qboEsc(customerId)}' and TxnDate = '${date}'`, mark: marker('ca', key) });
        await saveLink(c, 'credit_apply', key, { qbo_id: pay.Id, sync_token: pay.SyncToken, state: 'ok', label: `${label} applied`, test, parent_key: invKey, last_synced_at: new Date().toISOString() });
        await log(c, 'credit_apply', 'ok', `Applied ${label} to INV-${inv.invoice_number}: ${amount}`, 'credit_apply', key, pay.Id);
      } else {
        await attention(c, 'credit_note', key, `${label} is customer credit in QuickBooks: INV-${inv.invoice_number} had nothing left to pay. Refund it or use it on another invoice there.`, qboId);
      }
    }
  } catch (e) {
    await failLink(c, 'credit_note', key, label, e, invKey);
  }
}

async function loadSettings() {
  const r = await sb.from('qbo_settings').select('*').eq('id', 1).maybeSingle();
  return must(r, 'QuickBooks settings') || { id: 1, test_mode: true, auto_sync: false, start_date: new Date().toISOString().slice(0, 10) };
}

async function loadLinks(): Promise<Map<string, any>> {
  const m = new Map<string, any>();
  for (const l of await pages(() => sb.from('qbo_links').select('*').order('created_at'), 'QuickBooks links')) m.set(lk(l.crm_type, l.crm_key), l);
  return m;
}

const byId = (rows: any[] | null) => new Map((rows || []).map((r) => [String(r.id), r]));
const group = (rows: any[], col: string) => {
  const m = new Map<string, any[]>();
  for (const r of rows || []) { const k = String(r[col]); if (!m.has(k)) m.set(k, []); m.get(k)!.push(r); }
  return m;
};

/** Take the pass lock (3 minutes). Returns the settings row and the lock stamp, or null when busy. */
async function takeLock() {
  const now = new Date();
  const until = new Date(now.getTime() + 3 * 60 * 1000).toISOString();
  const { data, error } = await sb.from('qbo_settings').update({ pass_lock_until: until })
    .eq('id', 1).or(`pass_lock_until.is.null,pass_lock_until.lt."${now.toISOString()}"`).select('*');
  if (error) throw new Error(`Could not take the sync lock: ${error.message}`);
  return data?.length ? { settings: data[0], until } : null;
}
/** Let go of the lock only if it is still ours (a slow pass must not free a newer pass's lock). */
const releaseLock = (until: string, extra: Record<string, unknown> = {}) =>
  sb.from('qbo_settings').update({ pass_lock_until: null, ...extra }).eq('id', 1).eq('pass_lock_until', until);

/**
 * One pass. only: { type, id } to send a single invoice or credit note. The pass lock stops two
 * passes (the timer and a button) making the same record twice.
 */
async function runPass(by: string | null, opts: { only?: { type: string; id: string }; force?: boolean } = {}) {
  const lock = await takeLock();
  if (!lock) return { ok: false, busy: true, message: 'A sync is already running. Try again in a minute.' };
  const settings = lock.settings;
  const result: any = { ok: true, sent: [], errors: [], attention: [], skipped: 0 };
  try {
    const { token, conn } = await accessFor(sb);
    const links = await loadLinks();
    const foreign = [...links.values()].filter((l) => l.qbo_id && l.realm_id && l.realm_id !== conn.realm_id).length;
    if (foreign) throw new Error(`${foreign} CRM records are linked to a different QuickBooks company. Nothing was sent. Reconnect that company, or an owner clears the links first.`);
    const c: Ctx = { conn, token, settings, by, started: Date.now(), writes: 0, links, sent: [], skipped: 0, errors: [], attention: [], force: !!opts.force };
    const nil = '00000000-0000-0000-0000-000000000000';

    // Invoices: issued from the start date on (newest first), plus linked ones changed since the last pass.
    const invoices = new Map<string, any>();
    if (opts.only?.type === 'invoice') {
      for (const r of must(await sb.from('invoices').select('*').eq('id', opts.only.id), 'the invoice') as any[] || []) invoices.set(String(r.id), r);
    } else if (!opts.only) {
      for (const r of await pages(() => sb.from('invoices').select('*').neq('status', 'draft').gte('issue_date', settings.start_date).order('issue_date', { ascending: false }).order('id'), 'invoices')) invoices.set(String(r.id), r);
      const since = new Date(new Date(settings.last_pass_at || 0).getTime() - 10 * 60 * 1000).toISOString();
      const outside = [...links.values()].filter((l) => l.crm_type === 'invoice' && l.qbo_id && !invoices.has(l.crm_key)).map((l) => String(l.crm_key));
      for (const r of await inChunks('invoices', '*', 'id', outside, 'linked invoices', (q) => q.gte('updated_at', since))) invoices.set(String(r.id), r);
    }

    // Credit notes: from the start date on, and any on the invoices above.
    const cnMap = new Map<string, any>();
    if (opts.only?.type === 'credit_note') {
      for (const r of must(await sb.from('credit_notes').select('*').eq('id', opts.only.id), 'the credit note') as any[] || []) cnMap.set(String(r.id), r);
      const invId = [...cnMap.values()][0]?.invoice_id;
      if (invId) for (const r of must(await sb.from('invoices').select('*').eq('id', invId), 'its invoice') as any[] || []) invoices.set(String(r.id), r);
    } else if (!opts.only) {
      for (const r of await pages(() => sb.from('credit_notes').select('*').gte('issue_date', settings.start_date).order('credit_number'), 'credit notes')) cnMap.set(String(r.id), r);
    }
    const invIds = [...invoices.keys()];
    for (const r of await inChunks('credit_notes', '*', 'invoice_id', invIds.length ? invIds : [nil], 'credit notes')) cnMap.set(String(r.id), r);
    const cns = [...cnMap.values()].sort((a, b) => a.credit_number - b.credit_number);

    // Contracts signed or accepted from the start date on: the customer and job are made before any invoice.
    const contracts = opts.only ? [] : await pages(() => sb.from('quotes').select('*').not('job_number', 'is', null)
      .or(`signed_at.gte."${settings.start_date}",and(signed_at.is.null,accepted_at.gte."${settings.start_date}")`).order('job_number'), 'contracts');

    const quoteIds = new Set<string>([...invoices.values()].map((i: any) => i.quote_id).filter(Boolean));
    for (const q of contracts) quoteIds.add(String(q.id));
    for (const cn of cns) if (cn.quote_id) quoteIds.add(String(cn.quote_id));
    const [lineRows, quoteRows, cnLineRows, payRows] = await Promise.all([
      inChunks('invoice_line_items', '*', 'invoice_id', invIds, 'invoice lines'),
      inChunks('quotes', '*', 'id', [...quoteIds], 'quotes'),
      inChunks('credit_note_lines', '*', 'credit_note_id', cns.map((x: any) => String(x.id)), 'credit note lines'),
      inChunks('invoice_payments', '*', 'invoice_id', invIds, 'payments'),
    ]);
    const quotes = byId(quoteRows);
    const contactIds = new Set<string>();
    const locIds = new Set<string>();
    for (const i of invoices.values()) { if (i.contact_id) contactIds.add(i.contact_id); if (i.location_id) locIds.add(i.location_id); }
    for (const q of quotes.values()) { if (q.contact_id) contactIds.add(q.contact_id); if (q.location_id) locIds.add(q.location_id); }
    for (const cn of cns) if (cn.contact_id) contactIds.add(cn.contact_id);
    const [contactRows, locRows] = await Promise.all([
      inChunks('contacts', 'id,first_name,last_name,email,phone', 'id', [...contactIds], 'contacts'),
      inChunks('locations', 'id,name,address,city,postcode', 'id', [...locIds], 'locations'),
    ]);
    const w: World = {
      quotes, contacts: byId(contactRows), locations: byId(locRows), lines: group(lineRows, 'invoice_id'),
      payments: group(payRows, 'invoice_id'), creditsByInvoice: group(cns.filter((x: any) => x.invoice_id), 'invoice_id'),
      cnLines: group(cnLineRows, 'credit_note_id'), doneCredits: new Set(),
    };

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
    // 2. Invoices, each with its credit notes and then its payments. Oldest first, so numbers go in order.
    for (const inv of [...invoices.values()].sort((a, b) => String(a.issue_date).localeCompare(String(b.issue_date)) || a.invoice_number - b.invoice_number)) {
      if (outOfTime(c)) break;
      await syncInvoice(c, w, inv);
    }
    // 3. Credit notes not reached through an invoice (an invoice outside the window, or none).
    for (const cn of cns) {
      if (outOfTime(c)) break;
      await syncCreditNote(c, w, cn, cn.invoice_id ? invoices.get(String(cn.invoice_id)) || null : null);
    }
    // 4. Invoices deleted in the CRM: void them in QuickBooks, only once their absence is certain.
    if (!opts.only && !outOfTime(c)) {
      const linked = [...c.links.values()].filter((l) => l.crm_type === 'invoice' && l.qbo_id && l.state === 'ok' && !invoices.has(l.crm_key));
      if (linked.length) {
        const still = await inChunks('invoices', 'id', 'id', linked.map((g) => String(g.crm_key)), 'invoices to check');
        const exists = new Set(still.map((r: any) => String(r.id)));
        for (const g of linked) {
          if (outOfTime(c)) break;
          if (!exists.has(String(g.crm_key))) await voidInvoice(c, String(g.crm_key), g.label || 'Invoice', 'deleted in the CRM');
        }
      }
    }

    // 5. Job costs back from QuickBooks. 6. Stripe payouts to QuickBooks deposits.
    // A full cost reload needs about 40 seconds: left for the next pass when time is short.
    if (!opts.only && !outOfTime(c) && (costsMode(c.settings) === 'cdc' || Date.now() - c.started < PASS_MS - 40_000)) {
      try { result.costs = await pullCosts(c); }
      catch (e) { c.errors.push(`Job costs: ${(e as Error).message}`); await log(c, 'costs', 'error', `Job costs: ${(e as Error).message}`); }
    }
    if (!opts.only && !outOfTime(c)) {
      try { result.payouts = await syncPayouts(c); }
      catch (e) { c.errors.push(`Stripe payouts: ${(e as Error).message}`); await log(c, 'payout', 'error', `Stripe payouts: ${(e as Error).message}`); }
    }

    Object.assign(result, { sent: c.sent, errors: c.errors, attention: c.attention, skipped: c.skipped, writes: c.writes, partial: outOfTime(c) });
  } catch (e) {
    result.ok = false;
    result.errors.push((e as Error).message);
    result.reconnect = e instanceof QboError ? e.reconnect : false;
    await log(null, 'pass', 'error', (e as Error).message);
  } finally {
    await releaseLock(lock.until, { last_pass_at: new Date().toISOString(), last_pass_result: { ...result, sent: result.sent.slice(0, 50), errors: result.errors.slice(0, 50), attention: result.attention.slice(0, 50) } });
  }
  return result;
}

// ── Job costs back ───────────────────────────────────────────────────────────
/** quote id of a linked job, by its QuickBooks customer id. */
function jobLookup(c: Ctx) {
  const m = new Map<string, string>();
  for (const l of c.links.values()) if (l.crm_type === 'job' && l.qbo_id && l.state === 'ok') m.set(String(l.qbo_id), String(l.crm_key));
  return (id: string) => m.get(String(id)) || null;
}

/** Replace the cost rows of one QuickBooks transaction. */
async function putCostTxn(entity: string, id: string, rows: any[]) {
  const del = await sb.from('qbo_job_costs').delete().eq('qbo_type', entity).eq('qbo_txn_id', id);
  if (del.error) throw new Error(`Could not clear costs: ${del.error.message}`);
  if (!rows.length) return;
  const ins = await sb.from('qbo_job_costs').insert(rows.map((r) => ({ ...r, updated_at: new Date().toISOString() })));
  if (ins.error) throw new Error(`Could not save costs: ${ins.error.message}`);
}

/**
 * Costs on CRM jobs, read from QuickBooks. Every 15 minutes the change feed (what changed since the
 * last read, deletes included); once a day a full reload, which also picks up costs put on a job
 * before the CRM knew the job.
 */
async function pullCosts(c: Ctx) {
  const jobOf = jobLookup(c);
  const started = new Date().toISOString();
  const mode = costsMode(c.settings);
  let changed = 0;
  if (mode === 'full') {
    if (![...c.links.values()].some((l) => l.crm_type === 'job' && l.qbo_id && l.state === 'ok')) {
      await sb.from('qbo_settings').update({ costs_since: started, costs_full_at: started }).eq('id', 1);
      return { mode, changed: 0 };
    }
    // Costs can be dated before the sync start date (materials bought early): go back 6 months.
    const from = new Date(new Date(c.settings.start_date || started).getTime() - 183 * 86400000).toISOString().slice(0, 10);
    const rows: any[] = [];
    for (const entity of COST_ENTITIES) {
      const txns = await qboQueryAll(c.conn, c.token, entity, `TxnDate >= '${from}'`);
      // qboQueryAll stops at 5,000: never treat a cut short list as the whole truth.
      if (txns.length >= 5000) throw new Error(`QuickBooks has 5,000 or more ${entity} records since ${from}; the full cost reload stopped so no costs are lost. Tell support.`);
      for (const txn of txns) rows.push(...costRows(entity, txn, jobOf));
    }
    // Write every row stamped with this reload, then drop rows not stamped (gone from QuickBooks).
    // A failure part way keeps the old rows: nothing is emptied first.
    for (let i = 0; i < rows.length; i += 500) {
      const up = await sb.from('qbo_job_costs').upsert(rows.slice(i, i + 500).map((r) => ({ ...r, updated_at: started })), { onConflict: 'qbo_type,qbo_txn_id,line_id' });
      if (up.error) throw new Error(`Could not save costs: ${up.error.message}`);
    }
    const del = await sb.from('qbo_job_costs').delete().lt('updated_at', started);
    if (del.error) throw new Error(`Could not clear old costs: ${del.error.message}`);
    changed = rows.length;
    await sb.from('qbo_settings').update({ costs_since: started, costs_full_at: started }).eq('id', 1);
  } else {
    // 5 minutes of overlap: QuickBooks stamps a change a little before it shows in the feed.
    const since = new Date(new Date(c.settings.costs_since).getTime() - 5 * 60 * 1000).toISOString();
    const reply = await qboApi(c.conn, c.token, '/cdc', { params: { entities: COST_ENTITIES.join(','), changedSince: since } });
    for (const ch of cdcChanges(reply, jobOf)) {
      await putCostTxn(ch.entity, ch.id, ch.deleted ? [] : ch.rows);
      changed++;
    }
    await sb.from('qbo_settings').update({ costs_since: started }).eq('id', 1);
  }
  if (changed) await log(c, 'costs', 'ok', mode === 'full' ? `Job costs reloaded: ${changed} cost lines on CRM jobs` : `Job costs: ${changed} QuickBooks transactions changed`);
  return { mode, changed };
}

// ── Stripe payouts ───────────────────────────────────────────────────────────
/** What is in Stripe Clearing now: card money not yet paid out to the bank. null when unknown. */
async function clearingBalance(settings: any) {
  if (!settings?.stripe_account_id) return null;
  try {
    const { token, conn } = await accessFor(sb);
    const a = (await qboApi(conn, token, `/account/${encodeURIComponent(settings.stripe_account_id)}`)).Account;
    return { name: a?.Name || settings.stripe_account_name, balance: round2(a?.CurrentBalance) };
  } catch { return null; }
}
async function stripeKey(): Promise<string | null> {
  const { data } = await sb.from('stripe_connection').select('secret_key').eq('id', 1).maybeSingle();
  return (data as any)?.secret_key || Deno.env.get('STRIPE_SECRET_KEY') || null;
}
async function stripeGet(key: string, path: string, params: Record<string, string | string[]>) {
  const u = new URL(`https://api.stripe.com/v1${path}`);
  for (const [k, v] of Object.entries(params)) for (const x of Array.isArray(v) ? v : [v]) u.searchParams.append(k, x);
  const res = await fetch(u.toString(), { headers: { Authorization: `Bearer ${key}` } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Stripe answered ${res.status}: ${j?.error?.message || 'no reason given'}`);
  return j;
}
/** Every row of a Stripe list (at most 10 pages of 100). */
async function stripeAll(key: string, path: string, params: Record<string, string | string[]>) {
  const out: any[] = [];
  let after: string | null = null;
  for (let p = 0; p < 10; p++) {
    const j = await stripeGet(key, path, { ...params, limit: '100', ...(after ? { starting_after: after } : {}) });
    out.push(...(j.data || []));
    if (!j.has_more || !j.data?.length) break;
    after = j.data[j.data.length - 1].id;
  }
  return out;
}

/**
 * Paid Stripe payouts from the sync start date on, each as one QuickBooks Deposit once every card
 * payment in it is in QuickBooks. Needs the Stripe Clearing, bank and fees accounts chosen.
 */
async function syncPayouts(c: Ctx) {
  const s = c.settings;
  if (!s.stripe_account_id || !s.bank_account_id || !s.fee_account_id) return { skipped: 'accounts not chosen' };
  const key = await stripeKey();
  if (!key) return { skipped: 'Stripe not connected' };
  const fromUnix = Math.floor(new Date(`${s.start_date}T00:00:00Z`).getTime() / 1000);
  const payouts = await stripeAll(key, '/payouts', { status: 'paid', 'arrival_date[gte]': String(fromUnix) });
  if (!payouts.length) return { payouts: 0 };
  const known = new Map<string, any>();
  for (const r of await inChunks('stripe_payouts', '*', 'id', payouts.map((p: any) => String(p.id)), 'payouts')) known.set(String(r.id), r);

  // Card money the CRM has, by payment intent: the invoice payment rows and older invoices.
  const sentByPi = async (pis: string[]) => {
    const map = new Map<string, any>();
    const rows = await inChunks('invoice_payments', 'id,invoice_id,amount,stripe_ref,overpaid', 'stripe_ref', pis, 'Stripe payments');
    const legacy = await inChunks('invoices', 'id,invoice_number,stripe_payment_intent,issue_date,status', 'stripe_payment_intent', pis, 'Stripe invoices');
    const invIds = [...new Set([...rows.map((r: any) => r.invoice_id), ...legacy.map((r: any) => r.id)].filter(Boolean).map(String))];
    const invs = byId(await inChunks('invoices', 'id,invoice_number,issue_date,status', 'id', invIds.length ? invIds : ['00000000-0000-0000-0000-000000000000'], 'invoices'));
    // What the CRM sent for this money, 'waiting' while it is still on its way to QuickBooks, or
    // null when it never will be (invoice before the start date, void, overpaid, or stopped
    // failing): a person records that payout.
    const state = (inv: any, linkKey: string, amount: number | null, overpaid = false) => {
      const l = c.links.get(lk('payment', linkKey));
      if (l?.qbo_id && l.state === 'ok') return { label: `INV-${inv?.invoice_number ?? '?'} card payment`, test: !!l.test, ...(amount !== null ? { amount } : {}) };
      if (overpaid || !inv || inv.status === 'void' || String(inv.issue_date || '') < String(s.start_date)) return null;
      if (l?.state === 'error' && l.tries >= MAX_TRIES) return null;
      return 'waiting';
    };
    for (const r of rows) map.set(String(r.stripe_ref), state(invs.get(String(r.invoice_id)), String(r.id), round2(r.amount), !!r.overpaid));
    for (const inv of legacy) {
      if (map.has(String(inv.stripe_payment_intent))) continue;
      const l = c.links.get(lk('payment', `legacy-${inv.id}`));
      // The legacy payment's amount is the leftover on the invoice: compare it with what was sent.
      map.set(String(inv.stripe_payment_intent), state(inv, `legacy-${inv.id}`, l?.label ? Number(String(l.label).match(/Payment ([\d.]+)/)?.[1] ?? NaN) || null : null));
    }
    return (pi: string) => (map.has(pi) ? map.get(pi) : null);
  };

  let done = 0, waiting = 0, attn = 0;
  for (const p of payouts.sort((a: any, b: any) => a.arrival_date - b.arrival_date)) {
    if (outOfTime(c)) break;
    const id = String(p.id);
    const link = c.links.get(lk('deposit', id));
    if (link?.qbo_id && link.state === 'ok') continue;
    const prev = known.get(id);
    if (prev?.state === 'done' || prev?.state === 'by_hand') continue;
    if (!mayTry(c, 'deposit', id)) continue;
    const label = `Stripe payout ${round2(p.amount / 100).toFixed(2)} on ${payoutDate(p)}`;
    try {
      const txns = await stripeAll(key, '/balance_transactions', { payout: id, 'expand[]': 'data.source' });
      const read = readPayout(p, txns);
      const lookup = await sentByPi(read.charges.map((x) => x.pi).filter(Boolean) as string[]);
      const plan: any = payoutPlan(p, read, lookup);
      const row: any = { id, arrival_date: payoutDate(p), amount: read.net, gross: read.gross, fees: read.fees, payments: read.charges.length, updated_at: new Date().toISOString() };
      if (plan.state === 'waiting' && waitedTooLong(prev?.created_at)) {
        plan.state = 'attention';
        plan.why = `has waited over 3 days: ${plan.why}. Check the payments under "Not sent", or record this payout in QuickBooks by hand.`;
      }
      if (plan.state === 'ready') {
        // Someone already entered this payout's deposit in QuickBooks: never a second one.
        const sameDay = await qboQueryAll(c.conn, c.token, 'Deposit', `TxnDate = '${payoutDate(p)}'`);
        const hand = handDeposit(sameDay, { bankAccountId: s.bank_account_id, date: payoutDate(p), amount: read.net, mark: marker('po', id) });
        if (hand) { plan.state = 'attention'; plan.why = `looks already entered in QuickBooks by hand (deposit ${hand.Id} for the same amount that day), so the CRM made nothing. Press Done if that is this payout.`; }
      }
      if (plan.state !== 'ready') {
        await sb.from('stripe_payouts').upsert({ ...row, state: plan.state, message: `${label} ${plan.why}` });
        if (plan.state === 'attention') { attn++; await attention(c, 'payout', id, `${label} ${plan.why}`); } else waiting++;
        continue;
      }
      const body = depositBody({ payout: p, plan, read, bankAccountId: s.bank_account_id, clearingAccountId: s.stripe_account_id, feeAccountId: s.fee_account_id });
      const saved = await create(c, 'Deposit', body, requestId('po', id, s.cleanup_gen), { where: `TxnDate = '${body.TxnDate}'`, mark: marker('po', id) });
      if (Math.abs(round2(saved.TotalAmt) - read.net) > 0.009) {
        await attention(c, 'payout', id, `${label}: QuickBooks totals the deposit ${round2(saved.TotalAmt).toFixed(2)}, not ${read.net.toFixed(2)}. Check it in QuickBooks.`, saved.Id);
      }
      await saveLink(c, 'deposit', id, { qbo_id: saved.Id, sync_token: saved.SyncToken, state: 'ok', last_error: null, tries: 0, label, test: plan.test, last_synced_at: new Date().toISOString() });
      await sb.from('stripe_payouts').upsert({ ...row, state: 'done', message: null, qbo_id: saved.Id, test: plan.test, lines: plan.lines });
      c.sent.push(label);
      done++;
      await log(c, 'payout', 'ok', `${label}: deposit made (${plan.lines.length} payments ${read.gross.toFixed(2)}, fees ${read.fees.toFixed(2)})`, 'deposit', id, saved.Id);
    } catch (e) {
      await failLink(c, 'deposit', id, label, e);
    }
  }
  return { payouts: payouts.length, done, waiting, attention: attn };
}

// ── Test records ─────────────────────────────────────────────────────────────
async function deleteTestRecords(by: string | null) {
  const lock = await takeLock();
  if (!lock) return { ok: false, busy: true, message: 'A sync is running. Try again in a minute.' };
  const out = { ok: true, deleted: 0, inactive: 0, blocked: [] as string[], errors: [] as string[], stillLive: [] as string[], left: 0 };
  try {
    const { token, conn } = await accessFor(sb);
    const links = await loadLinks();
    const c: Ctx = { conn, token, settings: lock.settings, by, started: Date.now(), writes: 0, links, sent: [], skipped: 0, errors: [], attention: [], force: true };
    const plan = cleanupPlan([...links.values()]);
    for (const l of plan.blocked) {
      out.blocked.push(l.label || l.qbo_id);
      await attention(c, l.crm_type, String(l.crm_key), `${l.label || 'A test record'} was not deleted: a real record in QuickBooks hangs off it. Sort it out in QuickBooks by hand.`, l.qbo_id);
    }
    for (const l of plan.deletes) {
      if (Date.now() - c.started > PASS_MS) break;
      const entity = QBO_ENTITY[l.crm_type as keyof typeof QBO_ENTITY];
      try {
        // A voided invoice is still a record, so it is deleted too. A voided payment or credit memo is already gone.
        if (l.state !== 'voided' || entity === 'Invoice') await operation(c, entity, l.qbo_id, 'delete');
        out.deleted++;
      } catch (e) {
        const gone = e instanceof QboError && (e.code === '610' || e.code === '2500' || /deleted|not found/i.test(e.message));
        if (!gone) {
          out.errors.push(`${l.label || l.qbo_id}: ${(e as Error).message}`);
          await log(c, 'test_cleanup', 'error', `${l.label || l.qbo_id}: ${(e as Error).message}`, l.crm_type, l.crm_key, l.qbo_id);
          continue;
        }
        out.deleted++;
      }
      // The link goes: the CRM record is sent again (as real once test mode is off) unless it is voided or deleted in the CRM.
      const del = await sb.from('qbo_links').delete().eq('id', l.id);
      if (del.error) out.errors.push(`${l.label}: ${del.error.message}`);
      // A test payout is looked at again (as real) at the next sync.
      if (l.crm_type === 'deposit') await sb.from('stripe_payouts').delete().eq('id', String(l.crm_key));
      await log(c, 'test_cleanup', 'ok', `Deleted test ${entity} ${l.label || l.qbo_id}`, l.crm_type, l.crm_key, l.qbo_id);
    }
    // New generation: from now on every create is a new request to Intuit, so a real record is
    // never answered with the deleted test record it replaced.
    if (plan.deletes.length) {
      const g = await sb.from('qbo_settings').update({ cleanup_gen: (Number(lock.settings.cleanup_gen) || 0) + 1 }).eq('id', 1);
      if (g.error) out.errors.push(`Could not move to a new generation: ${g.error.message}`);
    }
    if (!out.errors.length) {
      for (const l of plan.deactivate) {
        if (Date.now() - c.started > PASS_MS) break;
        const entity = QBO_ENTITY[l.crm_type as keyof typeof QBO_ENTITY];
        try {
          await update(c, entity, l.qbo_id, { Active: false });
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
    // Test invoices still live in the CRM will be sent again: say which, so they are voided there.
    const invKeys = plan.deletes.filter((l) => l.crm_type === 'invoice').map((l) => String(l.crm_key));
    if (invKeys.length) {
      const live = await inChunks('invoices', 'id,invoice_number,status', 'id', invKeys, 'test invoices');
      out.stillLive = live.filter((r: any) => r.status !== 'void' && r.status !== 'draft').map((r: any) => `INV-${r.invoice_number}`);
    }
    out.left = testSummary([...(await loadLinks()).values()]).count;
    out.ok = !out.errors.length;
  } catch (e) {
    out.ok = false; out.errors.push((e as Error).message);
  } finally {
    await releaseLock(lock.until);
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
    const hasConn = must(await sb.from('qbo_connection').select('id').eq('id', 1).maybeSingle(), 'the QuickBooks connection');

    if (action === 'cron') {
      const secret = must(await sb.from('server_settings').select('value').eq('key', 'qbo_cron_secret').maybeSingle(), 'the timer secret') as any;
      if (!secret?.value || req.headers.get('x-cron-secret') !== secret.value) return json({ error: 'Unauthorized' }, 401);
      const settings = await loadSettings();
      if (!hasConn || !settings.auto_sync) return json({ ok: true, skipped: true });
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
      const recent = must(await sb.from('qbo_sync_log').select('at,kind,outcome,message').order('at', { ascending: false }).limit(30), 'recent activity');
      const todo = must(await sb.from('qbo_sync_log').select('id,at,message').eq('outcome', 'attention').is('resolved_at', null).order('at', { ascending: false }).limit(100), 'items for a person');
      return json({
        connected: !!hasConn,
        settings: {
          income_account_id: settings.income_account_id, income_account_name: settings.income_account_name,
          stripe_account_id: settings.stripe_account_id, stripe_account_name: settings.stripe_account_name,
          bank_account_id: settings.bank_account_id, bank_account_name: settings.bank_account_name,
          fee_account_id: settings.fee_account_id, fee_account_name: settings.fee_account_name,
          auto_sync: settings.auto_sync, test_mode: settings.test_mode, start_date: settings.start_date,
          last_pass_at: settings.last_pass_at, last_pass_result: settings.last_pass_result,
        },
        counts: { invoices: links.filter((l) => l.crm_type === 'invoice' && l.qbo_id && l.state === 'ok').length },
        payouts: (await sb.from('stripe_payouts').select('id,arrival_date,amount,gross,fees,payments,state,message,test').order('arrival_date', { ascending: false }).limit(20)).data || [],
        costs: { lines: (await sb.from('qbo_job_costs').select('id', { count: 'exact', head: true })).count || 0, since: settings.costs_since },
        clearing: await clearingBalance(settings),
        errors: links.filter((l) => l.state === 'error').map((l) => ({ id: l.id, type: l.crm_type, label: l.label, error: l.last_error, tries: l.tries, at: l.updated_at, stopped: l.tries >= MAX_TRIES })),
        attention: todo || [],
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
      const settings = await loadSettings();
      if (!settings.auto_sync && !body.manual) return json({ ok: true, skipped: true, why: 'auto sync is off' });
      return json(await runPass(who.userId, { only: { type, id: String(body.id) }, force: !!body.force && isOwner }));
    }

    if (!isOwner) return json({ error: 'Only owners can change QuickBooks settings.' }, 403);

    if (action === 'retry') {
      const r = body.linkId ? await sb.from('qbo_links').update({ tries: 0 }).eq('id', String(body.linkId)) : await sb.from('qbo_links').update({ tries: 0 }).eq('state', 'error');
      if (r.error) return json({ error: r.error.message }, 400);
      return json(await runPass(who.userId));
    }

    if (action === 'resolve') {
      const r = await sb.from('qbo_sync_log').update({ resolved_at: new Date().toISOString(), resolved_by: who.userId }).eq('id', Number(body.logId)).eq('outcome', 'attention').select('crm_type,crm_key');
      if (r.error) return json({ error: r.error.message }, 400);
      // Done on a payout means a person recorded it in QuickBooks: the CRM never makes its deposit.
      const row = (r.data as any[])?.[0];
      if (row?.crm_type === 'payout' && row.crm_key) {
        const u = await sb.from('stripe_payouts').update({ state: 'by_hand', updated_at: new Date().toISOString() }).eq('id', String(row.crm_key)).neq('state', 'done');
        if (u.error) return json({ error: u.error.message }, 400);
      }
      return json({ ok: true });
    }

    if (action === 'accounts') {
      const { token, conn } = await accessFor(sb);
      const rows = await qboQueryAll(conn, token, 'Account', 'Active = true');
      const slim = (a: any) => ({ id: a.Id, name: a.FullyQualifiedName || a.Name, type: a.AccountType, sub: a.AccountSubType });
      return json({
        income: rows.filter((a: any) => a.AccountType === 'Income').map(slim),
        clearing: rows.filter((a: any) => ['Bank', 'Other Current Asset'].includes(a.AccountType)).map(slim),
        bank: rows.filter((a: any) => a.AccountType === 'Bank').map(slim),
        expense: rows.filter((a: any) => ['Expense', 'Other Expense', 'Cost of Goods Sold'].includes(a.AccountType)).map(slim),
      });
    }

    if (action === 'make_stripe_account') {
      const { token, conn } = await accessFor(sb);
      const name = 'Stripe Clearing';
      let acct = (await qboQueryAll(conn, token, 'Account', `Name = '${qboEsc(name)}' and Active in (true, false)`))[0];
      if (acct && acct.Active === false) acct = (await qboApi(conn, token, '/account', { method: 'POST', body: { Id: acct.Id, SyncToken: acct.SyncToken, sparse: true, Active: true } })).Account;
      if (!acct) acct = (await qboApi(conn, token, '/account', { method: 'POST', body: { Name: name, AccountType: 'Other Current Asset', AccountSubType: 'OtherCurrentAssets', Description: 'Stripe payments waiting to be paid out to the bank (PSC CRM)' } })).Account;
      const r = await sb.from('qbo_settings').update({ stripe_account_id: acct.Id, stripe_account_name: acct.Name, updated_at: new Date().toISOString() }).eq('id', 1);
      if (r.error) return json({ error: r.error.message }, 400);
      await log(null, 'settings', 'ok', `Stripe payments go to ${acct.Name}`);
      return json({ ok: true, id: acct.Id, name: acct.Name });
    }

    if (action === 'make_fee_account') {
      const { token, conn } = await accessFor(sb);
      const name = 'Stripe Fees';
      let acct = (await qboQueryAll(conn, token, 'Account', `Name = '${qboEsc(name)}' and Active in (true, false)`))[0];
      if (acct && acct.Active === false) acct = (await qboApi(conn, token, '/account', { method: 'POST', body: { Id: acct.Id, SyncToken: acct.SyncToken, sparse: true, Active: true } })).Account;
      if (!acct) acct = (await qboApi(conn, token, '/account', { method: 'POST', body: { Name: name, AccountType: 'Expense', AccountSubType: 'BankCharges', Description: 'Stripe card fees, taken off each payout (PSC CRM)' } })).Account;
      const r = await sb.from('qbo_settings').update({ fee_account_id: acct.Id, fee_account_name: acct.Name, updated_at: new Date().toISOString() }).eq('id', 1);
      if (r.error) return json({ error: r.error.message }, 400);
      await log(null, 'settings', 'ok', `Stripe fees go to ${acct.Name}`);
      return json({ ok: true, id: acct.Id, name: acct.Name });
    }

    if (action === 'settings') {
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if ('income_account_id' in body) { patch.income_account_id = body.income_account_id || null; patch.income_account_name = body.income_account_name || null; }
      if ('stripe_account_id' in body) { patch.stripe_account_id = body.stripe_account_id || null; patch.stripe_account_name = body.stripe_account_name || null; }
      if ('bank_account_id' in body) { patch.bank_account_id = body.bank_account_id || null; patch.bank_account_name = body.bank_account_name || null; }
      if ('fee_account_id' in body) { patch.fee_account_id = body.fee_account_id || null; patch.fee_account_name = body.fee_account_name || null; }
      if ('auto_sync' in body) patch.auto_sync = !!body.auto_sync;
      if ('test_mode' in body) patch.test_mode = !!body.test_mode;
      if ('start_date' in body && /^\d{4}-\d{2}-\d{2}$/.test(String(body.start_date))) patch.start_date = body.start_date;
      const { error } = await sb.from('qbo_settings').update(patch).eq('id', 1);
      if (error) return json({ error: error.message }, 400);
      await log(null, 'settings', 'ok', `Settings changed: ${Object.keys(patch).filter((k) => k !== 'updated_at').map((k) => `${k}=${patch[k]}`).join(', ')}`);
      return json({ ok: true });
    }

    if (action === 'sync_products') {
      const settings = await loadSettings();
      const { token, conn } = await accessFor(sb);
      const c: Ctx = { conn, token, settings, by: who.userId, started: Date.now(), writes: 0, links: await loadLinks(), sent: [], skipped: 0, errors: [], attention: [], force: false };
      const qp = must(await sb.from('quote_config_products').select('name').eq('active', true), 'products') as any[];
      const pr = must(await sb.from('products').select('name').eq('active', true), 'products') as any[];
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
