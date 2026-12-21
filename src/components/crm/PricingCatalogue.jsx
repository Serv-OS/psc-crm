import { useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { defaultStages, stageAmounts, scheduleLabel } from '../../lib/paymentStages';

/* Pricing catalogue — the editable line-item prices that feed the quote estimator.
 * Replaces the legacy inventory/products screen. Changes here change every new quote's
 * costs; existing saved estimates keep their own snapshot. */

const TABS = [
  ['products', 'Siding products'],
  ['materials', 'Install materials'],
  ['demo', 'Demo rates'],
  ['rates', 'Rates & markup'],
  ['schedule', 'Payment schedule'],
];

const money = (v) => `$${Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function PricingCatalogue({ profile }) {
  const [tab, setTab] = useState('products');
  const [config, setConfig] = useState(null);
  const [products, setProducts] = useState([]);
  const [materials, setMaterials] = useState([]);
  const [demo, setDemo] = useState([]);
  const [sched, setSched] = useState([]); // default payment schedule for new staged quotes
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [loading, setLoading] = useState(true);

  const canWrite = profile.role === 'owner' || profile.role === 'editor';

  useEffect(() => { load(); }, []);

  const load = async () => {
    setLoading(true);
    const [c, p, m, d] = await Promise.all([
      supabase.from('quote_config').select('*').eq('id', 1).maybeSingle(),
      supabase.from('quote_config_products').select('*').order('sort'),
      supabase.from('quote_config_install_materials').select('*').order('sort'),
      supabase.from('quote_config_demo_rates').select('*').order('sort'),
    ]);
    setConfig(c.data || { id: 1, markup_default: 1.6, permits_per_sqft: 0.96, debris_per_sqft: 2, install_mat_divisor: 1000 });
    setProducts(p.data || []);
    setMaterials(m.data || []);
    setDemo(d.data || []);
    setSched(defaultStages(c.data?.default_stages).map((x, i) => ({ ...x, key: i, value: x.value ?? '' })));
    setLoading(false);
  };

  const upd = (setter, list, idx, patch) => setter(list.map((r, i) => i === idx ? { ...r, ...patch } : r));

  const addProduct = () => setProducts([...products, { _new: true, name: '', type: 'sqft', unit_cost: 0, install_rate: 0, unit_label: 'SQFT', sort: products.length, active: true }]);
  const addMaterial = () => setMaterials([...materials, { _new: true, name: '', cost: 0, mult: 1, sort: materials.length, active: true }]);
  const addDemo = () => setDemo([...demo, { _new: true, label: '', rate_per_sqft: 0, sort: demo.length, active: true }]);

  const num = (v) => Number(v) || 0;

  // Build ordered rows (sort = display index) and split brand-new rows from
  // existing ones. New rows MUST omit `id` so the DB default (gen_random_uuid)
  // fills it — sending id:null in a mixed upsert batch violates the NOT NULL
  // constraint and silently fails the whole batch, which is why new line items
  // used to vanish on refresh.
  const partition = (rows, shape) => {
    const ordered = rows.map((r, i) => {
      const out = { ...shape(r), sort: i };
      if (!r._new && r.id) out.id = r.id;
      return out;
    });
    return { inserts: ordered.filter((r) => !r.id), updates: ordered.filter((r) => r.id) };
  };

  const save = async () => {
    setSaving(true); setSaved(false);
    const errors = [];
    if ('default_stages' in config && sched.some(r => !String(r.name || '').trim())) {
      setSaving(false);
      alert('Every payment stage needs a name. Name it or remove it, then save.');
      return;
    }

    const cfg = await supabase.from('quote_config').upsert({
      id: 1,
      markup_default: num(config.markup_default) || 1.6,
      permits_per_sqft: num(config.permits_per_sqft),
      debris_per_sqft: num(config.debris_per_sqft),
      install_mat_divisor: num(config.install_mat_divisor) || 1000,
      trim_sqft_per_length: num(config.trim_sqft_per_length) || 25,
      // Only once SQL 093 has added the column; before that the rest still saves.
      ...('default_stages' in config ? { default_stages: defaultStages(sched) } : {}),
      updated_at: new Date().toISOString(),
    });
    if (cfg.error) errors.push(`Rates: ${cfg.error.message}`);

    const tables = [
      ['quote_config_products', products, (r) => ({ name: r.name, type: r.type || 'sqft', unit_cost: num(r.unit_cost), install_rate: num(r.install_rate), unit_label: r.unit_label, estimate_group: r.estimate_group || null, active: r.active !== false })],
      ['quote_config_install_materials', materials, (r) => ({ name: r.name, cost: num(r.cost), mult: num(r.mult), active: r.active !== false })],
      ['quote_config_demo_rates', demo, (r) => ({ label: r.label, rate_per_sqft: num(r.rate_per_sqft), active: r.active !== false })],
    ];
    for (const [table, rows, shape] of tables) {
      const { inserts, updates } = partition(rows, shape);
      if (inserts.length) {
        const { error } = await supabase.from(table).insert(inserts); // no id → DB generates uuid
        if (error) errors.push(`${table}: ${error.message}`);
      }
      if (updates.length) {
        const { error } = await supabase.from(table).upsert(updates, { onConflict: 'id' });
        if (error) errors.push(`${table}: ${error.message}`);
      }
    }

    setSaving(false);
    if (errors.length) {
      console.error('Pricing catalogue save failed:', errors);
      alert('Some changes could not be saved:\n\n' + errors.join('\n') + '\n\nYour edits are still on screen — please try again.');
      return; // keep local state; do NOT reload (that would wipe unsaved rows)
    }
    setSaved(true); setTimeout(() => setSaved(false), 2500);
    load();
  };

  const input = "w-full px-3 py-2 bg-card border border-bdr rounded-xl text-sm text-paper placeholder-dim focus:outline-none focus:border-ember";
  const cell = "px-2 py-1.5 bg-card border border-bdr rounded-lg text-sm text-paper focus:outline-none focus:border-ember";
  const label = "text-[10px] font-mono font-bold uppercase tracking-[0.18em] text-dim mb-1 block";

  if (loading) return <div className="h-full flex items-center justify-center text-dim text-sm">Loading…</div>;

  return (
    <div className="h-full flex flex-col">
      <div className="px-6 py-4 border-b border-bdr flex items-center gap-3 flex-wrap">
        <div className="flex-1 min-w-0">
          <div className="text-xl font-bold text-paper">Pricing catalogue</div>
          <div className="text-xs text-muted mt-0.5">Line-item prices &amp; rates that feed the quote estimator</div>
        </div>
        {canWrite && (
          <div className="flex items-center gap-2">
            {saved && <span className="text-sm text-emerald-600 font-medium">✓ Saved</span>}
            <button onClick={save} disabled={saving} className="btn-glass px-5 py-2 rounded-xl text-sm font-semibold disabled:opacity-50">{saving ? 'Saving…' : 'Save changes'}</button>
          </div>
        )}
      </div>

      <div className="px-6 pt-4 flex gap-1 border-b border-bdr">
        {TABS.map(([k, lbl]) => (
          <button key={k} onClick={() => setTab(k)} className={`px-3 py-2 text-sm font-medium rounded-t-lg border-b-2 -mb-px ${tab === k ? 'border-ember text-paper' : 'border-transparent text-muted hover:text-paper'}`}>{lbl}</button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-[1100px]">
          {tab === 'products' && (
            <div className="glass-card rounded-2xl overflow-hidden">
              <div className="px-4 py-3 text-[11px] text-dim border-b border-bdr">Type drives the estimator: <span className="font-mono">batten</span> rows are auto-quantified (one batten per 12&quot; of matching panel) — the others just price per unit. Recreating a batten product as <span className="font-mono">sqft</span> silently kills the auto-batten rule. <span className="font-mono">each</span> items count one. Estimate dropdown puts a product in the quick estimate: Siding product, Siding trim or Other item.</div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="text-[10px] uppercase tracking-wider text-dim border-b border-bdr">
                    <th className="text-left px-3 py-2">Product</th><th className="px-2 py-2 w-24">Type</th><th className="px-2 py-2 w-24">Unit</th><th className="px-2 py-2 w-36">Estimate dropdown</th>
                    <th className="text-right px-2 py-2 w-28">Unit cost</th><th className="text-right px-2 py-2 w-28">Install/unit</th>
                    <th className="text-center px-2 py-2 w-20">Active</th>
                  </tr></thead>
                  <tbody>
                    {products.map((p, i) => (
                      <tr key={p.id || `n${i}`} className={`border-b border-bdr/50 ${p.active === false ? 'opacity-50' : ''}`}>
                        <td className="px-3 py-2"><input className={cell + ' w-full'} value={p.name} onChange={e => upd(setProducts, products, i, { name: e.target.value })} placeholder="Product name" disabled={!canWrite} /></td>
                        <td className="px-2 py-2">
                          <select className={cell + ' w-24'} value={p.type || 'sqft'} onChange={e => upd(setProducts, products, i, { type: e.target.value })} disabled={!canWrite}>
                            <option value="sqft">sqft</option>
                            <option value="batten">batten</option>
                            <option value="length">length</option>
                            <option value="each">each</option>
                          </select>
                        </td>
                        <td className="px-2 py-2"><input className={cell + ' w-20'} value={p.unit_label || ''} onChange={e => upd(setProducts, products, i, { unit_label: e.target.value })} placeholder="SQFT" disabled={!canWrite} /></td>
                        <td className="px-2 py-2">
                          <select className={cell + ' w-36'} value={p.estimate_group || ''} onChange={e => upd(setProducts, products, i, { estimate_group: e.target.value || null })} disabled={!canWrite}>
                            <option value="">Not in a dropdown</option>
                            <option value="siding">Siding product</option>
                            <option value="trim">Siding trim</option>
                            <option value="extra">Other item</option>
                          </select>
                        </td>
                        <td className="px-2 py-2"><input type="number" step="0.01" className={cell + ' w-24 text-right'} value={p.unit_cost} onChange={e => upd(setProducts, products, i, { unit_cost: e.target.value })} disabled={!canWrite} /></td>
                        <td className="px-2 py-2"><input type="number" step="0.01" className={cell + ' w-24 text-right'} value={p.install_rate} onChange={e => upd(setProducts, products, i, { install_rate: e.target.value })} disabled={!canWrite} /></td>
                        <td className="px-2 py-2 text-center"><input type="checkbox" checked={p.active !== false} onChange={e => upd(setProducts, products, i, { active: e.target.checked })} disabled={!canWrite} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {canWrite && <div className="p-3 border-t border-bdr"><button onClick={addProduct} className="text-xs text-ember hover:text-ember-deep font-medium">+ Add product</button></div>}
            </div>
          )}

          {tab === 'materials' && (
            <div className="glass-card rounded-2xl overflow-hidden">
              <div className="px-4 py-3 text-[11px] text-dim border-b border-bdr">Quantities auto-calculate as <span className="font-mono">(sq ft ÷ {config.install_mat_divisor}) × multiplier</span> (rounded to 1 dp).</div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="text-[10px] uppercase tracking-wider text-dim border-b border-bdr">
                    <th className="text-left px-3 py-2">Material</th><th className="text-right px-2 py-2 w-28">Cost</th>
                    <th className="text-right px-2 py-2 w-28">Multiplier</th><th className="text-center px-2 py-2 w-20">Active</th>
                  </tr></thead>
                  <tbody>
                    {materials.map((m, i) => (
                      <tr key={m.id || `n${i}`} className={`border-b border-bdr/50 ${m.active === false ? 'opacity-50' : ''}`}>
                        <td className="px-3 py-2"><input className={cell + ' w-full'} value={m.name} onChange={e => upd(setMaterials, materials, i, { name: e.target.value })} placeholder="Material name" disabled={!canWrite} /></td>
                        <td className="px-2 py-2"><input type="number" step="0.01" className={cell + ' w-24 text-right'} value={m.cost} onChange={e => upd(setMaterials, materials, i, { cost: e.target.value })} disabled={!canWrite} /></td>
                        <td className="px-2 py-2"><input type="number" step="0.01" className={cell + ' w-24 text-right'} value={m.mult} onChange={e => upd(setMaterials, materials, i, { mult: e.target.value })} disabled={!canWrite} /></td>
                        <td className="px-2 py-2 text-center"><input type="checkbox" checked={m.active !== false} onChange={e => upd(setMaterials, materials, i, { active: e.target.checked })} disabled={!canWrite} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {canWrite && <div className="p-3 border-t border-bdr"><button onClick={addMaterial} className="text-xs text-ember hover:text-ember-deep font-medium">+ Add material</button></div>}
            </div>
          )}

          {tab === 'demo' && (
            <div className="glass-card rounded-2xl overflow-hidden">
              <div className="px-4 py-3 text-[11px] text-dim border-b border-bdr">Demo cost = total sq ft × rate per sq ft.</div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="text-[10px] uppercase tracking-wider text-dim border-b border-bdr">
                    <th className="text-left px-3 py-2">Demo type</th><th className="text-right px-2 py-2 w-32">Rate / sq ft</th><th className="text-center px-2 py-2 w-20">Active</th>
                  </tr></thead>
                  <tbody>
                    {demo.map((d, i) => (
                      <tr key={d.id || `n${i}`} className={`border-b border-bdr/50 ${d.active === false ? 'opacity-50' : ''}`}>
                        <td className="px-3 py-2"><input className={cell + ' w-full'} value={d.label} onChange={e => upd(setDemo, demo, i, { label: e.target.value })} placeholder="e.g. Demo Siding and Trim" disabled={!canWrite} /></td>
                        <td className="px-2 py-2"><input type="number" step="0.01" className={cell + ' w-28 text-right'} value={d.rate_per_sqft} onChange={e => upd(setDemo, demo, i, { rate_per_sqft: e.target.value })} disabled={!canWrite} /></td>
                        <td className="px-2 py-2 text-center"><input type="checkbox" checked={d.active !== false} onChange={e => upd(setDemo, demo, i, { active: e.target.checked })} disabled={!canWrite} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {canWrite && <div className="p-3 border-t border-bdr"><button onClick={addDemo} className="text-xs text-ember hover:text-ember-deep font-medium">+ Add demo type</button></div>}
            </div>
          )}

          {tab === 'schedule' && (() => {
            const ready = 'default_stages' in config;
            const example = 26694.12;
            const amounts = stageAmounts(sched, example);
            const updS = (i, patch) => setSched(sched.map((r, j) => j === i ? { ...r, ...patch } : r));
            return (
              <div className="glass-card rounded-2xl p-5 space-y-4 max-w-2xl">
                <div>
                  <div className="text-sm font-bold text-paper">Default payment schedule</div>
                  <div className="text-xs text-muted mt-0.5">Every new staged quote starts with these stages. The quoter can still change them on the quote. Saved quotes keep their own.</div>
                </div>
                {!ready && <div className="text-xs text-amber-700 bg-amber/10 rounded-lg px-3 py-2">Run SQL 093 to save changes here. Until then new quotes use the stages shown.</div>}
                <table className="w-full text-sm">
                  <thead><tr className="text-[10px] uppercase tracking-wider text-dim">
                    <th className="text-left py-1">Stage name</th><th className="py-1 w-28">Type</th><th className="text-right py-1 w-24">Value</th><th className="text-right py-1 w-28">On a {money(example)} job</th><th className="w-6"></th>
                  </tr></thead>
                  <tbody>
                    {sched.map((r, i) => (
                      <tr key={r.key} className="border-t border-bdr/50">
                        <td className="py-1.5 pr-2"><input className={input} value={r.name} onChange={e => updS(i, { name: e.target.value })} disabled={!canWrite} placeholder="Stage name" /></td>
                        <td className="py-1.5 pr-2"><select className={input} value={r.basis} onChange={e => updS(i, { basis: e.target.value })} disabled={!canWrite}>
                          <option value="fixed">Dollars</option><option value="percent">Percent</option><option value="balance">Balance</option></select></td>
                        <td className="py-1.5 pr-2 text-right">{r.basis === 'balance'
                          ? <span className="text-xs text-dim">what is left</span>
                          : <input type="number" min="0" className={input + ' text-right'} value={r.value} onChange={e => updS(i, { value: e.target.value })} disabled={!canWrite} />}</td>
                        <td className={`py-1.5 text-right font-mono ${amounts[i] < 0 ? 'text-red-600' : 'text-paper'}`}>{money(amounts[i])}</td>
                        <td className="py-1.5 text-center">{canWrite && sched.length > 1 && <button onClick={() => setSched(sched.filter((_, j) => j !== i))} className="text-red-500">×</button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {canWrite && <button onClick={() => setSched([...sched, { key: Date.now(), name: '', basis: 'percent', value: '' }])} className="text-xs text-ember font-medium">+ Add stage</button>}
                <div className="text-[11px] text-dim">The first stage is the deposit, taken when the customer signs. Make the last stage Balance so the stages always add up to the price. Shown on the quote as: {scheduleLabel(defaultStages(sched))}</div>
              </div>
            );
          })()}
          {tab === 'rates' && (
            <div className="glass-card rounded-2xl p-5 space-y-4 max-w-md">
              <div className="text-sm font-bold text-paper">Project rates &amp; default markup</div>
              <div><label className={label}>Default markup ×</label><input type="number" step="0.05" min="1" className={input} value={config.markup_default} onChange={e => setConfig({ ...config, markup_default: e.target.value })} disabled={!canWrite} />
                <div className="text-[10px] text-dim mt-1">Sale price = total cost × markup. Quoters can override per quote.</div></div>
              <div><label className={label}>Permits per sq ft</label><input type="number" step="0.01" className={input} value={config.permits_per_sqft} onChange={e => setConfig({ ...config, permits_per_sqft: e.target.value })} disabled={!canWrite} /></div>
              <div><label className={label}>Debris removal per sq ft</label><input type="number" step="0.01" className={input} value={config.debris_per_sqft} onChange={e => setConfig({ ...config, debris_per_sqft: e.target.value })} disabled={!canWrite} /></div>
              <div><label className={label}>Sq ft per trim length</label><input type="number" step="1" min="1" className={input} value={config.trim_sqft_per_length ?? 25} onChange={e => setConfig({ ...config, trim_sqft_per_length: e.target.value })} disabled={!canWrite} />
                <div className="text-[10px] text-dim mt-1">Quick estimate: trim lengths = sq ft ÷ this, rounded up. The quoter can type a number instead.</div></div>
              <div><label className={label}>Install-material divisor</label><input type="number" className={input} value={config.install_mat_divisor} onChange={e => setConfig({ ...config, install_mat_divisor: e.target.value })} disabled={!canWrite} />
                <div className="text-[10px] text-dim mt-1">Material qty = (sq ft ÷ divisor) × multiplier.</div></div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
