import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costRows, cdcChanges, costsMode, jobProfit, readPayout, payoutPlan, depositBody, payoutDate, waitedTooLong, handDeposit } from '../../supabase/functions/_shared/qboCostsPayouts.js';
import { cleanupPlan, QBO_ENTITY } from '../../supabase/functions/_shared/qboSyncPlan.js';

const jobOf = (id) => ({ 77: 'quote-a', 88: 'quote-b' }[id] || null);

test('a bill: only lines on a CRM job come back, one row each', () => {
  const bill = { Id: '501', TxnDate: '2027-01-04', DocNumber: 'B-9', VendorRef: { name: 'ABC Supply' }, Line: [
    { Id: '1', Amount: 1200, Description: 'Hardie planks', DetailType: 'AccountBasedExpenseLineDetail', AccountBasedExpenseLineDetail: { AccountRef: { name: 'Materials' }, CustomerRef: { value: '77' } } },
    { Id: '2', Amount: 300, DetailType: 'ItemBasedExpenseLineDetail', ItemBasedExpenseLineDetail: { ItemRef: { name: 'Trim' }, CustomerRef: { value: '88' } } },
    { Id: '3', Amount: 50, DetailType: 'AccountBasedExpenseLineDetail', AccountBasedExpenseLineDetail: { AccountRef: { name: 'Office' } } },
    { Id: '4', Amount: 75, DetailType: 'AccountBasedExpenseLineDetail', AccountBasedExpenseLineDetail: { AccountRef: { name: 'Fuel' }, CustomerRef: { value: '999' } } },
  ] };
  const rows = costRows('Bill', bill, jobOf);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.quote_id, r.amount, r.vendor, r.account, r.line_id]), [['quote-a', 1200, 'ABC Supply', 'Materials', '1'], ['quote-b', 300, 'ABC Supply', 'Trim', '2']]);
  assert.equal(rows[0].doc_number, 'B-9');
  assert.equal(rows[0].txn_date, '2027-01-04');
});

test('vendor credits and refunds take money off the job', () => {
  const line = { Id: '1', Amount: 100, AccountBasedExpenseLineDetail: { AccountRef: { name: 'Materials' }, CustomerRef: { value: '77' } } };
  assert.equal(costRows('VendorCredit', { Id: '1', Line: [line] }, jobOf)[0].amount, -100);
  assert.equal(costRows('Purchase', { Id: '2', Credit: true, EntityRef: { name: 'Home Depot' }, Line: [line] }, jobOf)[0].amount, -100);
  assert.equal(costRows('Purchase', { Id: '3', EntityRef: { name: 'Home Depot' }, Line: [line] }, jobOf)[0].vendor, 'Home Depot');
  assert.equal(costRows('Invoice', { Id: '4', Line: [line] }, jobOf).length, 0);
});

test('change feed: live and deleted transactions', () => {
  const reply = { CDCResponse: [{ QueryResponse: [
    { Purchase: [{ Id: '10', Line: [{ Id: '1', Amount: 40, AccountBasedExpenseLineDetail: { CustomerRef: { value: '77' } } }] }] },
    { Bill: [{ Id: '11', status: 'Deleted' }] },
  ] }] };
  const ch = cdcChanges(reply, jobOf);
  assert.equal(ch.length, 2);
  assert.equal(ch[0].rows[0].amount, 40);
  assert.deepEqual(ch[1], { entity: 'Bill', id: '11', deleted: true });
  assert.deepEqual(cdcChanges({}, jobOf), []);
});

test('costs: full reload daily, change feed between', () => {
  const now = Date.parse('2027-01-10T12:00:00Z');
  assert.equal(costsMode({}, now), 'full');
  assert.equal(costsMode({ costs_since: '2027-01-10T11:45:00Z', costs_full_at: '2027-01-10T02:00:00Z' }, now), 'cdc');
  assert.equal(costsMode({ costs_since: '2027-01-10T11:45:00Z', costs_full_at: '2027-01-09T02:00:00Z' }, now), 'full');
});

test('job profit', () => {
  const invs = [{ id: 'a', total: 10000, status: 'paid' }, { id: 'v', total: 5000, status: 'void' }, { id: 'b', total: 2000, status: 'sent' }];
  // Credit on a live invoice and one with no invoice count; one on the void invoice and a void one do not.
  const credits = [{ invoice_id: 'b', total: 300, status: 'issued' }, { invoice_id: null, total: 200, status: 'issued' }, { invoice_id: 'v', total: 900, status: 'issued' }, { invoice_id: 'a', total: 50, status: 'void' }];
  const p = jobProfit(invs, [{ amount: 6000 }, { amount: -200 }], credits);
  assert.deepEqual(p, { sales: 11500, cost: 5800, profit: 5700, margin: 49.6 });
  assert.equal(jobProfit([], []).margin, null);
});

const payout = { id: 'po_1', amount: 194150, arrival_date: Date.parse('2027-01-08T08:00:00Z') / 1000 };
const txns = [
  { id: 'txn_p', type: 'payout', amount: -194150, fee: 0 },
  { id: 'txn_a', type: 'charge', amount: 100000, fee: 2930, source: { id: 'ch_a', payment_intent: 'pi_a' } },
  { id: 'txn_b', type: 'payment', amount: 100000, fee: 2920, source: { id: 'ch_b', payment_intent: { id: 'pi_b' } } },
];

test('a payout read line by line', () => {
  const r = readPayout(payout, txns);
  assert.equal(r.gross, 2000);
  assert.equal(r.fees, 58.5);
  assert.equal(r.net, 1941.5);
  assert.deepEqual(r.charges.map((c) => c.pi), ['pi_a', 'pi_b']);
  // A Stripe fee billed from the balance is a fee too.
  const r2 = readPayout({ ...payout, amount: 193650 }, [...txns, { id: 'txn_f', type: 'stripe_fee', amount: -500, fee: 0 }]);
  assert.equal(r2.fees, 63.5);
  assert.equal(r2.net, 1936.5);
});

