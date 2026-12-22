import { useEffect, useState, useCallback } from 'react';
import { supabase } from '../../lib/supabase';
import { ArrowLeft, Send, Link2, Trash2, Plus, Check, Ban, Repeat, CreditCard, FileDown, Undo2 } from 'lucide-react';
import { money, invStatus, INV_BADGE } from './InvoicesPanel.jsx';
import { downloadInvoicePdf } from '../../lib/invoicePdf';

const FN = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1`;

// Tell QuickBooks about a change now rather than at the next 15 minute sync. Silent: when
// QuickBooks is not connected, or a sync is already running, the timer picks it up.
function qboPush(type, id) {
  supabase.auth.getSession().then(({ data: { session } }) => fetch(`${FN}/qbo-sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token}` },
    body: JSON.stringify({ action: 'sync_one', type, id }),
  })).catch(() => {});
}

export default function InvoiceBuilder({ invoiceId, profile, onClose, onNavigate }) {
  const [inv, setInv] = useState(null);
  const [marking, setMarking] = useState(false);
  const [lines, setLines] = useState([]);
  const [companies, setCompanies] = useState([]);
  const [locations, setLocations] = useState([]);
  const [contacts, setContacts] = useState([]);
  const [products, setProducts] = useState([]);
  const [stockCounts, setStockCounts] = useState({});
  const [globalTerms, setGlobalTerms] = useState('');
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [charging, setCharging] = useState(false);
  const [stage, setStage] = useState(null);
  const [cardOnFile, setCardOnFile] = useState(false);
  const [seller, setSeller] = useState(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [flash, setFlash] = useState('');
  const [credits, setCredits] = useState([]);
  const canWrite = profile.role === 'owner' || profile.role === 'editor';

  const load = useCallback(async () => {
    const [i, li, c, l, ct, st, pr, sk] = await Promise.all([
      supabase.from('invoices').select('*').eq('id', invoiceId).single(),
      supabase.from('invoice_line_items').select('*').eq('invoice_id', invoiceId).order('sort'),
      supabase.from('companies').select('id, name, address, city, postcode').order('name'),
      supabase.from('locations').select('id, name, company_id, address, city, postcode').order('name'),
      supabase.from('contacts').select('id, first_name, last_name, email').order('last_name'),
      supabase.from('support_settings').select('invoice_terms, business_name, business_address, business_email, business_phone, logo_url, quote_accent').eq('id', 1).maybeSingle(),
      supabase.from('products').select('id, name, description, default_price, category').eq('active', true).order('name'),
      supabase.from('inv_serials').select('product_id').eq('status', 'in_stock'),
    ]);
    setInv(i.data);
    supabase.from('credit_notes').select('*').eq('invoice_id', invoiceId).order('credit_number').then(r => setCredits(r.data || []));
    setLines((li.data || []).length ? li.data : [{ _new: true, name: '', description: '', qty: 1, unit_price: 0, tax_rate: 0 }]);
    setCompanies(c.data || []); setLocations(l.data || []); setContacts(ct.data || []);
    setProducts(pr.data || []);
    const counts = {};
    (sk.data || []).forEach(r => { counts[r.product_id] = (counts[r.product_id] || 0) + 1; });
    setStockCounts(counts);
    setGlobalTerms(st.data?.invoice_terms || '');
    setSeller(st.data || {});
    // Staged billing: this invoice's stage + whether a card is on file for the job
    if (i.data?.stage_id) supabase.from('payment_stages').select('name, status, is_deposit, amount').eq('id', i.data.stage_id).maybeSingle().then(r => setStage(r.data));
    else setStage(null);
    if (i.data?.quote_id) supabase.from('quotes').select('stripe_payment_method_id').eq('id', i.data.quote_id).maybeSingle().then(r => setCardOnFile(!!r.data?.stripe_payment_method_id));
    else setCardOnFile(false);
  }, [invoiceId]);
  useEffect(() => { load(); }, [load]);

  if (!inv) return <div className="h-full flex items-center justify-center text-dim text-sm">Loading invoice…</div>;

  const st = invStatus(inv);
  const locked = ['paid', 'void'].includes(inv.status);
  // Stage invoices are generated from the quote's payment schedule — their line
  // items (and thus the amount charged) are fixed; only the rest stays editable.
  const lineLocked = locked || !!inv.stage_id;
  const set = (k, v) => setInv(p => ({ ...p, [k]: v }));
  const setLine = (i, k, v) => setLines(p => p.map((l, j) => j === i ? { ...l, [k]: v } : l));
  const locs = locations.filter(l => !inv.company_id || l.company_id === inv.company_id);

  const subtotal = lines.reduce((s, l) => s + (Number(l.qty) || 0) * (Number(l.unit_price) || 0), 0);
  const taxAmount = lines.reduce((s, l) => s + (Number(l.qty) || 0) * (Number(l.unit_price) || 0) * (Number(l.tax_rate) || 0) / 100, 0);
  const total = subtotal + taxAmount;

  const notify = (msg) => { setFlash(msg); setTimeout(() => setFlash(''), 2500); };

  const save = async (extra = {}) => {
    setSaving(true);
    const patch = {
      company_id: inv.company_id || null, location_id: inv.location_id || null, contact_id: inv.contact_id || null,
      email_to: (inv.email_to || '').trim() || null, issue_date: inv.issue_date, due_date: inv.due_date || null,
      subtotal, tax_amount: taxAmount, total,
      terms: (inv.terms || '').trim() || null, notes: (inv.notes || '').trim() || null,
      po_number: (inv.po_number || '').trim() || null, ...extra,
    };
    const { error } = await supabase.from('invoices').update(patch).eq('id', invoiceId);
    if (!error) {
      await supabase.from('invoice_line_items').delete().eq('invoice_id', invoiceId);
      const clean = lines.filter(l => (l.name || '').trim());
      if (clean.length) {
        await supabase.from('invoice_line_items').insert(clean.map((l, i) => ({
          invoice_id: invoiceId, name: l.name.trim(), description: (l.description || '').trim() || null,
          qty: Number(l.qty) || 1, unit_price: Number(l.unit_price) || 0,
          tax_rate: Number(l.tax_rate) || 0, sort: i,
        })));
      }
    }
    setSaving(false);
    if (error) { alert(error.message); return false; }
    load();
    return true;
  };

  const sendInvoice = async () => {
    let to = inv.email_to || contacts.find(c => c.id === inv.contact_id)?.email || '';
    to = prompt('Send invoice to:', to);
    if (!to) return;
    if (!(await save())) return;
    setSending(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const res = await fetch(`${FN}/invoice-send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({ invoice_id: invoiceId, to: to.trim() }),
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || 'Send failed');
      notify(`Sent to ${d.to}`);
      qboPush('invoice', invoiceId);
      load();
    } catch (e) { alert('Send failed: ' + e.message); }
    setSending(false);
  };

  const copyLink = async () => {
    await save();
    const url = `${window.location.origin}/i/${inv.public_token}`;
    try { await navigator.clipboard.writeText(url); notify('Link copied'); } catch { prompt('Invoice link:', url); }
  };

  // One-click PDF. Persists edits first (unless locked) so the file matches the
  // saved invoice, then renders client-side via the lazy-loaded generator.
  const downloadPdf = async () => {
    setPdfBusy(true);
    try {
      if (!locked && !(await save())) { setPdfBusy(false); return; }
      const company = companies.find(c => c.id === inv.company_id);
      const location = locations.find(l => l.id === inv.location_id);
      const contact = contacts.find(c => c.id === inv.contact_id);
      const addr = (o) => o ? [o.address, o.city, o.postcode].filter(Boolean).join(', ') : '';
      await downloadInvoicePdf({
        inv: { ...inv, terms: inv.terms || globalTerms }, lines,
        totals: { subtotal, tax: taxAmount, total, paid: inv.amount_paid },
        seller: {
          name: seller?.business_name, address: seller?.business_address,
          email: seller?.business_email, phone: seller?.business_phone,
          logo_url: seller?.logo_url, accent: seller?.quote_accent,
        },
        billTo: {
          companyName: company?.name, companyAddress: addr(company),
          contactName: contact ? [contact.first_name, contact.last_name].filter(Boolean).join(' ') : '',
          contactEmail: contact?.email,
          locationName: location?.name, locationAddress: addr(location),
        },
        fmt: money, taxLabel: 'Sales Tax', dateLocale: 'en-US',
      });
      notify('PDF downloaded');
    } catch (e) { alert('PDF failed: ' + e.message); }
    setPdfBusy(false);
  };

  // Money received outside Stripe. What is still owed (total less credit notes less money already
  // in) is recorded as one payment, with how it came in; QuickBooks gets it as one Payment.
  const markPaid = async () => {
    if (marking) return;
    const already = Number(inv.amount_paid || 0);
    const due = Math.max(0, Math.round((total - credited - already) * 100) / 100);
    const how = prompt(`Mark INV-${inv.invoice_number} paid outside Stripe.\n\nAmount received: ${money(due)}${credited ? ` (after ${money(credited)} of credit notes)` : ''}.\n\nHow was it paid? For example: check 1234, bank transfer, financing.`, '');
    if (how == null) return;
    setMarking(true);
    try {
      // One server step: records the payment and marks the invoice paid, or refuses if it already is.
      const { error } = await supabase.rpc('invoice_mark_paid', { p_invoice: invoiceId, p_note: how.trim() || null });
      if (error) { alert(error.message); return; }
      await load();
      qboPush('invoice', invoiceId);
      notify('Marked paid');
    } finally {
      setMarking(false);
    }
  };
  // Charge the card captured at contract signing (off-session). The webhook
  // finalises the invoice → paid, so we only kick it off here.
  const chargeCard = async () => {
    // Stage invoices are charged at their FROZEN schedule amount server-side, so we
    // don't save (and can't change) their lines here. Other invoices save first.
    // What charge-stage will take: the stage amount (or the total), but never more than is still
    // owed after credit notes and money already in.
    const base = stage ? Number(stage.amount ?? inv.total) : total;
    const owed = Math.max(0, Math.round((total - credited - Number(inv.amount_paid || 0)) * 100) / 100);
    const chargeAmount = Math.min(base, owed);
    if (!confirm(`Charge ${money(chargeAmount)} to the card on file for INV-${inv.invoice_number}?`)) return;
    if (!stage && !(await save())) return;
    setCharging(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const res = await fetch(`${FN}/charge-stage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({ invoice_id: invoiceId }),
      });
      const d = await res.json();
      if (!res.ok) {
        if (d.code === 'no_card' || d.code === 'authentication_required') {
          if (confirm(`${d.error}\n\nCopy the customer payment link to send instead?`)) copyLink();
        } else alert('Charge failed: ' + (d.error || 'Unknown error'));
        setCharging(false); return;
      }
      notify(d.status === 'paid_by_credit' ? 'Paid in full by credit notes' : d.status === 'succeeded' ? 'Card charged ✓' : `Charge ${d.status}…`);
      load();
    } catch (e) { alert('Charge failed: ' + e.message); }
    setCharging(false);
  };
  const voidInvoice = async () => {
    if (!confirm('Void this invoice? The public link will stop working.')) return;
    if (await save({ status: 'void' })) qboPush('invoice', invoiceId);
  };

  // Credit notes: money taken off this invoice. One line, "Credit", with the reason.
  const liveCredits = credits.filter(c => c.status !== 'void');
  const credited = liveCredits.reduce((s, c) => s + Number(c.total || 0), 0);
  const addCredit = async () => {
    const room = Math.max(0, Number(inv.total || 0) - credited);
    const raw = prompt(`Credit note for INV-${inv.invoice_number}. Amount (up to ${money(room)}):`, '');
    if (raw == null) return;
    const amount = Math.round(Number(String(raw).replace(/[$,\s]/g, '')) * 100) / 100;
    if (!(amount > 0) || amount > room + 0.005) { alert(`Enter an amount above 0 and no more than ${money(room)}.`); return; }
    const reason = (prompt('Reason (shown on the credit note):', '') || '').trim();
    if (!reason) { alert('A credit note needs a reason.'); return; }
    let contactId = inv.contact_id;
    if (!contactId && inv.quote_id) contactId = (await supabase.from('quotes').select('contact_id').eq('id', inv.quote_id).maybeSingle()).data?.contact_id || null;
    const { data: cn, error } = await supabase.from('credit_notes').insert({
      invoice_id: invoiceId, contact_id: contactId, quote_id: inv.quote_id || null, reason,
      subtotal: amount, total: amount, created_by: profile.id,
    }).select('*').single();
    if (error) { alert(error.message); return; }
    const { error: lErr } = await supabase.from('credit_note_lines').insert({ credit_note_id: cn.id, name: 'Credit', description: reason, qty: 1, unit_price: amount, sort: 0 });
    // Credit notes are never deleted: one whose line failed to save is voided instead.
    if (lErr) { await supabase.from('credit_notes').update({ status: 'void' }).eq('id', cn.id); alert(lErr.message); return; }
    notify(`Credit note CN-${cn.credit_number} raised`);
    qboPush('credit_note', cn.id);
    load();
  };
  const voidCredit = async (cn) => {
    if (!confirm(`Void credit note CN-${cn.credit_number} (${money(cn.total)})?`)) return;
    const { error } = await supabase.from('credit_notes').update({ status: 'void' }).eq('id', cn.id);
    if (error) { alert(error.message); return; }
    qboPush('credit_note', cn.id);
    load();
  };
  const del = async () => {
    if (!confirm(`Delete invoice INV-${inv.invoice_number}? This cannot be undone.`)) return;
    await supabase.from('invoices').delete().eq('id', invoiceId);
    onClose();
  };

  const input = "w-full px-3 py-2 bg-card border border-bdr rounded-xl text-sm text-paper placeholder-dim focus:outline-none focus:border-ember disabled:opacity-60";
  const cell = "px-2 py-1.5 bg-card border border-bdr rounded-lg text-sm text-paper placeholder-dim focus:outline-none focus:border-ember disabled:opacity-60";
  const label = "text-[10px] font-mono font-bold uppercase tracking-[0.18em] text-dim mb-1 block";

  return (
    <div className="h-full flex flex-col">
      {/* Header */}
      <div className="px-6 py-4 border-b border-bdr flex items-center gap-3 flex-wrap">
        <button onClick={onClose} className="text-muted hover:text-paper"><ArrowLeft size={18} /></button>
        <div className="text-xl font-bold text-paper">INV-{inv.invoice_number}</div>
        <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-lg ${INV_BADGE[st]}`}>{st}</span>
        {stage && <span className="text-[10px] font-semibold px-2 py-0.5 rounded-lg bg-blue-500/10 text-blue-700 border border-blue-500/20">{stage.is_deposit ? 'Deposit' : 'Stage'}: {stage.name}</span>}
        {inv.recurring_id && <span className="text-[10px] text-uv flex items-center gap-1"><Repeat size={11} /> from recurring schedule</span>}
        {flash && <span className="text-xs text-emerald-600 font-semibold">✓ {flash}</span>}
        {canWrite && (
          <div className="flex gap-2 ml-auto flex-wrap">
            {!locked && <button onClick={() => save().then(ok => ok && notify('Saved'))} disabled={saving} className="btn-ghost px-4 py-2 rounded-xl text-sm disabled:opacity-50">{saving ? 'Saving…' : 'Save'}</button>}
            <button onClick={copyLink} className="btn-ghost px-3 py-2 rounded-xl text-sm flex items-center gap-1.5"><Link2 size={14} /> Copy link</button>
            <button onClick={downloadPdf} disabled={pdfBusy} title="Download this invoice as a PDF" className="btn-ghost px-3 py-2 rounded-xl text-sm flex items-center gap-1.5 disabled:opacity-50"><FileDown size={14} /> {pdfBusy ? 'Preparing…' : 'PDF'}</button>
            {!locked && <button onClick={sendInvoice} disabled={sending} className="btn-glass px-4 py-2 rounded-xl text-sm font-semibold flex items-center gap-1.5 disabled:opacity-50"><Send size={14} /> {sending ? 'Sending…' : inv.sent_at ? 'Resend' : 'Send'}</button>}
            {!locked && <button onClick={chargeCard} disabled={charging} title={cardOnFile ? 'Charge the card captured at signing' : 'No card on file — falls back to a payment link'} className="px-3 py-2 rounded-xl text-sm font-semibold bg-blue-500/15 text-blue-700 border border-blue-500/30 flex items-center gap-1.5 disabled:opacity-50"><CreditCard size={14} /> {charging ? 'Charging…' : 'Charge card'}</button>}
            {!locked && <button onClick={markPaid} disabled={marking} className="disabled:opacity-50 px-3 py-2 rounded-xl text-sm font-semibold bg-emerald-500/15 text-emerald-700 border border-emerald-500/30 flex items-center gap-1.5"><Check size={14} /> Mark paid</button>}
            {inv.status !== 'draft' && inv.status !== 'void' && <button onClick={addCredit} title="Raise a credit note against this invoice" className="btn-ghost px-3 py-2 rounded-xl text-sm flex items-center gap-1.5"><Undo2 size={14} /> Credit note</button>}
            {!locked && <button onClick={voidInvoice} title="Void" className="btn-ghost px-3 py-2 rounded-xl text-sm flex items-center gap-1.5 text-muted"><Ban size={14} /></button>}
            {profile.role === 'owner' && <button onClick={del} title="Delete" className="px-3 py-2 text-red-600 border border-red-200 rounded-xl hover:bg-red-50"><Trash2 size={14} /></button>}
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-[900px] mx-auto space-y-5">

          {/* Customer + dates */}
          <div className="glass-card rounded-2xl p-5 grid grid-cols-2 md:grid-cols-3 gap-3">
            <div><label className={label}>Location</label>
              <select className={input} disabled={locked} value={inv.location_id || ''} onChange={e => set('location_id', e.target.value || null)}>
                <option value="">—</option>{locs.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>
            <div><label className={label}>Contact</label>
              <select className={input} disabled={locked} value={inv.contact_id || ''} onChange={e => set('contact_id', e.target.value || null)}>
                <option value="">—</option>{contacts.map(c => <option key={c.id} value={c.id}>{[c.first_name, c.last_name].filter(Boolean).join(' ') || c.email}</option>)}</select></div>
            <div><label className={label}>Send to (email)</label><input className={input} disabled={locked} value={inv.email_to || ''} onChange={e => set('email_to', e.target.value)} placeholder="defaults to contact" /></div>
            <div><label className={label}>PO number</label><input className={input} disabled={locked} value={inv.po_number || ''} onChange={e => set('po_number', e.target.value)} placeholder="Customer purchase order ref" /></div>
            <div><label className={label}>Issue date</label><input type="date" className={input} disabled={locked} value={inv.issue_date || ''} onChange={e => set('issue_date', e.target.value)} /></div>
            <div><label className={label}>Due date</label><input type="date" className={input} disabled={locked} value={inv.due_date || ''} onChange={e => set('due_date', e.target.value)} /></div>
          </div>

          {/* Lines */}
          <div className="glass-card rounded-2xl p-5 space-y-2">
            <div className="flex items-center gap-3">
              <span className={label + ' !mb-0'}>Line items</span>
              {inv.stage_id && <span className="text-[10px] text-blue-700">Set by the payment schedule — not editable here</span>}
              {!lineLocked && (
                <div className="ml-auto flex items-center gap-3">
                  {products.length > 0 ? (
                    <select className={input + ' !w-60 !py-1.5 text-xs'} value=""
                      onChange={e => {
                        const p = products.find(x => x.id === e.target.value);
                        if (p) setLines(prev => {
                          const blank = prev.length === 1 && !(prev[0].name || '').trim();
                          const line = { _new: true, name: p.name, description: p.description || '', qty: 1, unit_price: Number(p.default_price) || 0, tax_rate: 0 };
                          return blank ? [line] : [...prev, line];
                        });
                      }}>
                      <option value="">+ Add from products…</option>
                      {products.map(p => <option key={p.id} value={p.id}>
                        {p.name} — ${Number(p.default_price).toLocaleString('en-US')}{stockCounts[p.id] != null ? ` (${stockCounts[p.id]} in stock)` : ''}
                      </option>)}
                    </select>
                  ) : (
                    <span className="text-[11px] text-dim italic">Add line items with “Blank line”.</span>
                  )}
                  <button onClick={() => setLines(p => [...p, { _new: true, name: '', description: '', qty: 1, unit_price: 0, tax_rate: 0 }])}
                    className="text-xs text-ember hover:text-ember-deep font-medium flex items-center gap-1"><Plus size={13} /> Blank line</button>
                </div>
              )}
            </div>
            {lines.length === 0 && <div className="text-xs text-dim italic py-4 text-center">No line items yet. Add from products or start a blank line.</div>}
            {lines.map((l, i) => (
              <div key={l.id || `n${i}`} className="glass-inner rounded-xl p-3 space-y-2">
                <div className="flex items-center gap-2">
                  <input className={cell + ' flex-1'} disabled={lineLocked} value={l.name} onChange={e => setLine(i, 'name', e.target.value)} placeholder="Item name — e.g. Card terminal" />
                  {!lineLocked && <button onClick={() => setLines(p => p.filter((_, j) => j !== i))} title="Remove line" className="text-red-500 hover:text-red-600 text-sm shrink-0">&times;</button>}
                </div>
                <input className={cell + ' w-full text-xs'} disabled={lineLocked} value={l.description || ''} onChange={e => setLine(i, 'description', e.target.value)} placeholder="Description (shown on the invoice)" />
                <div className="grid grid-cols-3 gap-2">
                  <div><span className="text-[9px] text-dim block">Qty</span>
                    <input type="number" className={cell + ' w-full'} disabled={lineLocked} value={l.qty} onChange={e => setLine(i, 'qty', e.target.value)} placeholder="1" /></div>
                  <div><span className="text-[9px] text-dim block">Unit $ (ex tax)</span>
                    <input type="number" className={cell + ' w-full'} disabled={lineLocked} value={l.unit_price} onChange={e => setLine(i, 'unit_price', e.target.value)} placeholder="0.00" /></div>
                  <div><span className="text-[9px] text-dim block">Sales Tax %</span>
                    <input type="number" className={cell + ' w-full'} disabled={lineLocked} value={l.tax_rate ?? 0} onChange={e => setLine(i, 'tax_rate', e.target.value)} placeholder="0" /></div>
                </div>
                <div className="text-right text-xs text-muted">
                  Net: <span className="text-paper font-mono font-semibold">{money((Number(l.qty) || 0) * (Number(l.unit_price) || 0))}</span>
                  <span className="mx-1.5 text-dim">·</span>
                  Tax: <span className="text-paper font-mono font-semibold">{money((Number(l.qty) || 0) * (Number(l.unit_price) || 0) * (Number(l.tax_rate) || 0) / 100)}</span>
                </div>
              </div>
            ))}
            <div className="flex justify-end pt-2 border-t border-bdr">
              <div className="w-64 space-y-1.5 text-sm">
                <div className="flex justify-between text-muted"><span>Subtotal</span><span className="tabular-nums">{money(subtotal)}</span></div>
                <div className="flex justify-between text-muted"><span>Sales Tax</span><span className="tabular-nums">{money(taxAmount)}</span></div>
                <div className="flex justify-between text-base font-bold text-paper pt-1.5 border-t border-bdr"><span>Total</span><span className="tabular-nums">{money(total)}</span></div>
                {inv.status === 'paid' && <div className="flex justify-between text-emerald-600 font-semibold"><span>Paid</span><span className="tabular-nums">{money(inv.amount_paid ?? total)}</span></div>}
                {credited > 0 && <div className="flex justify-between text-muted"><span>Credited</span><span className="tabular-nums">-{money(credited)}</span></div>}
              </div>
            </div>
          </div>

          {/* Credit notes */}
          {credits.length > 0 && (
            <div className="glass-card rounded-2xl p-5 space-y-2">
              <span className={label}>Credit notes</span>
              {credits.map(cn => (
                <div key={cn.id} className="flex items-center gap-3 glass-inner rounded-xl px-3 py-2 text-sm">
                  <span className="font-semibold text-paper">CN-{cn.credit_number}</span>
                  <span className="text-muted">{cn.issue_date}</span>
                  <span className="flex-1 text-muted truncate">{cn.reason}</span>
                  <span className={`tabular-nums font-mono ${cn.status === 'void' ? 'line-through text-dim' : 'text-paper'}`}>{money(cn.total)}</span>
                  {cn.status === 'void' ? <span className="text-[10px] font-bold uppercase text-dim">void</span>
                    : canWrite && <button onClick={() => voidCredit(cn)} className="text-xs text-muted hover:text-red-600">Void</button>}
                </div>
              ))}
            </div>
          )}

          {/* Notes + terms */}
          <div className="glass-card rounded-2xl p-5 space-y-3">
            <div><label className={label}>Notes (shown on the invoice)</label>
              <textarea className={input + ' resize-none'} rows={2} disabled={locked} value={inv.notes || ''} onChange={e => set('notes', e.target.value)} /></div>
            <div><label className={label}>Terms</label>
              <textarea className={input + ' resize-none'} rows={3} disabled={locked} value={inv.terms || ''} onChange={e => set('terms', e.target.value)}
                placeholder={globalTerms ? `Default: ${globalTerms.slice(0, 120)}…` : 'Falls back to the global invoice terms in Settings'} /></div>
          </div>

        </div>
      </div>
    </div>
  );
}
