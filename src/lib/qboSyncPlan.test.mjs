import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STAGE_ITEM, round2, cleanName, qboEsc, personName, jobName, customerBody, jobBody, itemBody,
  itemNameForLine, itemKey, invoiceReady, invoiceBody, paymentPlan, paymentBody, creditMemoBody,
  creditApplyBody, hashOf, requestId, cleanupPlan, testSummary,
} from '../../supabase/functions/_shared/qboSyncPlan.js';

test('names QuickBooks accepts', () => {
  assert.equal(cleanName('  Smooth: lap\n"siding"  '), 'Smooth lap siding');
  assert.equal(cleanName('x'.repeat(150)).length, 100);
  assert.equal(qboEsc("O'Brien"), "O\\'Brien");
  assert.equal(personName({ first_name: 'Jane', last_name: 'Doe' }), 'Jane Doe');
  assert.equal(personName({ email: 'a@b.com' }), 'a@b.com');
});

test('job is a sub customer named by job number and address', () => {
  const loc = { name: '12 Elm St', address: '12 Elm St', city: 'San Mateo', postcode: '94401' };
  assert.equal(jobName(1094, loc), 'Job 1094 12 Elm St, San Mateo');
  const b = jobBody('55', 1094, loc, false);
  assert.equal(b.Job, true);
  assert.deepEqual(b.ParentRef, { value: '55' });
  assert.equal(b.BillAddr.PostalCode, '94401');
  assert.equal(jobName(7, null), 'Job 7');
});

test('test mode marks what is made', () => {
  assert.match(customerBody({ first_name: 'A' }, true).Notes, /^CRM TEST/);
  assert.doesNotMatch(customerBody({ first_name: 'A' }, false).Notes, /CRM TEST/);
  const it = itemBody('Hardie lap', '79', true);
  assert.equal(it.Type, 'Service');
  assert.equal(it.Taxable, false);
  assert.deepEqual(it.IncomeAccountRef, { value: '79' });
});

test('stage invoices share one item; other lines use their name', () => {
  assert.equal(itemNameForLine({ name: 'Deposit due on acceptance — stage 1 of 4' }, true), STAGE_ITEM);
  assert.equal(itemNameForLine({ name: 'Trim: Hardie' }, false), 'Trim Hardie');
  assert.equal(itemKey('Trim Hardie'), 'trim hardie');
});

test('which invoices are sent', () => {
  const lines = [{ name: 'A', qty: 1, unit_price: 10 }];
  assert.equal(invoiceReady({ status: 'draft' }, lines, '2026-12-01').why, 'draft');
  assert.equal(invoiceReady({ status: 'sent', issue_date: '2026-11-30' }, lines, '2026-12-01').why, 'before_start');
  assert.equal(invoiceReady({ status: 'sent', issue_date: '2026-12-02' }, [], '2026-12-01').why, 'no_lines');
  assert.equal(invoiceReady({ status: 'sent', issue_date: '2026-12-02', tax_amount: 5 }, lines, '2026-12-01').why, 'taxed');
  assert.equal(invoiceReady({ status: 'paid', issue_date: '2026-12-02', tax_amount: 0 }, lines, '2026-12-01').send, true);
});

test('worked example: $1,000 deposit invoice on job 1094, paid by Stripe', () => {
  const inv = { invoice_number: 1100, issue_date: '2026-12-21', due_date: '2026-12-28', stage_id: 's1', status: 'paid',
    total: 1000, amount_paid: 1000, paid_at: '2026-12-21T18:00:00Z', stripe_payment_intent: 'pi_3Q123456789abcdefGHI' };
  const lines = [{ name: 'Deposit due on acceptance — stage 1 of 4', description: 'Quote Q-1094', qty: 1, unit_price: 1000, sort: 0 }];
  const body = invoiceBody({ inv, lines, customerId: '88', itemIdOf: (k) => (k === itemKey(STAGE_ITEM) ? '31' : null), test: true, jobNumber: 1094 });
  assert.equal(body.DocNumber, '1100');
  assert.deepEqual(body.CustomerRef, { value: '88' });
  assert.equal(body.Line.length, 1);
  assert.equal(body.Line[0].Amount, 1000);
  assert.equal(body.Line[0].SalesItemLineDetail.ItemRef.value, '31');
  assert.equal(body.Line[0].SalesItemLineDetail.TaxCodeRef.value, 'NON');
  assert.match(body.Line[0].Description, /Deposit due on acceptance/);
  assert.match(body.PrivateNote, /^CRM TEST · PSC CRM invoice INV-1100, job 1094/);

  const plan = paymentPlan(inv);
  assert.deepEqual(plan, { amount: 1000, date: '2026-12-21', viaStripe: true });
  const pay = paymentBody({ inv, plan, customerId: '88', invoiceQboId: '501', stripeAccountId: '140', test: false });
  assert.equal(pay.TotalAmt, 1000);
  assert.deepEqual(pay.DepositToAccountRef, { value: '140' });
  assert.deepEqual(pay.Line[0].LinkedTxn, [{ TxnId: '501', TxnType: 'Invoice' }]);
  assert.equal(pay.PaymentRefNum.length <= 21, true);
});

