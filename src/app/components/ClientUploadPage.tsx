import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, CheckCircle2, FileText, Loader2, Paperclip, Upload, X } from 'lucide-react';
import { publicUploadAPI, type PublicUploadPage } from '../services/api';
import {
  UPLOAD_CATEGORIES, UPLOAD_ACCEPT, uploadFileProblem, sha256OfFile,
  monthKey, indiaDayOfMonth, periodLabel, periodLabelLong, cutoffLabel, formatBytes, formatUploadedAt,
  type UploadCategory,
} from '../utils/clientUploads';
import { sortByText } from '../utils/sorting';
import { InsetSelect } from './InsetSelect';

/**
 * The page a client opens from their private link: /upload/<token>.
 *
 * No login. The client picks the month, what kind of documents these are, and
 * the files; each file goes straight to storage. They can come back any number
 * of times in the month, and press "I've sent everything" when done.
 *
 * Rendered by main.tsx in place of the app, so it never touches the staff
 * login or its stored session.
 */

const NAVY = '#1b365d';

type FileState = 'waiting' | 'uploading' | 'done' | 'error' | 'duplicate';
type Pending = { key: string; file: File; problem: string | null; state: FileState; message?: string };

export function ClientUploadPage({ token }: { token: string }) {
  // In the first week of a month most documents belong to the month just
  // ended, but not all, so the client must choose rather than be defaulted.
  const mustChooseMonth = indiaDayOfMonth() <= 7;
  const [period, setPeriod] = useState<string | null>(mustChooseMonth ? null : monthKey(0));
  const [category, setCategory] = useState<UploadCategory | null>(null);
  const [files, setFiles] = useState<Pending[]>([]);
  const [note, setNote] = useState('');
  const [page, setPage] = useState<PublicUploadPage | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const earlierMonths = useMemo(() => Array.from({ length: 11 }, (_, i) => monthKey(-(i + 2))), []);

  const load = async (forPeriod: string) => {
    setLoading(true);
    const result = await publicUploadAPI.getPage(token, forPeriod);
    if (result.success && result.data) {
      setPage(result.data);
      setLinkError(null);
    } else if (result.code === 'LINK_INVALID') {
      setLinkError(result.error || 'This upload link is not valid.');
    } else {
      setMessage({ tone: 'error', text: result.error || 'Could not load the page. Please refresh.' });
    }
    setLoading(false);
  };

  // Load with any month first, so the client's name shows before they choose.
  useEffect(() => { load(period || monthKey(0)); }, [period]);

  const addFiles = (list: FileList | null) => {
    if (!list) return;
    const added = Array.from(list).map(file => ({
      key: `${file.name}-${file.size}-${file.lastModified}-${Math.random()}`,
      file,
      problem: uploadFileProblem(file),
      state: 'waiting' as FileState,
    }));
    setFiles(prev => [...prev.filter(f => f.state !== 'done'), ...added]);
    setMessage(null);
    if (inputRef.current) inputRef.current.value = '';
  };

  const patch = (key: string, changes: Partial<Pending>) =>
    setFiles(prev => prev.map(f => (f.key === key ? { ...f, ...changes } : f)));

  const sendOne = async (item: Pending, force = false) => {
    if (!period || !category) return false;
    patch(item.key, { state: 'uploading', message: undefined });
    const sha256 = await sha256OfFile(item.file);
    const result = await publicUploadAPI.uploadFile(token, item.file, { period, category, sha256, note: note.trim(), force });
    if (result.success) { patch(item.key, { state: 'done' }); return true; }
    if (result.code === 'DUPLICATE') { patch(item.key, { state: 'duplicate', message: result.error }); return false; }
    patch(item.key, { state: 'error', message: result.error || 'Upload failed. Please try again.' });
    return false;
  };

  const sendable = files.filter(f => !f.problem && (f.state === 'waiting' || f.state === 'error'));

  const sendAll = async () => {
    if (!period || !category || !sendable.length) return;
    setBusy(true);
    setMessage(null);
    let sent = 0;
    // One at a time: phones on weak connections cope far better than with ten in parallel.
    for (const item of sendable) {
      if (await sendOne(item)) sent += 1;
    }
    setBusy(false);
    if (sent) {
      setMessage({ tone: 'ok', text: `${sent} ${sent === 1 ? 'file' : 'files'} sent for ${periodLabel(period)}. Thank you!` });
      setNote('');
      load(period);
    }
  };

  const sendAnyway = async (item: Pending) => {
    setBusy(true);
    if (await sendOne(item, true) && period) load(period);
    setBusy(false);
  };

  const confirmAllSent = async () => {
    if (!period) return;
    setConfirming(true);
    const result = await publicUploadAPI.confirmPeriod(token, period);
    setConfirming(false);
    if (result.success) {
      setMessage({ tone: 'ok', text: `Thank you. The office knows you have sent everything for ${periodLabelLong(period)}.` });
      load(period);
    } else {
      setMessage({ tone: 'error', text: result.error || 'Could not save. Please try again.' });
    }
  };

  if (linkError) {
    return (
      <Shell>
        <div className="rounded-2xl border border-red-200 bg-red-50 p-6 text-center">
          <AlertTriangle className="mx-auto mb-3 text-red-600" size={32} />
          <p className="font-semibold text-red-800">Link not working</p>
          <p className="mt-1 text-sm text-red-700">{linkError}</p>
        </div>
      </Shell>
    );
  }

  const shownFiles = period && page?.period === period ? page.files : [];
  const byCategory = UPLOAD_CATEGORIES
    .map(c => ({ ...c, files: sortByText(shownFiles.filter(f => f.category === c.id), f => f.fileName) }))
    .filter(c => c.files.length);

  return (
    <Shell clientName={page?.clientName}>
      {/* 1. Month */}
      <Step number={1} title="Which month are these documents for?">
        <div className="grid grid-cols-2 gap-2">
          {[monthKey(-1), monthKey(0)].map((p, i) => (
            <Choice key={p} selected={period === p} onClick={() => setPeriod(p)}
              title={periodLabelLong(p)} hint={i === 0 ? 'Last month' : 'This month'} />
          ))}
        </div>
        <InsetSelect
          wrapperClassName="mt-2"
          value={period && earlierMonths.includes(period) ? period : ''}
          onChange={e => e.target.value && setPeriod(e.target.value)}
          className="rounded-xl border border-[#E7EDF4] bg-white py-2.5 pl-3 text-sm text-foreground"
        >
          <option value="">An earlier month…</option>
          {earlierMonths.map(p => <option key={p} value={p}>{periodLabelLong(p)}</option>)}
        </InsetSelect>
      </Step>

      {/* 2. Type */}
      <Step number={2} title="What are you sending?">
        <div className="grid gap-2 sm:grid-cols-2">
          {UPLOAD_CATEGORIES.map(c => (
            <Choice key={c.id} selected={category === c.id} onClick={() => setCategory(c.id)} title={c.label} hint={c.hint} />
          ))}
        </div>
      </Step>

      {/* 3. Files */}
      <Step number={3} title="Choose the files">
        <input ref={inputRef} type="file" multiple accept={UPLOAD_ACCEPT} className="hidden"
          onChange={e => addFiles(e.target.files)} />
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="flex w-full flex-col items-center gap-1.5 rounded-2xl border-2 border-dashed border-[#c9d6e6] bg-[#F9FBFD] px-4 py-6 text-center transition-colors hover:border-[#1b365d] hover:bg-white"
        >
          <Paperclip size={24} style={{ color: NAVY }} />
          <span className="text-sm font-semibold" style={{ color: NAVY }}>Tap to choose files or take a photo</span>
          <span className="text-xs text-muted-foreground">PDF, photos, Excel, Word, CSV or ZIP, up to 25 MB each. You can pick several at once.</span>
        </button>

        {files.length > 0 && (
          <ul className="mt-3 divide-y divide-[#F1F4F8] overflow-hidden rounded-xl border border-[#E7EDF4] bg-white">
            {files.map(item => (
              <li key={item.key} className="flex items-start gap-3 px-3 py-2.5">
                <FileStateIcon state={item.problem ? 'error' : item.state} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium" style={{ color: NAVY }}>{item.file.name}</p>
                  <p className="text-xs text-muted-foreground">{formatBytes(item.file.size)}</p>
                  {(item.problem || item.message) && (
                    <p className={`mt-0.5 text-xs ${item.state === 'duplicate' ? 'text-orange-700' : 'text-red-700'}`}>{item.problem || item.message}</p>
                  )}
                  {item.state === 'duplicate' && (
                    <button type="button" disabled={busy} onClick={() => sendAnyway(item)}
                      className="mt-1 text-xs font-semibold underline disabled:opacity-50" style={{ color: NAVY }}>
                      It's a different document. Send it anyway
                    </button>
                  )}
                </div>
                {item.state !== 'uploading' && item.state !== 'done' && (
                  <button type="button" onClick={() => setFiles(prev => prev.filter(f => f.key !== item.key))}
                    className="rounded-full p-1 text-muted-foreground hover:bg-[#F4F6F9]" aria-label={`Remove ${item.file.name}`}>
                    <X size={16} />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}

        <textarea
          value={note}
          onChange={e => setNote(e.target.value)}
          rows={2}
          maxLength={1000}
          placeholder="Note for the office (optional)"
          className="mt-3 w-full rounded-xl border border-[#E7EDF4] bg-white px-3 py-2.5 text-sm"
        />

        {!period && <p className="mt-2 text-xs text-orange-700">Choose the month first (step 1).</p>}
        {period && !category && <p className="mt-2 text-xs text-orange-700">Choose what you are sending (step 2).</p>}

        <button
          type="button"
          onClick={sendAll}
          disabled={busy || !period || !category || !sendable.length}
          className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl bg-[#1b365d] px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#142a4a] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? <Loader2 size={18} className="animate-spin" /> : <Upload size={18} />}
          {busy ? 'Sending…' : sendable.length ? `Send ${sendable.length} ${sendable.length === 1 ? 'file' : 'files'}` : 'Send files'}
        </button>
      </Step>

      {message && (
        <div className={`mb-4 rounded-xl border px-4 py-3 text-sm ${message.tone === 'ok' ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-red-200 bg-red-50 text-red-800'}`}>
          {message.text}
        </div>
      )}

      {/* Already sent, and the "all sent" button */}
      {period && (
        <section className="rounded-2xl border border-[#E7EDF4] bg-white p-4 sm:p-5">
          <h2 className="text-sm font-semibold" style={{ color: NAVY }}>Already sent for {periodLabelLong(period)}</h2>
          {loading ? (
            <p className="mt-3 flex items-center gap-2 text-sm text-muted-foreground"><Loader2 size={14} className="animate-spin" /> Loading…</p>
          ) : byCategory.length === 0 ? (
            <p className="mt-2 text-sm text-muted-foreground">Nothing yet for this month.</p>
          ) : (
            <div className="mt-3 space-y-3">
              {byCategory.map(c => (
                <div key={c.id}>
                  <p className="text-[0.65rem] font-semibold uppercase tracking-[0.1em] text-muted-foreground">{c.label} ({c.files.length})</p>
                  <ul className="mt-1 space-y-1">
                    {c.files.map((f, i) => (
                      <li key={`${f.fileName}-${i}`} className="flex items-center gap-2 text-sm">
                        <FileText size={14} className="shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{f.fileName}</span>
                        <span className="shrink-0 text-xs text-muted-foreground">{formatUploadedAt(f.uploadedAt)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}

          {page && page.period === period && (
            <div className="mt-4 border-t border-[#F1F4F8] pt-4">
              {page.periodStatus === 'open' ? (
                <>
                  <p className="text-sm text-muted-foreground">
                    Sending invoices through the month? That's fine. Upload them whenever you have them.
                    When everything for {periodLabelLong(period)} is sent, press the button below
                    {` (please by ${cutoffLabel(period)})`}.
                  </p>
                  <button
                    type="button"
                    disabled={confirming || busy}
                    onClick={() => {
                      if (window.confirm(`Confirm that you have sent ALL documents for ${periodLabelLong(period)}?`)) confirmAllSent();
                    }}
                    className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl border-2 border-emerald-600 bg-white px-4 py-3 text-sm font-semibold text-emerald-700 transition-colors hover:bg-emerald-50 disabled:opacity-50"
                  >
                    {confirming ? <Loader2 size={18} className="animate-spin" /> : <CheckCircle2 size={18} />}
                    I've sent everything for {periodLabel(period)}
                  </button>
                </>
              ) : (
                <div className="flex items-start gap-2 rounded-xl bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800">
                  <CheckCircle2 size={18} className="mt-0.5 shrink-0" />
                  <p>
                    {page.periodStatus === 'closed'
                      ? `The office has closed ${periodLabelLong(period)}.`
                      : `You confirmed everything was sent for ${periodLabelLong(period)}${page.confirmedAt ? ` on ${formatUploadedAt(page.confirmedAt)}` : ''}.`}
                    {' '}If you missed something you can still send it. The office will see it as a late file.
                  </p>
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </Shell>
  );
}

function Shell({ clientName, children }: { clientName?: string; children: React.ReactNode }) {
  return (
    <div className="h-[100dvh] overflow-y-auto bg-[#F4F6F9]">
      <header className="text-white" style={{ background: 'linear-gradient(180deg, #16305a 0%, #0f2039 100%)' }}>
        <div className="mx-auto flex max-w-xl items-center gap-3 px-4 py-4">
          <span className="flex items-center justify-center rounded-lg bg-white px-1.5 py-1">
            <img src="/ca-india-logo.png" alt="" className="h-7 w-auto object-contain" />
          </span>
          <div className="min-w-0">
            <p className="font-jetbrains text-sm tracking-[0.06em]">KAPS&nbsp;&amp;&nbsp;Co.</p>
            <p className="truncate text-xs text-white/70">{clientName ? `Send documents: ${clientName}` : 'Send documents'}</p>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-xl px-4 py-5">{children}</main>
    </div>
  );
}

function Step({ number, title, children }: { number: number; title: string; children: React.ReactNode }) {
  return (
    <section className="mb-4 rounded-2xl border border-[#E7EDF4] bg-white p-4 sm:p-5">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold" style={{ color: NAVY }}>
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[#1b365d] text-xs text-white">{number}</span>
        {title}
      </h2>
      {children}
    </section>
  );
}

function Choice({ selected, onClick, title, hint }: { selected: boolean; onClick: () => void; title: string; hint?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={`flex items-start gap-2 rounded-xl border-2 px-3 py-2.5 text-left transition-colors ${selected ? 'border-[#1b365d] bg-[rgba(27,54,93,0.05)]' : 'border-[#E7EDF4] bg-white hover:border-[#c9d6e6]'}`}
    >
      <span className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${selected ? 'border-[#1b365d] bg-[#1b365d] text-white' : 'border-[#c9d6e6]'}`}>
        {selected && <Check size={11} strokeWidth={3} />}
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-semibold" style={{ color: NAVY }}>{title}</span>
        {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
      </span>
    </button>
  );
}

function FileStateIcon({ state }: { state: FileState }) {
  if (state === 'uploading') return <Loader2 size={18} className="mt-0.5 shrink-0 animate-spin" style={{ color: NAVY }} />;
  if (state === 'done') return <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-emerald-600" />;
  if (state === 'error') return <AlertTriangle size={18} className="mt-0.5 shrink-0 text-red-600" />;
  if (state === 'duplicate') return <AlertTriangle size={18} className="mt-0.5 shrink-0 text-orange-600" />;
  return <FileText size={18} className="mt-0.5 shrink-0 text-muted-foreground" />;
}

/** The token in /upload/<token>, or null when this is not an upload link. */
export const uploadTokenFromPath = (pathname: string): string | null => {
  const match = pathname.match(/^\/upload\/([A-Za-z0-9_-]{20,})\/?$/);
  return match ? match[1] : null;
};

