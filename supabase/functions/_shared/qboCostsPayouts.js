// supabase/functions/_shared/qboCostsPayouts.js
//
// QuickBooks sync for the PSC CRM, slice 2 (0.11.0): the pure rules. No network, no database.
// qbo-sync builds from these; src/lib/qboCostsPayouts.test.mjs drives them under node --test.
//
// 1. Costs back. Bills, expenses (Purchase: check, card, cash) and vendor credits entered in
//    QuickBooks with a line on a job (the "Job 1094 ..." sub customer the CRM made) come back to
//    that job in the CRM, one row per line. A vendor credit or a refund (Purchase Credit) counts
//    against the job.
// 2. Stripe payouts. Card money is sent to QuickBooks into "Stripe Clearing" (slice 1). When Stripe
//    pays out, the CRM records ONE Deposit into the bank account: each card payment moves out of
//    Stripe Clearing at its full amount, and the Stripe fees come off as cash back to the fees
//    expense account. The deposit then equals the money that reached the bank, so the bank feed
//    line matches it with one click, and Stripe Clearing goes back to $0 for that payout.
//    A payout the CRM cannot explain line by line (money that is not a CRM invoice, a refund, a
//    dispute) is never guessed: it waits as a "needs a person" item.

import { round2, note, marker, cleanName } from './qboSyncPlan.js';

// ── Costs back ──────────────────────────────────────────────────────────────

export const COST_ENTITIES = ['Purchase', 'Bill', 'VendorCredit'];

/** The CustomerRef a cost line is billed to, or null. */
function lineCustomer(line) {
  const d = line?.AccountBasedExpenseLineDetail || line?.ItemBasedExpenseLineDetail || null;
  return d?.CustomerRef?.value ? String(d.CustomerRef.value) : null;
}
function lineWhat(line) {
  const a = line?.AccountBasedExpenseLineDetail;
  if (a) return a.AccountRef?.name || null;
  const i = line?.ItemBasedExpenseLineDetail;
  if (i) return i.ItemRef?.name || null;
  return null;
}

/**
 * The CRM cost rows for one QuickBooks transaction. jobOf(customerId) gives the CRM quote id of a
 * linked job, or null. Lines on anything that is not a CRM job are left out.
 */
export function costRows(entity, txn, jobOf) {
  if (!txn?.Id || !COST_ENTITIES.includes(entity)) return [];
  // A vendor credit, or an expense marked as a refund (Credit), takes money off the job.
  const sign = entity === 'VendorCredit' || (entity === 'Purchase' && txn.Credit === true) ? -1 : 1;
  const vendor = txn.EntityRef?.name || txn.VendorRef?.name || null;
  const out = [];
  (txn.Line || []).forEach((line, i) => {
    const cust = lineCustomer(line);
    if (!cust) return;
    const quoteId = jobOf(cust);
    if (!quoteId) return;
    const amount = round2(sign * (Number(line.Amount) || 0));
    if (!amount) return;
    out.push({
      qbo_type: entity,
      qbo_txn_id: String(txn.Id),
      line_id: String(line.Id ?? i),
      quote_id: quoteId,
      txn_date: txn.TxnDate || null,
      doc_number: txn.DocNumber ? String(txn.DocNumber).slice(0, 40) : null,
      vendor: vendor ? cleanName(vendor, 200) : null,
      account: lineWhat(line) ? cleanName(lineWhat(line), 200) : null,
      description: line.Description ? String(line.Description).slice(0, 500) : null,
      amount,
    });
  });
  return out;
}

/**
 * What a change feed (CDC) reply says, per transaction: { entity, id, rows } for a live one, or
 * { entity, id, deleted: true }. The reply is [{ QueryResponse: [{ Purchase: [...] }, ...] }].
 */
