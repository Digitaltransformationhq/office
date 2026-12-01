import type { AccountingControlItem } from '../services/api';

export type AccountingTickField = 'sales' | 'purchase' | 'bank' | 'suspense';
export const ACCOUNTING_TICK_FIELDS: AccountingTickField[] = ['sales', 'purchase', 'bank', 'suspense'];

type ExcelCell = string | number | boolean | Date | null | undefined;

/** One client row read from the workbook. Blank cells are left out. */
export interface AccountingExcelRow {
  rowNumber: number;
  particulars: number | null;
  partyName: string;
  accountType: string;
  reviewFrequency: string;
  responsiblePerson: string;
  remarks: string;
  ticks: Partial<Record<AccountingTickField, boolean>>;
}

/** What the upload will change on one existing row. */
export interface AccountingExcelChange {
  id: string;
  partyName: string;
  accountType?: string;
  reviewFrequency?: string;
  responsiblePerson?: string;
  remarks?: string;
  ticks?: Partial<Record<AccountingTickField, boolean>>;
}

export interface AccountingExcelPlan {
  sheetRows: number;
  changes: AccountingExcelChange[];
  unchanged: number;
  /** Matched on the Particulars number because the party name was not found. */
  matchedByNumber: Array<{ rowNumber: number; sheetName: string; systemName: string }>;
  unmatched: Array<{ rowNumber: number; partyName: string }>;
}

const text = (value: ExcelCell) => String(value ?? '').replace(/\s+/g, ' ').trim();
const nameKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

const YES = new Set(['y', 'yes', 'done', 'true', '1', 'ok', '✓', '✔', '☑', 'tick', 'ticked']);
const NO = new Set(['n', 'no', 'false', '0', 'pending', '✗', '✘', 'not done']);

/** A ticked cell is true, an explicit "No" is false, anything else says nothing. */
const tickOf = (value: ExcelCell): boolean | undefined => {
  if (typeof value === 'boolean') return value;
  const cell = text(value).toLowerCase();
  if (YES.has(cell)) return true;
  if (NO.has(cell)) return false;
  return undefined;
};

const COLUMN_MATCHERS: Array<[string, (heading: string) => boolean]> = [
  ['party', h => h.includes('party') || h.includes('client')],
  ['particulars', h => h.includes('particular') || /^(sr|s|no)\.?( ?no\.?)?$/.test(h)],
  ['type', h => h.includes('type')],
  ['review', h => h.includes('review')],
  ['person', h => h.includes('responsible') || h.includes('person') || h.includes('staff')],
  ['sales', h => h.includes('sale')],
  ['purchase', h => h.includes('purchase')],
  ['bank', h => h.includes('bank')],
  ['suspense', h => h.includes('suspense')],
  ['remarks', h => h.includes('remark')],
];

/**
 * Read the accounting control list from a worksheet.
 *
 * Columns are found by their headings, in any order, so both the office's own
 * sheet and the list downloaded from this screen are accepted. Only "Party
 * Name" is required. Returns null when the sheet has no such heading.
 */
export function parseAccountingSheet(data: ExcelCell[][]): AccountingExcelRow[] | null {
  const headerIndex = data.slice(0, 20).findIndex(row => row.some(cell => text(cell).toLowerCase().includes('party')));
  if (headerIndex === -1) return null;

  const columns: Record<string, number> = {};
  data[headerIndex].forEach((cell, index) => {
    const heading = text(cell).toLowerCase();
    if (!heading) return;
    const match = COLUMN_MATCHERS.find(([key, test]) => columns[key] === undefined && test(heading));
    if (match) columns[match[0]] = index;
  });
  if (columns.party === undefined) return null;

  const cell = (row: ExcelCell[], key: string) => (columns[key] === undefined ? undefined : row[columns[key]]);
  const rows: AccountingExcelRow[] = [];
  data.slice(headerIndex + 1).forEach((row, offset) => {
    const partyName = text(cell(row, 'party'));
    if (!partyName) return;
    const number = Number(text(cell(row, 'particulars')));
    const ticks: AccountingExcelRow['ticks'] = {};
    for (const field of ACCOUNTING_TICK_FIELDS) {
      const tick = tickOf(cell(row, field));
      if (tick !== undefined) ticks[field] = tick;
    }
    rows.push({
      rowNumber: headerIndex + offset + 2,
      particulars: Number.isInteger(number) && number > 0 ? number : null,
      partyName,
      accountType: text(cell(row, 'type')),
      reviewFrequency: text(cell(row, 'review')),
      responsiblePerson: text(cell(row, 'person')),
      remarks: text(cell(row, 'remarks')),
      ticks,
    });
  });
  return rows;
}