const sent = { pi_a: { label: 'INV-1 card payment 1000.00', test: false }, pi_b: { label: 'INV-2 card payment 1000.00', test: false } };

test('payout ready when every payment is in QuickBooks and it adds up', () => {
  const r = readPayout(payout, txns);
  const plan = payoutPlan(payout, r, (pi) => sent[pi] || null);
  assert.equal(plan.state, 'ready');
  const body = depositBody({ payout, plan, read: r, bankAccountId: 'B', clearingAccountId: 'C', feeAccountId: 'F' });
  assert.equal(body.DepositToAccountRef.value, 'B');
  assert.equal(body.TxnDate, '2027-01-08');
  assert.deepEqual(body.Line.map((l) => [l.Amount, l.DepositLineDetail.AccountRef.value]), [[1000, 'C'], [1000, 'C']]);
  assert.deepEqual(body.CashBack, { AccountRef: { value: 'F' }, Amount: 58.5, Memo: 'Stripe fees, payout po_1' });
  // Lines less cash back = the money that reached the bank.
  assert.equal(body.Line.reduce((s, l) => s + l.Amount, 0) - body.CashBack.Amount, 1941.5);
  assert.match(body.PrivateNote, /\[crm:po:po_1\]/);
  assert.doesNotMatch(body.PrivateNote, /CRM TEST/);
});

test('payout waits, or asks a person, never guesses', () => {
  const r = readPayout(payout, txns);
  assert.equal(payoutPlan(payout, r, (pi) => (pi === 'pi_b' ? 'waiting' : sent[pi])).state, 'waiting');
  const unknown = payoutPlan(payout, r, (pi) => (pi === 'pi_b' ? null : sent[pi]));
  assert.equal(unknown.state, 'attention');
  assert.match(unknown.why, /pi_b/);
  const refund = readPayout(payout, [...txns, { id: 'txn_r', type: 'refund', amount: -5000, fee: 0, source: { id: 're_1' } }]);
  assert.equal(payoutPlan(payout, refund, (pi) => sent[pi]).state, 'attention');
  const off = readPayout({ ...payout, amount: 100 }, txns);
  assert.match(payoutPlan(payout, off, (pi) => sent[pi]).why, /does not add up/);
  const mixed = payoutPlan(payout, r, (pi) => ({ ...sent[pi], test: pi === 'pi_a' }));
  assert.equal(mixed.state, 'attention');
});

test('test payouts are marked and deleted first in cleanup', () => {
  const r = readPayout(payout, txns);
  const plan = payoutPlan(payout, r, (pi) => ({ ...sent[pi], test: true }));
  assert.equal(plan.test, true);
  assert.match(depositBody({ payout, plan, read: r, bankAccountId: 'B', clearingAccountId: 'C', feeAccountId: 'F' }).PrivateNote, /^CRM TEST/);
  assert.equal(QBO_ENTITY.deposit, 'Deposit');
  const links = [
    { crm_type: 'payment', crm_key: 'p1', qbo_id: '2', test: true, state: 'ok', parent_key: 'i1' },
    { crm_type: 'deposit', crm_key: 'po_1', qbo_id: '3', test: true, state: 'ok' },
    { crm_type: 'invoice', crm_key: 'i1', qbo_id: '1', test: true, state: 'ok' },
  ];
  assert.deepEqual(cleanupPlan(links).deletes.map((l) => l.crm_type), ['deposit', 'payment', 'invoice']);
});

test('payout date is the bank day (UTC), not the California day before', () => {
  assert.equal(payoutDate({ arrival_date: Date.parse('2027-01-08T00:00:00Z') / 1000 }), '2027-01-08');
});

test('a payment amount that differs from what QuickBooks has goes to a person', () => {
  const r = readPayout(payout, txns);
  const plan = payoutPlan(payout, r, (pi) => ({ ...sent[pi], amount: pi === 'pi_a' ? 990 : 1000 }));
  assert.equal(plan.state, 'attention');
  assert.match(plan.why, /990\.00/);
  assert.equal(payoutPlan(payout, r, (pi) => ({ ...sent[pi], amount: 1000 })).state, 'ready');
});

test('waiting too long, and a deposit already entered by hand', () => {
  const now = Date.parse('2027-01-10T00:00:00Z');
  assert.equal(waitedTooLong('2027-01-08T00:00:00Z', now), false);
  assert.equal(waitedTooLong('2027-01-06T00:00:00Z', now), true);
  assert.equal(waitedTooLong(null, now), false);
  const rows = [
    { Id: '1', DepositToAccountRef: { value: 'B' }, TxnDate: '2027-01-08', TotalAmt: 1941.5, PrivateNote: 'Stripe' },
    { Id: '2', DepositToAccountRef: { value: 'B' }, TxnDate: '2027-01-08', TotalAmt: 1941.5, PrivateNote: 'x [crm:po:po_1]' },
  ];
  assert.equal(handDeposit(rows, { bankAccountId: 'B', date: '2027-01-08', amount: 1941.5, mark: '[crm:po:po_1]' }).Id, '1');
  assert.equal(handDeposit(rows.slice(1), { bankAccountId: 'B', date: '2027-01-08', amount: 1941.5, mark: '[crm:po:po_1]' }), null);
  assert.equal(handDeposit(rows, { bankAccountId: 'B', date: '2027-01-08', amount: 100, mark: '[crm:po:po_1]' }), null);
});
