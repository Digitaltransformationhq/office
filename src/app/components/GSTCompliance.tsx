import { ClientMasterName } from './ClientMasterName';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { gstAPI, type GstFiling, type GstRegistration } from '../services/api';
import { useToast } from './Toast';
import { useLiveData } from '../hooks/useLiveData';
import { GSTFilingModal } from './GSTFilingModal';
import { GSTExcelImportModal } from './GSTExcelImportModal';
import { GSTAnnualView, type GstAnnualSummary } from './GSTAnnualView';
import { GSTMonthlyMobile } from './GSTMonthlyMobile';
import { Search, AlertTriangle, CheckCircle2, Clock, ChevronDown, Upload, Download, Filter, X } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { sameName, sortByText, uniqueNames } from '../utils/sorting';
import { exportGstMonthlyToExcel } from '../utils/exportGst';
import {
  STATUS_META, EMPTY_STATUS, financialYearOf, fyMonths, dueDateFor, isOverdue,
  returnsFor, shortDate, today, type AnnualReturnType, type GstPeriod,
} from '../utils/gst';
import type { GstFilingStatus } from '../services/api';

const NAVY = '#1b365d';

type ReturnType_ = 'GSTR-1' | 'GSTR-3B';
const RETURN_TYPES: ReturnType_[] = ['GSTR-1', 'GSTR-3B'];

/** Widths of the three frozen columns, needed to place the initial scroll. */
const W_CLIENT = 248;
const W_FREQ = 40;
const W_STAFF = 104;
const FROZEN = W_CLIENT + W_FREQ + W_STAFF;

interface GSTComplianceProps {
  onOpenClient: (clientId: string) => void;
  currentUser: { id: string; name: string; role?: string } | null;
}

/**
 * The GST compliance register — the replacement for "GST Report <FY>.xlsx".
 *
 * Deliberately still a grid. The spreadsheet's shape is the right one for the
 * question the office actually asks ("what is outstanding across everyone this
 * month?"), and rebuilding it as a list of filings would answer a question
 * nobody has. What changes is what sits behind a cell: a status, a data-received
 * date, an ARN and a remark, rather than one overloaded value.
 *
 * The cell still shows the filing date, as the spreadsheet's did. Reading dates
 * straight off the grid is what made the sheet quick to scan, and hiding them
 * behind a click would have traded that away for nothing.
 */
