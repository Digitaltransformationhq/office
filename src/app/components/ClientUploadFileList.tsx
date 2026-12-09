import React, { useState } from 'react';
import {
  Check, CheckCheck, Download, Eye, HelpCircle, Loader2, MessageSquareText, Pin, PinOff, RotateCcw,
} from 'lucide-react';
import { clientUploadsAPI, type ClientUploadFile } from '../services/api';
import { useToast } from './Toast';
import { UPLOAD_CATEGORIES, formatBytes, formatUploadedAt } from '../utils/clientUploads';
import { sortByText } from '../utils/sorting';

const NAVY = '#1b365d';

/**
 * A client's files, grouped by kind, with what staff do to each.
 *
 * Built around the two things anyone does with a file (finish it, or ask the
 * client about it), so each is one labelled button rather than a status
 * dropdown that has to be explained. A query always records what was asked.
 * Notes stay out of the way until wanted. Shared by Client Uploads and the task
 * details screen; with `taskId`, files can also be pinned to that task.
 */
export function ClientUploadFileList({ files, onChanged, taskId }: {
  files: ClientUploadFile[];
  onChanged: (file: ClientUploadFile) => void;
  taskId?: string;
}) {
  const { showError, showSuccess } = useToast();
  const [bulkBusy, setBulkBusy] = useState(false);

  const groups = UPLOAD_CATEGORIES
    .map(c => ({ ...c, files: sortByText(files.filter(f => f.category === c.id), f => f.fileName) }))
    .filter(g => g.files.length);
  const fresh = files.filter(f => f.status === 'New');

  if (!groups.length) return <p className="px-4 py-4 text-sm text-muted-foreground">No files received for this month yet.</p>;

  // For clients who send many invoices: one click instead of thirty.
  const markAllProcessed = async () => {
    if (!window.confirm(`Mark all ${fresh.length} new files as processed?`)) return;
    setBulkBusy(true);
    let failed = 0;
    for (const f of fresh) {
      const result = await clientUploadsAPI.update(f.id, { status: 'Processed' });
      if (result.success && result.data) onChanged(result.data);
      else failed += 1;
    }
    setBulkBusy(false);
    if (failed) showError(`${failed} ${failed === 1 ? 'file' : 'files'} could not be updated. Please try again.`);
    else showSuccess(`${fresh.length} files marked as processed.`);
  };

  return (
    <div>
      {fresh.length >= 2 && (
        <div className="flex justify-end px-4 pt-3">
          <button type="button" onClick={markAllProcessed} disabled={bulkBusy}
            className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-white px-3 py-1.5 text-xs font-semibold text-emerald-700 transition-colors hover:bg-emerald-50 disabled:opacity-50">
            {bulkBusy ? <Loader2 size={14} className="animate-spin" /> : <CheckCheck size={14} />}
            Mark all {fresh.length} new as processed
          </button>
        </div>
      )}
      {groups.map(g => {
        const done = g.files.filter(f => f.status === 'Processed').length;
        return (
          <section key={g.id} className="px-4 py-3">
            <p className="mb-2 text-[0.62rem] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
              {g.label} · {g.files.length} {g.files.length === 1 ? 'file' : 'files'} · {done} processed
            </p>
            <ul className="divide-y divide-[#F1F4F8] overflow-hidden rounded-xl border border-[#E7EDF4] bg-white">
              {g.files.map(f => <FileRow key={f.id} file={f} onChanged={onChanged} taskId={taskId} />)}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

type Panel = null | 'query' | 'note';

function FileRow({ file, onChanged, taskId }: {
  file: ClientUploadFile; onChanged: (file: ClientUploadFile) => void; taskId?: string;
}) {
  const { showError } = useToast();
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  const [draft, setDraft] = useState('');

  const save = async (changes: Partial<{ status: string; staffNote: string; taskId: string | null }>) => {
    setBusy(true);
    const result = await clientUploadsAPI.update(file.id, changes);
    setBusy(false);
    if (result.success && result.data) { onChanged(result.data); return true; }
    if (!result.success) showError(result.error || 'Could not update the file.');
    return false;
  };

  const open = async (download: boolean) => {
    // Opened before the await so the browser treats it as a click, not a pop-up.
    const win = download ? null : window.open('', '_blank');
    const result = await clientUploadsAPI.fileUrl(file.id, download);
    if (!result.success || !result.data) {
      win?.close();
      showError(result.error || 'Could not open the file.');
      return;
    }
    if (win) win.location.href = result.data.url;
    else window.location.href = result.data.url;
  };

  const openPanel = (which: Panel) => {
    setDraft(which === 'note' || file.status === 'Query raised' ? file.staffNote : '');
    setPanel(which);
  };

  const submitPanel = async () => {
    const text = draft.trim();
    if (panel === 'query' && !text) return;
    const ok = await save(panel === 'query' ? { status: 'Query raised', staffNote: text } : { staffNote: text });
    if (ok) setPanel(null);
  };

  const pinned = Boolean(taskId && file.taskId === taskId);
  const isDone = file.status === 'Processed';
  const isQuery = file.status === 'Query raised';
  const byLine = file.statusChangedByName && file.status !== 'New'
    ? ` by ${file.statusChangedByName}${file.statusChangedAt ? `, ${formatUploadedAt(file.statusChangedAt)}` : ''}`
    : '';

  return (
    <li className={`px-3 py-3 transition-colors sm:px-4 ${isDone ? 'bg-[#FBFDFB]' : ''}`}>
      <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center">
        {/* What the file is */}
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <TypeBadge name={file.fileName} />
          <div className="min-w-0 flex-1">
            <button type="button" onClick={() => open(false)} title="View file"
              className={`block max-w-full truncate text-left text-sm font-semibold hover:underline ${isDone ? 'text-foreground/60' : ''}`}
              style={isDone ? undefined : { color: NAVY }}>
              {file.fileName}
            </button>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Received {formatUploadedAt(file.uploadedAt)}{file.sizeBytes ? ` · ${formatBytes(file.sizeBytes)}` : ''}
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <StatusPill status={file.status} byLine={byLine} />
              {file.isLate && <Flag tone="red" title="Arrived after the client confirmed the month, or after it was closed">Late</Flag>}
              {file.duplicateOf && <Flag tone="orange" title="The client sent this same file before">Sent before</Flag>}
              {pinned && <Flag tone="blue" title="Pinned to this task">Pinned</Flag>}
            </div>
          </div>
        </div>

        {/* What to do with it */}
        <div className="flex flex-wrap items-center gap-1.5 pl-12 lg:shrink-0 lg:pl-0">
          {!isDone && (
            <ActionButton tone="green" onClick={() => save({ status: 'Processed' })} disabled={busy}
              title="Work on this file is finished (e.g. entered in Tally)">
              <Check size={14} /> Mark processed
            </ActionButton>
          )}
          {file.status === 'New' && (
            <ActionButton tone="orange" onClick={() => openPanel('query')} disabled={busy}
              title="Something is wrong or missing and you have asked the client">
              <HelpCircle size={14} /> Raise query
            </ActionButton>
          )}
          {file.status !== 'New' && (
            <ActionButton onClick={() => save({ status: 'New' })} disabled={busy} title="Put the file back to New">
              <RotateCcw size={13} /> Undo
            </ActionButton>
          )}
          <ActionButton onClick={() => open(false)} title="View file"><Eye size={14} /> View</ActionButton>
          <IconButton label="Download" onClick={() => open(true)}><Download size={15} /></IconButton>
          {taskId && (
            <IconButton label={pinned ? 'Unpin from this task' : 'Pin to this task'} onClick={() => save({ taskId: pinned ? null : taskId })}>
              {pinned ? <PinOff size={15} /> : <Pin size={15} />}
            </IconButton>
          )}
          {busy && <Loader2 size={15} className="animate-spin text-muted-foreground" />}
        </div>
      </div>

      {/* Notes: the client's, then the office's (or the query that was asked) */}
      <div className="pl-12">
        {file.clientNote && (
          <p className="mt-2 rounded-lg bg-[#F4F6F9] px-3 py-2 text-xs text-foreground/80">
            <span className="font-semibold">Client wrote:</span> {file.clientNote}
          </p>
        )}
        {panel === null && file.staffNote && (
          <p className={`mt-2 rounded-lg px-3 py-2 text-xs ${isQuery ? 'bg-orange-50 text-orange-900' : 'bg-[#F4F6F9] text-foreground/80'}`}>
            <span className="font-semibold">{isQuery ? 'Query to client:' : 'Office note:'}</span> {file.staffNote}
            <button type="button" onClick={() => openPanel('note')} className="ml-2 font-semibold underline" style={{ color: NAVY }}>Edit</button>
          </p>
        )}
        {panel === null && !file.staffNote && (
          <button type="button" onClick={() => openPanel('note')}
            className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground">
            <MessageSquareText size={13} /> Add note
          </button>
        )}

        {panel && (
          <div className={`mt-2 rounded-xl border p-3 ${panel === 'query' ? 'border-orange-200 bg-orange-50/60' : 'border-[#E7EDF4] bg-[#F9FBFD]'}`}>
            <label className="mb-1.5 block text-xs font-semibold" style={{ color: NAVY }}>
              {panel === 'query' ? 'What did you ask the client?' : isQuery ? 'Query to client' : 'Office note'}
            </label>
            <textarea
              autoFocus
              value={draft}
              onChange={e => setDraft(e.target.value)}
              rows={2}
              maxLength={2000}
              placeholder={panel === 'query' ? 'e.g. Page 2 of the statement is missing, asked on WhatsApp' : 'e.g. Entered in Tally, voucher 1-45'}
              className="w-full rounded-lg border border-[#E7EDF4] bg-white px-3 py-2 text-sm"
            />
            <div className="mt-2 flex items-center gap-2">
              <button type="button" onClick={submitPanel} disabled={busy || (panel === 'query' && !draft.trim())}
                className={`rounded-full px-3.5 py-1.5 text-xs font-semibold text-white disabled:opacity-50 ${panel === 'query' ? 'bg-orange-600 hover:bg-orange-700' : 'bg-[#1b365d] hover:bg-[#142a4a]'}`}>
                {panel === 'query' ? 'Save query' : 'Save note'}
              </button>
              <button type="button" onClick={() => setPanel(null)} className="rounded-full px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-white">
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </li>
  );
}

function StatusPill({ status, byLine }: { status: string; byLine: string }) {
  const style = status === 'Processed'
    ? { cls: 'border-emerald-200 bg-emerald-50 text-emerald-700', label: 'Processed', icon: <Check size={11} strokeWidth={3} /> }
    : status === 'Query raised'
      ? { cls: 'border-orange-200 bg-orange-50 text-orange-700', label: 'Waiting for client', icon: <HelpCircle size={11} strokeWidth={2.5} /> }
      : { cls: 'border-blue-200 bg-blue-50 text-blue-700', label: 'New, to do', icon: <span className="h-1.5 w-1.5 rounded-full bg-blue-600" /> };
  return (
    <span className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[0.68rem] font-semibold ${style.cls}`}>
      {style.icon}{style.label}
      {byLine && <span className="font-normal opacity-80">{byLine}</span>}
    </span>
  );
}

/** PDF / IMG / XLS … in a colour per kind, so a long list can be scanned. */
function TypeBadge({ name }: { name: string }) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const kind = ext === 'pdf' ? { label: 'PDF', cls: 'bg-red-50 text-red-700 border-red-100' }
    : ['jpg', 'jpeg', 'png', 'heic', 'heif', 'webp'].includes(ext) ? { label: 'IMG', cls: 'bg-violet-50 text-violet-700 border-violet-100' }
      : ['xls', 'xlsx', 'csv'].includes(ext) ? { label: ext === 'csv' ? 'CSV' : 'XLS', cls: 'bg-emerald-50 text-emerald-700 border-emerald-100' }
        : ['doc', 'docx'].includes(ext) ? { label: 'DOC', cls: 'bg-blue-50 text-blue-700 border-blue-100' }
          : { label: ext.slice(0, 4).toUpperCase() || 'FILE', cls: 'bg-slate-50 text-slate-600 border-slate-200' };
  return (
    <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border text-[0.6rem] font-bold tracking-wide ${kind.cls}`}>
      {kind.label}
    </span>
  );
}

function Flag({ tone, title, children }: { tone: 'red' | 'orange' | 'blue'; title: string; children: React.ReactNode }) {
  const cls = tone === 'red' ? 'border-red-200 bg-red-50 text-red-700'
    : tone === 'orange' ? 'border-orange-200 bg-orange-50 text-orange-700'
      : 'border-blue-200 bg-blue-50 text-blue-700';
  return <span title={title} className={`rounded-md border px-1.5 py-0.5 text-[0.68rem] font-semibold ${cls}`}>{children}</span>;
}

function ActionButton({ children, onClick, disabled, title, tone = 'neutral' }: {
  children: React.ReactNode; onClick: () => void; disabled?: boolean; title?: string; tone?: 'neutral' | 'green' | 'orange';
}) {
  const cls = tone === 'green' ? 'border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700'
    : tone === 'orange' ? 'border-orange-200 bg-white text-orange-700 hover:bg-orange-50'
      : 'border-[#E7EDF4] bg-white hover:bg-[#F4F6F9]';
  return (
    <button type="button" onClick={onClick} disabled={disabled} title={title}
      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors disabled:opacity-50 ${cls}`}
      style={tone === 'neutral' ? { color: NAVY } : undefined}>
      {children}
    </button>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} title={label} aria-label={label}
      className="flex h-8 w-8 items-center justify-center rounded-full border border-[#E7EDF4] bg-white text-muted-foreground transition-colors hover:bg-[#F4F6F9] hover:text-foreground">
      {children}
    </button>
  );
}
