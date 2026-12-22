import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STAGE_ITEM, round2, cleanName, qboEsc, personName, jobName, customerBody, jobBody, itemBody,
  itemNameForLine, itemKey, invoiceReady, invoiceBody, paymentEvents, paymentBody, creditMemoBody,
  creditApplyBody, hashOf, requestId, cleanupPlan, testSummary, laDate, matchCustomer, suffixedName,
  marker, adoptByMarker, amountDue, linesTotal, lineQty, paymentHash,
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

  assert.match(body.PrivateNote, /\[crm:inv:/);
  const [ev] = paymentEvents(inv, []);
  assert.equal(ev.amount, 1000);
  assert.equal(ev.viaStripe, true);
  const pay = paymentBody({ inv, ev, customerId: '88', invoiceQboId: '501', stripeAccountId: '140', test: false });
  assert.equal(pay.TotalAmt, 1000);
  assert.deepEqual(pay.DepositToAccountRef, { value: '140' });
  assert.deepEqual(pay.Line[0].LinkedTxn, [{ TxnId: '501', TxnType: 'Invoice' }]);
  assert.equal(pay.PaymentRefNum.length <= 21, true);
});

test('one QuickBooks payment per money event, dated in California, routed by how it was paid', () => {
  const inv = { id: 'i1', invoice_number: 5, status: 'paid', total: 3000, amount_paid: 3000, issue_date: '2026-11-01', stripe_checkout_id: 'cs_old' };
  const evs = paymentEvents(inv, [
    { id: 'p2', amount: 2000, method: 'other', received_at: '2026-12-10T18:00:00Z' },
    { id: 'p1', amount: 1000, method: 'stripe', stripe_ref: 'pi_123', received_at: '2026-12-02T06:30:00Z' },
  ]);
  assert.deepEqual(evs.map((e) => [e.key, e.amount, e.date, e.viaStripe]), [['p1', 1000, '2026-12-01', true], ['p2', 2000, '2026-12-10', false]]);
  const pay = paymentBody({ inv, ev: evs[1], customerId: '1', invoiceQboId: '2', stripeAccountId: '140', test: false });
  assert.equal(pay.DepositToAccountRef, undefined);
  assert.equal(pay.TxnDate, '2026-12-10');
  assert.match(pay.PrivateNote, /\[crm:pay:p2\]/);
  // An invoice paid before the payments table: one legacy event, Stripe only if a payment intent is on it.
  const legacy = paymentEvents({ ...inv, paid_at: '2026-12-03T07:00:00Z' }, []);
  assert.deepEqual(legacy.map((e) => [e.key, e.amount, e.date, e.viaStripe]), [['legacy-i1', 3000, '2026-12-02', false]]);
  // Rows plus one legacy event for money no row explains.
  const mixed = paymentEvents({ ...inv, amount_paid: 3000, paid_at: '2026-12-03T07:00:00Z' }, [{ id: 'p1', amount: 1000, method: 'stripe', stripe_ref: 'pi_1', received_at: '2026-12-05T18:00:00Z' }]);
  assert.deepEqual(mixed.map((e) => [e.key, e.amount]), [['legacy-i1', 2000], ['p1', 1000]]);
  assert.deepEqual(paymentEvents({ status: 'sent', total: 10 }, []), []);
  // An overpayment row is never a QuickBooks payment, and does not hide the legacy money.
  const over = paymentEvents({ ...inv, amount_paid: 1000 }, [{ id: 'o1', amount: 500, method: 'stripe', overpaid: true, received_at: '2026-12-09T18:00:00Z' }]);
  assert.deepEqual(over.map((e) => [e.key, e.amount]), [['legacy-i1', 1000]]);
  assert.deepEqual(paymentEvents({ status: 'void', amount_paid: 10 }, [{ id: 'x', amount: 10, method: 'other' }]), []);
});

test('a sent payment is pinned to amount, date and invoice only', () => {
  const ev = { key: 'p1', amount: 1000, date: '2026-12-01', viaStripe: true };
  assert.equal(paymentHash(ev, '501'), paymentHash({ ...ev, viaStripe: false, ref: 'x' }, '501'));
  assert.notEqual(paymentHash(ev, '501'), paymentHash({ ...ev, amount: 999 }, '501'));
  assert.notEqual(paymentHash(ev, '501'), paymentHash(ev, '502'));
});

test('paid dates are the California day', () => {
  assert.equal(laDate('2026-12-22T05:00:00Z'), '2026-12-21');
  assert.equal(laDate('2026-12-22T09:00:00Z'), '2026-12-22');
  assert.equal(laDate('2026-12-22'), '2026-12-22');
  assert.equal(laDate(null), null);
});

test('what is owed: total less live credit notes less money in', () => {
  assert.equal(amountDue(1000, [{ total: 200, status: 'issued' }, { total: 50, status: 'void' }], 300), 500);
  assert.equal(amountDue(100, [{ total: 150, status: 'issued' }], 0), 0);
});

