import React, { useState } from 'react';
import { Check, CheckCheck, Eye, Loader2, Pin, PinOff, RotateCcw } from 'lucide-react';
import { clientUploadsAPI, type ClientUploadFile } from '../services/api';
import { useToast } from './Toast';
import { FilePreviewModal } from './FilePreviewModal';
import { StatusPill, TypeBadge } from './clientUploadBits';
import { UPLOAD_CATEGORIES, formatBytes, formatUploadedAt } from '../utils/clientUploads';
import { sortByText } from '../utils/sorting';

const NAVY = '#1b365d';

/**
 * One table for all of a client's files: File · Document · Status · Actions,
 * with a single heading row and no nested groups. The document type is a
 * column, and chips above the table narrow it to one type.
 *
 * The columns are keyed to the table's own width (a container query), not the
 * screen's: the same list sits in the narrower task details window, where each
 * row stacks instead.
 *
 * View opens the file in a preview window on the page, which also holds the
 * less common actions (query, note, download). The row keeps View and
 * Processed / Undo. With `taskId`, files can be pinned to that task.
 */
const COLS = '@3xl:grid @3xl:grid-cols-[minmax(0,1fr)_150px_170px_224px] @3xl:items-center @3xl:gap-5';

const SHORT_LABEL: Record<string, string> = {
  bank: 'Bank statement', expense: 'Expense bill', other: 'Other', purchase: 'Purchase invoice', sales: 'Sales invoice',
};

export function ClientUploadFileList({ files, onChanged, taskId }: {
  files: ClientUploadFile[];
  onChanged: (file: ClientUploadFile) => void;
  taskId?: string;
}) {
  const { showError, showSuccess } = useToast();
  const [bulkBusy, setBulkBusy] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const [category, setCategory] = useState<string>('');

  const present = UPLOAD_CATEGORIES.filter(c => files.some(f => f.category === c.id));
  const activeCategory = present.some(c => c.id === category) ? category : '';
  // Listed by type (in the A–Z type order), then by name.
  const ordered = present.flatMap(c => sortByText(files.filter(f => f.category === c.id), f => f.fileName));
  const shown = activeCategory ? ordered.filter(f => f.category === activeCategory) : ordered;
  const fresh = shown.filter(f => f.status === 'New');

  if (!files.length) return <p className="px-5 py-8 text-center text-sm text-muted-foreground">No files received for this month yet.</p>;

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
    <div className="@container">
      {/* Type chips and the bulk action */}
      {(present.length > 1 || fresh.length >= 2) && (
        <div className="flex flex-wrap items-center gap-2 px-5 py-3">
          {present.length > 1 && (
            <>
              <Chip active={!activeCategory} onClick={() => setCategory('')}>All <Count n={files.length} /></Chip>
              {present.map(c => (
                <Chip key={c.id} active={activeCategory === c.id} onClick={() => setCategory(c.id)}>
                  {c.label} <Count n={files.filter(f => f.category === c.id).length} />
                </Chip>
              ))}
            </>
          )}
          {fresh.length >= 2 && (
            <button type="button" onClick={markAllProcessed} disabled={bulkBusy}
              className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-white px-3 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-50 disabled:opacity-50">
              {bulkBusy ? <Loader2 size={13} className="animate-spin" /> : <CheckCheck size={14} />} Mark all {fresh.length} new as processed
            </button>
          )}
        </div>
      )}

      {/* Heading row */}
      <div className={`hidden border-y border-[#E7EDF4] bg-[#F9FBFD] px-5 py-2 text-[0.62rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground ${COLS}`}>
        <span>File</span><span>Document</span><span>Status</span><span className="text-right">Actions</span>
      </div>

      <ul className="divide-y divide-[#F1F4F8] border-t border-[#E7EDF4] @3xl:border-t-0">
        {shown.map(f => <FileRow key={f.id} file={f} onChanged={onChanged} onView={() => setViewing(f.id)} taskId={taskId} />)}
      </ul>

      {viewing && (
        <FilePreviewModal files={shown} startId={viewing} onClose={() => setViewing(null)} onChanged={onChanged} />
      )}
    </div>
  );
}

