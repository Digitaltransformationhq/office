/**
 * Document Vault: the kinds of document the office keeps for clients.
 *
 * Must match DOCUMENT_TYPES and the limits in supabase/functions/server/vault.ts;
 * the server repeats every check here.
 */
import { monthKey, periodLabel } from './clientUploads';

export type PeriodKind = 'year' | 'month' | 'none';

/** A–Z, with "Other document" kept last. */
export const DOCUMENT_TYPES: { id: string; label: string; period: PeriodKind }[] = [
  { id: 'audit_report', label: 'Audit report', period: 'year' },
  { id: 'computation', label: 'Computation of income', period: 'year' },
  { id: 'financials', label: 'Financial statements', period: 'year' },
  { id: 'gst_certificate', label: 'GST certificate', period: 'none' },
  { id: 'gstr1', label: 'GSTR-1', period: 'month' },
  { id: 'gstr3b', label: 'GSTR-3B', period: 'month' },
  { id: 'gstr9', label: 'GSTR-9', period: 'year' },
  { id: 'itr', label: 'ITR', period: 'year' },
  { id: 'other', label: 'Other document', period: 'none' },
];

export const periodKind = (docType: string): PeriodKind =>
  DOCUMENT_TYPES.find(t => t.id === docType)?.period || 'none';

const EXTENSIONS = ['doc', 'docx', 'jpeg', 'jpg', 'pdf', 'png', 'xls', 'xlsx'];
export const DOCUMENT_ACCEPT = EXTENSIONS.map(e => `.${e}`).join(',');

/** Why this file cannot go in the vault, or null if it can. */
export function documentFileProblem(file: File): string | null {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (!EXTENSIONS.includes(ext)) return 'Use a PDF, Word, Excel, JPG or PNG file.';
  if (file.size === 0) return 'This file is empty.';
  if (file.size > 25 * 1024 * 1024) return 'Files must be under 25 MB.';
  if (['jpeg', 'jpg', 'png'].includes(ext) && file.size > 5 * 1024 * 1024) {
    return 'Pictures must be under 5 MB to go on WhatsApp. Save it as a PDF instead.';
  }
  return null;
}

/** Financial years, newest first: the current one and the nine before it. */
export function yearOptions(): { value: string; label: string }[] {
  const [year, month] = monthKey(0).split('-').map(Number);
  const start = month >= 4 ? year : year - 1;
  return Array.from({ length: 10 }, (_, i) => {
    const fy = `${start - i}-${String((start - i + 1) % 100).padStart(2, '0')}`;
    return { value: fy, label: `FY ${fy}` };
  });
}

/** Months, newest first: this one and the 47 before it. */
export const monthOptions = (): { value: string; label: string }[] =>
  Array.from({ length: 48 }, (_, i) => ({ value: monthKey(-i), label: periodLabel(monthKey(-i)) }));
