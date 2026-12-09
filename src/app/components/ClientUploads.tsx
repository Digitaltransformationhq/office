import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Copy, Link2, Loader2, MessageCircle, Search } from 'lucide-react';
import {
  clientUploadsAPI, type ClientUploadFile, type ClientUploadPeriod, type ClientUploadLinkRow,
} from '../services/api';
import { useLiveData } from '../hooks/useLiveData';
import { useToast } from './Toast';
import { ClientUploadFileList } from './ClientUploadFileList';
import { InsetSelect } from './InsetSelect';
import { sortByText } from '../utils/sorting';
import {
  UPLOAD_CATEGORIES, monthKey, indiaDayOfMonth, shiftPeriod, periodLabel, periodLabelLong,
  periodStatusLabel, periodStatusColor, isPastCutoff, cutoffLabel, formatUploadedAt, uploadLinkUrl,
  type PeriodStatus,
} from '../utils/clientUploads';

/**
 * Client Uploads: files clients send through their private link.
 *
 * Not the Document Register, which logs papers handed over at the office and
 * holds no files. Here each client's month is a folder that fills up as the
 * client uploads, at month-end or invoice by invoice. Staff work through the
 * files as they arrive; the month is complete when the client confirms it, and
 * staff close it once the return is filed.
 *
 * Partners and admin see every client; other staff see the clients they have
 * tasks for. The server enforces that; this screen only shows what it is sent.
 */

const NAVY = '#1b365d';

/** Client rows and their heading share these columns so they line up. */
const CLIENT_COLS = 'md:grid md:grid-cols-[minmax(0,1fr)_170px_200px_210px_20px] md:items-center md:gap-4';

interface Props {
  user: { id: string; name: string; email: string; role: string };
}

type MonthData = {
  uploads: ClientUploadFile[];
  periods: ClientUploadPeriod[];
  clients: { id: string; name: string; hasLink: boolean }[];
  newByPeriod: Record<string, number>;
};

type Filter = '' | 'new' | 'waiting' | 'confirmed' | 'closed' | 'nothing';

export function ClientUploads(_props: Props) {
  const [tab, setTab] = useState<'inbox' | 'links'>('inbox');

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-[1.5rem] font-semibold tracking-tight" style={{ color: NAVY }}>Client Uploads</h1>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Invoices and documents clients send through their private upload link, month by month
        </p>
      </div>

      <div role="tablist" aria-label="Client Uploads sections" className="flex gap-1 rounded-xl border border-[#E7EDF4] bg-white p-1">
        {([['inbox', 'Inbox', 'Files received, by month'], ['links', 'Upload links', 'Create and share client links']] as const).map(([id, label, sub]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`min-w-0 flex-1 rounded-lg px-2 py-2 text-xs font-medium transition-colors sm:px-4 sm:text-sm ${tab === id ? 'text-white' : 'text-muted-foreground hover:bg-[#F4F6F9]'}`}
            style={tab === id ? { backgroundColor: NAVY } : undefined}
          >
            {label}
            <span className={`ml-2 hidden text-[0.68rem] font-normal sm:inline ${tab === id ? 'text-white/70' : 'text-muted-foreground/70'}`}>{sub}</span>
          </button>
        ))}
      </div>

      {tab === 'inbox' ? <Inbox /> : <UploadLinks />}
    </div>
  );
}

// ---- Inbox -------------------------------------------------------------------

