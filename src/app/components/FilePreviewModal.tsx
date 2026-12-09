import React, { Suspense, lazy, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft, ChevronRight, Download, ExternalLink, FileWarning, Loader2, X,
} from 'lucide-react';
import { clientUploadsAPI, type ClientUploadFile } from '../services/api';
import { useToast } from './Toast';
import { categoryLabel, formatBytes, formatUploadedAt } from '../utils/clientUploads';
import { StatusPill, TypeBadge, WorkflowButtons, fileKind } from './clientUploadBits';

const NAVY = '#1b365d';

// Android's WebView (the mobile app) and phone browsers can't show a PDF in the
// page, only download it; there pdf.js draws the pages. It is large, so it is
// loaded only then. Desktop browsers report a viewer of their own and use it.
const PdfPages = lazy(() => import('./PdfPages').then(m => ({ default: m.PdfPages })));
const wantsPdfRenderer = () => Boolean((window as any).Capacitor?.isNativePlatform?.()) || (navigator as any).pdfViewerEnabled !== true;

/**
 * A client's file opened on the page, not in a new tab, with what staff do to
 * it beside it, and Previous / Next through the rest, so a month's invoices
 * can be checked and marked one after another without leaving the screen.
 *
 * PDFs and images show in the browser; CSV as a table; anything else (Excel,
 * Word, ZIP, iPhone HEIC photos) cannot be shown by a browser and offers a
 * download instead. The file is fetched once and shown from memory.
 */