test('lines: qty 0 is left out, blank is 1, totals must agree', () => {
  assert.equal(lineQty({ qty: null }), 1);
  assert.equal(lineQty({ qty: 0 }), 0);
  const lines = [{ name: 'Siding', qty: 2, unit_price: 100.005 }, { name: 'Trim', qty: 0, unit_price: 50 }];
  assert.equal(linesTotal(lines), 200.01);
  const body = invoiceBody({ inv: { id: 'a', invoice_number: 1, issue_date: '2026-12-21' }, lines, customerId: '1', itemIdOf: () => '9', test: false });
  assert.equal(body.Line.length, 1);
  assert.equal(invoiceReady({ status: 'sent', issue_date: '2026-12-21', total: 200.01 }, lines, '2026-12-01').send, true);
  const bad = invoiceReady({ status: 'sent', issue_date: '2026-12-21', total: 250 }, lines, '2026-12-01');
  assert.equal(bad.why, 'total_mismatch');
  assert.equal(invoiceReady({ status: 'sent', issue_date: '2026-12-21' }, [{ name: 'x', qty: 0, unit_price: 5 }], '2026-12-01').why, 'no_lines');
});

test('customer match: email first; same name, other email is a new suffixed customer', () => {
  const contact = { id: '1a2b3c4d-0000', first_name: 'John', last_name: 'Smith', email: 'john@a.com' };
  const other = { Id: '7', DisplayName: 'John Smith', PrimaryEmailAddr: { Address: 'john@b.com' } };
  const same = { Id: '8', DisplayName: 'J Smith', PrimaryEmailAddr: { Address: 'JOHN@a.com' } };
  assert.equal(matchCustomer(contact, [same], [other]).match.Id, '8');
  const r = matchCustomer(contact, [], [other]);
  assert.equal(r.match, null);
  assert.equal(r.name, 'John Smith (CRM 1a2b)');
  assert.equal(matchCustomer(contact, [], [{ ...other, PrimaryEmailAddr: { Address: 'john@a.com' } }]).match.Id, '7');
  assert.equal(matchCustomer({ ...contact, email: null }, [], [{ Id: '9', DisplayName: 'John Smith' }]).match.Id, '9');
  assert.equal(matchCustomer(contact, [{ ...same, Job: true }], []).match, null);
  assert.equal(suffixedName('x'.repeat(120), 'abcd-ef').length <= 100, true);
});

test('a lost create is found by its marker', () => {
  const m = marker('inv', 'abc');
  assert.equal(adoptByMarker([{ Id: '1', PrivateNote: 'other' }, { Id: '2', PrivateNote: `PSC CRM invoice INV-1 ${m}` }], m).Id, '2');
  assert.equal(adoptByMarker([{ Id: '1', PrivateNote: '[crm:inv:abcd]' }], m), null);
  // A test record left behind is never adopted by a real send, nor is a voided one.
  assert.equal(adoptByMarker([{ Id: '3', PrivateNote: `CRM TEST · PSC CRM invoice INV-1 ${m}` }], m), null);
  assert.equal(adoptByMarker([{ Id: '3', PrivateNote: `CRM TEST · PSC CRM invoice INV-1 ${m}` }], m, { test: true }).Id, '3');
  assert.equal(adoptByMarker([{ Id: '4', TotalAmt: 0, PrivateNote: `Voided PSC CRM invoice INV-1 ${m}` }], m), null);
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
  assert.ok(requestId('in', '0b6f6d1e-1c1a-4c47-9f3f-6d3b1b2a9c10').length <= 50);
  assert.equal(requestId('in', 'k'), 'in-k-g0');
  // After a cleanup the generation moves on, so the real send is a new request.
  assert.notEqual(requestId('in', 'k', 1), requestId('in', 'k', 0));
  const long = requestId('pa', 'legacy-0b6f6d1e-1c1a-4c47-9f3f-6d3b1b2a9c10', 12);
  assert.ok(long.length <= 50);
  assert.ok(long.endsWith('-g12'));
  assert.notEqual(long, requestId('pa', 'legacy-0b6f6d1e-1c1a-4c47-9f3f-6d3b1b2a9c10', 13));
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

test('cleanup never deletes a test invoice that has a real payment on it', () => {
  const links = [
    { crm_type: 'invoice', crm_key: 'A', test: true, qbo_id: '1', state: 'ok' },
    { crm_type: 'payment', crm_key: 'pA', parent_key: 'A', test: false, qbo_id: '2', state: 'ok' },
    { crm_type: 'invoice', crm_key: 'B', test: true, qbo_id: '3', state: 'ok' },
    { crm_type: 'payment', crm_key: 'pB', parent_key: 'B', test: true, qbo_id: '4', state: 'ok' },
  ];
  const plan = cleanupPlan(links);
  assert.deepEqual(plan.blocked.map((l) => l.crm_key), ['A']);
  assert.deepEqual(plan.deletes.map((l) => l.crm_key), ['pB', 'B']);
});
