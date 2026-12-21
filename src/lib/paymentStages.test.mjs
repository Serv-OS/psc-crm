import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STAGES, defaultStages, stageCents, stageAmounts, scheduleLabel } from './paymentStages.js';

test("Peter's default: $1,000, 50%, 30%, balance", () => {
  assert.equal(DEFAULT_STAGES.length, 4);
  assert.equal(scheduleLabel(DEFAULT_STAGES), '$1,000 / 50% / 30% / balance');
  for (const s of DEFAULT_STAGES) assert.ok(!/[–—]/.test(s.name));
});

test('worked example: a $26,694.12 job', () => {
  const c = stageCents(DEFAULT_STAGES, 2669412);
  assert.deepEqual(c, [100000, 1334706, 800824, 433882]);
  assert.equal(c.reduce((a, b) => a + b, 0), 2669412);
  assert.deepEqual(stageAmounts(DEFAULT_STAGES, 26694.12), [1000, 13347.06, 8008.24, 4338.82]);
});

test('no balance stage: last stage takes the pennies, as before', () => {
  const s = [{ basis: 'percent', value: 40 }, { basis: 'percent', value: 30 }, { basis: 'percent', value: 30 }];
  const c = stageCents(s, 1000001);
  assert.equal(c.reduce((a, b) => a + b, 0), 1000001);
  assert.deepEqual(c, [400000, 300000, 300001]);
});

test('balance in the middle still adds up; a second balance gets 0', () => {
  const s = [{ basis: 'fixed', value: 100 }, { basis: 'balance' }, { basis: 'fixed', value: 50 }, { basis: 'balance' }];
  assert.deepEqual(stageCents(s, 100000), [10000, 85000, 5000, 0]);
});

test('small job: balance goes below zero and shows it, never hidden', () => {
  // $3,000 job: 1000 + 1500 + 900 = 3400, balance -400
  assert.deepEqual(stageAmounts(DEFAULT_STAGES, 3000), [1000, 1500, 900, -400]);
});

test('saved defaults are cleaned; junk falls back to the built in one', () => {
  assert.equal(defaultStages(null).length, 4);
  assert.equal(defaultStages([{ name: '  ' }]).length, 4);
  assert.deepEqual(defaultStages([{ name: 'Deposit', basis: 'weird', value: '25' }]), [{ name: 'Deposit', basis: 'percent', value: 25 }]);
  assert.deepEqual(defaultStages([{ name: 'Rest', basis: 'balance', value: 9 }]), [{ name: 'Rest', basis: 'balance', value: null }]);
});