/**
 * Work out what the sheet changes, against the rows on screen.
 *
 * A sheet row is matched to a client by party name; when the name is not found
 * the Particulars number is tried. A blank cell never changes anything, so a
 * sheet holding only some columns updates only those. Ticks apply to `month`.
 * Rows that match nothing are reported, not added: clients join this list
 * through the Accounting service on the client master.
 */
export function planAccountingImport(rows: AccountingExcelRow[], items: AccountingControlItem[], month: string): AccountingExcelPlan {
  const byName = new Map<string, AccountingControlItem[]>();
  for (const item of items) {
    const key = nameKey(item.partyName);
    byName.set(key, [...(byName.get(key) || []), item]);
  }
  const byNumber = new Map(items.map(item => [item.particulars, item]));

  const plan: AccountingExcelPlan = { sheetRows: rows.length, changes: [], unchanged: 0, matchedByNumber: [], unmatched: [] };
  const changes = new Map<string, AccountingExcelChange>();
  const seen = new Set<string>();

  for (const row of rows) {
    const named = byName.get(nameKey(row.partyName)) || [];
    let item: AccountingControlItem | undefined = named.length === 1 ? named[0] : undefined;
    if (!item && named.length === 0 && row.particulars !== null) {
      item = byNumber.get(row.particulars);
      if (item) plan.matchedByNumber.push({ rowNumber: row.rowNumber, sheetName: row.partyName, systemName: item.partyName });
    }
    if (!item) { plan.unmatched.push({ rowNumber: row.rowNumber, partyName: row.partyName }); continue; }

    const change: AccountingExcelChange = { id: item.id, partyName: item.partyName };
    if (row.accountType && row.accountType !== item.accountType) change.accountType = row.accountType;
    if (row.reviewFrequency && row.reviewFrequency !== item.reviewFrequency) change.reviewFrequency = row.reviewFrequency;
    if (row.responsiblePerson && row.responsiblePerson !== item.responsiblePerson) change.responsiblePerson = row.responsiblePerson;
    if (row.remarks && row.remarks !== item.remarks) change.remarks = row.remarks;
    const ticks: AccountingExcelChange['ticks'] = {};
    for (const field of ACCOUNTING_TICK_FIELDS) {
      const tick = row.ticks[field];
      if (tick !== undefined && tick !== Boolean(item.monthlyChecks[month]?.[field])) ticks[field] = tick;
    }
    if (Object.keys(ticks).length) change.ticks = ticks;

    seen.add(item.id);
    // A client listed twice in the sheet: the later row wins.
    if (Object.keys(change).length > 2) changes.set(item.id, change); else changes.delete(item.id);
  }

  plan.changes = [...changes.values()];
  plan.unchanged = seen.size - plan.changes.length;
  return plan;
}

/** The list as it stands, in the layout the upload reads back. */
export async function downloadAccountingList(items: AccountingControlItem[], month: string, monthLabel: string, financialYear: string) {
  const { default: writeExcelFile } = await import('write-excel-file/browser');
  const header = (value: string) => ({ value, type: String, fontWeight: 'bold' as const, backgroundColor: '#1b365d', textColor: '#ffffff' });
  const cell = (value: unknown) => ({ value: value == null ? '' : String(value), type: String });
  const columns = [
    { header: 'Particulars', width: 12 }, { header: 'Type', width: 8 }, { header: 'Review', width: 14 },
    { header: 'Party Name', width: 44 }, { header: 'Responsible Person', width: 24 },
    { header: 'Sales', width: 10 }, { header: 'Purchase', width: 10 }, { header: 'Bank', width: 10 },
    { header: 'Suspense', width: 10 }, { header: 'Remarks', width: 40 },
  ];
  await writeExcelFile([
    columns.map(column => header(column.header)),
    ...items.map(item => [
      { value: item.particulars, type: Number },
      cell(item.accountType), cell(item.reviewFrequency), cell(item.partyName), cell(item.responsiblePerson),
      ...ACCOUNTING_TICK_FIELDS.map(field => cell(item.monthlyChecks[month]?.[field] ? 'Yes' : '')),
      cell(item.remarks),
    ]),
  ] as any, {
    sheet: monthLabel,
    columns: columns.map(column => ({ width: column.width })),
    stickyRowsCount: 1,
  } as any).toFile(`accounting-${financialYear}-${month}.xlsx`);
}