test('money received outside Stripe goes to Undeposited Funds (no account named)', () => {
  const inv = { invoice_number: 5, status: 'paid', total: 250.005, amount_paid: null, issue_date: '2026-12-20' };
  const plan = paymentPlan(inv);
  assert.equal(plan.viaStripe, false);
  assert.equal(plan.amount, 250.01);
  const pay = paymentBody({ inv, plan, customerId: '1', invoiceQboId: '2', stripeAccountId: '140', test: false });
  assert.equal(pay.DepositToAccountRef, undefined);
  assert.equal(paymentPlan({ status: 'sent', total: 10 }), null);
  assert.equal(paymentPlan({ status: 'void', amount_paid: 10 }), null);
});

test('credit note and applying it', () => {
  const cm = creditMemoBody({ cn: { credit_number: 3, issue_date: '2026-12-22', reason: 'Trim not needed' }, lines: [{ name: 'Trim', qty: 1, unit_price: 200 }],
    customerId: '88', itemIdOf: () => '40', test: false, invoiceNumber: 1100 });
  assert.equal(cm.DocNumber, 'CN-3');
  assert.match(cm.PrivateNote, /CN-3 for INV-1100: Trim not needed/);
  const ap = creditApplyBody({ customerId: '88', invoiceQboId: '501', creditQboId: '600', amount: 200, date: '2026-12-22', test: false, label: 'x' });
  assert.equal(ap.TotalAmt, 0);
  assert.equal(ap.Line[0].LinkedTxn[0].TxnType, 'Invoice');
  assert.equal(ap.Line[1].LinkedTxn[0].TxnType, 'CreditMemo');
});

test('a change is seen by its hash, key order does not matter', () => {
  assert.equal(hashOf({ a: 1, b: [1, 2] }), hashOf({ b: [1, 2], a: 1 }));
  assert.notEqual(hashOf({ a: 1 }), hashOf({ a: 2 }));
  assert.equal(hashOf({ a: 1 }).length, 16);
  assert.ok(requestId('in', '0b6f6d1e-1c1a-4c47-9f3f-6d3b1b2a9c10', 'abcdef12').length <= 50);
});

test('test records: delete order and the 3 day warning', () => {
  const links = [
    { crm_type: 'item', test: true, qbo_id: '1', created_at: '2026-12-18T00:00:00Z' },
    { crm_type: 'invoice', test: true, qbo_id: '2', created_at: '2026-12-19T00:00:00Z' },
    { crm_type: 'customer', test: true, qbo_id: '3', created_at: '2026-12-19T00:00:00Z' },
    { crm_type: 'payment', test: true, qbo_id: '4', created_at: '2026-12-19T00:00:00Z' },
    { crm_type: 'job', test: true, qbo_id: '5', created_at: '2026-12-19T00:00:00Z' },
    { crm_type: 'credit_note', test: true, qbo_id: '6', created_at: '2026-12-19T00:00:00Z' },
    { crm_type: 'invoice', test: false, qbo_id: '7', created_at: '2026-12-19T00:00:00Z' },
    { crm_type: 'invoice', test: true, qbo_id: '8', state: 'test_removed', created_at: '2026-12-01T00:00:00Z' },
  ];
  const plan = cleanupPlan(links);
  assert.deepEqual(plan.deletes.map((l) => l.crm_type), ['payment', 'credit_note', 'invoice']);
  assert.deepEqual(plan.deactivate.map((l) => l.crm_type), ['job', 'customer', 'item']);
  const s = testSummary(links, Date.parse('2026-12-21T12:00:00Z'));
  assert.equal(s.count, 6);
  assert.equal(s.oldest, '2026-12-18T00:00:00Z');
  assert.equal(s.overdue, true);
  assert.equal(testSummary(links, Date.parse('2026-12-19T12:00:00Z')).overdue, false);
  assert.equal(round2(0.1 + 0.2), 0.3);
});
