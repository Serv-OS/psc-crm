// What a customer still owes on an invoice: its total less live credit notes less money
// already received (0.10.2). Used by invoice-checkout, charge-stage and invoice-public, so a
// card is never charged for credit the customer already has.
import { amountDue, round2 } from './qboSyncPlan.js';

export type Balance = { credits: any[]; credited: number; paid: number; due: number };

export async function invoiceBalance(sb: any, inv: any): Promise<Balance> {
  const { data, error } = await sb.from('credit_notes').select('credit_number, issue_date, reason, total, status')
    .eq('invoice_id', inv.id).neq('status', 'void').order('credit_number');
  // Before SQL 094 there is no credit_notes table: no credits.
  if (error && !['42P01', 'PGRST205'].includes(error.code)) throw new Error(`Could not read credit notes: ${error.message}`);
  const credits = data || [];
  const credited = round2(credits.reduce((s: number, c: any) => s + (Number(c.total) || 0), 0));
  const paid = round2(inv.amount_paid);
  return { credits, credited, paid, due: amountDue(inv.total, credits, paid) };
}