export function GSTCompliance({ currentUser, onOpenClient }: GSTComplianceProps) {
  const { showError, showSuccess } = useToast();

  // Staff names being typed in the grid, by registration id, until saved.
  const [staffDrafts, setStaffDrafts] = useState<Record<string, string>>({});
  const [savingStaff, setSavingStaff] = useState<Set<string>>(new Set());

  const [financialYear, setFinancialYear] = useState(financialYearOf());
  const [availableYears, setAvailableYears] = useState<string[]>([]);
  const [registrations, setRegistrations] = useState<GstRegistration[]>([]);
  const [filings, setFilings] = useState<GstFiling[]>([]);
  const [loading, setLoading] = useState(true);

  const [search, setSearch] = useState('');
  /*
   * Column filters, as in Excel: each heading has its own tick-list. null means
   * "everything" (no filter on that column). Staff values are lower-cased so the
   * spellings of one name match, and '' stands for an unassigned row.
   */
  const [staffFilter, setStaffFilter] = useState<Set<string> | null>(null);
  const [freqFilter, setFreqFilter] = useState<Set<string> | null>(null);
  const [onlyOpen, setOnlyOpen] = useState(false);
  /** Per return column, keyed `${periodKey}|${returnType}`, the cell kinds kept. */
  const [cellFilters, setCellFilters] = useState<Record<string, Set<CellKind>>>({});
  /** A month picked by clicking its heading: the cards then count that month only. */
  const [selectedMonth, setSelectedMonth] = useState<string | null>(null);
  useEffect(() => { setSelectedMonth(null); setCellFilters({}); }, [financialYear]);
  const [importingExcel, setImportingExcel] = useState(false);
  const [exporting, setExporting] = useState(false);

  const [editing, setEditing] = useState<{
    registration: GstRegistration; period: GstPeriod;
    returnType: ReturnType_ | AnnualReturnType; filing: GstFiling | null;
    financialYear: string;
  } | null>(null);

  /*
   * Monthly and annual are separate tabs on separate years, and that is not an
   * oversight. GSTR-1 for 2026-27 and GSTR-9 for 2025-26 are both live work
   * right now — the annual return for a year is filed most of the way through
   * the next one — so tying them to a single year selector would make one of
   * them permanently wrong.
   */
  const [tab, setTab] = useState<'monthly' | 'annual' | 'composition'>('monthly');
  const [annualSummary, setAnnualSummary] = useState<GstAnnualSummary | null>(null);
  const [annualYear, setAnnualYear] = useState(() => {
    const y = Number(financialYearOf().slice(0, 4)) - 1;
    return `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
  });
  const [annual, setAnnual] = useState<{ registrations: GstRegistration[]; filings: GstFiling[] }>({ registrations: [], filings: [] });
  const [annualLoading, setAnnualLoading] = useState(false);

  const months = useMemo(() => fyMonths(financialYear), [financialYear]);
  const currentMonthKey = today().slice(0, 7);

  // The phone view shows one month at a time. Opens on the current month, or on
  // the last month of the year when looking at a year already past.
  const [monthIndex, setMonthIndex] = useState(0);
  useEffect(() => {
    const i = months.findIndex(m => m.key === currentMonthKey);
    setMonthIndex(i === -1 ? months.length - 1 : i);
  }, [financialYear, currentMonthKey, months]);

  useEffect(() => { load(); }, [financialYear]);

  useEffect(() => { if (tab !== 'monthly') loadAnnual(); }, [tab, annualYear]);

  useLiveData(['gst', 'clients'], () => {
    load({ silent: true });
    if (tab !== 'monthly') loadAnnual({ silent: true });
  });

  const load = async ({ silent = false }: { silent?: boolean } = {}) => {
    try {
      if (!silent) setLoading(true);
      const [register, years] = await Promise.all([
        gstAPI.getRegister(financialYear),
        gstAPI.getFinancialYears(),
      ]);
      setRegistrations(register.data.registrations);
      setFilings(register.data.filings);
      // The current year may hold nothing yet, so it is always offered even when
      // the register has no rows for it — otherwise a new April has no way in.
      setAvailableYears([...new Set([financialYearOf(), ...(years.data || [])])].sort().reverse());
    } catch {
      if (!silent) showError('Failed to load the GST register');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  const loadAnnual = async ({ silent = false }: { silent?: boolean } = {}) => {
    try {
      if (!silent) setAnnualLoading(true);
      const r = await gstAPI.getRegister(annualYear);
      setAnnual({ registrations: r.data.registrations, filings: r.data.filings });
    } catch {
      if (!silent) showError('Failed to load the annual returns');
    } finally {
      if (!silent) setAnnualLoading(false);
    }
  };

  /*
   * Open on the month being worked on, not on April.
   *
   * Twelve months is far wider than any screen, and the months that matter are
   * the recent ones. Landing on April means scrolling past a wall of finished
   * work every single time the screen is opened.
   */
  const scrollRef = useRef<HTMLDivElement>(null);
  const placedFor = useRef<string | null>(null);
  useEffect(() => {
    if (loading || placedFor.current === financialYear) return;
    const box = scrollRef.current;
    const head = box?.querySelector<HTMLElement>(`[data-month="${currentMonthKey}"]`);
    if (!box || !head) return;
    // One month back, so the previous month stays in view as context.
    box.scrollLeft = Math.max(0, head.offsetLeft - FROZEN - 96);
    placedFor.current = financialYear;
  }, [loading, financialYear, currentMonthKey]);

  /** Cells indexed by the same key the database uses, so lookup is O(1) per cell. */
  const filingMap = useMemo(() => {
    const map = new Map<string, GstFiling>();
    for (const f of filings) map.set(`${f.registrationId}|${f.returnType}|${f.periodKey}`, f);
    return map;
  }, [filings]);

  const cellFor = (registrationId: string, returnType: ReturnType_, periodKey: string) =>
    filingMap.get(`${registrationId}|${returnType}|${periodKey}`) || null;

  const people = useMemo(
    () => uniqueNames(registrations.map(r => r.responsiblePersonName)),
    [registrations],
  );

  /**
   * Whether a cell is an obligation this register can honestly assert.
   *
   * Two conditions. The period must have ended — a return for next February is
   * not outstanding, it is not yet due. And the obligation must be knowable:
   * only a monthly registration has a schedule derivable from its frequency
   * alone, so for any other cycle the sole evidence that something was due in a
   * given month is that somebody recorded something against it.
   *
   * Without the second condition every registration carrying a GSTIN but no
   * known cycle would manufacture twenty-four deadlines a year. Rows backfilled
   * from clients.gst, which have no frequency of their own, are exactly that
   * case — and a compliance count inflated by rows nobody is working is a count
   * nobody will trust.
   */
  const isObligation = (r: GstRegistration, m: GstPeriod, rt: ReturnType_) =>
    m.end <= today() && (r.filingFrequency === 'Monthly' || !!cellFor(r.id, rt, m.key));

  /** How many returns this registration still owes, for the badge on its row. */
  const openCount = (r: GstRegistration) => {
    let n = 0;
    for (const rt of returnsFor(r.filingFrequency)) {
      for (const m of months) {
        if (!isObligation(r, m, rt)) continue;
        if (STATUS_META[cellFor(r.id, rt, m.key)?.status || EMPTY_STATUS].open) n++;
      }
    }
    return n;
  };

  /** What a cell holds, in the terms its column filter offers. */
  const cellKind = (r: GstRegistration, m: GstPeriod, rt: ReturnType_): CellKind => {
    if (!returnsFor(r.filingFrequency).includes(rt)) return 'none';
    const filing = cellFor(r.id, rt, m.key);
    const status = filing?.status || EMPTY_STATUS;
    if (status !== EMPTY_STATUS) return status;
    if (isOverdue(status, filing?.dueDate ?? dueDateFor(r.filingFrequency, m, rt))) return 'overdue';
    return isObligation(r, m, rt) ? 'due' : 'future';
  };

  const monthByKey = useMemo(() => new Map(months.map(m => [m.key, m])), [months]);

  // The registrations this tab is about, before any filter.
  const base = useMemo(() => registrations.filter(r =>
    r.status !== 'Cancelled'
    && r.selectedServices.includes('gstFees') && !r.discontinuedServices.includes('gstFees')),
  [registrations]);
  // Composition registrations are listed here too, so this list matches the
  // office's client sheet. They owe no GSTR-1 / 3B (returnsFor gives none), so
  // they add nothing to the due or overdue counts; GSTR-4 stays on the
  // Composition tab.

  /**
   * Whether a row passes every filter, optionally ignoring one column's — that
   * is how a filter's own list is counted, so its options do not vanish as soon
   * as one is unticked (Excel does the same).
   */
  const passes = (r: GstRegistration, except?: string) => {
    const q = search.trim().toLowerCase();
    if (except !== 'staff' && staffFilter && !staffFilter.has((r.responsiblePersonName || '').trim().toLowerCase())) return false;
    if (except !== 'freq' && freqFilter && !freqFilter.has(r.filingFrequency)) return false;
    if (except !== 'client') {
      if (q && ![r.clientName, r.gstin, r.codeNo, r.pan, r.tradeName]
        .some(v => (v || '').toLowerCase().includes(q))) return false;
      if (onlyOpen && openCount(r) === 0) return false;
    }
    for (const [key, kinds] of Object.entries(cellFilters)) {
      if (key === except) continue;
      const [periodKey, rt] = key.split('|') as [string, ReturnType_];
      const m = monthByKey.get(periodKey);
      if (m && !kinds.has(cellKind(r, m, rt))) return false;
    }
    return true;
  };

  // A–Z by client. The register is read by looking a client up in it, and the
  // spreadsheet it replaced was in the order rows happened to be typed.
  const filtered = useMemo(
    () => sortByText(base.filter(r => passes(r)), r => r.clientName),
    [base, search, staffFilter, freqFilter, onlyOpen, cellFilters, months, filingMap],
  );

  const filterCount = (selectedMonth ? 1 : 0) + (staffFilter ? 1 : 0) + (freqFilter ? 1 : 0) + (search.trim() ? 1 : 0)
    + (onlyOpen ? 1 : 0) + Object.keys(cellFilters).length;
  const clearFilters = () => {
    setSelectedMonth(null); setSearch(''); setStaffFilter(null); setFreqFilter(null); setOnlyOpen(false); setCellFilters({});
  };

  /** Options for a column's tick-list, counted over the rows its other filters leave. */
  const optionsFor = (column: string, valueOf: (r: GstRegistration) => string, labelOf: (v: string) => string, order?: string[]) => {
    const counts = new Map<string, number>();
    for (const r of base) if (passes(r, column)) counts.set(valueOf(r), (counts.get(valueOf(r)) || 0) + 1);
    // Values the filter already names stay listed even when no row has them now.
    const keys = [...counts.keys()];
    const sorted = order ? order.filter(k => counts.has(k)) : [...keys].sort((a, b) => (a ? b ? a.localeCompare(b) : -1 : 1));
    return sorted.map(v => ({ value: v, label: labelOf(v), count: counts.get(v) || 0 }));
  };

  /*
   * The cards count what the grid is showing. With a return column filtered
   * (say Dec 26 · 3B, past due) they count only those columns' cells that pass
   * their filter; otherwise every month of the rows left.
   */
  const summary = useMemo(() => {
    let due = 0, filed = 0, overdue = 0;
    const anyColumn = Object.keys(cellFilters).length > 0;
    for (const r of filtered) {
      for (const rt of returnsFor(r.filingFrequency)) {
        for (const m of months) {
          if (selectedMonth && m.key !== selectedMonth) continue;
          if (!isObligation(r, m, rt)) continue;
          const kinds = cellFilters[`${m.key}|${rt}`];
          // A month picked: all its returns, less any its own column filters drop.
          // No month: only the filtered columns, when any are filtered.
          if (kinds ? !kinds.has(cellKind(r, m, rt)) : anyColumn && !selectedMonth) continue;
          due++;
          const cell = cellFor(r.id, rt, m.key);
          const status = cell?.status || EMPTY_STATUS;
          if (!STATUS_META[status].open) filed++;
          else if (isOverdue(status, cell?.dueDate ?? dueDateFor(r.filingFrequency, m, rt))) overdue++;
        }
      }
    }
    return { due, filed, overdue, pending: due - filed };
  }, [filtered, months, filingMap, cellFilters, selectedMonth]);
  const selectedLabel = months.find(m => m.key === selectedMonth)?.shortLabel;

  /**
   * Put a saved row back into whichever list it came from.
   *
   * Monthly and annual hold different years, so the row is routed by its own
   * financialYear rather than by which tab is open — an annual return saved
   * while the monthly grid is behind it must not be appended to the monthly
   * year's filings, where nothing would ever read it.
   */
  const applySaved = (saved: GstFiling) => {
    const merge = (prev: GstFiling[]) => {
      const i = prev.findIndex(f => f.id === saved.id);
      if (i === -1) return [...prev, saved];
      const next = [...prev];
      next[i] = saved;
      return next;
    };
    if (saved.financialYear === financialYear) setFilings(merge);
    if (saved.financialYear === annualYear) setAnnual(a => ({ ...a, filings: merge(a.filings) }));
  };

  /*
   * Registrations move between staff, so the name in the Staff column is
   * editable: pick someone already in the register or type a new name. Saved on
   * leaving the field. Clearing the name leaves the registration unassigned.
   */
  const saveStaff = async (r: GstRegistration) => {
    const draft = staffDrafts[r.id];
    const clearDraft = () => setStaffDrafts(({ [r.id]: _, ...rest }) => rest);
    if (draft === undefined) return;
    const name = draft.trim();
    if (name === (r.responsiblePersonName || '')) { clearDraft(); return; }
    setSavingStaff(previous => new Set(previous).add(r.id));
    try {
      const result = await gstAPI.updateRegistration(r.id, { responsiblePersonName: name });
      if (!result.success || !result.data) throw new Error(result.error || 'Could not change the staff name.');
      // The reply has no client details, so only the staff fields are taken from it.
      const patch = { responsiblePersonName: result.data.responsiblePersonName, responsiblePersonId: result.data.responsiblePersonId };
      const apply = (list: GstRegistration[]) => list.map(row => row.id === r.id ? { ...row, ...patch } : row);
      setRegistrations(apply);
      setAnnual(a => ({ ...a, registrations: apply(a.registrations) }));
      clearDraft();
      showSuccess(name ? `${r.clientName} is now with ${name}.` : `${r.clientName} is now unassigned.`);
    } catch (error) {
      showError(error instanceof Error ? error.message : 'Could not change the staff name.');
    } finally {
      setSavingStaff(previous => { const next = new Set(previous); next.delete(r.id); return next; });
    }
  };

  const exportMonthly = async () => {
    if (filtered.length === 0 || exporting) return;
    try {
      setExporting(true);
      await exportGstMonthlyToExcel({
        registrations: filtered,
        filings,
        months,
        financialYear,
      });
    } catch {
      showError('Failed to export the GST register');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-[1.5rem] font-semibold tracking-tight" style={{ color: NAVY }}>GST Compliance</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {tab === 'monthly'
              ? 'GSTR-1 and GSTR-3B across every registration, month by month'
              : tab === 'composition' ? 'GSTR-4 returns for composition clients only'
              : 'GSTR-9, GSTR-9C and GSTR-4 — the returns for a whole year'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 self-start">
          <button
            type="button"
            onClick={() => setImportingExcel(true)}
            disabled={tab !== 'monthly' && annualLoading}
            className="flex items-center gap-2 rounded-full border border-[#CBD8E6] bg-white px-4 py-2 text-sm font-medium transition hover:bg-[#F4F7FB] disabled:opacity-50"
            style={{ color: NAVY }}
          >
            <Upload size={15} /> {tab === 'monthly' ? 'Update from Excel' : 'Upload Excel'}
          </button>
          {tab === 'monthly' && (
            <button
              type="button"
              onClick={exportMonthly}
              disabled={filtered.length === 0 || exporting}
              className="hidden items-center gap-2 rounded-full border border-[#CBD8E6] bg-white px-4 py-2 text-sm font-medium transition hover:bg-[#F4F7FB] disabled:cursor-not-allowed disabled:opacity-50 md:flex"
              style={{ color: NAVY }}
              title="Exports the rows the filters leave"
            >
              <Download size={15} /> {exporting ? 'Exporting…' : 'Export Excel'}
            </button>
          )}
          <SelectShell className="font-medium">
            <select
              value={tab === 'monthly' ? financialYear : annualYear}
              onChange={e => (tab === 'monthly' ? setFinancialYear : setAnnualYear)(e.target.value)}
              className={selectCls}
              style={{ color: NAVY }}
              aria-label={tab === 'monthly' ? 'Financial year' : 'Financial year the annual return reports on'}
            >
              {availableYears.map(y => <option key={y} value={y}>F.Y. {y}</option>)}
            </select>
          </SelectShell>
        </div>
      </div>

      {/* Monthly / annual */}
      <div className="flex gap-1 rounded-xl border border-[#E7EDF4] bg-white p-1">
        {([['monthly', 'Monthly returns', 'GSTR-1 · 3B'], ['annual', 'Annual returns', 'GSTR-9 · 9C · 4'], ['composition', 'Composition', 'GSTR-4']] as const).map(([key, label, sub]) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            aria-pressed={tab === key}
            className={`min-w-0 flex-1 rounded-lg px-2 py-2 text-xs sm:px-4 sm:text-sm font-medium transition-colors ${
              tab === key ? 'text-white' : 'text-muted-foreground hover:bg-[#F4F6F9]'
            }`}
            style={tab === key ? { backgroundColor: NAVY } : undefined}
          >
            {label}
            <span className={`ml-2 hidden text-[0.68rem] font-normal sm:inline ${tab === key ? 'text-white/70' : 'text-muted-foreground/70'}`}>{sub}</span>
          </button>
        ))}
      </div>

      {/* Summary — the same four cards on every tab */}
      {tab === 'monthly' ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Registrations" value={filtered.length} tone="neutral" />
          <Stat label={selectedLabel ? `Returns due · ${selectedLabel}` : 'Returns due to date'} value={summary.due} tone="neutral" icon={Clock} />
          <Stat label="Completed" value={summary.filed} tone="good" icon={CheckCircle2} />
          <Stat label="Past due date" value={summary.overdue} tone={summary.overdue ? 'bad' : 'neutral'} icon={AlertTriangle} />
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Registrations" value={annualSummary?.registrations ?? 0} tone="neutral" />
          <Stat label="Returns due" value={annualSummary?.due ?? 0} tone="neutral" icon={Clock} />
          <Stat label="Completed" value={annualSummary?.done ?? 0} tone="good" icon={CheckCircle2} />
          <Stat label="Past due date" value={annualSummary?.overdue ?? 0} tone={annualSummary?.overdue ? 'bad' : 'neutral'} icon={AlertTriangle} />
        </div>
      )}

      <section className="overflow-hidden rounded-xl border border-[#E7EDF4] bg-white">
        {/* Phone filters. On a wider screen the filters sit in the grid's own
            headings, as in Excel; the phone view has no headings to hold them. */}
        <div className={`flex-col gap-3 border-b border-[#E7EDF4] px-5 py-4 md:hidden ${tab === 'monthly' ? 'flex' : 'hidden'}`}>
          <div className="relative w-full min-w-0">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search client, GSTIN, PAN, code…"
              className="w-full rounded-lg border border-[#E7EDF4] bg-white py-2 pl-9 pr-3 text-sm outline-none transition placeholder:text-muted-foreground/60 focus:border-[#1b365d] focus:ring-2 focus:ring-[#1b365d]/15"
            />
          </div>
          <div className="grid grid-cols-2 items-center gap-2">
            <Select
              value={staffFilter?.size === 1 ? [...staffFilter][0] : 'all'}
              onChange={v => setStaffFilter(v === 'all' ? null : new Set([v]))}
              label="Everyone"
            >
              {people.map(p => <option key={p} value={p.trim().toLowerCase()}>{p}</option>)}
            </Select>
            <Select
              value={freqFilter?.size === 1 ? [...freqFilter][0] : 'all'}
              onChange={v => setFreqFilter(v === 'all' ? null : new Set([v]))}
              label="All frequencies"
            >
              {FREQUENCIES.map(f => <option key={f} value={f}>{f}</option>)}
            </Select>
            <label className="col-span-2 flex cursor-pointer items-center gap-2 rounded-lg border border-[#E7EDF4] px-3 py-2 text-sm">
              <input type="checkbox" checked={onlyOpen} onChange={e => setOnlyOpen(e.target.checked)} className="accent-[#1b365d]" />
              <span style={{ color: NAVY }}>Outstanding only</span>
            </label>
          </div>
        </div>

        {tab === 'monthly' && filterCount > 0 && (
          <div className="hidden items-center gap-3 border-b border-[#E7EDF4] bg-[#F7FAFF] px-5 py-2 text-xs md:flex" style={{ color: NAVY }}>
            <Filter size={13} />
            <span>
              Showing {filtered.length} of {base.length} registrations · {filterCount} filter{filterCount > 1 ? 's' : ''} on
              {selectedLabel
                ? ` · cards show ${selectedLabel} only`
                : Object.keys(cellFilters).length > 0 && ' · cards count the filtered return columns only'}
            </span>
            <button type="button" onClick={clearFilters} className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium hover:bg-white">
              <X size={13} /> Clear all filters
            </button>
          </div>
        )}

        {tab !== 'monthly' ? (
          annualLoading ? (
            <div className="flex items-center justify-center py-20">
              <div className="h-6 w-6 animate-spin rounded-full border-2 border-[#1b365d] border-t-transparent" />
            </div>
          ) : (
            <GSTAnnualView
              onOpenClient={onOpenClient}
              key={tab}
              compositionOnly={tab === 'composition'}
              onSummary={setAnnualSummary}
              registrations={annual.registrations}
              filings={annual.filings}
              financialYear={annualYear}
              onOpen={(registration, period, returnType, filing) =>
                setEditing({ registration, period, returnType, filing, financialYear: annualYear })}
            />
          )
        ) : loading ? (
          <div className="flex items-center justify-center py-20">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-[#1b365d] border-t-transparent" />
          </div>
        ) : base.length === 0 || (filtered.length === 0 && filterCount === 0) ? (
          <div className="px-5 py-20 text-center">
            <p className="text-sm text-muted-foreground">
              {'No GST registrations yet. Import the spreadsheet — see docs/gst-compliance.md.'}
            </p>
          </div>
        ) : (
          /*
           * Both axes scroll inside this box, so the month headings stay put over
           * 170-odd rows and the client stays put across twelve months. Whichever
           * cell is being read, it can always be traced back to a name and a date.
           *
           * border-separate, not border-collapse: a collapsed table drops the
           * borders on sticky cells as they detach.
           */
          <>
          {/* Phone: one month at a time. See GSTMonthlyMobile for why. */}
          <div className="max-h-[64vh] overflow-auto md:hidden">
            <GSTMonthlyMobile
              onOpenClient={onOpenClient}
              rows={filtered.map(r => ({
                registration: r,
                owed: returnsFor(r.filingFrequency),
                open: openCount(r),
              }))}
              months={months}
              monthIndex={monthIndex}
              onMonthChange={i => setMonthIndex(Math.min(months.length - 1, Math.max(0, i)))}
              cellFor={cellFor}
              isObligation={isObligation}
              isLate={(r, m, rt, filing) =>
                isOverdue(filing?.status || EMPTY_STATUS, filing?.dueDate ?? dueDateFor(r.filingFrequency, m, rt))}
              onOpen={(registration, period, returnType, filing) =>
                setEditing({ registration, period, returnType, filing, financialYear })}
            />
          </div>

          <div ref={scrollRef} className="hidden max-h-[64vh] overflow-auto md:block">
            <table className="w-max border-separate border-spacing-0 text-sm">
              <thead>
                <tr>
                  <th
                    className="sticky left-0 top-0 z-40 border-b border-r border-[#E7EDF4] bg-[#F9FAFB] px-4 text-left text-[0.6rem] font-semibold uppercase tracking-[0.1em] text-muted-foreground"
                    style={{ width: W_CLIENT, minWidth: W_CLIENT, height: 30 }}
                    rowSpan={2}
                  >
                    <div className="flex items-center justify-between gap-2">
                      Client
                      <ColumnFilter title="Client" active={!!search.trim() || onlyOpen}>
                        <div className="relative">
                          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                          <input
                            autoFocus
                            value={search}
                            onChange={e => setSearch(e.target.value)}
                            placeholder="Client, GSTIN, PAN, code…"
                            className="w-full rounded-md border border-[#E7EDF4] py-1.5 pl-8 pr-2 text-xs normal-case tracking-normal outline-none focus:border-[#1b365d]"
                          />
                        </div>
                        <label className="mt-2 flex cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-xs hover:bg-[#F4F7FB]">
                          <input type="checkbox" checked={onlyOpen} onChange={e => setOnlyOpen(e.target.checked)} className="accent-[#1b365d]" />
                          Outstanding only
                        </label>
                        {(search.trim() || onlyOpen) && (
                          <button type="button" onClick={() => { setSearch(''); setOnlyOpen(false); }} className="mt-1 w-full rounded-md px-1 py-1 text-left text-xs text-[#991B1B] hover:bg-[#FEF2F2]">
                            Clear filter
                          </button>
                        )}
                      </ColumnFilter>
                    </div>
                  </th>
                  <th
                    className="sticky top-0 z-30 border-b border-[#E7EDF4] bg-[#F9FAFB] text-center text-[0.6rem] font-semibold uppercase tracking-[0.06em] text-muted-foreground"
                    style={{ width: W_FREQ, minWidth: W_FREQ }}
                    rowSpan={2}
                    title="Filing frequency"
                  >
                    <div className="flex flex-col items-center">
                      M/Q
                      <ColumnFilter title="Filing frequency" active={!!freqFilter}>
                        <CheckList
                          options={optionsFor('freq', r => r.filingFrequency, v => v, FREQUENCIES)}
                          selected={freqFilter}
                          onChange={setFreqFilter}
                        />
                      </ColumnFilter>
                    </div>
                  </th>
                  <th
                    className="sticky top-0 z-30 border-b border-r border-[#E7EDF4] bg-[#F9FAFB] px-2 text-left text-[0.6rem] font-semibold uppercase tracking-[0.06em] text-muted-foreground"
                    style={{ width: W_STAFF, minWidth: W_STAFF }}
                    rowSpan={2}
                  >
                    <div className="flex items-center justify-between gap-1">
                      Staff
                      <ColumnFilter title="Staff" active={!!staffFilter}>
                        <CheckList
                          searchable
                          options={optionsFor(
                            'staff',
                            r => (r.responsiblePersonName || '').trim().toLowerCase(),
                            v => v ? people.find(p => sameName(p, v)) || v : '(Unassigned)',
                          )}
                          selected={staffFilter}
                          onChange={setStaffFilter}
                        />
                      </ColumnFilter>
                    </div>
                  </th>
                  {months.map((m, i) => {
                    const isNow = m.key === currentMonthKey;
                    const picked = m.key === selectedMonth;
                    return (
                      <th
                        key={m.key}
                        data-month={m.key}
                        colSpan={2}
                        className={`sticky top-0 z-30 border-r border-[#E7EDF4] p-0 text-center text-[0.62rem] font-semibold uppercase tracking-[0.06em] ${picked ? 'bg-[#1b365d] text-white' : i % 2 ? 'bg-[#F4F7FB]' : 'bg-[#F9FAFB]'}`}
                        style={{ height: 30, color: picked ? undefined : NAVY }}
                      >
                        <button
                          type="button"
                          onClick={() => setSelectedMonth(picked ? null : m.key)}
                          aria-pressed={picked}
                          title={picked ? 'Show the whole year in the cards' : `Show ${m.label} in the cards`}
                          className={`h-full w-full uppercase transition ${picked ? '' : 'hover:bg-[#E7EDF4]'}`}
                          style={{ height: 30, boxShadow: isNow && !picked ? `inset 0 -2px 0 ${NAVY}` : undefined }}
                        >
                          {m.shortLabel}
                          {isNow && <span className={`ml-1 text-[0.5rem] font-medium normal-case ${picked ? 'text-white/70' : 'text-muted-foreground'}`}>now</span>}
                        </button>
                      </th>
                    );
                  })}
                </tr>
                <tr>
                  {months.map((m, i) => RETURN_TYPES.map((rt, j) => {
                    const key = `${m.key}|${rt}`;
                    return (
                      <th
                        key={key}
                        className={`sticky z-30 border-b border-[#E7EDF4] px-1 py-1 text-center align-middle text-[0.56rem] font-medium leading-none text-muted-foreground ${j === 1 ? 'border-r' : ''} ${i % 2 ? 'bg-[#F4F7FB]' : 'bg-[#F9FAFB]'}`}
                        style={{ top: 30, width: 52, minWidth: 52, height: 30 }}
                      >
                        <div className="flex items-center justify-center gap-0.5">
                          {rt === 'GSTR-1' ? 'R1' : '3B'}
                          <ColumnFilter title={`${rt} · ${m.label}`} active={!!cellFilters[key]}>
                            <CheckList
                              options={optionsFor(key, r => cellKind(r, m, rt), v => KIND_LABEL[v as CellKind], KIND_ORDER)}
                              selected={cellFilters[key] ?? null}
                              onChange={next => setCellFilters(({ [key]: _, ...rest }) =>
                                next ? { ...rest, [key]: next as Set<CellKind> } : rest)}
                            />
                          </ColumnFilter>
                        </div>
                      </th>
                    );
                  }))}
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={3} className="sticky left-0 border-b border-[#E7EDF4] bg-white px-4 py-10 text-sm text-muted-foreground">
                      No registrations match these filters.{' '}
                      <button type="button" onClick={clearFilters} className="font-medium underline" style={{ color: NAVY }}>Clear all filters</button>
                    </td>
                  </tr>
                )}
                {filtered.map(r => {
                  const owed = returnsFor(r.filingFrequency);
                  const open = openCount(r);
                  return (
                    <tr key={r.id} className="group">
                      <td
                        className="sticky left-0 z-10 border-b border-r border-[#E7EDF4] bg-white px-4 py-1.5 group-hover:bg-[#F7FAFF]"
                        style={{ width: W_CLIENT, minWidth: W_CLIENT }}
                      >
                        <div className="flex items-center gap-2">
                          <ClientMasterName clientId={r.clientId} name={r.clientName} onOpen={onOpenClient} className="min-w-0 flex-1 truncate text-[0.82rem] font-medium" />
                          {/* Always visible, however far the grid is scrolled: the
                              point of the badge is to find problem rows without
                              having to scroll back to find them. */}
                          {open > 0 && (
                            <span className="shrink-0 rounded-full bg-[#FEE2E2] px-1.5 py-0.5 text-[0.6rem] font-semibold text-[#991B1B]" title={`${open} return${open > 1 ? 's' : ''} outstanding`}>
                              {open}
                            </span>
                          )}
                        </div>
                        <p className="truncate identifier text-[0.7rem] text-muted-foreground/70">
                          {r.codeNo ? `${r.codeNo} · ` : ''}{r.gstin}
                        </p>
                      </td>
                      <td
                        className="border-b border-[#E7EDF4] bg-white text-center text-[0.7rem] font-medium text-muted-foreground group-hover:bg-[#F7FAFF]"
                        title={r.filingFrequency}
                      >
                        {r.filingFrequency === 'Not Applicable' ? '–' : r.filingFrequency.charAt(0)}
                      </td>
                      <td className="border-b border-r border-[#E7EDF4] bg-white px-1 group-hover:bg-[#F7FAFF]" style={{ width: W_STAFF, maxWidth: W_STAFF }}>
                        <input
                          list="gst-staff-names"
                          value={staffDrafts[r.id] ?? (r.responsiblePersonName || '')}
                          onChange={e => setStaffDrafts(previous => ({ ...previous, [r.id]: e.target.value }))}
                          onBlur={() => saveStaff(r)}
                          onKeyDown={e => {
                            if (e.key === 'Enter') e.currentTarget.blur();
                            if (e.key === 'Escape') setStaffDrafts(({ [r.id]: _, ...rest }) => rest);
                          }}
                          disabled={savingStaff.has(r.id)}
                          placeholder="—"
                          aria-label={`Staff for ${r.clientName}`}
                          title="Change the staff name"
                          className="w-full rounded-md border border-transparent bg-transparent px-1 py-1 text-[0.72rem] text-muted-foreground outline-none transition hover:border-[#E7EDF4] focus:border-[#1b365d] focus:bg-white focus:text-foreground focus:ring-2 focus:ring-[#1b365d]/10 disabled:opacity-50"
                        />
                      </td>

                      {months.map((m, i) => RETURN_TYPES.map((rt, j) => {
                        const filing = owed.includes(rt) ? cellFor(r.id, rt, m.key) : null;
                        const status = filing?.status || EMPTY_STATUS;
                        const due = filing?.dueDate ?? dueDateFor(r.filingFrequency, m, rt);
                        return (
                          <FilingCell
                            key={`${m.key}-${rt}`}
                            owed={owed.includes(rt)}
                            expected={owed.includes(rt) && isObligation(r, m, rt)}
                            status={status}
                            filing={filing}
                            late={isOverdue(status, due)}
                            band={i % 2 === 1}
                            edge={j === 1}
                            tooltip={`${r.clientName}\n${rt} · ${m.label}\n${STATUS_META[status].label}${filing?.filedOn ? ` on ${filing.filedOn}` : ''}${due ? `\nDue ${due}` : ''}`}
                            onClick={() => setEditing({ registration: r, period: m, returnType: rt, filing, financialYear })}
                          />
                        );
                      }))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <datalist id="gst-staff-names">
              {people.map(name => <option key={name} value={name} />)}
            </datalist>
          </div>
          </>
        )}

        {/* Legend. Monthly only — the annual cells spell their status out. */}
        <div className={`flex-wrap items-center gap-x-4 gap-y-2 border-t border-[#E7EDF4] bg-[#FAFBFD] px-5 py-3 ${tab === 'monthly' ? 'hidden md:flex' : 'hidden'}`}>
          <span className="flex items-center gap-1.5 text-[0.68rem] text-muted-foreground">
            <span className="inline-flex h-5 w-[46px] items-center justify-center rounded border border-[#BBF7D0] bg-[#DCFCE7] text-[0.6rem] font-semibold text-[#166534]">9/5</span>
            Filed, on that date
          </span>
          {(['Data Received', 'Message Sent', 'Challan Sent', 'OTP Awaited', 'Data Not Provided', 'Nil'] as const).map(s => (
            <span key={s} className="flex items-center gap-1.5 text-[0.68rem] text-muted-foreground">
              <span className={`inline-flex h-5 w-[46px] items-center justify-center rounded border text-[0.6rem] font-semibold ${STATUS_META[s].className}`}>
                {STATUS_META[s].code}
              </span>
              {STATUS_META[s].label}
            </span>
          ))}
          <span className="flex items-center gap-1.5 text-[0.68rem] text-muted-foreground">
            <span className="inline-flex h-5 w-[46px] items-center justify-center rounded border border-[#FECACA] bg-[#FEE2E2] text-[0.62rem] font-bold text-[#991B1B]">!</span>
            Not filed, past due
          </span>
          <span className="flex items-center gap-1.5 text-[0.68rem] text-muted-foreground">
            <span className="inline-flex h-5 w-[46px] items-center justify-center rounded border border-dashed border-[#D8E0EA] text-[0.6rem] text-slate-400">·</span>
            Nothing recorded
          </span>
        </div>
      </section>

      {editing && (
        <GSTFilingModal
          registration={editing.registration}
          period={editing.period}
          returnType={editing.returnType}
          financialYear={editing.financialYear}
          filing={editing.filing}
          currentUser={currentUser}
          onClose={() => setEditing(null)}
          onSaved={applySaved}
        />
      )}
      {importingExcel && (
        <GSTExcelImportModal
          mode={tab === 'monthly' ? 'monthly' : 'annual'}
          financialYear={tab === 'monthly' ? financialYear : annualYear}
          registrations={tab === 'monthly' ? registrations : annual.registrations}
          currentUser={currentUser}
          onClose={() => setImportingExcel(false)}
          onImported={() => (tab === 'monthly' ? load : loadAnnual)({ silent: true })}
        />
      )}
    </div>
  );
}

/**
 * One cell of the register.
 *
 * What it shows, in order of what the reader needs:
 *
 *   filed        the date it was filed — the spreadsheet's own convention
 *   in progress  a three-letter status code
 *   overdue      a bare "!" on red, so an unworked month stands out at a glance
 *   not yet due  a faint dot; still clickable, but not shouting
 *   not owed     blank, for composition and non-GST registrations
 *
 * A future month is drawn as nothing rather than as "Pending". Twelve months of
 * grey chips for work that has not come round yet is the noise that makes a
 * register stop being read.
 */
function FilingCell({ owed, expected, status, filing, late, band, edge, tooltip, onClick }: {
  owed: boolean;
  expected: boolean;
  status: keyof typeof STATUS_META;
  filing: GstFiling | null;
  late: boolean;
  band: boolean;
  edge: boolean;
  tooltip: string;
  onClick: () => void;
}) {
  const cellCls = `border-b border-[#E7EDF4] p-0.5 text-center ${edge ? 'border-r' : ''} ${band ? 'bg-[#FBFCFE]' : 'bg-white'} group-hover:bg-[#F7FAFF]`;

  if (!owed) {
    return <td className={cellCls} style={{ width: 52, minWidth: 52 }} />;
  }

  const meta = STATUS_META[status];
  const untouched = status === 'Pending';

  let label: string = meta.code;
  let chip = meta.className;

  if (status === 'Filed') {
    label = shortDate(filing?.filedOn) || meta.code;
  } else if (untouched) {
    // Overdue reads as an alarm; not-yet-due reads as nothing at all.
    label = late ? '!' : expected ? '·' : '';
    chip = late
      ? 'bg-[#FEE2E2] text-[#991B1B] border-[#FECACA] font-bold'
      : 'bg-transparent text-slate-300 border-dashed border-[#E3E9F1]';
  }

  return (
    <td className={cellCls} style={{ width: 52, minWidth: 52 }}>
      <button
        onClick={onClick}
        title={tooltip}
        className={`inline-flex h-[22px] w-[46px] items-center justify-center rounded border text-[0.6rem] font-semibold tabular-nums transition-colors hover:brightness-95 focus:outline-none focus:ring-2 focus:ring-[#1b365d]/40 ${chip} ${late && !untouched ? 'ring-1 ring-[#DC2626]' : ''}`}
      >
        {label}
      </button>
    </td>
  );
}

/**
 * Dropdown chrome shared by the selects on this screen.
 *
 * `appearance-none` drops the platform arrow, which sits hard against the border
 * and differs between browsers; `pr-9` reserves room for the chevron the shell
 * positions inset instead. Same treatment as SelectField in clientModalUI, so
 * the dropdowns here match the ones in the client dialogs.
 */
// w-full always: the chevron is absolutely positioned against the shell, so any
// gap between the shell's width and the select's leaves the chevron floating
// outside the box. The select fills the shell; the shell alone sets the width.
const selectCls =
  'w-full appearance-none rounded-lg border border-[#E7EDF4] bg-white py-2 pl-3 pr-9 text-sm outline-none transition focus:border-[#1b365d] focus:ring-2 focus:ring-[#1b365d]/15';

function SelectShell({ className = '', children }: { className?: string; children: React.ReactNode }) {
  return (
    <div className={`relative inline-flex ${className}`}>
      {children}
      <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
    </div>
  );
}

function Stat({ label, value, tone, icon: Icon }: {
  label: string; value: number; tone: 'neutral' | 'good' | 'bad'; icon?: React.ElementType;
}) {
  const color = tone === 'good' ? '#166534' : tone === 'bad' ? '#991B1B' : NAVY;
  return (
    <div className="rounded-xl border border-[#E7EDF4] bg-white px-4 py-3.5">
      <div className="flex items-center gap-1.5">
        {Icon && <Icon size={13} style={{ color }} />}
        <p className="text-[0.62rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground">{label}</p>
      </div>
      <p className="mt-1 text-xl font-semibold" style={{ color }}>{value}</p>
    </div>
  );
}

function Select({ value, onChange, label, children }: {
  value: string; onChange: (v: string) => void; label: string; children: React.ReactNode;
}) {
  return (
    <SelectShell className="w-full sm:w-auto">
      <select
        value={value}
        onChange={e => onChange(e.target.value)}
        className={selectCls}
        style={{ color: NAVY }}
      >
        <option value="all">{label}</option>
        {children}
      </select>
    </SelectShell>
  );
}

const FREQUENCIES = ['Monthly', 'Quarterly', 'Composition', 'Annual', 'Irregular', 'Not Applicable'];

/** What a return cell can hold, as its column filter offers it. */
type CellKind = GstFilingStatus | 'overdue' | 'due' | 'future' | 'none';

const KIND_ORDER: CellKind[] = [
  'Filed', 'overdue', 'due', 'Data Received', 'Challan Sent', 'OTP Awaited', 'Message Sent',
  'Data Not Provided', 'Nil', 'future', 'Not Applicable', 'Discontinued', 'none',
];

const KIND_LABEL: Record<CellKind, string> = {
  ...(Object.fromEntries(Object.entries(STATUS_META).map(([k, v]) => [k, v.label])) as Record<GstFilingStatus, string>),
  overdue: 'Not filed, past due',
  due: 'Nothing recorded',
  future: 'Not yet due',
  none: '(Not owed)',
};

/**
 * The filter button in a column heading, and the panel it opens. Highlighted
 * when the column is filtered, so a filtered column can be spotted across the
 * grid — the same cue Excel gives.
 */
function ColumnFilter({ title, active, children }: { title: string; active: boolean; children: React.ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Filter ${title}`}
          title={active ? `${title} — filtered` : `Filter ${title}`}
          className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded transition ${
            active ? 'bg-[#1b365d] text-white' : 'text-muted-foreground/60 hover:bg-[#E7EDF4] hover:text-[#1b365d]'
          }`}
        >
          <Filter size={9} strokeWidth={2.5} fill={active ? 'currentColor' : 'none'} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 bg-white p-3 text-left font-normal normal-case tracking-normal text-foreground">
        <p className="mb-2 text-[0.68rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground">{title}</p>
        {children}
      </PopoverContent>
    </Popover>
  );
}

/**
 * Excel's tick-list. Ticking everything clears the filter rather than storing
 * a list of every value, so values that appear later are not hidden by it.
 */
function CheckList({ options, selected, onChange, searchable = false }: {
  options: { value: string; label: string; count: number }[];
  selected: Set<string> | null;
  onChange: (next: Set<string> | null) => void;
  searchable?: boolean;
}) {
  const [query, setQuery] = useState('');
  // Values already ticked stay listed even if no row has them now.
  const all = useMemo(() => {
    const listed = new Set(options.map(o => o.value));
    const extra = selected ? [...selected].filter(v => !listed.has(v)).map(v => ({ value: v, label: v || '(Blank)', count: 0 })) : [];
    return [...options, ...extra];
  }, [options, selected]);
  const shown = query.trim()
    ? all.filter(o => o.label.toLowerCase().includes(query.trim().toLowerCase()))
    : all;
  const isOn = (v: string) => !selected || selected.has(v);
  const allOn = shown.every(o => isOn(o.value));

  const commit = (next: Set<string>) =>
    onChange(all.every(o => next.has(o.value)) ? null : next);
  const toggle = (v: string) => {
    const next = new Set(selected ?? all.map(o => o.value));
    if (next.has(v)) next.delete(v); else next.add(v);
    commit(next);
  };
  const toggleAll = () => {
    const next = new Set(selected ?? all.map(o => o.value));
    for (const o of shown) { if (allOn) next.delete(o.value); else next.add(o.value); }
    commit(next);
  };

  return (
    <div className="text-xs">
      {searchable && (
        <input
          autoFocus
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Search…"
          className="mb-2 w-full rounded-md border border-[#E7EDF4] px-2 py-1.5 text-xs outline-none focus:border-[#1b365d]"
        />
      )}
      <label className="flex cursor-pointer items-center gap-2 border-b border-[#E7EDF4] px-1 pb-1.5 font-medium">
        <input type="checkbox" checked={allOn} onChange={toggleAll} className="accent-[#1b365d]" />
        (Select all)
      </label>
      <div className="max-h-56 overflow-y-auto py-1">
        {shown.map(o => (
          <label key={o.value} className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 hover:bg-[#F4F7FB]">
            <input type="checkbox" checked={isOn(o.value)} onChange={() => toggle(o.value)} className="accent-[#1b365d]" />
            <span className="min-w-0 flex-1 truncate">{o.label}</span>
            <span className="tabular-nums text-muted-foreground">{o.count}</span>
          </label>
        ))}
        {shown.length === 0 && <p className="px-1 py-2 text-muted-foreground">Nothing matches.</p>}
      </div>
      {selected && (
        <button type="button" onClick={() => onChange(null)} className="mt-1 w-full rounded-md px-1 py-1 text-left text-[#991B1B] hover:bg-[#FEF2F2]">
          Clear filter
        </button>
      )}
    </div>
  );
}
