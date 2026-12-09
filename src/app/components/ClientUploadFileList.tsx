import React, { useState } from 'react';
import { Download, ExternalLink, FileText, Pin, PinOff } from 'lucide-react';
import { clientUploadsAPI, type ClientUploadFile } from '../services/api';
import { useToast } from './Toast';
import {
  UPLOAD_CATEGORIES, UPLOAD_STATUSES, uploadStatusColor, formatBytes, formatUploadedAt,
} from '../utils/clientUploads';
import { sortByText } from '../utils/sorting';

const NAVY = '#1b365d';

/**
 * A client's files, grouped by kind, with what staff do to each: open it, mark
 * it processed or queried, leave a note. Shared by Client Uploads and the task
 * details screen so a file reads and behaves the same in both.
 *
 * With `taskId`, each file also gets a pin, to tie it to that task.
 */
export function ClientUploadFileList({ files, onChanged, taskId }: {
  files: ClientUploadFile[];
  onChanged: (file: ClientUploadFile) => void;
  taskId?: string;
}) {
  const groups = UPLOAD_CATEGORIES
    .map(c => ({ ...c, files: sortByText(files.filter(f => f.category === c.id), f => f.fileName) }))
    .filter(g => g.files.length);

  if (!groups.length) return <p className="px-4 py-3 text-sm text-muted-foreground">No files received.</p>;

  return (
    <div className="divide-y divide-[#F1F4F8]">
      {groups.map(g => (
        <div key={g.id} className="px-4 py-3">
          <p className="mb-2 text-[0.62rem] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
            {g.label} ({g.files.length})
          </p>
          <ul className="space-y-2">
            {g.files.map(f => <FileRow key={f.id} file={f} onChanged={onChanged} taskId={taskId} />)}
          </ul>
        </div>
      ))}
    </div>
  );
}

function FileRow({ file, onChanged, taskId }: {
  file: ClientUploadFile; onChanged: (file: ClientUploadFile) => void; taskId?: string;
}) {
  const { showError } = useToast();
  const [note, setNote] = useState(file.staffNote);
  const [saving, setSaving] = useState(false);

  const save = async (changes: Partial<{ status: string; staffNote: string; taskId: string | null }>) => {
    setSaving(true);
    const result = await clientUploadsAPI.update(file.id, changes);
    setSaving(false);
    if (result.success && result.data) onChanged(result.data);
    else if (!result.success) showError(result.error || 'Could not update the file.');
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

  const pinned = Boolean(taskId && file.taskId === taskId);

  return (
    <li className="rounded-xl border border-[#E7EDF4] bg-white px-3 py-2.5">
      <div className="flex flex-wrap items-start gap-2">
        <FileText size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <button type="button" onClick={() => open(false)} className="max-w-full truncate text-left text-sm font-medium hover:underline" style={{ color: NAVY }}>
            {file.fileName}
          </button>
          <p className="text-xs text-muted-foreground">
            {[formatUploadedAt(file.uploadedAt), formatBytes(file.sizeBytes)].filter(Boolean).join(' · ')}
          </p>
          <div className="mt-1 flex flex-wrap gap-1">
            {file.isLate && <Flag tone="red">Late: after the month was confirmed or closed</Flag>}
            {file.duplicateOf && <Flag tone="orange">Same file sent before</Flag>}
            {pinned && <Flag tone="blue">Pinned to this task</Flag>}
          </div>
          {file.clientNote && (
            <p className="mt-1.5 rounded-lg bg-[#F9FAFB] px-2.5 py-1.5 text-xs text-foreground/80">
              <span className="font-semibold">Client's note:</span> {file.clientNote}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <IconButton label="Open" onClick={() => open(false)}><ExternalLink size={15} /></IconButton>
          <IconButton label="Download" onClick={() => open(true)}><Download size={15} /></IconButton>
          {taskId && (
            <IconButton label={pinned ? 'Unpin from this task' : 'Pin to this task'} onClick={() => save({ taskId: pinned ? null : taskId })}>
              {pinned ? <PinOff size={15} /> : <Pin size={15} />}
            </IconButton>
          )}
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <select
          value={file.status}
          disabled={saving}
          onChange={e => save({ status: e.target.value })}
          className={`rounded-lg border px-2 py-1 text-xs font-medium ${uploadStatusColor(file.status)}`}
          aria-label={`Status of ${file.fileName}`}
        >
          {UPLOAD_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <input
          value={note}
          onChange={e => setNote(e.target.value)}
          onBlur={() => note.trim() !== file.staffNote && save({ staffNote: note })}
          placeholder="Office note (e.g. query sent, entered in Tally)"
          className="min-w-[12rem] flex-1 rounded-lg border border-[#E7EDF4] px-2.5 py-1 text-xs"
        />
        {file.statusChangedByName && file.status !== 'New' && (
          <span className="text-[0.68rem] text-muted-foreground">
            by {file.statusChangedByName}{file.statusChangedAt ? `, ${formatUploadedAt(file.statusChangedAt)}` : ''}
          </span>
        )}
      </div>
    </li>
  );
}

function Flag({ tone, children }: { tone: 'red' | 'orange' | 'blue'; children: React.ReactNode }) {
  const cls = tone === 'red' ? 'border-red-200 bg-red-50 text-red-700'
    : tone === 'orange' ? 'border-orange-200 bg-orange-50 text-orange-700'
      : 'border-blue-200 bg-blue-50 text-blue-700';
  return <span className={`rounded-md border px-1.5 py-0.5 text-[0.65rem] font-medium ${cls}`}>{children}</span>;
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} title={label} aria-label={label}
      className="flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-[#F4F6F9] hover:text-foreground">
      {children}
    </button>
  );
}
