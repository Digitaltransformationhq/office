import React from 'react';
import { Check, HelpCircle } from 'lucide-react';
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
    ? { cls: 'border-emerald-200 bg-emerald-50 text-emerald-700', label: 'Processed', icon: <Check size={11} strokeWidth={3} /> }
    : file.status === 'Query raised'
      ? { cls: 'border-orange-200 bg-orange-50 text-orange-700', label: 'Waiting for client', icon: <HelpCircle size={11} strokeWidth={2.5} /> }
      : { cls: 'border-blue-200 bg-blue-50 text-blue-700', label: 'New, to do', icon: <span className="h-1.5 w-1.5 rounded-full bg-blue-600" /> };
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[0.68rem] font-semibold ${style.cls}`}>
      {style.icon}{style.label}
    </span>
  );
}