export function cdcChanges(reply, jobOf) {
  const out = [];
  for (const block of reply?.CDCResponse || []) {
    for (const qr of block?.QueryResponse || []) {
      for (const entity of COST_ENTITIES) {
        for (const txn of qr?.[entity] || []) {
          if (!txn?.Id) continue;
          if (txn.status === 'Deleted') out.push({ entity, id: String(txn.Id), deleted: true });
          else out.push({ entity, id: String(txn.Id), rows: costRows(entity, txn, jobOf) });
        }
      }
    }
  }
  return out;
}

/** Change feed or full reload? The feed only reaches back 30 days; a full reload runs daily. */
export function costsMode(settings, now = Date.now()) {
  const since = settings?.costs_since ? new Date(settings.costs_since).getTime() : 0;
  const full = settings?.costs_full_at ? new Date(settings.costs_full_at).getTime() : 0;
  if (!since || !full || now - full > 24 * 3600 * 1000 || now - since > 29 * 24 * 3600 * 1000) return 'full';
  return 'cdc';
}

/** A job's money: invoiced (not void), costs, profit and margin. */
export function jobProfit(invoices, costs, credits = []) {
  const live = (invoices || []).filter((i) => i.status !== 'void' && i.status !== 'draft');
  const liveIds = new Set(live.map((i) => String(i.id)));
  const invoiced = round2(live.reduce((s, i) => s + (Number(i.total) || 0), 0));
  // Credit notes count unless void or raised on a void invoice (that invoice is already out).
  const credited = round2((credits || []).filter((n) => n.status !== 'void' && (!n.invoice_id || liveIds.has(String(n.invoice_id)))).reduce((s, n) => s + (Number(n.total) || 0), 0));
  const sales = round2(invoiced - credited);
  const cost = round2((costs || []).reduce((s, c) => s + (Number(c.amount) || 0), 0));
  const profit = round2(sales - cost);
  return { sales, cost, profit, margin: sales > 0 ? Math.round((profit / sales) * 1000) / 10 : null };
}

// ── Stripe payouts ──────────────────────────────────────────────────────────

const cents = (n) => round2((Number(n) || 0) / 100);
const piOf = (src) => {
  if (!src) return null;
  if (typeof src === 'string') return null;
  const pi = src.payment_intent;
  return pi ? String(typeof pi === 'string' ? pi : pi.id) : null;
};

/**
 * A payout, read line by line. txns are its balance transactions (expand data.source).
 * Returns { gross, fees, net, charges: [{ pi, amount, fee, txn }], other: [{ type, amount }] }.
 * Card money is a 'charge' or 'payment'; the payout's own line is left out.
 */
export function readPayout(payout, txns) {
  const charges = [];
  const other = [];
  let fees = 0;
  for (const t of txns || []) {
    if (!t || t.type === 'payout') continue;
    fees += Number(t.fee) || 0;
    if (t.type === 'charge' || t.type === 'payment') {
      charges.push({ pi: piOf(t.source), charge: typeof t.source === 'string' ? t.source : t.source?.id || null, amount: cents(t.amount), fee: cents(t.fee), txn: t.id });
    } else if (t.type === 'stripe_fee') {
      // A Stripe charge billed from the balance (not on a payment): it is a fee too.
      fees += -(Number(t.amount) || 0) - (Number(t.fee) || 0);
    } else {
      other.push({ type: t.type, amount: cents(t.amount), id: t.id });
    }
  }
  const gross = round2(charges.reduce((s, c) => s + c.amount, 0));
  return { gross, fees: cents(fees), net: cents(payout?.amount), charges, other };
}

/**
 * Can this payout go to QuickBooks now? sentByPi(pi) gives the CRM payment already in QuickBooks
 * (Stripe Clearing) for a payment intent: { label, test } or a string 'waiting' when the CRM has
 * it but QuickBooks does not yet, or null when the CRM has no such payment.
 * Returns { state: 'ready' | 'waiting' | 'attention', why, lines }.
 */