function Inbox() {
  const { showError, showSuccess } = useToast();
  // Early in a month the work is mostly last month's documents.
  const [period, setPeriod] = useState(() => monthKey(indiaDayOfMonth() <= 7 ? -1 : 0));
  const [data, setData] = useState<MonthData | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('');
  const [openClient, setOpenClient] = useState<string | null>(null);

  const load = async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    const result = await clientUploadsAPI.getMonth(period);
    if (result.success && result.data) setData(result.data);
    else if (!silent) showError(result.error || 'Could not load client uploads.');
    if (!silent) setLoading(false);
  };

  useEffect(() => { setData(null); load(); }, [period]);
  useLiveData(['client-uploads'], () => load({ silent: true }));

  const rows = useMemo(() => {
    if (!data) return [];
    const periodBy = new Map(data.periods.map(p => [p.clientId, p]));
    return sortByText(data.clients, c => c.name).map(client => {
      const files = data.uploads.filter(u => u.clientId === client.id);
      const state = periodBy.get(client.id);
      const status: PeriodStatus = state?.status || 'open';
      return {
        client,
        files,
        state,
        status,
        newCount: files.filter(f => f.status === 'New').length,
        lateCount: files.filter(f => f.isLate).length,
        lastAt: files[0]?.uploadedAt,
      };
    });
  }, [data]);

  const shown = rows.filter(r => {
    if (search.trim() && !r.client.name.toLowerCase().includes(search.trim().toLowerCase())) return false;
    if (filter === 'new') return r.newCount > 0;
    if (filter === 'waiting') return isPastCutoff(period, r.status);
    if (filter === 'confirmed') return r.status === 'client_confirmed';
    if (filter === 'closed') return r.status === 'closed';
    if (filter === 'nothing') return r.files.length === 0;
    return true;
  });

  const totals = {
    clients: rows.filter(r => r.files.length).length,
    newFiles: rows.reduce((n, r) => n + r.newCount, 0),
    waiting: rows.filter(r => isPastCutoff(period, r.status)).length,
    late: rows.reduce((n, r) => n + r.lateCount, 0),
  };

  const otherMonths = Object.entries(data?.newByPeriod || {}).sort(([a], [b]) => b.localeCompare(a));

  const replaceFile = (file: ClientUploadFile) =>
    setData(d => d && { ...d, uploads: d.uploads.map(u => (u.id === file.id ? file : u)) });

  const setMonthStatus = async (clientId: string, status: 'open' | 'closed') => {
    const result = await clientUploadsAPI.setPeriodStatus(clientId, period, status);
    if (!result.success) { showError(result.error || 'Could not update the month.'); return; }
    showSuccess(status === 'closed' ? `${periodLabel(period)} closed.` : `${periodLabel(period)} reopened.`);
    load({ silent: true });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center rounded-xl border border-[#E7EDF4] bg-white">
          <button type="button" onClick={() => setPeriod(p => shiftPeriod(p, -1))} className="p-2.5 text-muted-foreground hover:text-foreground" aria-label="Previous month">
            <ChevronLeft size={18} />
          </button>
          <span className="min-w-[9rem] text-center text-sm font-semibold" style={{ color: NAVY }}>{periodLabelLong(period)}</span>
          <button type="button" onClick={() => setPeriod(p => shiftPeriod(p, 1))} disabled={period >= monthKey(0)}
            className="p-2.5 text-muted-foreground hover:text-foreground disabled:opacity-30" aria-label="Next month">
            <ChevronRight size={18} />
          </button>
        </div>
        <p className="text-xs text-muted-foreground">Clients should confirm this month by {cutoffLabel(period)}.</p>
      </div>

      {otherMonths.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 py-2.5 text-sm text-blue-800">
          <span>New files in other months:</span>
          {otherMonths.map(([p, n]) => (
            <button key={p} type="button" onClick={() => setPeriod(p)} className="rounded-md bg-white px-2 py-0.5 text-xs font-semibold hover:underline">
              {periodLabel(p)} ({n})
            </button>
          ))}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Clients who sent files" value={totals.clients} />
        <Stat label="New files to process" value={totals.newFiles} tone="blue" />
        <Stat label="Past cut-off, not confirmed" value={totals.waiting} tone="red" />
        <Stat label="Late files" value={totals.late} tone="orange" />
      </div>

      <div className="flex flex-col gap-2 rounded-xl border border-[#E7EDF4] bg-white px-4 py-3 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search client"
            className="w-full rounded-lg border border-[#E7EDF4] py-2 pl-9 pr-3 text-sm" />
        </div>
        <InsetSelect value={filter} onChange={e => setFilter(e.target.value as Filter)} wrapperClassName="sm:w-64" className="rounded-lg border border-[#E7EDF4] bg-white py-2 pl-3 text-sm">
          <option value="">All clients</option>
          <option value="new">Has new files</option>
          <option value="waiting">Past cut-off, not confirmed</option>
          <option value="confirmed">Client confirmed all sent</option>
          <option value="closed">Closed</option>
          <option value="nothing">Nothing received</option>
        </InsetSelect>
      </div>

      {loading ? (
        <p className="flex items-center gap-2 py-10 text-sm text-muted-foreground"><Loader2 size={16} className="animate-spin" /> Loading…</p>
      ) : shown.length === 0 ? (
        <div className="rounded-xl border border-[#E7EDF4] bg-white px-4 py-10 text-center text-sm text-muted-foreground">
          {rows.length === 0
            ? `Nothing for ${periodLabelLong(period)} yet. Create upload links for your clients in the Upload links tab.`
            : 'No clients match.'}
        </div>
      ) : (
        <div className="space-y-2">
          <div className={`hidden px-4 text-[0.62rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground ${CLIENT_COLS}`}>
            <span className="pl-12">Client</span><span>Progress</span><span>Open items</span><span>{periodLabel(period)}</span><span />
          </div>
          {shown.map(r => {
            const isOpen = openClient === r.client.id;
            const counts = UPLOAD_CATEGORIES
              .map(c => ({ label: c.label, n: r.files.filter(f => f.category === c.id).length }))
              .filter(c => c.n);
            const done = r.files.filter(f => f.status === 'Processed').length;
            const queries = r.files.filter(f => f.status === 'Query raised').length;
            const pct = r.files.length ? Math.round((done / r.files.length) * 100) : 0;
            const allDone = r.files.length > 0 && done === r.files.length;
            return (
              <div key={r.client.id} className={`overflow-hidden rounded-xl border bg-white transition-shadow ${isOpen ? 'border-[#c9d6e6] shadow-[0_8px_30px_-18px_rgba(27,54,93,0.45)]' : 'border-[#E7EDF4]'}`}>
                <button type="button" onClick={() => setOpenClient(isOpen ? null : r.client.id)} aria-expanded={isOpen}
                  className={`flex w-full flex-col gap-2.5 px-4 py-3.5 text-left hover:bg-[#F9FBFD] ${CLIENT_COLS}`}>
                  {/* Client */}
                  <span className="flex min-w-0 items-center gap-3">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white" style={{ backgroundColor: NAVY }}>
                      {initials(r.client.name)}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-semibold" style={{ color: NAVY }}>{r.client.name}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {counts.length ? counts.map(c => `${c.label} ${c.n}`).join(' · ') : 'Nothing received yet'}
                      </span>
                      {r.lastAt && <span className="block text-[0.68rem] text-muted-foreground/80">Last file {formatUploadedAt(r.lastAt)}</span>}
                    </span>
                  </span>

                  {/* Progress */}
                  <span className="flex flex-col gap-1 pl-12 md:pl-0" title={`${done} of ${r.files.length} files processed`}>
                    {r.files.length > 0 ? (
                      <>
                        <span className={`text-[0.7rem] font-semibold ${allDone ? 'text-emerald-700' : 'text-muted-foreground'}`}>
                          {allDone ? 'All processed' : `${done} of ${r.files.length} processed`}
                        </span>
                        <span className="h-1.5 w-full max-w-[10rem] overflow-hidden rounded-full bg-[#EEF2F7]">
                          <span className="block h-full rounded-full bg-emerald-500 transition-all" style={{ width: `${pct}%` }} />
                        </span>
                      </>
                    ) : <span className="text-[0.7rem] text-muted-foreground">No files</span>}
                  </span>

                  {/* Open items */}
                  <span className="flex flex-wrap items-center gap-1.5 pl-12 md:pl-0">
                    {r.newCount > 0 && <span className="rounded-full bg-blue-600 px-2 py-0.5 text-[0.68rem] font-semibold text-white">{r.newCount} to do</span>}
                    {queries > 0 && <span className="rounded-full bg-orange-500 px-2 py-0.5 text-[0.68rem] font-semibold text-white">{queries} waiting for client</span>}
                    {r.newCount === 0 && queries === 0 && <span className="text-[0.7rem] text-muted-foreground">Nothing open</span>}
                  </span>

                  {/* Month */}
                  <span className="pl-12 md:pl-0">
                    <span className={`inline-block whitespace-nowrap rounded-md border px-2 py-0.5 text-[0.68rem] font-semibold ${periodStatusColor(period, r.status)}`}>
                      {periodStatusLabel(period, r.status)}
                    </span>
                  </span>

                  <ChevronDown size={18} className={`hidden shrink-0 justify-self-end text-muted-foreground transition-transform md:block ${isOpen ? 'rotate-180' : ''}`} />
                </button>

                {isOpen && (
                  <div className="border-t border-[#F1F4F8] bg-[#FBFCFE]">
                    <ClientUploadFileList files={r.files} onChanged={replaceFile} />
                    <MonthFooter
                      period={period}
                      status={r.status}
                      state={r.state}
                      allDone={allDone}
                      pending={r.files.length - done}
                      onSet={status => setMonthStatus(r.client.id, status)}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** "Kinjal Pitroda" -> "KP"; one word -> its first two letters. */
function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[words.length - 1][0]).toUpperCase();
}

/**
 * The bottom of an opened client: where the month stands, and closing it.
 * Closing is the last step, so it is a quiet button until the work is done,
 * and asks before closing over files nobody has processed.
 */
function MonthFooter({ period, status, state, allDone, pending, onSet }: {
  period: string;
  status: PeriodStatus;
  state?: ClientUploadPeriod;
  allDone: boolean;
  pending: number;
  onSet: (status: 'open' | 'closed') => void;
}) {
  if (status === 'closed') {
    return (
      <div className="flex flex-col gap-2 border-t border-[#F1F4F8] px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-muted-foreground">
          <span className="font-semibold text-slate-700">{periodLabelLong(period)} is closed</span>
          {state?.closedByName ? ` by ${state.closedByName}` : ''}{state?.closedAt ? ` on ${formatUploadedAt(state.closedAt)}` : ''}.
          {' '}Files sent now are marked Late.
        </p>
        <button type="button" onClick={() => onSet('open')}
          className="self-start rounded-full border border-[#E7EDF4] bg-white px-3.5 py-1.5 text-xs font-semibold hover:bg-[#F4F6F9] sm:self-auto" style={{ color: NAVY }}>
          Reopen month
        </button>
      </div>
    );
  }

  const ready = allDone && status === 'client_confirmed';
  const close = () => {
    if (pending > 0 && !window.confirm(`${pending} ${pending === 1 ? 'file is' : 'files are'} not processed yet. Close ${periodLabelLong(period)} anyway?`)) return;
    onSet('closed');
  };

  return (
    <div className="flex flex-col gap-2 border-t border-[#F1F4F8] px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <p className="text-xs text-muted-foreground">
        {status === 'client_confirmed'
          ? <><span className="font-semibold text-emerald-700">Client has sent everything</span>{state?.confirmedAt ? ` (confirmed ${formatUploadedAt(state.confirmedAt)})` : ''}. </>
          : <><span className="font-semibold" style={{ color: NAVY }}>Client may still send more.</span> They are asked to confirm by {cutoffLabel(period)}. </>}
        Close the month once the work is finished or the return is filed.
      </p>
      <button type="button" onClick={close}
        className={`self-start whitespace-nowrap rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors sm:self-auto ${ready ? 'bg-[#1b365d] text-white hover:bg-[#142a4a]' : 'border border-[#E7EDF4] bg-white hover:bg-[#F4F6F9]'}`}
        style={ready ? undefined : { color: NAVY }}>
        Close {periodLabel(period)}
      </button>
    </div>
  );
}

// ---- Upload links ------------------------------------------------------------

function UploadLinks() {
  const { showError, showSuccess } = useToast();
  const [rows, setRows] = useState<ClientUploadLinkRow[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'' | 'with' | 'without'>('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    const result = await clientUploadsAPI.getLinks();
    if (result.success && result.data) {
      setRows(sortByText(result.data.clients, c => c.name));
      setCanManage(result.data.canManage);
    } else if (!silent) {
      showError(result.error || 'Could not load upload links.');
    }
    if (!silent) setLoading(false);
  };

  useEffect(() => { load(); }, []);
  useLiveData(['client-uploads'], () => load({ silent: true }));

  const shown = rows.filter(r => {
    const q = search.trim().toLowerCase();
    if (q && ![r.name, r.firmName].some(v => (v || '').toLowerCase().includes(q))) return false;
    if (filter === 'with') return Boolean(r.link);
    if (filter === 'without') return !r.link;
    return true;
  });
  // A firm's whole client list is too long to render at once; search narrows it.
  const LIMIT = 200;

  const create = async (row: ClientUploadLinkRow, regenerate = false) => {
    if (regenerate && !window.confirm(`Replace ${row.name}'s link? The old link will stop working; send the client the new one.`)) return;
    setBusyId(row.id);
    const result = await clientUploadsAPI.createLink(row.id, regenerate);
    setBusyId(null);
    if (!result.success || !result.data) { showError(result.error || 'Could not create the link.'); return; }
    await copy(result.data.token, row.name);
    load({ silent: true });
  };

  const setActive = async (row: ClientUploadLinkRow, active: boolean) => {
    if (!active && !window.confirm(`Switch off ${row.name}'s upload link? The client will not be able to upload until it is switched back on.`)) return;
    setBusyId(row.id);
    const result = await clientUploadsAPI.setLinkActive(row.id, active);
    setBusyId(null);
    if (!result.success) { showError(result.error || 'Could not update the link.'); return; }
    showSuccess(active ? 'Link switched on.' : 'Link switched off.');
    load({ silent: true });
  };

  const copy = async (token: string, name: string) => {
    try {
      await navigator.clipboard.writeText(uploadLinkUrl(token));
      showSuccess(`Upload link for ${name} copied.`);
    } catch {
      window.prompt('Copy this link:', uploadLinkUrl(token));
    }
  };

  const whatsappText = (token: string) => encodeURIComponent(
    `Dear Client, please use this secure link to send us your sales and purchase invoices and other documents. `
    + `You can upload any time during the month, from your phone or computer:\n${uploadLinkUrl(token)}\n\n- KAPS & Co.`,
  );

  return (
    <div className="space-y-4">
      <p className="rounded-xl border border-[#E7EDF4] bg-white px-4 py-3 text-sm text-muted-foreground">
        Each client gets one private link. Anyone with the link can upload files for that client
        but cannot see or download anything, so send it only to the client.
        {canManage ? ' If a link reaches the wrong person, replace it or switch it off.' : ' Partners and admin can replace or switch off a link.'}
      </p>

      <div className="flex flex-col gap-2 rounded-xl border border-[#E7EDF4] bg-white px-4 py-3 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search client"
            className="w-full rounded-lg border border-[#E7EDF4] py-2 pl-9 pr-3 text-sm" />
        </div>
        <InsetSelect value={filter} onChange={e => setFilter(e.target.value as typeof filter)} wrapperClassName="sm:w-64" className="rounded-lg border border-[#E7EDF4] bg-white py-2 pl-3 text-sm">
          <option value="">All clients</option>
          <option value="with">With a link</option>
          <option value="without">Without a link</option>
        </InsetSelect>
      </div>

      {loading ? (
        <p className="flex items-center gap-2 py-10 text-sm text-muted-foreground"><Loader2 size={16} className="animate-spin" /> Loading…</p>
      ) : shown.length === 0 ? (
        <div className="rounded-xl border border-[#E7EDF4] bg-white px-4 py-10 text-center text-sm text-muted-foreground">
          {rows.length === 0 ? 'No clients yet. You see the clients you have tasks for.' : 'No clients match.'}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-[#E7EDF4] bg-white">
          <ul className="divide-y divide-[#F1F4F8]">
            {shown.slice(0, LIMIT).map(row => (
              <li key={row.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold" style={{ color: NAVY }}>{row.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {!row.link ? 'No link yet'
                      : !row.link.active ? 'Link switched off'
                        : row.link.lastUsedAt ? `Last upload ${formatUploadedAt(row.link.lastUsedAt)}` : 'Link created, nothing uploaded yet'}
                  </p>
                </div>
                {busyId === row.id && <Loader2 size={16} className="animate-spin text-muted-foreground" />}
                {!row.link ? (
                  <ActionButton primary onClick={() => create(row)} disabled={busyId === row.id}><Link2 size={14} /> Create link</ActionButton>
                ) : (
                  <>
                    {row.link.active && (
                      <>
                        <ActionButton onClick={() => copy(row.link!.token, row.name)}><Copy size={14} /> Copy link</ActionButton>
                        <a href={`https://wa.me/?text=${whatsappText(row.link.token)}`} target="_blank" rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-100">
                          <MessageCircle size={14} /> WhatsApp
                        </a>
                      </>
                    )}
                    {canManage && (
                      <>
                        <ActionButton onClick={() => create(row, true)} disabled={busyId === row.id}>Replace</ActionButton>
                        <ActionButton onClick={() => setActive(row, !row.link!.active)} disabled={busyId === row.id}>
                          {row.link.active ? 'Switch off' : 'Switch on'}
                        </ActionButton>
                      </>
                    )}
                  </>
                )}
              </li>
            ))}
          </ul>
          {shown.length > LIMIT && (
            <p className="border-t border-[#F1F4F8] px-4 py-2.5 text-xs text-muted-foreground">
              Showing {LIMIT} of {shown.length}. Search to find a client.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function ActionButton({ children, onClick, disabled, primary }: {
  children: React.ReactNode; onClick: () => void; disabled?: boolean; primary?: boolean;
}) {
  return (
    <button type="button" onClick={onClick} disabled={disabled}
      className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${primary ? 'bg-[#1b365d] text-white hover:bg-[#142a4a]' : 'border border-[#E7EDF4] bg-white hover:bg-[#F4F6F9]'}`}
      style={primary ? undefined : { color: NAVY }}>
      {children}
    </button>
  );
}

function Stat({ label, value, tone = 'neutral' }: { label: string; value: number; tone?: 'neutral' | 'blue' | 'red' | 'orange' }) {
  const color = tone === 'blue' ? '#1d4ed8' : tone === 'red' ? '#b91c1c' : tone === 'orange' ? '#c2410c' : NAVY;
  return (
    <div className="rounded-xl border border-[#E7EDF4] bg-white px-4 py-3.5">
      <p className="text-[0.62rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold" style={{ color }}>{value.toLocaleString('en-IN')}</p>
    </div>
  );
}
