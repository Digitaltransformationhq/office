import React, { useState, useEffect } from 'react';
import { tasksAPI } from '../services/api';
import { ReassignTaskModal } from './ReassignTaskModal';
import { EditTaskModal } from './EditTaskModal';
import { CreateTaskModal } from './CreateTaskModal';
import { SubmitWorkModal } from './SubmitWorkModal';
import { TaskThreadModal } from './TaskThreadModal';
import { TaskDetailsModal } from './TaskDetailsModal';
import { statusColor, statusLabel, isOpenTask, isFinishedTask, TASK_STATUS } from '../utils/taskStatus';
import { useLiveData } from '../hooks/useLiveData';
import { isApproverRole } from '../utils/roles';
import { compareText, compareTasks, sortText } from '../utils/sorting';
import {
  Search, SlidersHorizontal, Check, X, Repeat2,
  RotateCcw, Pencil, Trash2, ChevronDown, ChevronUp, Plus,
  Play, CheckCheck, MessageSquare, Eye,
} from 'lucide-react';

interface Task {
  id: string;
  client: string;
  task: string;
  category: string;
  assignedTo: string;
  assignedToId: string;
  priority: string;
  status: string;
  assignmentStatus?: string;
  startDate: string;
  targetDate: string;
  completionDate: string | null;
  hoursLogged: number;
  originallyAssignedById?: string;
  originallyAssignedByName?: string;
  reassignedFromId?: string;
  reassignedFromName?: string;
  rejectionReason?: string;
  comments?: string;
  createdBy?: string;
  createdById?: string;
  billingFees?: number;
  taxableAmount?: number;
  billingDescription?: string;
  /** Set while an approver is waiting on changes; cleared on resubmission. */
  changesRequestedAt?: string | null;
  changesRequestedBy?: string;
  changesRequestedNote?: string;
  revisionCount?: number;
}

interface TaskMISProps {
  user: { id: string; name: string; email: string; role: string };
}

const NAVY = '#1b365d';

const ASSIGN_COLOR: Record<string, string> = {
  'Accepted': 'border border-green-300 bg-green-100 text-green-700',
  'Pending Acceptance': 'border border-amber-300 bg-amber-100 text-amber-700',
  'Rejected': 'border border-red-300 bg-red-100 text-red-700',
};

function priorityDot(p: string) {
  if (p === 'Urgent' || p === 'High') return '#ef4444';
  if (p === 'Medium') return '#f59e0b';
  return '#94a3b8';
}

function initials(name?: string) {
  if (!name) return '—';
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase() || '—';
}

const selectCls =
  'appearance-none rounded-lg border border-[#E7EDF4] bg-white py-2 pl-3 pr-8 text-sm text-foreground/80 outline-none transition focus:border-[#1b365d] focus:ring-2 focus:ring-[#1b365d]/15';
const searchCls =
  'w-40 rounded-lg border border-[#E7EDF4] bg-white py-2 pl-9 pr-3 text-sm outline-none transition placeholder:text-muted-foreground/60 focus:border-[#1b365d] focus:ring-2 focus:ring-[#1b365d]/15';

