/**
 * Client Uploads: what clients may send, and how months are named.
 *
 * Shared by the client's upload page and the staff screens so the two agree on
 * categories, months and the cut-off. The server repeats the checks that
 * matter (UPLOAD_EXTENSIONS, the 25 MB limit, the twelve-month window).
 */

export type UploadCategory = 'sales' | 'purchase' | 'bank' | 'expense' | 'other';
/**
 * A file's step: New -> In progress -> Processed (shown as "Completed"), or
 * Query raised while the office waits for the client's answer.
 */
export type UploadStatus = 'New' | 'In progress' | 'Processed' | 'Query raised';
export type PeriodStatus = 'open' | 'client_confirmed' | 'closed';

/** A–Z, with "Other documents" kept last, as everywhere in the app. */
export const UPLOAD_CATEGORIES: { id: UploadCategory; label: string; hint: string }[] = [
  { id: 'bank', label: 'Bank statements', hint: 'Statements, passbook pages' },
  { id: 'expense', label: 'Expense bills', hint: 'Rent, electricity, travel, other expenses' },
  { id: 'purchase', label: 'Purchase invoices', hint: 'Bills from your suppliers' },
  { id: 'sales', label: 'Sales invoices', hint: 'Invoices you issued to customers' },
  { id: 'other', label: 'Other documents', hint: 'Anything else the office asked for' },
];

export const categoryLabel = (id: string) =>
  UPLOAD_CATEGORIES.find(c => c.id === id)?.label || 'Other documents';

export const UPLOAD_STATUSES: UploadStatus[] = ['New', 'In progress', 'Processed', 'Query raised'];

/** What staff see for each stored status. */
export const uploadStatusLabel = (status: string) =>
  status === 'Processed' ? 'Completed' : status;

export const uploadStatusColor = (status: string) =>
  status === 'Processed' ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
    : status === 'In progress' ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
    : status === 'Query raised' ? 'bg-orange-50 text-orange-700 border-orange-200'
      : 'bg-blue-50 text-blue-700 border-blue-200';

/** Must match UPLOAD_EXTENSIONS in the edge function. */
export const UPLOAD_EXTENSIONS = ['csv', 'doc', 'docx', 'heic', 'heif', 'jpeg', 'jpg', 'pdf', 'png', 'webp', 'xls', 'xlsx', 'zip'];
export const UPLOAD_ACCEPT = UPLOAD_EXTENSIONS.map(e => `.${e}`).join(',');
export const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

/** Why this file cannot be sent, or null if it can. */
export function uploadFileProblem(file: File): string | null {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (!UPLOAD_EXTENSIONS.includes(ext)) return 'This file type is not accepted. Send PDF, photos, Excel, Word, CSV or ZIP files.';
  if (file.size === 0) return 'This file is empty.';
  if (file.size > UPLOAD_MAX_BYTES) return 'Files must be under 25 MB.';
  return null;
}

/**
 * Day of the following month by which a client should have sent a month's
 * documents and pressed "I've sent everything". The 5th leaves time before
 * GSTR-1 on the 11th.
 */
export const CUTOFF_DAY = 5;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Today's date parts in India, whatever the device's own time zone. */
function indiaToday() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const get = (t: string) => Number(parts.find(p => p.type === t)?.value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

/** YYYY-MM, `offset` months from the current month in India. */
export function monthKey(offset = 0): string {
  const { year, month } = indiaToday();
  const d = new Date(Date.UTC(year, month - 1 + offset, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export const indiaDayOfMonth = () => indiaToday().day;

/** "Nov 2026" */
export const periodLabel = (period: string) =>
  `${MONTHS[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}`;

/** "November 2026" */
export const periodLabelLong = (period: string) =>
  `${MONTHS_LONG[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}`;

/** The month before/after a YYYY-MM. */
export function shiftPeriod(period: string, by: number): string {
  const d = new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)) - 1 + by, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** The cut-off date for a month, as YYYY-MM-DD: the CUTOFF_DAY of the month after. */
export function cutoffDate(period: string): string {
  return `${shiftPeriod(period, 1)}-${String(CUTOFF_DAY).padStart(2, '0')}`;
}

/** "5 Dec 2026" */
export function cutoffLabel(period: string): string {
  const next = shiftPeriod(period, 1);
  return `${CUTOFF_DAY} ${periodLabel(next)}`;
}

/** Today in India as YYYY-MM-DD. */
export function indiaDateKey(): string {
  const { year, month, day } = indiaToday();
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Still open after its cut-off: the office should chase the client. */
export const isPastCutoff = (period: string, status: PeriodStatus) =>
  status === 'open' && indiaDateKey() > cutoffDate(period);

export const periodStatusLabel = (period: string, status: PeriodStatus) =>
  status === 'closed' ? 'Closed'
    : status === 'client_confirmed' ? 'Client confirmed all sent'
      : isPastCutoff(period, status) ? 'Awaiting client confirmation'
        : 'Open: documents still coming';

export const periodStatusColor = (period: string, status: PeriodStatus) =>
  status === 'closed' ? 'bg-slate-100 text-slate-700 border-slate-200'
    : status === 'client_confirmed' ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
      : isPastCutoff(period, status) ? 'bg-red-50 text-red-700 border-red-200'
        : 'bg-blue-50 text-blue-700 border-blue-200';

export function formatBytes(bytes: number): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const formatUploadedAt = (value: string) => new Date(value).toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

/** SHA-256 of a file, hex, to spot the same file sent twice. Null if the browser cannot. */
export async function sha256OfFile(file: File): Promise<string | null> {
  try {
    if (!crypto?.subtle) return null;
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

/** The link a client opens. */
export const uploadLinkUrl = (token: string) => `${window.location.origin}/upload/${token}`;
