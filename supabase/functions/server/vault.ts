// Document Vault: kinds of document, their periods, and the PAN check.
// Pure rules, shared by the vault routes and the WhatsApp menu.
// Labels and kinds must match src/app/utils/clientDocuments.ts.

export type PeriodKind = 'year' | 'month' | 'none';

export const DOCUMENT_TYPES: Record<string, { label: string; period: PeriodKind }> = {
  audit_report: { label: 'Audit report', period: 'year' },
  computation: { label: 'Computation of income', period: 'year' },
  financials: { label: 'Financial statements', period: 'year' },
  gst_certificate: { label: 'GST certificate', period: 'none' },
  gstr1: { label: 'GSTR-1', period: 'month' },
  gstr3b: { label: 'GSTR-3B', period: 'month' },
  gstr9: { label: 'GSTR-9', period: 'year' },
  itr: { label: 'ITR', period: 'year' },
  other: { label: 'Other document', period: 'none' },
};

/** Those with their own place in the WhatsApp menu; the rest are under "Other documents". */
export const MENU_TYPES = ['itr', 'gstr1', 'gstr3b', 'gst_certificate'];

// What WhatsApp can deliver. It limits pictures to 5 MB.
export const VAULT_EXTENSIONS = ['doc', 'docx', 'jpeg', 'jpg', 'pdf', 'png', 'xls', 'xlsx'];
export const IMAGE_EXTENSIONS = ['jpeg', 'jpg', 'png'];
export const VAULT_MAX_BYTES = 25 * 1024 * 1024;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The period as stored, or undefined when it does not suit the type. */
export function cleanPeriod(docType: string, period: unknown): string | null | undefined {
  const kind = Object.hasOwn(DOCUMENT_TYPES, docType) ? DOCUMENT_TYPES[docType].period : undefined;
  if (!kind) return undefined;
  if (kind === 'none') return null;
  const value = String(period ?? '');
  const m = /^(\d{4})-(\d{2})$/.exec(value);
  if (!m) return undefined;
  const [year, part] = [Number(m[1]), Number(m[2])];
  const ok = kind === 'year' ? part === (year + 1) % 100 : part >= 1 && part <= 12;
  return ok ? value : undefined;
}

/** "ITR for FY 2025-26", "GSTR-3B for Nov 2026", "GST certificate". */
export function documentLabel(docType: string, period: string | null, title = ''): string {
  const type = DOCUMENT_TYPES[docType] ?? DOCUMENT_TYPES.other;
  const name = docType === 'other' && title ? title : type.label;
  if (!period) return name;
  return type.period === 'month'
    ? `${name} for ${MONTHS[Number(period.slice(5)) - 1]} ${period.slice(0, 4)}`
    : `${name} for FY ${period}`;
}

const code = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Looks like an answer to "last 4 characters of the PAN", right or wrong. */
export const isPanAnswer = (text: string) => /^(?=.*\d)([A-Z0-9]{4}|[A-Z0-9]{10})$/.test(code(text));

export const panMatches = (text: string, pan: string) =>
  /^[A-Z]{5}\d{4}[A-Z]$/.test(pan) && (code(text) === pan || code(text) === pan.slice(-4));
