import React, { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Copy, Link2, Loader2, MessageCircle, Search, Send, X } from 'lucide-react';
import {
  clientUploadsAPI, whatsappAPI, type ClientUploadFile, type ClientUploadPeriod, type ClientUploadLinkRow,
  type WhatsAppMessage,
} from '../services/api';
import { useLiveData } from '../hooks/useLiveData';
import { useToast } from './Toast';
import { ClientUploadFileList } from './ClientUploadFileList';
import { InsetSelect } from './InsetSelect';
import { sortByText } from '../utils/sorting';
import {
  monthKey, indiaDayOfMonth, shiftPeriod, periodLabel, periodLabelLong,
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
//
// Two panes: the month's clients on the left, the chosen client on the right
// (its month, four figures, then one table of files). One level of detail at a
// time, so nothing is nested. On phones the list comes first and a client
// opens full width, with a way back.

type Row = {
  client: { id: string; name: string; hasLink: boolean };
  files: ClientUploadFile[];
  state?: ClientUploadPeriod;
  status: PeriodStatus;
  newCount: number;
  inProgress: number;
  queries: number;
  done: number;
  lateCount: number;
  lastAt?: string;
};

function Inbox() {
  const { showError, showSuccess } = useToast();
  // Early in a month the work is mostly last month's documents.
  const [period, setPeriod] = useState(() => monthKey(indiaDayOfMonth() <= 7 ? -1 : 0));
  const [data, setData] = useState<MonthData | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileDetail, setMobileDetail] = useState(false);

  const load = async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    const result = await clientUploadsAPI.getMonth(period);
    if (result.success && result.data) setData(result.data);
    else if (!silent) showError(result.error || 'Could not load client uploads.');
    if (!silent) setLoading(false);
  };

  useEffect(() => { setData(null); setMobileDetail(false); load(); }, [period]);
  useLiveData(['client-uploads'], () => load({ silent: true }));

  const rows: Row[] = useMemo(() => {
    if (!data) return [];
    const periodBy = new Map(data.periods.map(p => [p.clientId, p]));
    return sortByText(data.clients, c => c.name).map(client => {
      const files = data.uploads.filter(u => u.clientId === client.id);
      const state = periodBy.get(client.id);
      return {
        client,
        files,
        state,
        status: state?.status || 'open',
        newCount: files.filter(f => f.status === 'New').length,
        inProgress: files.filter(f => f.status === 'In progress').length,
        queries: files.filter(f => f.status === 'Query raised').length,
        done: files.filter(f => f.status === 'Processed').length,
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

  // The chosen client, or else the first with work waiting, or else the first.
  const selected = shown.find(r => r.client.id === selectedId)
    || shown.find(r => r.newCount > 0) || shown[0] || null;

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

      {loading ? (
        <p className="flex items-center gap-2 py-10 text-sm text-muted-foreground"><Loader2 size={16} className="animate-spin" /> Loading…</p>
      ) : rows.length === 0 ? (
        <div className="rounded-xl border border-[#E7EDF4] bg-white px-4 py-12 text-center text-sm text-muted-foreground">
          Nothing for {periodLabelLong(period)} yet. Create upload links for your clients in the Upload links tab.
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)] lg:items-start">
          {/* Clients */}
          <aside className={`${mobileDetail ? 'hidden' : 'block'} overflow-hidden rounded-xl border border-[#E7EDF4] bg-white lg:sticky lg:top-0 lg:block`}>
            <div className="space-y-2 border-b border-[#E7EDF4] p-3">
              <div className="relative">
                <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search client"
                  className="w-full rounded-lg border border-[#E7EDF4] py-2 pl-9 pr-3 text-sm" />
              </div>
              <InsetSelect value={filter} onChange={e => setFilter(e.target.value as Filter)} className="rounded-lg border border-[#E7EDF4] bg-white py-2 pl-3 text-sm">
                <option value="">All clients ({rows.length})</option>
                <option value="new">Has new files</option>
                <option value="waiting">Past cut-off, not confirmed</option>
                <option value="confirmed">Client confirmed all sent</option>
                <option value="closed">Closed</option>
                <option value="nothing">Nothing received</option>
              </InsetSelect>
            </div>
            {shown.length === 0 ? (
              <p className="px-4 py-8 text-center text-sm text-muted-foreground">No clients match.</p>
            ) : (
              <ul className="max-h-[70vh] divide-y divide-[#F1F4F8] overflow-y-auto">
                {shown.map(r => {
                  const on = selected?.client.id === r.client.id;
                  const month = monthBadge(period, r.status);
                  return (
                    <li key={r.client.id}>
                      <button type="button" onClick={() => { setSelectedId(r.client.id); setMobileDetail(true); }}
                        className={`flex w-full items-center gap-3 border-l-[3px] px-3 py-3 text-left transition-colors ${on ? 'border-[#1b365d] bg-[rgba(27,54,93,0.05)]' : 'border-transparent hover:bg-[#F9FBFD]'}`}>
                        <Avatar name={r.client.name} small />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-semibold" style={{ color: NAVY }}>{r.client.name}</span>
                          <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${month.dot}`} />
                            <span className="truncate">{r.files.length ? `${r.files.length} ${r.files.length === 1 ? 'file' : 'files'}` : 'No files'} · {month.label}</span>
                          </span>
                        </span>
                        {r.newCount > 0 && (
                          <span className="min-w-[1.4rem] rounded-full bg-blue-600 px-1.5 py-0.5 text-center text-[0.68rem] font-bold text-white" title={`${r.newCount} new`}>{r.newCount}</span>
                        )}
                        <ChevronRight size={15} className="shrink-0 text-muted-foreground/50 lg:hidden" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </aside>

          {/* The chosen client */}
          <section className={`${mobileDetail ? 'block' : 'hidden'} min-w-0 lg:block`}>
            {selected ? (
              <ClientDetail row={selected} period={period} onBack={() => setMobileDetail(false)}
                onChanged={replaceFile} onSetMonth={status => setMonthStatus(selected.client.id, status)} />
            ) : (
              <div className="rounded-xl border border-[#E7EDF4] bg-white px-4 py-16 text-center text-sm text-muted-foreground">Choose a client.</div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

/** One client's month: who and where it stands, four figures, the files, and closing it. */
function ClientDetail({ row, period, onBack, onChanged, onSetMonth }: {
  row: Row;
  period: string;
  onBack: () => void;
  onChanged: (file: ClientUploadFile) => void;
  onSetMonth: (status: 'open' | 'closed') => void;
}) {
  const total = row.files.length;
  const pct = total ? Math.round((row.done / total) * 100) : 0;
  const allDone = total > 0 && row.done === total;
  const pending = total - row.done;
  const isClosed = row.status === 'closed';
  const ready = allDone && row.status === 'client_confirmed';

  const close = () => {
    if (pending > 0 && !window.confirm(`${pending} ${pending === 1 ? 'file is' : 'files are'} not completed yet. Close ${periodLabelLong(period)} anyway?`)) return;
    onSetMonth('closed');
  };

  const when = isClosed
    ? `Closed${row.state?.closedByName ? ` by ${row.state.closedByName}` : ''}${row.state?.closedAt ? ` on ${formatUploadedAt(row.state.closedAt)}` : ''}`
    : row.status === 'client_confirmed'
      ? `Confirmed${row.state?.confirmedAt ? ` on ${formatUploadedAt(row.state.confirmedAt)}` : ''}`
      : `Client asked to confirm by ${cutoffLabel(period)}`;

  return (
    <div className="overflow-hidden rounded-xl border border-[#E7EDF4] bg-white">
      <button type="button" onClick={onBack} className="flex items-center gap-1 px-5 pt-3 text-xs font-medium text-muted-foreground hover:text-foreground lg:hidden">
        <ChevronLeft size={14} /> All clients
      </button>

      {/* Who, and where the month stands */}
      <header className="flex flex-wrap items-center gap-3 px-5 py-4">
        <Avatar name={row.client.name} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold" style={{ color: NAVY }}>{row.client.name}</h2>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground/70">{periodLabelLong(period)}</span>
            <span className={`rounded-md border px-1.5 py-0.5 text-[0.68rem] font-semibold ${periodStatusColor(period, row.status)}`}>
              {periodStatusLabel(period, row.status)}
            </span>
            <span>{when}</span>
          </div>
        </div>
        {isClosed ? (
          <button type="button" onClick={() => onSetMonth('open')}
            className="rounded-full border border-[#E7EDF4] bg-white px-4 py-2 text-xs font-semibold hover:bg-[#F4F6F9]" style={{ color: NAVY }}>
            Reopen month
          </button>
        ) : (
          <button type="button" onClick={close} title="Close once the work is finished or the return is filed. Files sent later are marked Late."
            className={`rounded-full px-4 py-2 text-xs font-semibold transition-colors ${ready ? 'bg-[#1b365d] text-white hover:bg-[#142a4a]' : 'border border-[#E7EDF4] bg-white hover:bg-[#F4F6F9]'}`}
            style={ready ? undefined : { color: NAVY }}>
            Close {periodLabel(period)}
          </button>
        )}
      </header>

      {/* Where the files stand: the same steps a file moves through */}
      <div className="grid grid-cols-2 border-y border-[#E7EDF4] sm:grid-cols-5">
        <Figure label="Files received" value={total} first />
        <Figure label="New" value={row.newCount} tone="blue" />
        <Figure label="In progress" value={row.inProgress} tone="indigo" />
        <Figure label="Query raised" value={row.queries} tone="orange" />
        <div className="col-span-2 border-[#F1F4F8] px-5 py-3 sm:col-span-1 sm:border-l">
          <p className="text-[0.62rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground">Completed</p>
          <p className="mt-0.5 text-lg font-semibold text-emerald-700">{row.done}<span className="text-sm font-medium text-muted-foreground"> / {total}</span></p>
          <span className="mt-1 block h-1.5 overflow-hidden rounded-full bg-[#EEF2F7]">
            <span className="block h-full rounded-full bg-emerald-500 transition-all" style={{ width: `${pct}%` }} />
          </span>
        </div>
      </div>

      <ClientUploadFileList files={row.files} onChanged={onChanged} />

      <p className="border-t border-[#E7EDF4] bg-[#FBFCFE] px-5 py-2.5 text-[0.7rem] text-muted-foreground">
        {isClosed
          ? 'This month is closed. Anything the client sends now is marked Late.'
          : 'Close the month once the work is finished or the return is filed. Anything sent after that is marked Late.'}
      </p>
    </div>
  );
}

function Figure({ label, value, tone = 'neutral', first = false }: {
  label: string; value: number; tone?: 'neutral' | 'blue' | 'indigo' | 'orange'; first?: boolean;
}) {
  const color = tone === 'blue' ? '#1d4ed8' : tone === 'indigo' ? '#4338ca' : tone === 'orange' ? '#c2410c' : NAVY;
  return (
    <div className={`border-[#F1F4F8] px-5 py-3 ${first ? '' : 'sm:border-l'}`}>
      <p className="text-[0.62rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-lg font-semibold" style={{ color: value ? color : '#94a3b8' }}>{value}</p>
    </div>
  );
}

/** Short month state for the client list, with a dot colour. */
function monthBadge(period: string, status: PeriodStatus) {
  if (status === 'closed') return { label: 'Closed', dot: 'bg-slate-400' };
  if (status === 'client_confirmed') return { label: 'All sent', dot: 'bg-emerald-500' };
  if (isPastCutoff(period, status)) return { label: 'Past cut-off', dot: 'bg-red-500' };
  return { label: 'Open', dot: 'bg-blue-500' };
}

function Avatar({ name, small = false }: { name: string; small?: boolean }) {
  return (
    <span className={`flex shrink-0 items-center justify-center rounded-full font-bold text-white ${small ? 'h-8 w-8 text-[0.65rem]' : 'h-10 w-10 text-xs'}`} style={{ backgroundColor: NAVY }}>
      {initials(name)}
    </span>
  );
}

/** "Kinjal Pitroda" -> "KP"; one word -> its first two letters. */
function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[words.length - 1][0]).toUpperCase();
}

// ---- Upload links ------------------------------------------------------------

function UploadLinks() {
  const { showError, showSuccess } = useToast();
  const [rows, setRows] = useState<ClientUploadLinkRow[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [whatsappReady, setWhatsappReady] = useState(false);
  const [historyFor, setHistoryFor] = useState<ClientUploadLinkRow | null>(null);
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
      setWhatsappReady(Boolean(result.data.whatsappReady));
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

  /** Record the client's consent (asking for the number if needed), or withdraw it. */
  const toggleWhatsApp = async (row: ClientUploadLinkRow) => {
    const wa = row.whatsapp;
    if (wa?.optIn) {
      if (!window.confirm(`Stop WhatsApp messages to ${row.name}? No reminders or links will be sent until it is turned on again.`)) return;
      setBusyId(row.id);
      const result = await whatsappAPI.updateClient(row.id, { optIn: false });
      setBusyId(null);
      if (!result.success) { showError(result.error || 'Could not save.'); return; }
      showSuccess(`WhatsApp turned off for ${row.name}.`);
      load({ silent: true });
      return;
    }
    const entered = window.prompt(
      `WhatsApp number for ${row.name} (10-digit mobile):`,
      wa?.number ? wa.number.replace(/^91/, '') : '',
    );
    if (entered === null) return;
    if (!window.confirm(`Has ${row.name} agreed to receive WhatsApp messages from the office (upload links and monthly reminders)?`)) return;
    setBusyId(row.id);
    const result = await whatsappAPI.updateClient(row.id, { optIn: true, number: entered });
    setBusyId(null);
    if (!result.success) { showError(result.error || 'Could not save.'); return; }
    showSuccess(`WhatsApp turned on for ${row.name}.`);
    load({ silent: true });
  };

  const sendOnWhatsApp = async (row: ClientUploadLinkRow) => {
    if (!window.confirm(`Send ${row.name} their upload link on WhatsApp (+${row.whatsapp.number})?`)) return;
    setBusyId(row.id);
    const result = await whatsappAPI.sendUploadLink(row.id);
    setBusyId(null);
    if (!result.success) { showError(result.error || 'The message was not sent.'); load({ silent: true }); return; }
    showSuccess(`Upload link sent to ${row.name} on WhatsApp.`);
    load({ silent: true });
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
                  <WhatsAppLine row={row} onHistory={() => setHistoryFor(row)} />
                </div>
                {busyId === row.id && <Loader2 size={16} className="animate-spin text-muted-foreground" />}
                {!row.link ? (
                  <ActionButton primary onClick={() => create(row)} disabled={busyId === row.id}><Link2 size={14} /> Create link</ActionButton>
                ) : (
                  <>
                    {row.link.active && (
                      <>
                        <ActionButton onClick={() => copy(row.link!.token, row.name)}><Copy size={14} /> Copy link</ActionButton>
                        {whatsappReady && row.whatsapp?.optIn && row.whatsapp.number ? (
                          <button type="button" onClick={() => sendOnWhatsApp(row)} disabled={busyId === row.id}
                            className="inline-flex items-center gap-1.5 rounded-full bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
                            <Send size={14} /> Send on WhatsApp
                          </button>
                        ) : (
                        <a href={`https://wa.me/?text=${whatsappText(row.link.token)}`} target="_blank" rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-100">
                          <MessageCircle size={14} /> WhatsApp
                        </a>
                        )}
                      </>
                    )}
                    {row.whatsapp && (
                      <ActionButton onClick={() => toggleWhatsApp(row)} disabled={busyId === row.id}>
                        {row.whatsapp.optIn ? 'WhatsApp off' : 'WhatsApp on'}
                      </ActionButton>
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
      {historyFor && <WhatsAppHistory row={historyFor} onClose={() => setHistoryFor(null)} />}
    </div>
  );
}

const WA_STATUS_LABEL: Record<string, string> = {
  queued: 'sending', sent: 'sent', delivered: 'delivered', read: 'read', failed: 'not delivered', received: 'received',
};

/** One line under the client's name: consent, and the last WhatsApp message. */
function WhatsAppLine({ row, onHistory }: { row: ClientUploadLinkRow; onHistory: () => void }) {
  const wa = row.whatsapp;
  if (!wa) return null;
  const last = wa.last;
  const text = !wa.optIn
    ? (wa.optedOutAt ? `WhatsApp: client replied STOP on ${formatUploadedAt(wa.optedOutAt)}` : null)
    : !last ? `WhatsApp on (+${wa.number}), nothing sent yet`
      : last.direction === 'in' ? `WhatsApp: client replied ${formatUploadedAt(last.at)}`
        : `WhatsApp: ${last.template || 'message'} ${WA_STATUS_LABEL[last.status] || last.status}, ${formatUploadedAt(last.at)}`;
  if (!text && !last) return null;
  return (
    <p className={`text-xs ${last?.status === 'failed' ? 'text-red-600' : 'text-emerald-700'}`}>
      {text || 'WhatsApp off'}
      {last?.status === 'failed' && last.error ? ` (${last.error})` : ''}
      {last && (
        <button type="button" onClick={onHistory} className="ml-2 underline underline-offset-2 hover:no-underline">History</button>
      )}
    </p>
  );
}

function WhatsAppHistory({ row, onClose }: { row: ClientUploadLinkRow; onClose: () => void }) {
  const [messages, setMessages] = useState<WhatsAppMessage[] | null>(null);
  const [error, setError] = useState('');

  const load = async () => {
    const result = await whatsappAPI.getMessages(row.id);
    if (result.success && result.data) setMessages(result.data);
    else setError(result.error || 'Could not load messages.');
  };
  useEffect(() => { load(); }, [row.id]);
  useLiveData(['client-uploads'], load);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-2xl bg-white shadow-xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-[#F1F4F8] px-5 py-3">
          <div>
            <p className="text-sm font-semibold" style={{ color: NAVY }}>WhatsApp: {row.name}</p>
            {row.whatsapp?.optIn && (
              <p className="text-xs text-muted-foreground">
                +{row.whatsapp.number}
                {row.whatsapp.optInByName ? ` · consent recorded by ${row.whatsapp.optInByName}` : ''}
                {row.whatsapp.optInAt ? ` on ${formatUploadedAt(row.whatsapp.optInAt)}` : ''}
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-full p-1 hover:bg-[#F4F6F9]"><X size={18} /></button>
        </div>
        <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
          {error ? <p className="text-sm text-red-600">{error}</p>
            : !messages ? <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 size={16} className="animate-spin" /> Loading…</p>
              : messages.length === 0 ? <p className="text-sm text-muted-foreground">No messages yet.</p>
                : messages.map(m => (
                  <div key={m.id} className={`max-w-[90%] rounded-xl px-3 py-2 text-sm ${m.direction === 'in' ? 'bg-[#F4F6F9]' : 'ml-auto bg-emerald-50'}`}>
                    <p className="whitespace-pre-wrap break-words">{m.body}</p>
                    <p className={`mt-1 text-[0.7rem] ${m.status === 'failed' ? 'text-red-600' : 'text-muted-foreground'}`}>
                      {formatUploadedAt(m.createdAt)}
                      {m.direction === 'out' ? ` · ${m.sentByName || 'Automatic'} · ${WA_STATUS_LABEL[m.status] || m.status}` : ' · from client'}
                      {m.error ? ` · ${m.error}` : ''}
                    </p>
                  </div>
                ))}
        </div>
      </div>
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
