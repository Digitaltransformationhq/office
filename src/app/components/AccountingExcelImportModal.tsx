import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, Upload, X } from 'lucide-react';
import { accountingAPI, type AccountingControlItem } from '../services/api';
import {
  downloadAccountingList, parseAccountingSheet, planAccountingImport, type AccountingExcelRow,
} from '../utils/accountingExcel';

const NAVY = '#1b365d';

/**
 * Update the accounting control list from an Excel sheet.
 *
 * The sheet is read in the browser and shown as a count of what would change
 * before anything is saved. It only updates clients already in the list.
 */
export function AccountingExcelImportModal({ items, financialYear, month, monthLabel, onClose, onImported }: {
  items: AccountingControlItem[];
  financialYear: string;
  /** Work month the sheet's Sales / Purchase / Bank / Suspense ticks apply to. */
  month: string;
  monthLabel: string;
  onClose: () => void;
  onImported: (updated: number) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState('');
  const [sheets, setSheets] = useState<Array<{ sheet: string; rows: AccountingExcelRow[] }>>([]);
  const [sheetName, setSheetName] = useState('');
  const [reading, setReading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape' && !importing) onClose(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [importing, onClose]);

  const rows = sheets.find(sheet => sheet.sheet === sheetName)?.rows;
  const plan = useMemo(() => (rows ? planAccountingImport(rows, items, month) : null), [rows, items, month]);
  const tickCount = plan?.changes.reduce((total, change) => total + Object.keys(change.ticks || {}).length, 0) || 0;

  const chooseFile = async (file?: File) => {
    if (!file) return;
    setFileName(file.name);
    setReading(true);
    setError('');
    setSheets([]);
    try {
      if (!file.name.toLowerCase().endsWith('.xlsx')) throw new Error('Choose an Excel .xlsx workbook.');
      const { default: readWorkbook } = await import('read-excel-file/browser');
      const workbook = await readWorkbook(file);
      const readable = workbook
        .map(sheet => ({ sheet: sheet.sheet, rows: parseAccountingSheet(sheet.data as any) }))
        .filter((sheet): sheet is { sheet: string; rows: AccountingExcelRow[] } => Boolean(sheet.rows?.length));
      if (!readable.length) throw new Error('No worksheet with a “Party Name” column and client rows was found in this workbook.');
      setSheets(readable);
      setSheetName(readable[0].sheet);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not read this workbook.');
    } finally {
      setReading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const download = async () => {
    setDownloading(true);
    try {
      await downloadAccountingList(items, month, monthLabel, financialYear);
    } catch {
      setError('Could not download the current list.');
    } finally {
      setDownloading(false);
    }
  };

  const apply = async () => {
    if (!plan?.changes.length || importing) return;
    setImporting(true);
    setError('');
    try {
      const response = await accountingAPI.importExcel({
        financialYear,
        month,
        rows: plan.changes.map(({ partyName: _partyName, ...change }) => change),
      });
      if (!response.success) throw new Error(response.error || 'Could not update the accounting records.');
      onImported(response.data?.updated ?? plan.changes.length);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not update the accounting records.');
      setImporting(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0a1728]/60 p-4 backdrop-blur-sm" onMouseDown={event => { if (event.target === event.currentTarget && !importing) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby="accounting-import-title" className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-[#E7EDF4] px-6 py-5">
          <div>
            <h2 id="accounting-import-title" className="text-base font-semibold" style={{ color: NAVY }}>Update accounting records from Excel</h2>
            <p className="mt-1 text-xs text-muted-foreground">F.Y. {financialYear} · ticks apply to {monthLabel} · matches clients by party name</p>
          </div>
          <button type="button" onClick={onClose} disabled={importing} aria-label="Close" className="rounded-full p-2 text-muted-foreground hover:bg-[#F4F6F9]"><X size={17} /></button>
        </div>

        <div className="space-y-4 overflow-y-auto px-6 py-5">
          <input ref={inputRef} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="hidden" onChange={event => chooseFile(event.target.files?.[0])} />

          <div className="rounded-xl border border-[#CFE0EF] bg-[#F3F8FC] px-4 py-3 text-xs leading-5 text-[#38516F]">
            <p>
              The sheet needs a <strong>Party Name</strong> column. It can also have Particulars, Type, Review, Responsible Person,
              Sales, Purchase, Bank, Suspense and Remarks, in any order.
            </p>
            <ul className="mt-1.5 list-disc space-y-0.5 pl-4">
              <li>A blank cell changes nothing. In the four tick columns, “Yes” or ✓ ticks and “No” clears.</li>
              <li>Ticks are saved against <strong>{monthLabel}</strong>, the work month selected on the screen.</li>
              <li>Clients not already in this list are skipped, not added.</li>
            </ul>
            <button type="button" onClick={download} disabled={downloading || items.length === 0} className="mt-2 inline-flex items-center gap-1.5 font-semibold text-[#1b365d] hover:underline disabled:opacity-50">
              <Download size={13} /> {downloading ? 'Preparing…' : `Download the current list for ${monthLabel}`}
            </button>
          </div>

          <button type="button" onClick={() => inputRef.current?.click()} disabled={reading || importing} className="flex w-full items-center gap-3 rounded-xl border border-dashed border-[#B9C8DA] px-4 py-4 text-left transition hover:bg-[#F7FAFD] disabled:opacity-60">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#EEF3FA]" style={{ color: NAVY }}><FileSpreadsheet size={20} /></span>
            <span className="min-w-0">
              <span className="block truncate text-sm font-semibold" style={{ color: NAVY }}>{reading ? 'Reading workbook…' : fileName || 'Choose an Excel workbook'}</span>
              <span className="block text-xs text-muted-foreground">{fileName ? 'Click to choose a different file' : '.xlsx only'}</span>
            </span>
          </button>

          {sheets.length > 1 && (
            <label className="block text-xs font-medium text-muted-foreground">Worksheet
              <select value={sheetName} onChange={event => setSheetName(event.target.value)} className="mt-1 block w-full rounded-lg border border-[#D9E1EA] bg-white px-3 py-2 text-sm text-foreground outline-none focus:border-[#1b365d]">
                {sheets.map(sheet => <option key={sheet.sheet} value={sheet.sheet}>{sheet.sheet}</option>)}
              </select>
            </label>
          )}

          {plan && (
            <>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Count label="Rows in sheet" value={plan.sheetRows} />
                <Count label="Will be updated" value={plan.changes.length} tone="good" />
                <Count label="Already the same" value={plan.unchanged} />
                <Count label="Not in the list" value={plan.unmatched.length} tone={plan.unmatched.length ? 'warn' : undefined} />
              </div>

              {plan.changes.length > 0 ? (
                <div className="rounded-xl border border-[#E7EDF4]">
                  <p className="border-b border-[#E7EDF4] bg-[#FAFBFD] px-4 py-2 text-xs font-semibold" style={{ color: NAVY }}>
                    Changes{tickCount ? ` · ${tickCount} tick${tickCount === 1 ? '' : 's'} for ${monthLabel}` : ''}
                  </p>
                  <ul className="max-h-44 divide-y divide-[#F1F4F8] overflow-y-auto text-xs">
                    {plan.changes.map(change => (
                      <li key={change.id} className="flex gap-3 px-4 py-2">
                        <span className="min-w-0 flex-1 truncate font-medium" style={{ color: NAVY }}>{change.partyName}</span>
                        <span className="shrink-0 text-right text-muted-foreground">
                          {[
                            change.responsiblePerson && `Person → ${change.responsiblePerson}`,
                            change.accountType && `Type → ${change.accountType}`,
                            change.reviewFrequency && `Review → ${change.reviewFrequency}`,
                            change.ticks && Object.entries(change.ticks).map(([field, on]) => `${field} ${on ? '✓' : 'cleared'}`).join(', '),
                            change.remarks !== undefined && 'Remarks',
                          ].filter(Boolean).join(' · ')}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="flex items-center gap-2 rounded-xl border border-[#E7EDF4] px-4 py-3 text-sm text-muted-foreground">
                  <CheckCircle2 size={16} className="text-green-700" /> Nothing to update: the matched rows already hold what the sheet says.
                </p>
              )}

              {plan.matchedByNumber.length > 0 && (
                <Notice title={`${plan.matchedByNumber.length} row${plan.matchedByNumber.length === 1 ? '' : 's'} matched by Particulars number, not by name. Check these are the same client:`}>
                  {plan.matchedByNumber.map(row => <li key={row.rowNumber}>Row {row.rowNumber}: “{row.sheetName}” → {row.systemName}</li>)}
                </Notice>
              )}
              {plan.unmatched.length > 0 && (
                <Notice title={`${plan.unmatched.length} row${plan.unmatched.length === 1 ? '' : 's'} will be skipped because no client in this list has that name:`}>
                  {plan.unmatched.map(row => <li key={row.rowNumber}>Row {row.rowNumber}: {row.partyName}</li>)}
                </Notice>
              )}
            </>
          )}

          {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        </div>

        <div className="flex justify-end gap-2 border-t border-[#E7EDF4] px-6 py-4">
          <button type="button" onClick={onClose} disabled={importing} className="rounded-lg border border-[#D9E1EA] px-4 py-2 text-sm font-medium text-foreground/75 hover:bg-[#F7F9FC] disabled:opacity-50">Cancel</button>
          <button type="button" onClick={apply} disabled={!plan?.changes.length || importing} className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold text-white disabled:opacity-50" style={{ background: NAVY }}>
            <Upload size={15} /> {importing ? 'Updating…' : plan?.changes.length ? `Update ${plan.changes.length} client${plan.changes.length === 1 ? '' : 's'}` : 'Update'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function Count({ label, value, tone }: { label: string; value: number; tone?: 'good' | 'warn' }) {
  const color = tone === 'good' ? '#166534' : tone === 'warn' ? '#b45309' : NAVY;
  return (
    <div className="rounded-lg border border-[#E7EDF4] px-3 py-2">
      <p className="text-[0.6rem] font-semibold uppercase tracking-[0.07em] text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-lg font-semibold" style={{ color }}>{value}</p>
    </div>
  );
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
      <p className="flex items-start gap-1.5 font-semibold"><AlertTriangle size={14} className="mt-0.5 shrink-0" /> {title}</p>
      <ul className="mt-1.5 max-h-28 list-disc space-y-0.5 overflow-y-auto pl-6">{children}</ul>
    </div>
  );
}
