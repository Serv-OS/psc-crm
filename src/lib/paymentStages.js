// Payment schedule maths for staged quotes. Pure: no React, no Supabase.
// Tests: paymentStages.test.mjs (node --test).
//
// A stage is { name, basis, value }:
//   basis 'percent'  value = percent of the customer total
//   basis 'fixed'    value = dollars
//   basis 'balance'  no value: whatever is left after the other stages (Peter, 21 Dec 2026)

// PSC default, Peter 21 Dec 2026. Changed in Pricing > Payment schedule (quote_config.default_stages).
export const DEFAULT_STAGES = Object.freeze([
  { name: 'Deposit due on acceptance', basis: 'fixed', value: 1000 },
  { name: 'Upon materials delivered', basis: 'percent', value: 50 },
  { name: 'Wrap and trim inspection', basis: 'percent', value: 30 },
  { name: 'Upon final inspection, final balance', basis: 'balance', value: null },
]);

export const BASES = Object.freeze(['percent', 'fixed', 'balance']);

/** The saved default list, cleaned; the built in default when none is saved or it is unusable. */
export function defaultStages(saved) {
  if (!Array.isArray(saved) || !saved.length) return DEFAULT_STAGES.map(s => ({ ...s }));
  const out = saved
    .filter(s => s && String(s.name || '').trim())
    .map(s => {
      const basis = BASES.includes(s.basis) ? s.basis : 'percent';
      return { name: String(s.name).trim().slice(0, 120), basis, value: basis === 'balance' ? null : (Number(s.value) || 0) };
    });
  return out.length ? out : DEFAULT_STAGES.map(s => ({ ...s }));
}

/**
 * Cents for each stage so they add up to the total exactly.
 * Percent and fixed stages round to cents. A balance stage takes what is left (the first one,
 * if there are several; any later balance stage is 0). With no balance stage the last stage
 * takes the pennies left over, as before.
 */
export function stageCents(stages, totalCents) {
  const n = stages.length;
  if (!n) return [];
  const own = stages.map(s => s.basis === 'balance' ? 0
    : s.basis === 'percent' ? Math.round(totalCents * (Number(s.value) || 0) / 100)
    : Math.round((Number(s.value) || 0) * 100));
  const bal = stages.findIndex(s => s.basis === 'balance');
  const take = bal >= 0 ? bal : n - 1;
  const others = own.reduce((a, c, i) => (i === take ? a : a + c), 0);
  return own.map((c, i) => (i === take ? totalCents - others : c));
}

/** Dollars for each stage as shown on screen (balance included). */
export function stageAmounts(stages, total) {
  const totalCents = Math.round((Number(total) || 0) * 100);
  if (stages.some(s => s.basis === 'balance')) return stageCents(stages, totalCents).map(c => c / 100);
  // No balance stage: show each stage as typed, so a gap or overrun is visible.
  return stages.map(s => s.basis === 'percent' ? (Number(total) || 0) * (Number(s.value) || 0) / 100 : (Number(s.value) || 0));
}

/** Short label for the "use the default" button, e.g. "$1,000 / 50% / 30% / balance". */
export function scheduleLabel(stages) {
  return stages.map(s => s.basis === 'balance' ? 'balance'
    : s.basis === 'percent' ? `${Number(s.value) || 0}%`
    : `$${(Number(s.value) || 0).toLocaleString('en-US')}`).join(' / ');
}