export function TaskMIS({ user }: TaskMISProps) {
  const [tasks, setTasks] = useState<Task[]>([]);
  /**
   * Every task, unfiltered. The list below is narrowed to the viewer's own work
   * for non-partners, but a client's history should show everything done for
   * that client, whoever did it.
   */
  const [allTasks, setAllTasks] = useState<Task[]>([]);
  /** The client (and task) whose details are open, from clicking a name. */
  const [detailsFor, setDetailsFor] = useState<{ client: string; taskId?: string } | null>(null);
  const [loading, setLoading] = useState(true);
  /*
   * Opens on Pending rather than everything.
   *
   * The list is opened to find out what still needs doing, and starting on the
   * full set buries that under work already finished — which only grows as the
   * year goes on. Clicking the Pending tile again clears back to Total for
   * anyone who does want the whole book.
   */
  const [filterTab, setFilterTab] = useState<'all' | 'completed' | 'pending' | 'in-progress' | 'approval-billing' | 'pending-acceptance'>('pending');
  const [showReassignModal, setShowReassignModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showCreateTask, setShowCreateTask] = useState(false);
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  // Always visible, for every role. The Filters panel below has one input per
  // column, which is precise but only helps once you know which column holds
  // what you are after; this matches across all of them at once.
  const [search, setSearch] = useState('');

  const [clientFilter, setClientFilter] = useState('');
  const [taskFilter, setTaskFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [priorityFilter, setPriorityFilter] = useState('all');
  const [assignedToFilter, setAssignedToFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [assignmentStatusFilter, setAssignmentStatusFilter] = useState('all');

  // A–Z by task name, like every other list in the app. The due date is still
  // one click away in the header; it is just no longer the order you land on,
  // because a list you are scanning for a name has to be ordered by that name.
  const [sortCol, setSortCol] = useState('task');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  /** The task being handed to the approver, with the note that goes with it. */
  const [taskToSubmit, setTaskToSubmit] = useState<Task | null>(null);
  /** The task whose approval conversation is open for reading. */
  const [taskThread, setTaskThread] = useState<Task | null>(null);

  const [openCards, setOpenCards] = useState<Set<string>>(new Set());
  const toggleCard = (id: string) => setOpenCards(prev => {
    const n = new Set(prev);
    n.has(id) ? n.delete(id) : n.add(id);
    return n;
  });

  const isPartnerOrAdmin = isApproverRole(user.role);

  useEffect(() => { loadTasks(); }, [user]);

  useLiveData(['tasks'], () => loadTasks({ silent: true }));

  const loadTasks = async ({ silent = false }: { silent?: boolean } = {}) => {
    try {
      if (!silent) setLoading(true);
      const response = await tasksAPI.getAll();
      let all = response.data || [];
      setAllTasks(all);
      if (!isPartnerOrAdmin) all = all.filter((t: Task) => t.assignedToId === user.id);
      setTasks(all);
    } catch (e) {
      console.error('Error loading tasks:', e);
    } finally {
      if (!silent) setLoading(false);
    }
  };

  const handleAccept = async (task: Task) => {
    if (!confirm(`Accept task: ${task.task}?`)) return;
    // actedById lets the server leave you out of the notifications it sends
    // about your own decision.
    const r = await tasksAPI.update(task.id, { assignmentStatus: 'Accepted', actedById: user.id });
    r.success ? loadTasks() : alert(r.error);
  };

  const handleReject = async (task: Task) => {
    const reason = prompt('Reason for rejecting:');
    if (!reason?.trim()) return;
    const r = await tasksAPI.update(task.id, {
      assignmentStatus: 'Rejected', rejectionReason: reason, actedById: user.id,
    });
    r.success ? loadTasks() : alert(r.error);
  };

  /**
   * Start / end a task you've been assigned. This lives here as well as on the
   * team-member dashboard because every other role (team-leader, and anyone whose
   * role falls through to a dashboard without a task list) only ever reaches
   * their own tasks through this screen — without it they can be assigned work
   * and have no way to mark it done.
   */
  const handleStatusUpdate = async (task: Task, newStatus: string) => {
    const snapshot = tasks;
    setTasks(ts => ts.map(t => (t.id === task.id ? { ...t, status: newStatus } : t)));
    const r = await tasksAPI.update(task.id, { status: newStatus });
    if (!r?.success) {
      setTasks(snapshot);
      alert(r?.error || 'Failed to update task status');
      return;
    }
    loadTasks({ silent: true });
  };

  const handleReopen = async (task: Task) => {
    // Reopening something already invoiced does not un-invoice it: the bill has
    // been raised and still counts as revenue. Say so, rather than letting a
    // partner discover the mismatch later.
    if (isFinishedTask(task.status) && !confirm(
      `"${task.task}" has already been billed. Reopening puts it back in progress ` +
      `but does NOT cancel the invoice — delete the billing record for that.\n\nContinue?`
    )) return;

    const reason = prompt('Reason for reopening:');
    if (!reason?.trim()) return;

    // Append rather than replace: this used to overwrite the field, discarding
    // every earlier comment and rejection note on the task.
    const note = `[Reopened by ${user.name} on ${new Date().toLocaleDateString('en-IN')}] ${reason.trim()}`;
    const r = await tasksAPI.update(task.id, {
      status: 'In Progress',
      comments: task.comments ? `${task.comments}\n${note}` : note,
    });
    r.success ? loadTasks() : alert(r.error);
  };

  const handleDelete = async (task: Task) => {
    if (!confirm(`Delete task "${task.task}" permanently? This cannot be undone.`)) return;
    const r = await tasksAPI.delete(task.id);
    r.success ? loadTasks() : alert(r.error);
  };

  const handleSort = (col: string) => {
    if (sortCol === col) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSortCol(col); setSortDir('asc'); }
  };

  const clearFilters = () => {
    setSearch('');
    setClientFilter(''); setTaskFilter(''); setCategoryFilter('all');
    setPriorityFilter('all'); setAssignedToFilter(''); setStatusFilter('all');
    setAssignmentStatusFilter('all');
  };

  // Search counts as a filter, so Clear removes it too. Leaving it out would
  // give a Clear button that visibly fails to restore the full list.
  const hasFilters = search || clientFilter || taskFilter || categoryFilter !== 'all' ||
    priorityFilter !== 'all' || assignedToFilter || statusFilter !== 'all' ||
    assignmentStatusFilter !== 'all';

  /*
   * The search box and filter panel narrow everything on the screen — the five
   * cards as well as the table. The cards used to count the whole list while
   * only the table shrank, so typing a client's name left "Pending 42" standing
   * over a table of three rows. Now the cards answer the question that was
   * asked: of the tasks matching this filter, how many are pending, completed…
   */
  const q = search.trim().toLowerCase();
  const matchesFilters = (t: Task) =>
    (!q || [
      t.client, t.task, t.category, t.assignedTo, t.priority, statusLabel(t.status), t.comments,
    ].some(v => (v || '').toString().toLowerCase().includes(q)))
    && (!clientFilter || t.client.toLowerCase().includes(clientFilter.toLowerCase()))
    && (!taskFilter || t.task.toLowerCase().includes(taskFilter.toLowerCase()))
    && (categoryFilter === 'all' || t.category === categoryFilter)
    && (priorityFilter === 'all' || t.priority === priorityFilter)
    && (!assignedToFilter || t.assignedTo.toLowerCase().includes(assignedToFilter.toLowerCase()))
    && (statusFilter === 'all' || statusLabel(t.status) === statusFilter)
    && (assignmentStatusFilter === 'all' || (t.assignmentStatus || 'Accepted') === assignmentStatusFilter);
  const narrowed = tasks.filter(matchesFilters);

  const completedTasks = narrowed.filter(t => isFinishedTask(t.status));
  const inProgressTasks = narrowed.filter(t => t.status === TASK_STATUS.inProgress);
  /*
   * Open work that nobody has started.
   *
   * Deliberately excludes In Progress, which used to be counted here: "pending"
   * covering both meant the number could not answer either question — how much
   * is untouched, and how much is actually being worked on. The two together
   * still make up the open total, so nothing is lost from the count.
   */
  /*
   * Work that is done but waiting on a partner's signature or an invoice. Kept
   * apart from Pending: once a task has been through In Progress and is sitting
   * at an approval or billing gate, counting it as "pending" sent it back to the
   * start of the board and made the untouched pile look bigger than it was.
   */
  const AWAITING_STATUSES: string[] = [
    TASK_STATUS.pendingNewTaskApproval, TASK_STATUS.pendingCompletionApproval, TASK_STATUS.pendingForBilling,
  ];
  const awaitingTasks = narrowed.filter(t => AWAITING_STATUSES.includes(t.status));
  const pendingTasks = narrowed.filter(t =>
    isOpenTask(t.status) && t.status !== TASK_STATUS.inProgress && !AWAITING_STATUSES.includes(t.status));
  const pendingAcceptanceTasks = narrowed.filter(t => t.assignmentStatus === 'Pending Acceptance');

  const filtered =
    filterTab === 'completed' ? completedTasks :
    filterTab === 'pending-acceptance' ? pendingAcceptanceTasks :
    filterTab === 'in-progress' ? inProgressTasks :
    filterTab === 'approval-billing' ? awaitingTasks :
    filterTab === 'pending' ? pendingTasks : narrowed;

  /**
   * Text columns compare through the shared collator rather than `<`, so
   * "apple" and "Apple" sort together instead of the capitals forming their own
   * alphabet above the rest. Numeric columns keep their own comparison.
   */
  const sorted = [...filtered].sort((a, b) => {
    const rank = (p: string) => ({ Urgent: 1, High: 2, Medium: 3, Low: 4 }[p] || 5);
    const text: Record<string, [string, string]> = {
      client: [a.client, b.client],
      task: [a.task, b.task],
      category: [a.category, b.category],
      assignedTo: [a.assignedTo, b.assignedTo],
      status: [statusLabel(a.status), statusLabel(b.status)],
    };
    const numeric: Record<string, [number, number]> = {
      priority: [rank(a.priority), rank(b.priority)],
      targetDate: [new Date(a.targetDate).getTime(), new Date(b.targetDate).getTime()],
    };
    const dir = sortDir === 'asc' ? 1 : -1;
    // Rows that tie on the chosen column fall back to A–Z by task, so a table
    // sorted by priority or due date still has a settled order inside each
    // group rather than reshuffling on every refresh.
    const [va, vb] = numeric[sortCol] || [0, 0];
    const primary = text[sortCol] ? compareText(...text[sortCol]) : va - vb;
    return dir * primary || compareTasks(a, b);
  });

  const uniqueCategories = sortText(Array.from(new Set(tasks.map(t => t.category))));
  // Deduplicated by label, and filtered by label below: the two approval gates
  // are stored as different values but read as one stage, so listing the raw
  // values would put "Pending for Approval" in the dropdown twice and make each
  // entry match only half the tasks the user meant.
  const uniqueStatuses = sortText(Array.from(new Set(tasks.map(t => statusLabel(t.status)))));

  const stats = [
    { label: 'Total', val: narrowed.length, tab: 'all' as const, dot: NAVY },
    { label: 'Pending', val: pendingTasks.length, tab: 'pending' as const, dot: '#f59e0b' },
    { label: 'In Progress', val: inProgressTasks.length, tab: 'in-progress' as const, dot: '#7c3aed' },
    { label: 'Approval & Billing', val: awaitingTasks.length, tab: 'approval-billing' as const, dot: '#d97706' },
    { label: 'Completed', val: completedTasks.length, tab: 'completed' as const, dot: '#4ea72e' },
    { label: 'For Acceptance', val: pendingAcceptanceTasks.length, tab: 'pending-acceptance' as const, dot: '#3b82f6' },
  ];

  /**
   * You can edit a task you are responsible for: partners and admins for
   * anything, everyone else for work assigned to them or raised by them.
   */
  const canEditTask = (task: Task) =>
    isPartnerOrAdmin || task.createdById === user.id || task.assignedToId === user.id;

  const taskActions = (task: Task) => {
    /**
     * You can edit a task you are responsible for: partners and admins for
     * anything, everyone else for work assigned to them or raised by them.
     *
     * The assignee case was missing, so someone could be handed a task, see it
     * in this list — which is already filtered to their own tasks — and find
     * Edit and Delete greyed out purely because a colleague had created it.
     * Enabled on one row and not the next, with no visible reason.
     */
    const canEdit = canEditTask(task);
    const isPendingAcceptance = task.assignmentStatus === 'Pending Acceptance' && task.assignedToId === user.id;
    const assign = task.assignmentStatus || 'Accepted';
    // The task is yours to work on: assigned to you, and past the accept/reject gate.
    const isMine = task.assignedToId === user.id;
    const isLive = assign !== 'Pending Acceptance' && assign !== 'Rejected';
    return (
      <div className="flex items-center gap-1">
        {isPendingAcceptance && (
          <>
            <IconBtn icon={<Check size={14} />} tone="green" title="Accept" onClick={() => handleAccept(task)} />
            <IconBtn icon={<X size={14} />} tone="red" title="Reject" onClick={() => handleReject(task)} />
          </>
        )}
        {isMine && isLive && task.status === 'Pending' && (
          <IconBtn icon={<Play size={14} />} tone="default" title="Start task" onClick={() => handleStatusUpdate(task, 'In Progress')} />
        )}
        {/* Opens the submit dialog rather than writing the status straight
            through: finished work goes to the approver with a note, and work
            that was sent back has to say what changed. */}
        {isMine && isLive && task.status === 'In Progress' && (
          <IconBtn
            icon={task.changesRequestedAt ? <RotateCcw size={14} /> : <CheckCheck size={14} />}
            tone={task.changesRequestedAt ? 'amber' : 'green'}
            title={task.changesRequestedAt ? 'Redo & resubmit for approval' : 'Mark done and send for approval'}
            onClick={() => setTaskToSubmit(task)}
          />
        )}
        <IconBtn
          icon={<MessageSquare size={14} />}
          tone="default"
          title="Approval thread"
          onClick={() => setTaskThread(task)}
        />
        {/* Only what the approver is waiting on, and only to the person who has
            to answer it — a full thread does not belong in a dense grid row. */}
        {task.changesRequestedAt && isMine && (
          <span
            className="max-w-[160px] truncate rounded-md border border-orange-200 bg-orange-50 px-1.5 py-0.5 text-[10px] font-medium text-orange-700"
            title={task.changesRequestedNote}
          >
            {task.changesRequestedNote || 'Changes requested'}
          </span>
        )}
        {assign !== 'Pending Acceptance' && assign !== 'Rejected' && isOpenTask(task.status) && task.assignedToId === user.id && (
          <IconBtn icon={<Repeat2 size={14} />} tone="default" title="Reassign" onClick={() => { setSelectedTask(task); setShowReassignModal(true); }} />
        )}
        {/* No "Send for billing" here any more: approving a completed task moves
            it to Pending for Billing on its own, and a finished task has already
            been invoiced — offering it would push billed work back into the
            billing queue. Reopen stays as the partner's escape hatch.

            Matched on isFinishedTask, not on one status: the terminal state
            moved from 'Completed' to 'Billed', and this was left comparing
            against 'Completed', so a billed task showed no action at all. */}
        {isFinishedTask(task.status) && isPartnerOrAdmin && (
          <IconBtn icon={<RotateCcw size={14} />} tone="amber" title="Reopen" onClick={() => handleReopen(task)} />
        )}
        <IconBtn icon={<Pencil size={14} />} tone="default" title={canEdit ? 'Edit task' : 'No permission'} disabled={!canEdit} onClick={() => { setSelectedTask(task); setShowEditModal(true); }} />
        <IconBtn icon={<Trash2 size={14} />} tone="red" title={canEdit ? 'Delete task' : 'No permission'} disabled={!canEdit} onClick={() => handleDelete(task)} />
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-[1.4rem] font-semibold tracking-tight" style={{ color: NAVY }}>
            {isPartnerOrAdmin ? 'Task MIS' : 'My Tasks'}
          </h1>
          <p className="mt-0.5 text-sm text-muted-foreground">{sorted.length} of {tasks.length} tasks</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* Full width on a phone, where it takes its own line; fixed beside the
              buttons from sm up. Shown to every role — the list is already
              scoped to the signed-in user for anyone who is not a partner. */}
          <div className="relative w-full sm:w-[240px]">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search tasks…"
              aria-label="Search tasks"
              className="w-full rounded-full border border-[#E7EDF4] bg-white py-2 pl-9 pr-9 text-sm outline-none transition placeholder:text-muted-foreground/60 focus:border-[#1b365d] focus:ring-2 focus:ring-[#1b365d]/15"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-[#F4F6F9] hover:text-foreground"
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            onClick={() => setShowFilters(f => !f)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-2 text-sm font-medium transition-colors ${showFilters || hasFilters ? 'border-transparent bg-[#1b365d] text-white' : 'border-[#E7EDF4] bg-white text-[#1b365d] hover:bg-[#F4F6F9]'}`}
          >
            <SlidersHorizontal size={15} /> Filters{hasFilters ? ' ·' : ''}
          </button>
          {hasFilters && (
            <button onClick={clearFilters} className="rounded-full border border-[#E7EDF4] px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-[#F4F6F9] hover:text-foreground">
              Clear
            </button>
          )}
          {/* Creating work from the Tasks section is the obvious place to look
              for it; previously it existed only on some dashboards. */}
          <button
            onClick={() => setShowCreateTask(true)}
            className="inline-flex items-center gap-1.5 rounded-full bg-[#1b365d] px-4 py-2 text-sm font-medium text-white shadow-[0_8px_20px_-10px_rgba(27,54,93,0.6)] transition-all hover:bg-[#142a4a]"
          >
            <Plus size={15} /> New Task
          </button>
        </div>
      </div>

      {/* Stat tiles */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {stats.map(s => {
          const active = filterTab === s.tab;
          return (
            <button
              key={s.tab}
              onClick={() => setFilterTab(active ? 'all' : s.tab)}
              className={`rounded-xl border p-4 text-left transition-all ${active ? 'border-[#1b365d] bg-[rgba(27,54,93,0.04)]' : 'border-[#E7EDF4] bg-white hover:border-[#d5dfea]'}`}
            >
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: s.dot }} />
                <span className="text-[0.68rem] font-medium uppercase tracking-[0.1em] text-muted-foreground">{s.label}</span>
              </div>
              <p className="mt-2 text-[1.7rem] font-semibold leading-none tracking-tight" style={{ color: NAVY }}>{s.val}</p>
            </button>
          );
        })}
      </div>

      {/* Filter bar */}
      {showFilters && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[#E7EDF4] bg-[#F9FAFB] p-3">
          {/* Task first, matching the column it filters. */}
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input placeholder="Task…" value={taskFilter} onChange={e => setTaskFilter(e.target.value)} className={searchCls} />
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input placeholder="Client…" value={clientFilter} onChange={e => setClientFilter(e.target.value)} className={searchCls} />
          </div>
          {isPartnerOrAdmin && (
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input placeholder="Assigned to…" value={assignedToFilter} onChange={e => setAssignedToFilter(e.target.value)} className={searchCls} />
            </div>
          )}
          <FilterSelect value={categoryFilter} onChange={e => setCategoryFilter(e.target.value)}>
            <option value="all">All categories</option>
            {uniqueCategories.map(c => <option key={c} value={c}>{c}</option>)}
          </FilterSelect>
          <FilterSelect value={priorityFilter} onChange={e => setPriorityFilter(e.target.value)}>
            <option value="all">All priorities</option>
            {['Urgent', 'High', 'Medium', 'Low'].map(p => <option key={p} value={p}>{p}</option>)}
          </FilterSelect>
          <FilterSelect value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
            <option value="all">All statuses</option>
            {uniqueStatuses.map(s => <option key={s} value={s}>{s}</option>)}
          </FilterSelect>
          <FilterSelect value={assignmentStatusFilter} onChange={e => setAssignmentStatusFilter(e.target.value)}>
            <option value="all">All assignment</option>
            {['Accepted', 'Pending Acceptance', 'Rejected'].map(s => <option key={s} value={s}>{s}</option>)}
          </FilterSelect>
        </div>
      )}

      {/* Table */}
      <div className="overflow-hidden rounded-xl border border-[#E7EDF4] bg-white">
        {loading ? (
          <div className="flex items-center justify-center py-16">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-[#1b365d] border-t-transparent" />
          </div>
        ) : sorted.length === 0 ? (
          <div className="py-16 text-center text-sm text-muted-foreground">No tasks found</div>
        ) : (
          <div className="overflow-x-auto">
            {/* Mobile: expandable cards */}
            <div className="space-y-2.5 p-3 md:hidden">
              {sorted.map((task) => {
                const open = openCards.has(task.id);
                const assign = task.assignmentStatus || 'Accepted';
                return (
                  <div key={task.id} className="overflow-hidden rounded-xl border border-[#E7EDF4]">
                    <button onClick={() => toggleCard(task.id)} className="flex w-full items-start gap-2.5 px-3.5 py-3 text-left">
                      <div className="min-w-0 flex-1">
                        {/* Same order as the table: the task is what these are
                            sorted by, so it is what the closed card shows. */}
                        <p className="text-[0.85rem] font-medium" style={{ color: NAVY }}>{task.task}</p>
                        <p className="mt-0.5 truncate text-xs text-muted-foreground">{task.client}</p>
                        <span className={`mt-1.5 inline-block whitespace-nowrap rounded-md px-2 py-0.5 text-[0.66rem] font-medium ${statusColor(task.status)}`}>{statusLabel(task.status)}</span>
                      </div>
                      <ChevronDown size={16} className={`mt-0.5 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} />
                    </button>
                    {open && (
                      <dl className="divide-y divide-[#F1F4F8] border-t border-[#F1F4F8] px-3.5">
                        {/* No Task or Client row here — both are on the face of
                            the card now, and repeating them inside pushes the
                            rows that are actually hidden further down. */}
                        {task.reassignedFromName && <CardRow label="Reassigned from">{task.reassignedFromName}</CardRow>}
                        <CardRow label="Category">
                          <span className="inline-block whitespace-nowrap rounded-md px-2 py-0.5 text-[0.7rem] font-medium" style={{ backgroundColor: 'rgba(27,54,93,0.06)', color: NAVY, border: '1px solid rgba(27,54,93,0.18)' }}>{task.category || '—'}</span>
                        </CardRow>
                        <CardRow label="Priority">
                          <span className="inline-flex items-center gap-1.5">
                            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: priorityDot(task.priority) }} />
                            {task.priority || '—'}
                          </span>
                        </CardRow>
                        {isPartnerOrAdmin && (
                          <CardRow label="Assigned">
                            <span className="flex items-center justify-end gap-2">
                              <span className="flex h-6 w-6 items-center justify-center rounded-full text-[0.55rem] font-semibold" style={{ backgroundColor: 'rgba(27,54,93,0.08)', color: NAVY }}>{initials(task.assignedTo)}</span>
                              <span style={{ color: NAVY }}>{task.assignedTo || '—'}</span>
                            </span>
                          </CardRow>
                        )}
                        {assign !== 'Accepted' && (
                          <CardRow label="Acceptance">
                            <span className={`inline-block rounded-md px-2 py-0.5 text-[0.66rem] font-medium ${ASSIGN_COLOR[assign]}`}>{assign}</span>
                          </CardRow>
                        )}
                        <CardRow label="Due">
                          <span style={{ color: NAVY }}>{task.targetDate ? new Date(task.targetDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '—'}</span>
                        </CardRow>
                        <CardRow label="Actions">{taskActions(task)}</CardRow>
                        {/* The card face is itself the expand button, so the
                            names cannot be links there; this row stands in. */}
                        <div className="py-2.5">
                          <button
                            type="button"
                            onClick={() => setDetailsFor({ client: task.client, taskId: task.id })}
                            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#E7EDF4] py-2 text-xs font-medium transition-colors hover:bg-[#F4F6F9]"
                            style={{ color: NAVY }}
                          >
                            <Eye size={14} /> Details & client history
                          </button>
                        </div>
                      </dl>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Desktop: table */}
            <table className="hidden w-full min-w-[920px] table-fixed border-collapse text-[0.8rem] md:table">
              <colgroup>
                <col style={{ width: isPartnerOrAdmin ? '26%' : '32%' }} />
                <col style={{ width: '13%' }} />
                <col style={{ width: '11%' }} />
                {isPartnerOrAdmin && <col style={{ width: '15%' }} />}
                <col style={{ width: '14%' }} />
                <col style={{ width: '9%' }} />
                <col style={{ width: '190px' }} />
              </colgroup>
              <thead className="sticky top-0 z-10 bg-[#F9FAFB]">
                <tr className="border-b border-[#E7EDF4]">
                  {/* Two sort targets in one cell, because the column carries two
                      things. "Task" leads because that is what the rows are
                      ordered by; "Client" is still one click away. */}
                  <SortTh col="task" label="Task" also={{ col: 'client', label: 'Client' }} sortCol={sortCol} sortDir={sortDir} onSort={handleSort} />
                  <SortTh col="category" label="Category" sortCol={sortCol} sortDir={sortDir} onSort={handleSort} />
                  <SortTh col="priority" label="Priority" sortCol={sortCol} sortDir={sortDir} onSort={handleSort} />
                  {isPartnerOrAdmin && <SortTh col="assignedTo" label="Assigned" sortCol={sortCol} sortDir={sortDir} onSort={handleSort} />}
                  <SortTh col="status" label="Status" sortCol={sortCol} sortDir={sortDir} onSort={handleSort} />
                  <SortTh col="targetDate" label="Due" sortCol={sortCol} sortDir={sortDir} onSort={handleSort} />
                  <th className="px-3 py-2.5 text-left text-[0.64rem] font-semibold uppercase tracking-[0.1em] text-muted-foreground">Actions</th>
                </tr>
              </thead>
              <tbody>
                {sorted.map((task) => {
                  const isPendingAcceptance = task.assignmentStatus === 'Pending Acceptance' && task.assignedToId === user.id;
                  const assign = task.assignmentStatus || 'Accepted';
                  return (
                    <tr key={task.id} className={`border-b border-[#EFF3F8] transition-colors hover:bg-[#F9FBFD] ${isPendingAcceptance ? 'bg-[#FFFBEB]' : ''}`}>
                      {/* Task & Client — the task leads, because the list is
                          ordered by it and a column you cannot read down in
                          order looks like a list that was never sorted. */}
                      <td className="px-3 py-3">
                        {/* Both names open the read-only details, so looking
                            something up no longer means opening Edit. */}
                        <button
                          type="button"
                          onClick={() => setDetailsFor({ client: task.client, taskId: task.id })}
                          className="block max-w-full truncate text-left text-[0.82rem] font-medium hover:underline"
                          style={{ color: NAVY }}
                          title={`${task.task} — view details`}
                        >
                          {task.task}
                        </button>
                        <button
                          type="button"
                          onClick={() => setDetailsFor({ client: task.client })}
                          className="block max-w-full truncate text-left text-xs text-muted-foreground hover:text-[#1b365d] hover:underline"
                          title={`${task.client} — all tasks for this client`}
                        >
                          {task.client}
                        </button>
                        {task.reassignedFromName && (
                          <p className="truncate text-[0.62rem] text-muted-foreground/70">↙ {task.reassignedFromName}</p>
                        )}
                      </td>
                      {/* Category */}
                      <td className="px-3 py-3">
                        <span className="inline-block truncate rounded-md px-2 py-0.5 text-[0.7rem] font-medium" style={{ backgroundColor: 'rgba(27,54,93,0.06)', color: NAVY, border: '1px solid rgba(27,54,93,0.18)' }}>{task.category || '—'}</span>
                      </td>
                      {/* Priority */}
                      <td className="px-3 py-3">
                        <span className="inline-flex items-center gap-1.5 text-[0.78rem] text-foreground/80">
                          <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: priorityDot(task.priority) }} />
                          {task.priority || '—'}
                        </span>
                      </td>
                      {/* Assigned */}
                      {isPartnerOrAdmin && (
                        <td className="px-3 py-3">
                          <div className="flex items-center gap-2">
                            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[0.56rem] font-semibold" style={{ backgroundColor: 'rgba(27,54,93,0.08)', color: NAVY }}>{initials(task.assignedTo)}</span>
                            <span className="truncate text-[0.78rem] text-foreground/75" title={task.assignedTo}>{task.assignedTo}</span>
                          </div>
                        </td>
                      )}
                      {/* Status */}
                      <td className="px-3 py-3">
                        <div className="flex flex-col items-start gap-1">
                          <span className={`inline-block rounded-md px-2 py-0.5 text-[0.68rem] font-medium ${statusColor(task.status)}`}>{statusLabel(task.status)}</span>
                          {assign !== 'Accepted' && (
                            <span className={`inline-block rounded-md px-2 py-0.5 text-[0.62rem] font-medium ${ASSIGN_COLOR[assign]}`}>{assign}</span>
                          )}
                        </div>
                      </td>
                      {/* Due */}
                      <td className="whitespace-nowrap px-3 py-3 text-xs text-muted-foreground">
                        {task.targetDate ? new Date(task.targetDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '—'}
                      </td>
                      {/* Actions */}
                      <td className="whitespace-nowrap px-3 py-3">
                        {taskActions(task)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {detailsFor && (
        <TaskDetailsModal
          tasks={allTasks}
          client={detailsFor.client}
          initialTaskId={detailsFor.taskId}
          showBilling={isPartnerOrAdmin}
          canAct={canEditTask}
          onEdit={t => { setSelectedTask(t); setShowEditModal(true); }}
          onOpenThread={t => setTaskThread(t)}
          onClose={() => setDetailsFor(null)}
        />
      )}
      {showReassignModal && selectedTask && (
        <ReassignTaskModal task={selectedTask} currentUser={user}
          onClose={() => { setShowReassignModal(false); setSelectedTask(null); }}
          onSuccess={loadTasks} />
      )}
      {showEditModal && selectedTask && (
        <EditTaskModal task={selectedTask} currentUser={user}
          onClose={() => { setShowEditModal(false); setSelectedTask(null); }}
          onSuccess={loadTasks} />
      )}
      {showCreateTask && (
        <CreateTaskModal
          currentUserRole={user.role}
          currentUser={user}
          onClose={() => setShowCreateTask(false)}
          onTaskCreated={() => {
            setShowCreateTask(false);
            loadTasks({ silent: true });
          }}
        />
      )}
      {taskToSubmit && (
        <SubmitWorkModal
          task={taskToSubmit}
          user={user}
          onClose={() => setTaskToSubmit(null)}
          onSuccess={() => {
            setTaskToSubmit(null);
            loadTasks({ silent: true });
          }}
        />
      )}
      {taskThread && (
        <TaskThreadModal
          task={taskThread}
          user={user}
          onClose={() => setTaskThread(null)}
          onPosted={() => loadTasks({ silent: true })}
        />
      )}
    </div>
  );
}

function CardRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2.5">
      <dt className="shrink-0 text-[0.62rem] font-semibold uppercase tracking-[0.1em] text-muted-foreground">{label}</dt>
      <dd className="text-right text-[0.8rem] font-medium text-foreground/80">{children}</dd>
    </div>
  );
}

/**
 * A sortable column heading, optionally carrying a second sort target.
 *
 * The first column holds two things — the task and the client beneath it — and
 * both are worth sorting by. Rather than splitting the column and squeezing
 * every other one, the heading reads "Task / Client" and each word sorts by
 * itself, with the arrow marking whichever is live.
 */
function SortTh({ col, label, also, sortCol, sortDir, onSort }: {
  col: string;
  label: string;
  also?: { col: string; label: string };
  sortCol: string; sortDir: 'asc' | 'desc'; onSort: (c: string) => void;
}) {
  const arrow = (c: string) => sortCol === c
    && (sortDir === 'asc' ? <ChevronUp size={12} /> : <ChevronDown size={12} />);
  const part = (c: string, text: string) => (
    <span
      onClick={() => onSort(c)}
      className={`inline-flex cursor-pointer items-center gap-1 transition-colors hover:text-foreground ${
        sortCol === c ? 'text-foreground' : ''
      }`}
    >
      {text}
      {arrow(c)}
    </span>
  );
  // An ordinary heading keeps the whole cell as its click target, as it always
  // had. Only the two-target heading narrows it to the words themselves —
  // there, a cell-wide handler would have to pick one of the two for the reader.
  return (
    <th
      onClick={also ? undefined : () => onSort(col)}
      className={`select-none px-3 py-2.5 text-left text-[0.64rem] font-semibold uppercase tracking-[0.1em] text-muted-foreground ${
        also ? '' : 'cursor-pointer transition-colors hover:text-foreground'
      }`}
    >
      {part(col, label)}
      {also && (
        <>
          <span className="px-1 text-muted-foreground/40">/</span>
          {part(also.col, also.label)}
        </>
      )}
    </th>
  );
}

const TONES: Record<string, string> = {
  default: 'border-[#E7EDF4] text-muted-foreground hover:bg-[#F4F6F9] hover:text-[#1b365d]',
  green: 'border-[#E7EDF4] text-[#3d8a22] hover:bg-[#EEF7E9] hover:border-[#c9e6ba]',
  red: 'border-[#E7EDF4] text-[#c0392b] hover:bg-[#FDECEC] hover:border-[#f3c9c4]',
  amber: 'border-[#E7EDF4] text-[#b7791f] hover:bg-[#FEF4E6] hover:border-[#f3ddb4]',
  purple: 'border-[#E7EDF4] text-[#7c3aed] hover:bg-[#F3EEFE] hover:border-[#dcccf7]',
};

function IconBtn({ icon, onClick, title, disabled, tone = 'default' }: {
  icon: React.ReactNode; onClick: () => void; title?: string; disabled?: boolean; tone?: keyof typeof TONES;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`flex h-7 w-7 items-center justify-center rounded-md border transition-colors disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent ${TONES[tone]}`}
    >
      {icon}
    </button>
  );
}

function FilterSelect({ value, onChange, children }: {
  value: string; onChange: (e: React.ChangeEvent<HTMLSelectElement>) => void; children: React.ReactNode;
}) {
  return (
    <div className="relative inline-flex">
      <select value={value} onChange={onChange} className={selectCls}>{children}</select>
      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
    </div>
  );
}