function FileRow({ file, onChanged, onView, taskId }: {
  file: ClientUploadFile; onChanged: (file: ClientUploadFile) => void; onView: () => void; taskId?: string;
}) {
  const { showError } = useToast();
  const [busy, setBusy] = useState(false);

  const save = async (changes: Partial<{ status: string; taskId: string | null }>) => {
    setBusy(true);
    const result = await clientUploadsAPI.update(file.id, changes);
    setBusy(false);
    if (result.success && result.data) onChanged(result.data);
    else if (!result.success) showError(result.error || 'Could not update the file.');
  };

  const pinned = Boolean(taskId && file.taskId === taskId);
  const isDone = file.status === 'Processed';
  const note = file.status === 'Query raised' && file.staffNote ? { label: 'Query', text: file.staffNote, cls: 'text-orange-700' }
    : file.staffNote ? { label: 'Note', text: file.staffNote, cls: 'text-muted-foreground' }
      : file.clientNote ? { label: 'Client wrote', text: file.clientNote, cls: 'text-muted-foreground' }
        : null;

  return (
    <li className={`px-5 py-3.5 ${COLS} ${isDone ? 'bg-[#FCFEFC]' : ''}`}>
      {/* File: name, when, size, and any flag or note */}
      <div className="flex min-w-0 items-start gap-3">
        <TypeBadge name={file.fileName} />
        <div className="min-w-0 flex-1">
          <button type="button" onClick={onView} title="View file"
            className={`block max-w-full truncate text-left text-sm font-semibold hover:underline ${isDone ? 'text-foreground/55' : ''}`}
            style={isDone ? undefined : { color: NAVY }}>
            {file.fileName}
          </button>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {formatUploadedAt(file.uploadedAt)}{file.sizeBytes ? ` · ${formatBytes(file.sizeBytes)}` : ''}
          </p>
          {(file.isLate || file.duplicateOf || pinned || note) && (
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5">
              {file.isLate && <Flag tone="red" title="Arrived after the client confirmed the month, or after it was closed">Late</Flag>}
              {file.duplicateOf && <Flag tone="orange" title="The client sent this same file before">Sent before</Flag>}
              {pinned && <Flag tone="blue" title="Pinned to this task">Pinned</Flag>}
              {note && <span className={`min-w-0 truncate text-xs ${note.cls}`} title={note.text}><span className="font-semibold">{note.label}:</span> {note.text}</span>}
            </div>
          )}
        </div>
      </div>

      {/* Document */}
      <p className="mt-2 pl-12 text-xs font-medium text-foreground/75 @3xl:mt-0 @3xl:pl-0">
        <span className="text-muted-foreground @3xl:hidden">Document: </span>{SHORT_LABEL[file.category] || 'Other'}
      </p>

      {/* Status */}
      <div className="mt-2 pl-12 @3xl:mt-0 @3xl:pl-0">
        <StatusPill file={file} />
        {file.statusChangedByName && file.status !== 'New' && (
          <p className="mt-1 truncate text-[0.68rem] text-muted-foreground">
            {file.statusChangedByName}{file.statusChangedAt ? `, ${formatUploadedAt(file.statusChangedAt)}` : ''}
          </p>
        )}
      </div>

      {/* Actions */}
      <div className="mt-2.5 flex items-center gap-1.5 pl-12 @3xl:mt-0 @3xl:justify-end @3xl:pl-0">
        {busy && <Loader2 size={15} className="animate-spin text-muted-foreground" />}
        {taskId && (
          <button type="button" onClick={() => save({ taskId: pinned ? null : taskId })} title={pinned ? 'Unpin from this task' : 'Pin to this task'}
            aria-label={pinned ? 'Unpin from this task' : 'Pin to this task'}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[#E7EDF4] bg-white text-muted-foreground hover:bg-[#F4F6F9]">
            {pinned ? <PinOff size={14} /> : <Pin size={14} />}
          </button>
        )}
        <RowButton onClick={onView} title="Open the file here, with query and note"><Eye size={14} /> View</RowButton>
        {isDone ? (
          <RowButton onClick={() => save({ status: 'New' })} disabled={busy} title="Put the file back to New"><RotateCcw size={13} /> Undo</RowButton>
        ) : (
          <RowButton tone="green" onClick={() => save({ status: 'Processed' })} disabled={busy} title="Work on this file is finished">
            <Check size={14} /> Processed
          </RowButton>
        )}
      </div>
    </li>
  );
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={active}
      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition-colors ${active ? 'border-[#1b365d] bg-[#1b365d] text-white' : 'border-[#E7EDF4] bg-white hover:bg-[#F4F6F9]'}`}
      style={active ? undefined : { color: NAVY }}>
      {children}
    </button>
  );
}

const Count = ({ n }: { n: number }) => <span className="rounded-full bg-black/10 px-1.5 text-[0.65rem]">{n}</span>;

function Flag({ tone, title, children }: { tone: 'red' | 'orange' | 'blue'; title: string; children: React.ReactNode }) {
  const cls = tone === 'red' ? 'border-red-200 bg-red-50 text-red-700'
    : tone === 'orange' ? 'border-orange-200 bg-orange-50 text-orange-700'
      : 'border-blue-200 bg-blue-50 text-blue-700';
  return <span title={title} className={`shrink-0 rounded border px-1 py-px text-[0.62rem] font-semibold ${cls}`}>{children}</span>;
}

function RowButton({ children, onClick, disabled, title, tone = 'neutral' }: {
  children: React.ReactNode; onClick: () => void; disabled?: boolean; title?: string; tone?: 'neutral' | 'green';
}) {
  const cls = tone === 'green'
    ? 'border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700'
    : 'border-[#E7EDF4] bg-white hover:bg-[#F4F6F9]';
  return (
    <button type="button" onClick={onClick} disabled={disabled} title={title}
      className={`inline-flex w-[6.5rem] items-center justify-center gap-1.5 rounded-full border py-1.5 text-xs font-semibold transition-colors disabled:opacity-50 ${cls}`}
      style={tone === 'neutral' ? { color: NAVY } : undefined}>
      {children}
    </button>
  );
}
