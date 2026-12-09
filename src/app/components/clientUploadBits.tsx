import React from 'react';
import { Check, HelpCircle, Play, RotateCcw } from 'lucide-react';
import type { ClientUploadFile } from '../services/api';

/** Small pieces shared by the Client Uploads file list and the preview window. */

export type FileKind = 'pdf' | 'image' | 'csv' | 'sheet' | 'doc' | 'other';

/** What a browser can do with the file: show it (pdf, image, csv) or not. */
export function fileKind(name: string): FileKind {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf') return 'pdf';
  // HEIC/HEIF (iPhone photos) are left out: most browsers cannot draw them.
  if (['jpg', 'jpeg', 'png', 'webp'].includes(ext)) return 'image';
  if (ext === 'csv') return 'csv';
  if (['xls', 'xlsx'].includes(ext)) return 'sheet';
  if (['doc', 'docx'].includes(ext)) return 'doc';
  return 'other';
}

/** PDF / IMG / XLS … in a colour per kind, so a long list can be scanned. */
export function TypeBadge({ name, large = false }: { name: string; large?: boolean }) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const kind = ext === 'pdf' ? { label: 'PDF', cls: 'bg-red-50 text-red-700 border-red-100' }
    : ['jpg', 'jpeg', 'png', 'heic', 'heif', 'webp'].includes(ext) ? { label: 'IMG', cls: 'bg-violet-50 text-violet-700 border-violet-100' }
      : ['xls', 'xlsx', 'csv'].includes(ext) ? { label: ext === 'csv' ? 'CSV' : 'XLS', cls: 'bg-emerald-50 text-emerald-700 border-emerald-100' }
        : ['doc', 'docx'].includes(ext) ? { label: 'DOC', cls: 'bg-blue-50 text-blue-700 border-blue-100' }
          : { label: ext.slice(0, 4).toUpperCase() || 'FILE', cls: 'bg-slate-50 text-slate-600 border-slate-200' };
  return (
    <span className={`flex shrink-0 items-center justify-center rounded-lg border font-bold tracking-wide ${large ? 'h-14 w-14 text-xs' : 'h-9 w-9 text-[0.6rem]'} ${kind.cls}`}>
      {kind.label}
    </span>
  );
}

/** Where a file stands, in plain words. */
export function StatusPill({ file }: { file: ClientUploadFile }) {
  const style = file.status === 'Processed'
    ? { cls: 'border-emerald-200 bg-emerald-50 text-emerald-700', label: 'Completed', icon: <Check size={11} strokeWidth={3} /> }
    : file.status === 'In progress'
      ? { cls: 'border-indigo-200 bg-indigo-50 text-indigo-700', label: 'In progress', icon: <span className="h-1.5 w-1.5 rounded-full bg-indigo-600" /> }
      : file.status === 'Query raised'
        ? { cls: 'border-orange-200 bg-orange-50 text-orange-700', label: 'Query raised', icon: <HelpCircle size={11} strokeWidth={2.5} /> }
        : { cls: 'border-blue-200 bg-blue-50 text-blue-700', label: 'New', icon: <span className="h-1.5 w-1.5 rounded-full bg-blue-600" /> };
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[0.68rem] font-semibold ${style.cls}`}>
      {style.icon}{style.label}
    </span>
  );
}

/**
 * The next step for a file, as buttons. One definition for the table row and
 * the preview window, so the two always offer the same thing:
 *
 *   New           Start processing · Raise query
 *   In progress   Mark completed · Raise query
 *   Query raised  Resume processing (once the client has answered)
 *   Completed     Undo (back to In progress)
 */
export function WorkflowButtons({ file, busy, onStatus, onQuery, large = false, completeLabel = 'Mark completed' }: {
  file: ClientUploadFile;
  busy: boolean;
  onStatus: (status: 'New' | 'In progress' | 'Processed') => void;
  onQuery: () => void;
  large?: boolean;
  completeLabel?: string;
}) {
  const size = large ? 'px-4 py-2' : 'px-3 py-1.5';
  const base = `inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-full border text-xs font-semibold transition-colors disabled:opacity-50 ${size}`;
  const primary = `${base} border-[#1b365d] bg-[#1b365d] text-white hover:bg-[#142a4a]`;
  const green = `${base} border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700`;
  const query = `${base} border-orange-200 bg-white text-orange-700 hover:bg-orange-50`;
  const quiet = `${base} border-[#E7EDF4] bg-white text-[#1b365d] hover:bg-[#F4F6F9]`;

  const queryButton = (
    <button type="button" onClick={onQuery} disabled={busy} className={query} title="Something is wrong or missing: record what you asked the client">
      <HelpCircle size={14} /> Raise query
    </button>
  );

  if (file.status === 'New') return (
    <>
      {queryButton}
      <button type="button" onClick={() => onStatus('In progress')} disabled={busy} className={primary} title="You are working on this file now">
        <Play size={13} /> Start processing
      </button>
    </>
  );
  if (file.status === 'In progress') return (
    <>
      {queryButton}
      <button type="button" onClick={() => onStatus('Processed')} disabled={busy} className={green} title="Work on this file is finished">
        <Check size={14} /> {completeLabel}
      </button>
    </>
  );
  if (file.status === 'Query raised') return (
    <button type="button" onClick={() => onStatus('In progress')} disabled={busy} className={primary} title="The client has answered: carry on with the file">
      <Play size={13} /> Resume processing
    </button>
  );
  return (
    <button type="button" onClick={() => onStatus('In progress')} disabled={busy} className={quiet} title="Not finished after all: back to In progress">
      <RotateCcw size={13} /> Undo
    </button>
  );
}
