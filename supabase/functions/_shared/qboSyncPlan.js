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
// A record is sent again only when what would be sent changes (sentHash).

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

export function customerBody(contact, test) {
  const b = {
    DisplayName: personName(contact),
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
  const real = (lines || []).filter((l) => cleanName(l.name));
  if (!real.length) return { send: false, why: 'no_lines' };
  if (round2(inv.tax_amount) > 0 || real.some((l) => Number(l.tax_rate) > 0)) {
    return { send: false, why: 'taxed', error: 'This invoice has sales tax. Sending taxed invoices to QuickBooks is not built yet (PSC charges 0%).' };
  }
  return { send: true };
}

export function salesLines(lines, itemIdOf, isStage) {
  return (lines || []).filter((l) => cleanName(l.name)).sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0)).map((l) => {
    const qty = Number(l.qty) || 1;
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
    PrivateNote: note(test, `PSC CRM invoice INV-${inv.invoice_number}${jobNumber ? `, job ${jobNumber}` : ''}`),
  };
  if (inv.due_date) b.DueDate = inv.due_date;
  if (inv.notes) b.CustomerMemo = { value: String(inv.notes).slice(0, 1000) };
  if (inv.email_to) b.BillEmail = { Address: String(inv.email_to).trim() };
  return b;
}

/** The money received on an invoice, or null. */
export function paymentPlan(inv) {
  if (!inv || inv.status === 'void' || inv.status === 'draft') return null;
  const paid = inv.amount_paid != null ? Number(inv.amount_paid) : (inv.status === 'paid' ? Number(inv.total) : 0);
  const amount = round2(paid);
  if (!(amount > 0)) return null;
  const date = String(inv.paid_at || inv.issue_date || '').slice(0, 10);
  return { amount, date, viaStripe: !!(inv.stripe_payment_intent || inv.stripe_checkout_id) };
}

export function paymentBody({ inv, plan, customerId, invoiceQboId, stripeAccountId, test }) {
  const b = {
    CustomerRef: { value: String(customerId) },
    TotalAmt: plan.amount,
    TxnDate: plan.date,
    PrivateNote: note(test, `PSC CRM payment for INV-${inv.invoice_number}${plan.viaStripe ? ' (Stripe)' : ''}`),
    Line: [{ Amount: plan.amount, LinkedTxn: [{ TxnId: String(invoiceQboId), TxnType: 'Invoice' }] }],
  };
  // Stripe money waits in its own clearing account until the payout reaches the bank.
  // Anything else goes to Undeposited Funds, QuickBooks' own default when no account is named.
  if (plan.viaStripe && stripeAccountId) b.DepositToAccountRef = { value: String(stripeAccountId) };
  const ref = String(inv.stripe_payment_intent || '').slice(-21);
  if (ref) b.PaymentRefNum = ref;
  return b;
}

export function creditMemoBody({ cn, lines, customerId, itemIdOf, test, invoiceNumber }) {
  return {
    CustomerRef: { value: String(customerId) },
    DocNumber: docNumber('CN-', cn.credit_number),
    TxnDate: cn.issue_date,
    Line: salesLines(lines, itemIdOf, false),
    PrivateNote: note(test, `PSC CRM credit note CN-${cn.credit_number}${invoiceNumber ? ` for INV-${invoiceNumber}` : ''}${cn.reason ? `: ${cn.reason}` : ''}`),
  };
}

/** Applying a credit memo to an invoice is a $0 Payment that links both. */
export function creditApplyBody({ customerId, invoiceQboId, creditQboId, amount, date, test, label }) {
  const a = round2(amount);
  return {
    CustomerRef: { value: String(customerId) },
    TotalAmt: 0,
    TxnDate: date,
    PrivateNote: note(test, `PSC CRM ${label}`),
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

/** Intuit's repeat guard id (at most 50 characters). */
export const requestId = (code, key, hash) => `${code}-${key}-${hash}`.slice(0, 50);

// ── Test records ─────────────────────────────────────────────────────────────
const TXN_ORDER = ['credit_apply', 'payment', 'credit_note', 'invoice'];
const MASTER_ORDER = ['job', 'customer', 'item'];

/** Clean up order: payments first, then credit memos, then invoices; then jobs before customers, then items. */
export function cleanupPlan(links) {
  const live = (links || []).filter((l) => l.test && l.qbo_id && l.state !== 'test_removed');
  const rank = (order) => (l) => { const i = order.indexOf(l.crm_type); return i < 0 ? 99 : i; };
  const byRank = (order) => (a, b) => rank(order)(a) - rank(order)(b);
  return {
    deletes: live.filter((l) => TXN_ORDER.includes(l.crm_type)).sort(byRank(TXN_ORDER)),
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
export const QBO_ENTITY = { customer: 'Customer', job: 'Customer', item: 'Item', invoice: 'Invoice', payment: 'Payment', credit_apply: 'Payment', credit_note: 'CreditMemo' };
