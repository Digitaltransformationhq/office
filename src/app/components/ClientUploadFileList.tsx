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
 * Shared column widths, so the heading and every row line up. Keyed to the
 * list's own width (a container query), not the screen's: the same list sits
 * in the narrow task details window, where it stacks instead.
 */
const COLS = '@4xl:grid @4xl:grid-cols-[minmax(0,1fr)_150px_72px_190px_236px] @4xl:items-center @4xl:gap-4';

/**
 * A client's files as a table (File · Received · Size · Status · Actions),
 * grouped by kind. View opens the file in a preview window on the page, where
 * the rest of the work happens: query, note, undo, download, and stepping
 * through the files. The row keeps only the most common action, Mark processed.
 *
 * Shared by Client Uploads and the task details screen; with `taskId`, files
 * can also be pinned to that task.
 */
export function ClientUploadFileList({ files, onChanged, taskId }: {
  files: ClientUploadFile[];
  onChanged: (file: ClientUploadFile) => void;
  taskId?: string;
}) {
  const { showError, showSuccess } = useToast();
  const [bulkBusy, setBulkBusy] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);

  const groups = UPLOAD_CATEGORIES
    .map(c => ({ ...c, files: sortByText(files.filter(f => f.category === c.id), f => f.fileName) }))
    .filter(g => g.files.length);
  // The preview steps through files in the order they are listed.
  const ordered = groups.flatMap(g => g.files);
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
    <div className="@container p-3 sm:p-4">
      <div className="overflow-hidden rounded-xl border border-[#E7EDF4] bg-white">
        {/* Column headings (wide screens; phones stack each row instead) */}
        <div className={`hidden border-b border-[#E7EDF4] bg-[#F9FBFD] px-4 py-2 text-[0.62rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground ${COLS}`}>
          <span>File</span><span>Received</span><span>Size</span><span>Status</span>
          <span className="text-right">
            {fresh.length >= 2 ? (
              <button type="button" onClick={markAllProcessed} disabled={bulkBusy}
                className="inline-flex items-center gap-1 normal-case tracking-normal text-emerald-700 hover:underline disabled:opacity-50">
                {bulkBusy ? <Loader2 size={12} className="animate-spin" /> : <CheckCheck size={13} />} Mark all {fresh.length} processed
              </button>
            ) : 'Actions'}
          </span>
        </div>
        {fresh.length >= 2 && (
          <div className="border-b border-[#E7EDF4] px-4 py-2 @4xl:hidden">
            <button type="button" onClick={markAllProcessed} disabled={bulkBusy}
              className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 disabled:opacity-50">
              <CheckCheck size={13} /> Mark all {fresh.length} new as processed
            </button>
          </div>
        )}

        {groups.map(g => {
          const done = g.files.filter(f => f.status === 'Processed').length;
          return (
            <div key={g.id}>
              <p className="border-b border-[#F1F4F8] bg-[#FBFCFE] px-4 py-1.5 text-[0.66rem] font-semibold uppercase tracking-[0.08em]" style={{ color: NAVY }}>
                {g.label} <span className="font-medium normal-case tracking-normal text-muted-foreground">· {g.files.length} {g.files.length === 1 ? 'file' : 'files'}, {done} processed</span>
              </p>
              <ul className="divide-y divide-[#F1F4F8]">
                {g.files.map(f => (
                  <FileRow key={f.id} file={f} onChanged={onChanged} onView={() => setViewing(f.id)} taskId={taskId} />
                ))}
              </ul>
            </div>
          );
        })}
      </div>

      {viewing && (
        <FilePreviewModal files={ordered} startId={viewing} onClose={() => setViewing(null)} onChanged={onChanged} />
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
  const isQuery = file.status === 'Query raised';
  const note = isQuery && file.staffNote ? { label: 'Query', text: file.staffNote, cls: 'text-orange-700' }
    : file.staffNote ? { label: 'Note', text: file.staffNote, cls: 'text-muted-foreground' }
      : file.clientNote ? { label: 'Client wrote', text: file.clientNote, cls: 'text-muted-foreground' }
        : null;

  return (
    <li className={`px-4 py-3 ${COLS} ${isDone ? 'bg-[#FCFEFC]' : ''}`}>
      {/* File */}
      <div className="flex min-w-0 items-center gap-3">
        <TypeBadge name={file.fileName} />
        <div className="min-w-0">
          <button type="button" onClick={onView} title="View file"
            className={`block max-w-full truncate text-left text-sm font-semibold hover:underline ${isDone ? 'text-foreground/55' : ''}`}
            style={isDone ? undefined : { color: NAVY }}>
            {file.fileName}
          </button>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5">
            {file.isLate && <Flag tone="red" title="Arrived after the client confirmed the month, or after it was closed">Late</Flag>}
            {file.duplicateOf && <Flag tone="orange" title="The client sent this same file before">Sent before</Flag>}
            {pinned && <Flag tone="blue" title="Pinned to this task">Pinned</Flag>}
            {note && <span className={`min-w-0 truncate text-xs ${note.cls}`} title={note.text}><span className="font-semibold">{note.label}:</span> {note.text}</span>}
          </div>
        </div>
      </div>

      {/* Received · Size (one line on phones) */}
      <p className="mt-2 text-xs text-muted-foreground @4xl:mt-0">
        <span className="@4xl:hidden">Received </span>{formatUploadedAt(file.uploadedAt)}
        <span className="@4xl:hidden">{file.sizeBytes ? ` · ${formatBytes(file.sizeBytes)}` : ''}</span>
      </p>
      <p className="hidden text-xs text-muted-foreground @4xl:block">{formatBytes(file.sizeBytes)}</p>

      {/* Status */}
      <div className="mt-2 @4xl:mt-0">
        <StatusPill file={file} />
        {file.statusChangedByName && file.status !== 'New' && (
          <p className="mt-0.5 truncate text-[0.68rem] text-muted-foreground">
            {file.statusChangedByName}{file.statusChangedAt ? `, ${formatUploadedAt(file.statusChangedAt)}` : ''}
          </p>
        )}
      </div>

      {/* Actions */}
      <div className="mt-2.5 flex items-center gap-1.5 @4xl:mt-0 @4xl:justify-end">
        {busy && <Loader2 size={15} className="animate-spin text-muted-foreground" />}
        {taskId && (
          <button type="button" onClick={() => save({ taskId: pinned ? null : taskId })} title={pinned ? 'Unpin from this task' : 'Pin to this task'}
            aria-label={pinned ? 'Unpin from this task' : 'Pin to this task'}
            className="flex h-8 w-8 items-center justify-center rounded-full border border-[#E7EDF4] bg-white text-muted-foreground hover:bg-[#F4F6F9]">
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
