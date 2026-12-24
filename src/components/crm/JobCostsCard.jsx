import { useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { jobProfit } from '../../../supabase/functions/_shared/qboCostsPayouts.js';

// A job's costs from QuickBooks (0.11.0): every bill, expense or vendor credit line put on this
// job in QuickBooks, read back by the sync, and the job's profit against what was invoiced.
// Owners and editors only (the costs table is not readable by anyone else).
const money = (v) => `${Number(v) < 0 ? '-' : ''}$${Math.abs(Number(v || 0)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function JobCostsCard({ quote, profile }) {
  const [costs, setCosts] = useState(null);
  const [invoices, setInvoices] = useState([]);
  const [open, setOpen] = useState(false);
  const canSee = profile?.role === 'owner' || profile?.role === 'editor';

  useEffect(() => {
    if (!canSee || !quote?.id || !quote?.job_number) return;
    (async () => {
      const [c, inv, cn] = await Promise.all([
        supabase.from('qbo_job_costs').select('*').eq('quote_id', quote.id).order('txn_date', { ascending: false }),
        supabase.from('invoices').select('id,total,status').eq('quote_id', quote.id),
        supabase.from('credit_notes').select('invoice_id,total,status').eq('quote_id', quote.id).neq('status', 'void'),
      ]);
      const credited = new Map();
      for (const n of cn.data || []) credited.set(n.invoice_id, (credited.get(n.invoice_id) || 0) + Number(n.total || 0));
      setInvoices((inv.data || []).map((i) => ({ ...i, credited: credited.get(i.id) || 0 })));
      setCosts(c.error ? [] : c.data || []);
    })();
  }, [quote?.id, quote?.job_number, canSee]);

  if (!canSee || !quote?.job_number || costs === null) return null;
  const p = jobProfit(invoices, costs);

  return (
    <div className="glass-card rounded-2xl overflow-hidden">
      <div className="px-4 py-3 border-b border-bdr flex items-center gap-2">
        <h3 className="text-sm font-bold text-paper">Job {quote.job_number} costs and profit</h3>
        <span className="text-[10px] text-dim">Bills and expenses put on this job in QuickBooks</span>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-4">
        {[['Invoiced', p.sales], ['Costs', p.cost], ['Profit', p.profit]].map(([k, v]) => (
          <div key={k}>
            <div className="text-[10px] font-mono font-bold uppercase tracking-[0.18em] text-dim">{k}</div>
            <div className={`text-lg font-bold font-mono ${k === 'Profit' && v < 0 ? 'text-red-600' : 'text-paper'}`}>{money(v)}</div>
          </div>
        ))}
        <div>
          <div className="text-[10px] font-mono font-bold uppercase tracking-[0.18em] text-dim">Margin</div>
          <div className={`text-lg font-bold font-mono ${p.margin !== null && p.margin < 0 ? 'text-red-600' : 'text-paper'}`}>{p.margin === null ? '—' : `${p.margin}%`}</div>
        </div>
      </div>
      {costs.length === 0 ? (
        <div className="px-4 pb-4 text-xs text-dim">No costs yet. In QuickBooks, put the bill or expense line on customer "Job {quote.job_number}…" and it shows here after the next sync.</div>
      ) : (
        <>
          <button onClick={() => setOpen((v) => !v)} className="px-4 pb-3 text-xs text-ember font-medium">{open ? 'Hide' : 'Show'} {costs.length} cost line{costs.length === 1 ? '' : 's'}</button>
          {open && (
            <table className="w-full text-sm border-t border-bdr">
              <tbody>
                {costs.map((c) => (
                  <tr key={c.id} className="border-b border-bdr last:border-0">
                    <td className="px-4 py-2 text-muted w-24">{c.txn_date}</td>
                    <td className="px-2 py-2 text-paper">{c.vendor || '—'}<div className="text-[11px] text-dim">{[c.qbo_type === 'Purchase' ? 'Expense' : c.qbo_type === 'VendorCredit' ? 'Vendor credit' : 'Bill', c.doc_number, c.account, c.description].filter(Boolean).join(' · ')}</div></td>
                    <td className={`px-4 py-2 text-right font-mono ${Number(c.amount) < 0 ? 'text-emerald-600' : 'text-paper'}`}>{money(c.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  );
}