export function FilePreviewModal({ files, startId, onClose, onChanged }: {
  files: ClientUploadFile[];
  startId: string;
  onClose: () => void;
  onChanged: (file: ClientUploadFile) => void;
}) {
  const { showError } = useToast();
  const [index, setIndex] = useState(() => Math.max(0, files.findIndex(f => f.id === startId)));
  const file = files[index];
  const [preview, setPreview] = useState<{ url: string; signedUrl: string; csv?: string[][]; pdf?: ArrayBuffer } | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<null | 'query' | 'note'>(null);
  const [draft, setDraft] = useState('');

  const kind = file ? fileKind(file.fileName) : 'other';
  const canShow = kind === 'pdf' || kind === 'image' || kind === 'csv';

  // Fetch the file whenever the shown one changes; free the last one's memory.
  useEffect(() => {
    if (!file) return;
    let cancelled = false;
    let objectUrl = '';
    setPreview(null);
    setFailed(false);
    setLoading(true);
    setPanel(null);
    (async () => {
      const signed = await clientUploadsAPI.fileUrl(file.id);
      if (cancelled) return;
      if (!signed.success || !signed.data) { setFailed(true); setLoading(false); return; }
      if (!canShow) { setPreview({ url: '', signedUrl: signed.data.url }); setLoading(false); return; }
      try {
        const res = await fetch(signed.data.url);
        if (!res.ok) throw new Error(String(res.status));
        if (kind === 'csv') {
          const rows = (await res.text()).split(/\r?\n/).slice(0, 500).map(parseCsvLine);
          if (!cancelled) setPreview({ url: '', signedUrl: signed.data.url, csv: rows });
        } else {
          // Typed explicitly so the browser renders rather than downloads it.
          const blob = await res.blob();
          if (kind === 'pdf' && wantsPdfRenderer()) {
            const pdf = await blob.arrayBuffer();
            if (!cancelled) setPreview({ url: '', signedUrl: signed.data.url, pdf });
            if (!cancelled) setLoading(false);
            return;
          }
          const typed = kind === 'pdf' ? new Blob([blob], { type: 'application/pdf' }) : blob;
          objectUrl = URL.createObjectURL(typed);
          if (!cancelled) setPreview({ url: objectUrl, signedUrl: signed.data.url });
        }
      } catch {
        if (!cancelled) setFailed(true);
      }
      if (!cancelled) setLoading(false);
    })();
    return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [file?.id]);

  // Esc closes; arrow keys move, unless typing in the note box.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'TEXTAREA') return;
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowRight') setIndex(i => Math.min(files.length - 1, i + 1));
      if (e.key === 'ArrowLeft') setIndex(i => Math.max(0, i - 1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [files.length, onClose]);

  if (!file) return null;

  const save = async (changes: Partial<{ status: string; staffNote: string }>) => {
    setBusy(true);
    const result = await clientUploadsAPI.update(file.id, changes);
    setBusy(false);
    if (result.success && result.data) { onChanged(result.data); return true; }
    if (!result.success) showError(result.error || 'Could not update the file.');
    return false;
  };

  // Completing a file moves on to the next one, which is what comes next anyway.
  const markCompleted = async () => {
    if (await save({ status: 'Processed' }) && index < files.length - 1) setIndex(index + 1);
  };

  const openPanel = (which: 'query' | 'note') => {
    setDraft(which === 'note' || file.status === 'Query raised' ? file.staffNote : '');
    setPanel(which);
  };

  const submitPanel = async () => {
    const text = draft.trim();
    if (panel === 'query' && !text) return;
    if (await save(panel === 'query' ? { status: 'Query raised', staffNote: text } : { staffNote: text })) setPanel(null);
  };

  const download = async () => {
    const result = await clientUploadsAPI.fileUrl(file.id, true);
    if (!result.success || !result.data) { showError(result.error || 'Could not download the file.'); return; }
    // A download link, which the mobile app hands to the phone's share sheet.
    const link = document.createElement('a');
    link.href = result.data.url;
    link.download = file.fileName;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const isQuery = file.status === 'Query raised';

  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-stretch justify-center bg-[#0a1728]/70 p-0 backdrop-blur-sm sm:p-4" onClick={onClose}>
      <div className="flex h-full w-full max-w-6xl flex-col overflow-hidden bg-white shadow-2xl sm:rounded-2xl" onClick={e => e.stopPropagation()}
        role="dialog" aria-modal="true" aria-label={`Preview of ${file.fileName}`}>

        {/* Header: which file, and the file-level actions */}
        <div className="flex items-center gap-3 border-b border-[#E7EDF4] px-4 py-3">
          <TypeBadge name={file.fileName} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold" style={{ color: NAVY }}>{file.fileName}</p>
            <p className="truncate text-xs text-muted-foreground">
              {categoryLabel(file.category)} · Received {formatUploadedAt(file.uploadedAt)}{file.sizeBytes ? ` · ${formatBytes(file.sizeBytes)}` : ''}
            </p>
          </div>
          <span className="hidden text-xs font-medium text-muted-foreground sm:inline">{index + 1} of {files.length}</span>
          <HeaderButton label="Previous file" onClick={() => setIndex(i => i - 1)} disabled={index === 0}><ChevronLeft size={18} /></HeaderButton>
          <HeaderButton label="Next file" onClick={() => setIndex(i => i + 1)} disabled={index >= files.length - 1}><ChevronRight size={18} /></HeaderButton>
          <span className="mx-1 hidden h-6 w-px bg-[#E7EDF4] sm:block" />
          <HeaderButton label="Download" onClick={download}><Download size={17} /></HeaderButton>
          {preview?.signedUrl && (
            <a href={preview.signedUrl} target="_blank" rel="noopener noreferrer" title="Open in a new tab" aria-label="Open in a new tab"
              className="hidden h-9 w-9 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-[#F4F6F9] hover:text-foreground sm:flex">
              <ExternalLink size={17} />
            </a>
          )}
          <HeaderButton label="Close" onClick={onClose}><X size={19} /></HeaderButton>
        </div>

        {/* The file itself */}
        <div className="relative min-h-0 flex-1 bg-[#EEF2F7]">
          {loading ? (
            <Centered><Loader2 size={28} className="animate-spin text-muted-foreground" /><p className="mt-2 text-sm text-muted-foreground">Opening file…</p></Centered>
          ) : failed ? (
            <Centered>
              <FileWarning size={32} className="text-red-500" />
              <p className="mt-2 text-sm font-semibold text-red-700">This file could not be opened here.</p>
              <button type="button" onClick={download} className="mt-3 rounded-full bg-[#1b365d] px-4 py-2 text-xs font-semibold text-white">Download it instead</button>
            </Centered>
          ) : kind === 'pdf' && preview?.pdf ? (
            <Suspense fallback={<Centered><Loader2 size={28} className="animate-spin text-muted-foreground" /></Centered>}>
              <PdfPages data={preview.pdf} />
            </Suspense>
          ) : kind === 'pdf' && preview?.url ? (
            <iframe src={preview.url} title={file.fileName} className="h-full w-full border-0 bg-white" />
          ) : kind === 'image' && preview?.url ? (
            <div className="flex h-full items-center justify-center overflow-auto p-4">
              <img src={preview.url} alt={file.fileName} className="max-h-full max-w-full rounded-lg bg-white object-contain shadow" />
            </div>
          ) : kind === 'csv' && preview?.csv ? (
            <div className="h-full overflow-auto bg-white">
              <table className="min-w-full border-collapse text-xs">
                <tbody>
                  {preview.csv.map((row, r) => (
                    <tr key={r} className={r === 0 ? 'sticky top-0 bg-[#F4F6F9] font-semibold' : 'border-t border-[#F1F4F8]'}>
                      <td className="border-r border-[#F1F4F8] px-2 py-1.5 text-right text-muted-foreground">{r + 1}</td>
                      {row.map((cell, c) => <td key={c} className="whitespace-nowrap px-3 py-1.5">{cell}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Centered>
              <TypeBadge name={file.fileName} large />
              <p className="mt-3 text-sm font-semibold" style={{ color: NAVY }}>A preview isn't available for this kind of file.</p>
              <p className="mt-1 max-w-sm text-center text-xs text-muted-foreground">
                Browsers can show PDFs, photos and CSV files. Download this one to open it in Excel, Word or another app.
              </p>
              <button type="button" onClick={download} className="mt-4 inline-flex items-center gap-1.5 rounded-full bg-[#1b365d] px-4 py-2 text-xs font-semibold text-white hover:bg-[#142a4a]">
                <Download size={14} /> Download {file.fileName.split('.').pop()?.toUpperCase()} file
              </button>
            </Centered>
          )}
        </div>

        {/* Footer: where it stands and what to do */}
        <div className="border-t border-[#E7EDF4] bg-white px-4 py-3">
          {(file.clientNote || (file.staffNote && !panel)) && (
            <div className="mb-3 grid gap-2 sm:grid-cols-2">
              {file.clientNote && (
                <p className="rounded-lg bg-[#F4F6F9] px-3 py-2 text-xs text-foreground/80"><span className="font-semibold">Client wrote:</span> {file.clientNote}</p>
              )}
              {file.staffNote && !panel && (
                <p className={`rounded-lg px-3 py-2 text-xs ${isQuery ? 'bg-orange-50 text-orange-900' : 'bg-[#F4F6F9] text-foreground/80'}`}>
                  <span className="font-semibold">{isQuery ? 'Query to client:' : 'Office note:'}</span> {file.staffNote}
                </p>
              )}
            </div>
          )}

          {panel ? (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <label className="flex-1">
                <span className="mb-1 block text-xs font-semibold" style={{ color: NAVY }}>
                  {panel === 'query' ? 'What did you ask the client?' : isQuery ? 'Query to client' : 'Office note'}
                </span>
                <textarea autoFocus value={draft} onChange={e => setDraft(e.target.value)} rows={2} maxLength={2000}
                  placeholder={panel === 'query' ? 'e.g. Page 2 of the statement is missing, asked on WhatsApp' : 'e.g. Entered in Tally, voucher 1-45'}
                  className="w-full rounded-lg border border-[#E7EDF4] px-3 py-2 text-sm" />
              </label>
              <div className="flex gap-2">
                <button type="button" onClick={() => setPanel(null)} className="rounded-full border border-[#E7EDF4] px-4 py-2 text-xs font-semibold" style={{ color: NAVY }}>Cancel</button>
                <button type="button" onClick={submitPanel} disabled={busy || (panel === 'query' && !draft.trim())}
                  className={`rounded-full px-4 py-2 text-xs font-semibold text-white disabled:opacity-50 ${panel === 'query' ? 'bg-orange-600 hover:bg-orange-700' : 'bg-[#1b365d] hover:bg-[#142a4a]'}`}>
                  {panel === 'query' ? 'Save query' : 'Save note'}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill file={file} />
              {busy && <Loader2 size={15} className="animate-spin text-muted-foreground" />}
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <FooterButton onClick={() => openPanel('note')}>{file.staffNote && !isQuery ? 'Edit note' : 'Add note'}</FooterButton>
                <WorkflowButtons
                  file={file}
                  busy={busy}
                  large
                  completeLabel={index < files.length - 1 ? 'Mark completed & next' : 'Mark completed'}
                  onStatus={status => (status === 'Processed' ? markCompleted() : save({ status }))}
                  onQuery={() => openPanel('query')}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** One CSV line into cells, honouring quotes. Enough for a preview. */
function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { cells.push(cell); cell = ''; }
    else cell += ch;
  }
  cells.push(cell);
  return cells;
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full flex-col items-center justify-center p-6">{children}</div>;
}

function HeaderButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} title={label} aria-label={label}
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-[#F4F6F9] hover:text-foreground disabled:opacity-30">
      {children}
    </button>
  );
}

function FooterButton({ children, onClick, disabled, tone = 'neutral' }: {
  children: React.ReactNode; onClick: () => void; disabled?: boolean; tone?: 'neutral' | 'green' | 'orange';
}) {
  const cls = tone === 'green' ? 'border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700'
    : tone === 'orange' ? 'border-orange-200 bg-white text-orange-700 hover:bg-orange-50'
      : 'border-[#E7EDF4] bg-white hover:bg-[#F4F6F9]';
  return (
    <button type="button" onClick={onClick} disabled={disabled}
      className={`inline-flex items-center gap-1.5 rounded-full border px-4 py-2 text-xs font-semibold transition-colors disabled:opacity-50 ${cls}`}
      style={tone === 'neutral' ? { color: NAVY } : undefined}>
      {children}
    </button>
  );
}
