// supabase/functions/_shared/qboSyncPlan.js
//
// QuickBooks sync for the PSC CRM, slice 1 (0.10.0): the pure rules. No network, no
// database. qbo-sync builds every QuickBooks record from these, and
// src/lib/qboSyncPlan.test.mjs drives them under node --test.
//
// The CRM is the master. What goes to QuickBooks:
//   contact             -> Customer (found by exact name or email first, else made)
//   signed contract     -> a sub customer (Job) under that customer: "Job 1094 12 Elm St, San Mateo"
//   invoice line names  -> Service items (stage invoices all use one item, STAGE_ITEM)
//   sent or paid invoice-> Invoice on the job, DocNumber = the CRM invoice number
//   money received      -> Payment against that invoice (Stripe to the Stripe clearing
//                          account, anything else to Undeposited Funds)
//   credit note         -> CreditMemo on the job, then applied to its invoice with a $0 Payment
// A record is sent again only when what would be sent changes (hashOf). Every record carries a
// marker in its private note ("[crm:inv:<id>]") so a create whose reply was lost is found and
// adopted instead of made twice.

export const TEST_MARK = 'CRM TEST';
export const STAGE_ITEM = 'Contract stage payment';
export const TEST_WARN_DAYS = 3;

export const round2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

/** A name QuickBooks accepts: no colon, tab, new line or double quote; one space between words. */
export function cleanName(s, max = 100) {
  return String(s ?? '').replace(/[:"\t\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

/** A value inside a QuickBooks query string: backslash and single quote escaped. */
export const qboEsc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");

export function personName(contact) {
  const n = cleanName([contact?.first_name, contact?.last_name].filter(Boolean).join(' '));
  if (n) return n;
  if (contact?.email) return cleanName(contact.email);
  return `Customer ${String(contact?.id || '').slice(0, 8)}`.trim();
}

export function addressLine(loc) {
  if (!loc) return '';
  const parts = [loc.address, loc.city].map((p) => cleanName(p, 200)).filter(Boolean);
  // A location named after its address often repeats it in the city field: keep one.
  return [...new Set(parts)].join(', ') || cleanName(loc.name, 200);
}

/** The job's name in QuickBooks: "Job 1094 12 Elm St, San Mateo". */
export function jobName(jobNumber, loc) {
  const addr = addressLine(loc);
  return cleanName(`Job ${jobNumber}${addr ? ` ${addr}` : ''}`, 100);
}

export const note = (test, text) => (test ? `${TEST_MARK} · ${text}` : text).slice(0, 4000);

/** The marker that ties a QuickBooks record to its CRM record. */
export const marker = (kind, id) => `[crm:${kind}:${id}]`;
/**
 * The QuickBooks row carrying this marker, if any (a lost create to adopt). Never a voided row,
 * and when sending for real never a test row (a test record left behind is not the real one).
 */
export function adoptByMarker(rows, mark, { test = false } = {}) {
  return (rows || []).find((r) => {
    const n = String(r?.PrivateNote || '');
    if (!n.includes(mark)) return false;
    if (/\bvoided\b/i.test(n) && !(Number(r.TotalAmt) > 0)) return false;
    if (!test && n.startsWith(TEST_MARK)) return false;
    return true;
  }) || null;
}

/** A date as the calendar day in California (PSC's books), YYYY-MM-DD. */
export function laDate(v) {
  if (!v) return null;
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s.slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

// ── Customers ────────────────────────────────────────────────────────────────
const sameEmail = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
/** A name for a second person with the same name: "John Smith (CRM 1a2b)". */
export const suffixedName = (name, id) => cleanName(`${cleanName(name, 85)} (CRM ${String(id || '').replace(/-/g, '').slice(0, 4)})`, 100);

/**
 * Which QuickBooks customer is this contact? byEmail / byName: Customer rows (jobs are ignored).
 * Email wins. A name match is only the same person when the emails agree (or neither has one);
 * otherwise a new customer is made under a suffixed name.
 */
export function matchCustomer(contact, byEmail, byName) {
  const people = (rows) => (rows || []).filter((r) => !r.Job);
  const e = contact?.email ? people(byEmail).find((r) => sameEmail(r.PrimaryEmailAddr?.Address, contact.email)) : null;
  if (e) return { match: e };
  const n = people(byName)[0];
  if (!n) return { match: null, name: personName(contact) };
  const theirs = n.PrimaryEmailAddr?.Address || '';
  if (sameEmail(theirs, contact?.email)) return { match: n };
  return { match: null, name: suffixedName(personName(contact), contact?.id) };
}

export function customerBody(contact, test, displayName) {
  const b = {
    DisplayName: displayName || personName(contact),
    Notes: note(test, 'From the PSC CRM'),
  };
  if (contact?.first_name) b.GivenName = cleanName(contact.first_name, 100);
  if (contact?.last_name) b.FamilyName = cleanName(contact.last_name, 100);
  if (contact?.email) b.PrimaryEmailAddr = { Address: String(contact.email).trim() };
  if (contact?.phone) b.PrimaryPhone = { FreeFormNumber: String(contact.phone).trim().slice(0, 30) };
  return b;
}

function billAddr(loc) {
  if (!loc) return undefined;
  const a = {};
  if (loc.address) a.Line1 = cleanName(loc.address, 500);
  if (loc.city) a.City = cleanName(loc.city, 255);
  if (loc.postcode) a.PostalCode = cleanName(loc.postcode, 30);
  return Object.keys(a).length ? a : undefined;
}

export function jobBody(parentId, jobNumber, loc, test) {
  const b = {
    DisplayName: jobName(jobNumber, loc),
    Job: true,
    BillWithParent: true,
    ParentRef: { value: String(parentId) },
    Notes: note(test, `PSC CRM job ${jobNumber}`),
  };
  const addr = billAddr(loc);
  if (addr) { b.BillAddr = addr; b.ShipAddr = addr; }
  return b;
}

export function itemBody(name, incomeAccountId, test) {
  return {
    Name: cleanName(name, 100),
    Type: 'Service',
    Taxable: false,
    IncomeAccountRef: { value: String(incomeAccountId) },
    Description: note(test, 'From the PSC CRM').slice(0, 4000),
  };
}

/** The item a line is billed under. Stage invoices all share one item. */
export function itemNameForLine(line, isStage) {
  if (isStage) return STAGE_ITEM;
  return cleanName(line?.name, 100) || 'CRM item';
}
export const itemKey = (name) => cleanName(name, 100).toLowerCase();

/** Is this invoice ready to go? Drafts, old ones, empty ones and taxed ones stay in the CRM. */
export function invoiceReady(inv, lines, startDate) {
  if (!inv) return { send: false, why: 'missing' };
  if (inv.status === 'draft') return { send: false, why: 'draft' };
  if (inv.status === 'void') return { send: false, why: 'void' };
  if (startDate && inv.issue_date && String(inv.issue_date) < String(startDate)) return { send: false, why: 'before_start' };
  const real = realLines(lines);
  if (!real.length) return { send: false, why: 'no_lines' };
  if (round2(inv.tax_amount) > 0 || real.some((l) => Number(l.tax_rate) > 0)) {
    return { send: false, why: 'taxed', error: 'This invoice has sales tax. Sending taxed invoices to QuickBooks is not built yet (PSC charges 0%).' };
  }
  const lt = linesTotal(lines);
  if (inv.total != null && Math.abs(lt - round2(inv.total)) > 0.011) {
    return { send: false, why: 'total_mismatch', error: `The lines add up to ${lt.toFixed(2)} but the invoice total is ${round2(inv.total).toFixed(2)}. Open the invoice and save it, then sync.` };
  }
  return { send: true };
}

/** Quantity as typed: blank means 1, 0 means the line is left out. */
export const lineQty = (l) => (l?.qty === null || l?.qty === undefined || l?.qty === '' ? 1 : Number(l.qty));
const realLines = (lines) => (lines || []).filter((l) => cleanName(l.name) && Number.isFinite(lineQty(l)) && lineQty(l) !== 0);
/** What QuickBooks will total: each line rounded to the cent, then added. */
export const linesTotal = (lines) => round2(realLines(lines).reduce((s, l) => s + round2(lineQty(l) * (Number(l.unit_price) || 0)), 0));

export function salesLines(lines, itemIdOf, isStage) {
  return realLines(lines).sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0)).map((l) => {
    const qty = lineQty(l);
    const unit = Number(l.unit_price) || 0;
    const name = itemNameForLine(l, isStage);
    const desc = isStage ? [l.name, l.description].filter(Boolean).join(' · ') : (l.description || l.name || '');
    return {
      DetailType: 'SalesItemLineDetail',
      Amount: round2(qty * unit),
      Description: String(desc).slice(0, 4000),
      SalesItemLineDetail: { ItemRef: { value: String(itemIdOf(itemKey(name))) }, Qty: qty, UnitPrice: unit, TaxCodeRef: { value: 'NON' } },
    };
  });
}

export const docNumber = (prefix, n) => `${prefix}${n}`.slice(0, 21);

export function invoiceBody({ inv, lines, customerId, itemIdOf, test, jobNumber }) {
  const isStage = !!inv.stage_id;
  const b = {
    CustomerRef: { value: String(customerId) },
    DocNumber: docNumber('', inv.invoice_number),
    TxnDate: inv.issue_date,
    Line: salesLines(lines, itemIdOf, isStage),
    PrivateNote: note(test, `PSC CRM invoice INV-${inv.invoice_number}${jobNumber ? `, job ${jobNumber}` : ''} ${marker('inv', inv.id)}`),
  };
  if (inv.due_date) b.DueDate = inv.due_date;
  if (inv.notes) b.CustomerMemo = { value: String(inv.notes).slice(0, 1000) };
  if (inv.email_to) b.BillEmail = { Address: String(inv.email_to).trim() };
  return b;
}

/**
 * The money events on an invoice, each its own QuickBooks Payment. payments: invoice_payments rows
 * for this invoice (written when the money was recorded, with how it was paid). An invoice paid
 * before that table existed, with no rows, is one event for its amount_paid.
 */
export function paymentEvents(inv, payments) {
  if (!inv || inv.status === 'void' || inv.status === 'draft') return [];
  // Overpayments (money after the invoice was already paid) are a person's call, not a Payment.
  const rows = (payments || []).filter((p) => Number(p.amount) > 0 && !p.overpaid);
  const events = rows.map((p) => ({
    key: String(p.id), amount: round2(p.amount), date: laDate(p.received_at), viaStripe: p.method === 'stripe',
    ref: p.stripe_ref || null,
  }));
  // Money on the invoice that no row explains (paid before rows were kept): one legacy event.
  const rest = round2(round2(inv.amount_paid) - events.reduce((s, e) => s + e.amount, 0));
  if (rest > 0.009) {
    events.push({ key: `legacy-${inv.id}`, amount: rest, date: laDate(inv.paid_at || inv.issue_date), viaStripe: !!inv.stripe_payment_intent, ref: inv.stripe_payment_intent || null });
  }
  return events.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.key.localeCompare(b.key));
}

/**
 * What a sent Payment is pinned to: amount, date and invoice only. Once sent a Payment is fixed
 * (it may already sit in a bank deposit), so a change of the Stripe account in Settings never
 * rewrites it.
 */
export const paymentHash = (ev, invoiceQboId) => hashOf({ a: round2(ev.amount), d: ev.date, i: String(invoiceQboId) });

/** What is still owed: total less live credit notes less money already received. Never below 0. */
export function amountDue(total, credits, paid) {
  const c = (credits || []).filter((x) => x.status !== 'void').reduce((s, x) => s + (Number(x.total) || 0), 0);
  return Math.max(0, round2((Number(total) || 0) - c - (Number(paid) || 0)));
}

export function paymentBody({ inv, ev, customerId, invoiceQboId, stripeAccountId, test }) {
  const b = {
    CustomerRef: { value: String(customerId) },
    TotalAmt: ev.amount,
    TxnDate: ev.date,
    PrivateNote: note(test, `PSC CRM payment for INV-${inv.invoice_number}${ev.viaStripe ? ' (Stripe)' : ''} ${marker('pay', ev.key)}`),
    Line: [{ Amount: ev.amount, LinkedTxn: [{ TxnId: String(invoiceQboId), TxnType: 'Invoice' }] }],
  };
  // Stripe money waits in its own clearing account until the payout reaches the bank.
  // Anything else goes to Undeposited Funds, QuickBooks' own default when no account is named.
  if (ev.viaStripe && stripeAccountId) b.DepositToAccountRef = { value: String(stripeAccountId) };
  const ref = String(ev.ref || '').slice(-21);
  if (ref) b.PaymentRefNum = ref;
  return b;
}

export function creditMemoBody({ cn, lines, customerId, itemIdOf, test, invoiceNumber }) {
  return {
    CustomerRef: { value: String(customerId) },
    DocNumber: docNumber('CN-', cn.credit_number),
    TxnDate: cn.issue_date,
    Line: salesLines(lines, itemIdOf, false),
    PrivateNote: note(test, `PSC CRM credit note CN-${cn.credit_number}${invoiceNumber ? ` for INV-${invoiceNumber}` : ''}${cn.reason ? `: ${cn.reason}` : ''} ${marker('cn', cn.id)}`),
  };
}

/** Applying a credit memo to an invoice is a $0 Payment that links both. */
export function creditApplyBody({ customerId, invoiceQboId, creditQboId, amount, date, test, label, key }) {
  const a = round2(amount);
  return {
    CustomerRef: { value: String(customerId) },
    TotalAmt: 0,
    TxnDate: date,
    PrivateNote: note(test, `PSC CRM ${label}${key ? ` ${marker('ca', key)}` : ''}`),
    Line: [
      { Amount: a, LinkedTxn: [{ TxnId: String(invoiceQboId), TxnType: 'Invoice' }] },
      { Amount: a, LinkedTxn: [{ TxnId: String(creditQboId), TxnType: 'CreditMemo' }] },
    ],
  };
}

/** A short, stable fingerprint of what would be sent (FNV-1a, 2 x 32 bit). */
export function hashOf(v) {
  const s = stable(v);
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/**
 * Intuit's repeat guard id for a create: from the CRM record and the cleanup generation only, so
 * a retry after a lost reply is the same request even if the record was edited in between, and
 * after test records are deleted (generation + 1) the real send is a new request, never a replay
 * of the deleted test one. A key too long to fit is shortened to its hash. At most 50 characters.
 */
export function requestId(code, key, gen = 0) {
  const k = String(key);
  const tail = `-g${Number(gen) || 0}`;
  const body = `${code}-${k}`;
  return (body.length + tail.length <= 50 ? body : `${code}-${hashOf(k)}`) + tail;
}

// ── Test records ─────────────────────────────────────────────────────────────
const TXN_ORDER = ['deposit', 'credit_apply', 'payment', 'credit_note', 'invoice'];
const MASTER_ORDER = ['job', 'customer', 'item'];

/**
 * Clean up order: credit applies and payments first, then credit memos, then invoices; then jobs
 * before customers, then items. A test invoice (or credit memo) with a REAL record hanging off it
 * is never deleted: it is listed in blocked for a person.
 */
export function cleanupPlan(links) {
  const all = links || [];
  const live = all.filter((l) => l.test && l.qbo_id && l.state !== 'test_removed');
  const realChildOf = new Set(all.filter((l) => !l.test && l.qbo_id && l.parent_key && !['voided', 'test_removed'].includes(l.state)).map((l) => String(l.parent_key)));
  const rank = (order) => (l) => { const i = order.indexOf(l.crm_type); return i < 0 ? 99 : i; };
  const byRank = (order) => (a, b) => rank(order)(a) - rank(order)(b);
  const txns = live.filter((l) => TXN_ORDER.includes(l.crm_type));
  const isBlocked = (l) => ['invoice', 'credit_note'].includes(l.crm_type) && realChildOf.has(String(l.crm_key));
  return {
    deletes: txns.filter((l) => !isBlocked(l)).sort(byRank(TXN_ORDER)),
    blocked: txns.filter(isBlocked),
    deactivate: live.filter((l) => MASTER_ORDER.includes(l.crm_type)).sort(byRank(MASTER_ORDER)),
  };
}

/** How many test records are still in QuickBooks, the oldest, and whether it is past the 3 day limit. */
export function testSummary(links, now = Date.now()) {
  const live = (links || []).filter((l) => l.test && l.qbo_id && l.state !== 'test_removed');
  if (!live.length) return { count: 0, oldest: null, overdue: false, days: 0 };
  const oldest = live.map((l) => l.created_at).filter(Boolean).sort()[0] || null;
  const days = oldest ? Math.floor((now - new Date(oldest).getTime()) / 86400000) : 0;
  return { count: live.length, oldest, overdue: days >= TEST_WARN_DAYS, days };
}

/** QuickBooks' word for each link type, used for read, delete and void calls. */
export const QBO_ENTITY = { customer: 'Customer', job: 'Customer', item: 'Item', invoice: 'Invoice', payment: 'Payment', credit_apply: 'Payment', credit_note: 'CreditMemo', deposit: 'Deposit' };