export function payoutPlan(payout, read, sentByPi) {
  if (read.other.length) {
    const kinds = [...new Set(read.other.map((o) => o.type.replace(/_/g, ' ')))].join(', ');
    return { state: 'attention', why: `has ${kinds} in it, which the CRM does not record. Record this payout's deposit in QuickBooks by hand.` };
  }
  if (!read.charges.length) return { state: 'attention', why: 'has no card payments in it. Record it in QuickBooks by hand.' };
  const lines = [];
  const unknown = [];
  let waiting = 0;
  let test = null;
  for (const c of read.charges) {
    const sent = c.pi ? sentByPi(c.pi) : null;
    if (sent === 'waiting') { waiting++; continue; }
    if (!sent) { unknown.push(`${c.amount.toFixed(2)} (${c.pi || c.charge || c.txn})`); continue; }
    if (sent.amount !== undefined && Math.abs(round2(sent.amount) - c.amount) > 0.009) {
      return { state: 'attention', why: `has a card payment of ${c.amount.toFixed(2)} but QuickBooks has ${round2(sent.amount).toFixed(2)} for it (${sent.label}). Record this payout's deposit in QuickBooks by hand.` };
    }
    if (test === null) test = !!sent.test;
    else if (test !== !!sent.test) return { state: 'attention', why: 'mixes test and real payments. Record it in QuickBooks by hand.' };
    lines.push({ amount: c.amount, label: sent.label });
  }
  if (unknown.length) {
    return { state: 'attention', why: `has card money that is not a CRM invoice payment, or was paid before the sync start date: ${unknown.join(', ')}. Record this payout's deposit in QuickBooks by hand.` };
  }
  if (waiting) return { state: 'waiting', why: `${waiting} of its payments are not in QuickBooks yet` };
  if (Math.abs(round2(read.gross - read.fees) - read.net) > 0.009) {
    return { state: 'attention', why: `does not add up: payments ${read.gross.toFixed(2)} less fees ${read.fees.toFixed(2)} is not the ${read.net.toFixed(2)} paid out. Record it in QuickBooks by hand.` };
  }
  return { state: 'ready', lines, test: !!test };
}

/**
 * The QuickBooks Deposit for a payout: into the bank, each payment out of Stripe Clearing at its
 * full amount, the fees as cash back to the fees account. Its total is the money paid out.
 */
export function depositBody({ payout, plan, read, bankAccountId, clearingAccountId, feeAccountId }) {
  const date = payoutDate(payout);
  const b = {
    DepositToAccountRef: { value: String(bankAccountId) },
    TxnDate: date,
    PrivateNote: note(plan.test, `Stripe payout ${payout.id}, ${plan.lines.length} payment${plan.lines.length === 1 ? '' : 's'} (PSC CRM) ${marker('po', payout.id)}`),
    Line: plan.lines.map((l) => ({
      Amount: l.amount,
      Description: String(l.label).slice(0, 4000),
      DetailType: 'DepositLineDetail',
      DepositLineDetail: { AccountRef: { value: String(clearingAccountId) } },
    })),
  };
  if (read.fees > 0) b.CashBack = { AccountRef: { value: String(feeAccountId) }, Amount: read.fees, Memo: `Stripe fees, payout ${payout.id}` };
  return b;
}

/** Stripe's arrival date is midnight UTC of the bank day: that day, not the California day before. */
export function payoutDate(payout) {
  return new Date((Number(payout?.arrival_date) || 0) * 1000).toISOString().slice(0, 10);
}

/** A payout waiting this long for its payments to reach QuickBooks goes to a person. */
export const PAYOUT_WAIT_DAYS = 3;
export function waitedTooLong(firstSeen, now = Date.now()) {
  return !!firstSeen && now - new Date(firstSeen).getTime() > PAYOUT_WAIT_DAYS * 86400000;
}

/** A deposit already in QuickBooks for this payout that the CRM did not make (entered by hand). */
export function handDeposit(rows, { bankAccountId, date, amount, mark }) {
  return (rows || []).find((d) => String(d?.DepositToAccountRef?.value) === String(bankAccountId) && d.TxnDate === date
    && Math.abs(round2(d.TotalAmt) - round2(amount)) < 0.01 && !String(d.PrivateNote || '').includes(mark)) || null;
}
