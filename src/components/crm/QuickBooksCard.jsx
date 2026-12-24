import { useEffect, useState, useCallback } from 'react';
import { supabase } from '../../lib/supabase';

// Settings > QuickBooks (0.10.0). Owners connect, choose accounts, switch test mode and clean up
// test records; owners and editors can see the sync and press Sync now.
const FN = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1`;

async function call(fn, body) {
  const { data: { session } } = await supabase.auth.getSession();
  const res = await fetch(`${FN}/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token}` },
    body: JSON.stringify(body),
  });
  let d = {};
  try { d = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw new Error(d.error || `QuickBooks request failed (${res.status})`);
  return d;
}

const when = (iso) => iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never';
const RETURN_WORDS = {
  denied: 'QuickBooks sign in was cancelled.', error: 'QuickBooks sign in failed. Try again.', invalid: 'That QuickBooks sign in link was not valid. Try again.',
  expired: 'The QuickBooks sign in took too long. Try again.', other_user: 'The QuickBooks sign in was started by another user. Start it again yourself.',
  other_company: 'Refused: CRM records are linked to a different QuickBooks company. To move to this company, use "Forget links" below first.',
};

export default function QuickBooksCard({ profile }) {
  const isOwner = profile.role === 'owner';
  const canSend = isOwner || profile.role === 'editor';
  const [conn, setConn] = useState(null);
  const [sync, setSync] = useState(null);
  const [accounts, setAccounts] = useState(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [showLog, setShowLog] = useState(false);

  const load = useCallback(async () => {
    if (!canSend) return;
    try {
      const [c, s] = await Promise.all([
        isOwner ? call('qbo-connect', { action: 'status' }).catch((e) => ({ error: e.message })) : Promise.resolve(null),
        call('qbo-sync', { action: 'status' }).catch((e) => ({ error: e.message })),
      ]);
      setConn(c); setSync(s);
    } catch (e) { setMsg(e.message); }
  }, [isOwner, canSend]);

  // Back from Intuit's sign in page: finish it as this owner, then tidy the address bar.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const r = q.get('qbo');
    if (!r) { load(); return; }
    const strip = () => {
      ['qbo', 'qbo_code', 'qbo_realm', 'qbo_state'].forEach((k) => q.delete(k));
      const rest = q.toString();
      window.history.replaceState({}, '', window.location.pathname + (rest ? `?${rest}` : ''));
    };
    if (r !== 'finish') { setMsg(RETURN_WORDS[r] || 'QuickBooks sign in did not finish.'); strip(); load(); return; }
    (async () => {
      setBusy('connect');
      try {
        const d = await call('qbo-connect', { action: 'oauth_finish', code: q.get('qbo_code'), realmId: q.get('qbo_realm'), state: q.get('qbo_state') });
        setMsg(d.ok ? `Connected to ${d.companyName || 'QuickBooks'}.` : (RETURN_WORDS[d.result] || d.error || 'QuickBooks sign in did not finish.'));
      } catch (e) { setMsg(e.message); }
      strip(); setBusy(''); load();
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (key, fn, body, after) => {
    setBusy(key); setMsg('');
    try { const d = await call(fn, body); if (after) after(d); }
    catch (e) { setMsg(e.message); }
    setBusy(''); load();
  };

  const connect = (environment = 'production') => run('connect', 'qbo-connect', { action: 'oauth_start', environment, returnUrl: window.location.origin + '/' }, (d) => { window.location.href = d.url; });
  const disconnect = () => { if (confirm('Disconnect QuickBooks? Nothing more is sent until you connect again. Records already in QuickBooks stay there.')) run('disconnect', 'qbo-connect', { action: 'disconnect' }); };
  const loadAccounts = () => run('accounts', 'qbo-sync', { action: 'accounts' }, setAccounts);
  const saveSetting = (patch) => run('settings', 'qbo-sync', { action: 'settings', ...patch });
  const syncNow = () => run('sync', 'qbo-sync', { action: 'sync_now' }, (d) => setMsg(d.busy ? d.message : `Sync done: ${d.sent?.length || 0} sent${d.errors?.length ? `, ${d.errors.length} failed` : ''}${d.attention?.length ? `, ${d.attention.length} need a person` : ''}${d.partial ? '. More to send: press Sync now again.' : '.'}`));
  const syncProducts = () => run('products', 'qbo-sync', { action: 'sync_products' }, (d) => setMsg(`${d.items} of ${d.of} items are in QuickBooks${d.made?.length ? ` (${d.made.length} new)` : ''}.${d.errors?.length ? ` Failed: ${d.errors.join('; ')}` : ''}`));
  const resolve = (logId) => run('resolve', 'qbo-sync', { action: 'resolve', logId });
  const forgetLinks = () => {
    const t = prompt('This forgets which CRM records are in QuickBooks, so the next sync makes (or finds) them all again in the company you connect.\n\nOnly do this to move to a DIFFERENT QuickBooks company. Type FORGET to go on.');
    if (t !== 'FORGET') return;
    run('forget', 'qbo-connect', { action: 'forget_links', confirm: 'FORGET' }, () => setMsg('Links forgotten. Connect the new company.'));
  };
  const retry = (linkId) => run('retry', 'qbo-sync', { action: 'retry', linkId }, (d) => setMsg(`Tried again: ${d.sent?.length || 0} sent${d.errors?.length ? `, ${d.errors.length} still failing` : ''}.`));
  const cleanTests = () => {
    const n = sync?.test?.count || 0;
    if (!confirm(`Delete the ${n} test records from QuickBooks?\n\nInvoices, payments and credit notes are deleted. Customers, jobs and items are made inactive (QuickBooks cannot delete them).\n\nFIRST void (or delete) your test invoices in the CRM and switch test mode off. A CRM invoice that is still live is sent again at the next sync.`)) return;
    run('clean', 'qbo-sync', { action: 'delete_test_records' }, (d) => setMsg(d.busy ? d.message : [
      `${d.deleted} deleted, ${d.inactive} made inactive.`,
      d.blocked?.length ? `Not deleted (a real record hangs off it): ${d.blocked.join(', ')}.` : '',
      d.stillLive?.length ? `Still live in the CRM, so they will be sent again: ${d.stillLive.join(', ')}. Void them in the CRM.` : '',
      d.errors?.length ? `Failed: ${d.errors.join('; ')}` : '',
      d.left ? `${d.left} test records left.` : '',
    ].filter(Boolean).join(' ')));
  };

  if (!canSend) return null;
  const connected = isOwner ? !!conn?.connected : !!sync?.connected;
  const s = sync?.settings || {};
  const test = sync?.test || { count: 0 };
  const sel = 'px-3 py-2 bg-card border border-bdr rounded-xl text-sm text-paper focus:outline-none focus:border-ember disabled:opacity-60';
  const btn = 'btn-ghost px-3 py-2 rounded-xl text-sm disabled:opacity-50';
  const label = 'text-[10px] font-mono font-bold uppercase tracking-[0.18em] text-dim mb-1 block';

  return (
    <div className="glass-card rounded-2xl overflow-hidden">
      <div className="px-5 py-4 border-b border-bdr flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-center text-sm font-bold text-emerald-700">QB</div>
        <div className="flex-1">
          <div className="text-base font-bold text-paper">QuickBooks</div>
          <div className="text-xs text-muted">Customers, jobs, items, invoices, payments, credit notes and Stripe payouts sent from the CRM; job costs read back</div>
        </div>
        {connected && s.test_mode && <span className="px-2 py-0.5 text-[9px] font-bold uppercase rounded bg-amber-100 text-amber-700 border border-amber-200">Test mode</span>}
        {connected && conn?.connection?.environment === 'sandbox' && <span className="px-2 py-0.5 text-[9px] font-bold uppercase rounded bg-blue-100 text-blue-700 border border-blue-200">Test company</span>}
      </div>

      <div className="p-5 space-y-4">
        {msg && <div className="text-sm px-3 py-2 rounded-xl bg-card border border-bdr text-paper">{msg}</div>}

        {/* Connection */}
        {isOwner && conn && !conn.error && (connected ? (
          <div className="flex items-center gap-3 p-3 glass-inner rounded-xl">
            <div className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold ${conn.live?.ok === false ? 'bg-red-100 text-red-600' : 'bg-emerald-100 text-emerald-600'}`}>{conn.live?.ok === false ? '!' : '\u2713'}</div>
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium text-paper">{conn.connection?.companyName || 'QuickBooks company'}</div>
              <div className="text-xs text-muted">{conn.live?.ok === false ? conn.live.error : `Connected ${when(conn.connection?.connectedAt)}`}</div>
            </div>
            {conn.live?.reconnect && <button onClick={() => connect(conn.connection?.environment)} disabled={!!busy} className="btn-glass px-3 py-1.5 rounded-xl text-xs font-semibold">Connect again</button>}
            <button onClick={disconnect} disabled={!!busy} className="px-2 py-1 text-xs text-red-600 border border-red-200 rounded-xl hover:bg-red-50">Disconnect</button>
          </div>
        ) : (
          <div className="space-y-2">
            {conn.setup?.missing?.length ? (
              <div className="text-sm text-muted">
                QuickBooks is not set up on the server yet. Missing: <span className="font-mono text-paper">{conn.setup.missing.join(', ')}</span>.
                <div className="text-[11px] text-dim mt-1">Add this address to the Intuit app's Redirect URIs: <span className="font-mono break-all">{conn.setup.redirectUri}</span></div>
              </div>
            ) : (
              <div className="text-sm text-muted">Sign in to QuickBooks and pick the company the CRM should send to.</div>
            )}
            <div className="flex gap-2">
              <button onClick={() => connect('production')} disabled={!!busy || !conn.setup?.production || !conn.setup?.tokenKey} className="btn-glass px-4 py-2 rounded-xl text-sm font-semibold disabled:opacity-50">{busy === 'connect' ? 'Opening QuickBooks…' : 'Connect to QuickBooks'}</button>
              {conn.setup?.sandbox && <button onClick={() => connect('sandbox')} disabled={!!busy} className={btn}>Connect a test company</button>}
            </div>
          </div>
        ))}
        {isOwner && conn?.error && <div className="text-sm text-red-600">{conn.error}</div>}
        {!isOwner && !connected && <div className="text-sm text-dim">Not connected. Ask an owner to connect QuickBooks.</div>}
        {isOwner && conn && !conn.error && !connected && <button onClick={forgetLinks} disabled={!!busy} className="text-[11px] text-dim hover:text-red-600">Moving to a different QuickBooks company? Forget links</button>}

        {connected && sync && !sync.error && (
          <>
            {/* Test records */}
            {(s.test_mode || test.count > 0) && (
              <div className={`p-3 rounded-xl border text-sm ${test.overdue ? 'bg-red-50 border-red-300 text-red-700' : 'bg-amber-50 border-amber-200 text-amber-800'}`}>
                {s.test_mode && <div className="font-semibold">Test mode is on: everything sent now is marked "CRM TEST" and can be deleted in one go.</div>}
                <div className="mt-1">
                  {test.count ? <>
                    {test.count} test record{test.count === 1 ? '' : 's'} in QuickBooks, oldest {when(test.oldest)}.
                    {test.overdue && <span className="font-bold"> Older than 3 days: delete them now so live reports are right.</span>}
                  </> : 'No test records in QuickBooks.'}
                </div>
                {isOwner && test.count > 0 && <button onClick={cleanTests} disabled={!!busy} className="mt-2 px-3 py-1.5 text-xs font-semibold text-red-700 border border-red-300 rounded-xl hover:bg-red-100 disabled:opacity-50">{busy === 'clean' ? 'Deleting…' : 'Delete test records'}</button>}
              </div>
            )}

            {/* Setup */}
            {isOwner && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className={label}>Income account for new items</label>
                  {accounts ? (
                    <select className={sel + ' w-full'} value={s.income_account_id || ''} disabled={!!busy}
                      onChange={(e) => { const a = accounts.income.find((x) => x.id === e.target.value); saveSetting({ income_account_id: a?.id || null, income_account_name: a?.name || null }); }}>
                      <option value="">Choose…</option>
                      {accounts.income.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  ) : (
                    <button onClick={loadAccounts} disabled={!!busy} className={btn + ' w-full text-left'}>{s.income_account_name || 'Choose…'}</button>
                  )}
                </div>
                <div>
                  <label className={label}>Stripe payments go to</label>
                  {accounts ? (
                    <div className="flex gap-2">
                      <select className={sel + ' flex-1'} value={s.stripe_account_id || ''} disabled={!!busy}
                        onChange={(e) => { const a = accounts.clearing.find((x) => x.id === e.target.value); saveSetting({ stripe_account_id: a?.id || null, stripe_account_name: a?.name || null }); }}>
                        <option value="">Undeposited Funds</option>
                        {accounts.clearing.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                      </select>
                      {!accounts.clearing.some((a) => a.name === 'Stripe Clearing') && <button onClick={() => run('make', 'qbo-sync', { action: 'make_stripe_account' }, () => setAccounts(null))} disabled={!!busy} className={btn}>Make "Stripe Clearing"</button>}
                    </div>
                  ) : (
                    <button onClick={loadAccounts} disabled={!!busy} className={btn + ' w-full text-left'}>{s.stripe_account_name || 'Undeposited Funds'}</button>
                  )}
                  <div className="text-[11px] text-dim mt-1">Money taken another way (check, transfer, financing) goes to Undeposited Funds.</div>
                </div>
                <div>
                  <label className={label}>Stripe pays out to (bank)</label>
                  {accounts ? (
                    <select className={sel + ' w-full'} value={s.bank_account_id || ''} disabled={!!busy}
                      onChange={(e) => { const a = accounts.bank.find((x) => x.id === e.target.value); saveSetting({ bank_account_id: a?.id || null, bank_account_name: a?.name || null }); }}>
                      <option value="">Choose…</option>
                      {accounts.bank.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  ) : (
                    <button onClick={loadAccounts} disabled={!!busy} className={btn + ' w-full text-left'}>{s.bank_account_name || 'Choose…'}</button>
                  )}
                </div>
                <div>
                  <label className={label}>Stripe fees go to</label>
                  {accounts ? (
                    <div className="flex gap-2">
                      <select className={sel + ' flex-1'} value={s.fee_account_id || ''} disabled={!!busy}
                        onChange={(e) => { const a = accounts.expense.find((x) => x.id === e.target.value); saveSetting({ fee_account_id: a?.id || null, fee_account_name: a?.name || null }); }}>
                        <option value="">Choose…</option>
                        {accounts.expense.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                      </select>
                      {!accounts.expense.some((a) => a.name === 'Stripe Fees') && <button onClick={() => run('makefee', 'qbo-sync', { action: 'make_fee_account' }, () => setAccounts(null))} disabled={!!busy} className={btn}>Make "Stripe Fees"</button>}
                    </div>
                  ) : (
                    <button onClick={loadAccounts} disabled={!!busy} className={btn + ' w-full text-left'}>{s.fee_account_name || 'Choose…'}</button>
                  )}
                </div>
                <div>
                  <label className={label}>Send invoices issued from</label>
                  <input type="date" className={sel + ' w-full'} value={s.start_date || ''} disabled={!!busy} onChange={(e) => e.target.value && saveSetting({ start_date: e.target.value })} />
                </div>
                <div className="space-y-2 pt-5">
                  <label className="flex items-center gap-2 text-sm text-paper"><input type="checkbox" checked={!!s.auto_sync} disabled={!!busy} onChange={(e) => saveSetting({ auto_sync: e.target.checked })} /> Sync every 15 minutes</label>
                  <label className="flex items-center gap-2 text-sm text-paper"><input type="checkbox" checked={!!s.test_mode} disabled={!!busy} onChange={(e) => saveSetting({ test_mode: e.target.checked })} /> Test mode (mark new records as test)</label>
                </div>
              </div>
            )}

            {/* Sync */}
            <div className="flex items-center gap-2 flex-wrap">
              <div className="text-sm text-muted flex-1">
                Last sync {when(s.last_pass_at)}{s.last_pass_result ? `: ${s.last_pass_result.sent?.length || 0} sent${s.last_pass_result.errors?.length ? `, ${s.last_pass_result.errors.length} failed` : ''}` : ''}. {sync.counts?.invoices || 0} invoices in QuickBooks.
              </div>
              {isOwner && <button onClick={syncProducts} disabled={!!busy || !s.income_account_id} title={s.income_account_id ? '' : 'Choose the income account first'} className={btn}>{busy === 'products' ? 'Sending items…' : 'Sync products'}</button>}
              <button onClick={syncNow} disabled={!!busy} className="btn-glass px-4 py-2 rounded-xl text-sm font-semibold disabled:opacity-50">{busy === 'sync' ? 'Syncing…' : 'Sync now'}</button>
            </div>

            {/* Stripe payouts: each one a QuickBooks deposit that matches the bank feed */}
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <span className={label + ' !mb-0'}>Stripe payouts</span>
                {sync.clearing && <span className="ml-auto text-xs text-muted">{sync.clearing.name}: <span className="font-mono text-paper">${Number(sync.clearing.balance || 0).toFixed(2)}</span> on its way to the bank</span>}
              </div>
              {!(s.stripe_account_id && s.bank_account_id && s.fee_account_id) ? (
                <div className="text-sm text-dim">Choose where Stripe payments go, the bank Stripe pays out to and the fees account. Then each payout becomes one deposit in QuickBooks: the payments at full amount, less the fees, so it matches the bank feed.</div>
              ) : !sync.payouts?.length ? (
                <div className="text-sm text-dim">No payouts yet. Paid Stripe payouts from {s.start_date} on show here after the next sync.</div>
              ) : sync.payouts.map((p) => (
                <div key={p.id} className="flex items-start gap-3 p-2 glass-inner rounded-xl text-sm">
                  <div className="w-20 shrink-0 text-muted">{p.arrival_date}</div>
                  <div className="flex-1 min-w-0">
                    <div className="text-paper"><span className="font-mono">${Number(p.amount).toFixed(2)}</span> to the bank <span className="text-dim">({p.payments} payment{p.payments === 1 ? '' : 's'} ${Number(p.gross).toFixed(2)}, fees ${Number(p.fees).toFixed(2)})</span></div>
                    {p.state !== 'done' && p.state !== 'by_hand' && p.message && <div className={`text-xs ${p.state === 'attention' ? 'text-amber-700' : 'text-dim'}`}>{p.message}</div>}
                  </div>
                  <span className={`shrink-0 px-2 py-0.5 text-[9px] font-bold uppercase rounded border ${p.state === 'done' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : p.state === 'attention' ? 'bg-amber-50 text-amber-700 border-amber-200' : 'bg-card text-dim border-bdr'}`}>{p.state === 'done' ? (p.test ? 'Test deposit' : 'In QuickBooks') : p.state === 'by_hand' ? 'Entered by hand' : p.state === 'attention' ? 'Needs a person' : 'Waiting'}</span>
                </div>
              ))}
              <div className="text-[11px] text-dim">Job costs: {sync.costs?.lines || 0} bill and expense lines on CRM jobs, read {when(sync.costs?.since)}. They show on each job.</div>
            </div>

            {!s.auto_sync && <div className="text-sm px-3 py-2 rounded-xl bg-card border border-bdr text-muted">Automatic sync is off: nothing is sent until you press Sync now or switch on "Sync every 15 minutes".</div>}

            {/* Things a person must do in QuickBooks */}
            {sync.attention?.length > 0 && (
              <div className="space-y-1.5">
                <span className={label}>Needs a person ({sync.attention.length})</span>
                {sync.attention.map((a) => (
                  <div key={a.id} className="flex items-start gap-2 p-2 rounded-xl text-sm bg-amber-50 border border-amber-200">
                    <div className="flex-1 min-w-0 text-amber-900">{a.message}<div className="text-[11px] text-amber-700">{when(a.at)}</div></div>
                    {isOwner && <button onClick={() => resolve(a.id)} disabled={!!busy} className="text-xs text-amber-800 font-semibold shrink-0">Done</button>}
                  </div>
                ))}
              </div>
            )}

            {/* Failed records */}
            {sync.errors?.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className={label + ' !mb-0'}>Not sent ({sync.errors.length})</span>
                  {isOwner && <button onClick={() => retry(null)} disabled={!!busy} className="ml-auto text-xs text-ember font-medium">Retry all</button>}
                </div>
                {sync.errors.map((e) => (
                  <div key={e.id} className="flex items-start gap-2 p-2 glass-inner rounded-xl text-sm">
                    <div className="flex-1 min-w-0">
                      <div className="text-paper font-medium">{e.label || e.type}</div>
                      <div className="text-xs text-red-600">{e.error}</div>
                      <div className="text-[11px] text-dim">{e.tries} tr{e.tries === 1 ? 'y' : 'ies'}{e.stopped ? ', stopped trying: press Retry after fixing it' : ', tried again each sync'}</div>
                    </div>
                    {isOwner && <button onClick={() => retry(e.id)} disabled={!!busy} className="text-xs text-ember font-medium shrink-0">Retry</button>}
                  </div>
                ))}
              </div>
            )}

            <button onClick={() => setShowLog((v) => !v)} className="text-xs text-muted hover:text-paper">{showLog ? 'Hide' : 'Show'} recent activity</button>
            {showLog && (
              <div className="max-h-64 overflow-y-auto space-y-1 text-xs">
                {(sync.recent || []).map((r, i) => (
                  <div key={i} className="flex gap-2"><span className="text-dim shrink-0 w-28">{when(r.at)}</span><span className={r.outcome === 'error' ? 'text-red-600' : r.outcome === 'attention' ? 'text-amber-700' : 'text-paper'}>{r.message}</span></div>
                ))}
                {!sync.recent?.length && <div className="text-dim">Nothing yet.</div>}
              </div>
            )}
          </>
        )}
        {sync?.error && connected && <div className="text-sm text-red-600">{sync.error}</div>}
      </div>
    </div>
  );
}
