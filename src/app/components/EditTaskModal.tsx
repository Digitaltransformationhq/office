import React, { useState, useEffect } from 'react';
import { Button } from './Button';
import { tasksAPI, usersAPI, clientsAPI } from '../services/api';
import { TaskCommentThread } from './TaskCommentThread';
import { TASK_STATUS, statusLabel } from '../utils/taskStatus';
import { X, ChevronDown } from 'lucide-react';
import { sortByText, sortText } from '../utils/sorting';
import { isApproverRole } from '../utils/roles';

interface Task {
  id: string;
  client: string;
  task: string;
  category: string;
  assignedTo: string;
  assignedToId: string;
  priority: string;
  status: string;
  startDate: string;
  targetDate: string;
  comments?: string;
  /** Set while an approver is waiting on changes; cleared on resubmission. */
  changesRequestedAt?: string | null;
  changesRequestedBy?: string;
  changesRequestedNote?: string;
  billedById?: string | null;
  billedByName?: string | null;
  /** Expected amount, entered when the task was created or reassigned. */
  budgetedFee?: number | null;
  /** Billing amount, set when the finished work was approved. */
  taxableAmount?: number | null;
  billingFees?: number | null;
}

interface EditTaskModalProps {
  task: Task;
  /**
   * Needed only to attribute a resubmission note. Without it the form still
   * saves — it just cannot add to the approval thread, so the note field is
   * hidden rather than collecting text that would go nowhere.
   */
  currentUser?: { id: string; name: string; role: string };
  onClose: () => void;
  onSuccess: () => void;
}

export function EditTaskModal({ task, currentUser, onClose, onSuccess }: EditTaskModalProps) {
  const [loading, setLoading] = useState(false);
  const [users, setUsers] = useState<any[]>([]);
  const [clients, setClients] = useState<any[]>([]);

  const [assignSearch, setAssignSearch] = useState(task.assignedTo);
  const [clientSearch, setClientSearch] = useState(task.client);
  const [showAssignDropdown, setShowAssignDropdown] = useState(false);
  const [showClientDropdown, setShowClientDropdown] = useState(false);

  /**
   * This task was refused before work started and is being sent back up for
   * sign-off. `changesRequestedAt` is the current signal; the comments-string
   * check covers rows written before the approval thread existed.
   */
  const isResubmit = Boolean(task.changesRequestedAt) || task.comments?.includes('[Rejected by ');
  /** Answers the approver in the thread, rather than only silently re-saving. */
  const [resubmitNote, setResubmitNote] = useState('');

  /**
   * Partners, directors and admin may correct a task's amounts here: the
   * expected amount always, and the billing amount once the work has been
   * approved with one. A billed task's amount is on its bill record, which
   * this screen does not change, so it is shown but locked.
   */
  const canEditAmounts = isApproverRole(currentUser?.role);
  const amountText = (value: number | null | undefined) =>
    value === null || value === undefined || value === ('' as any) ? '' : String(value);
  const [expectedAmount, setExpectedAmount] = useState(amountText(task.budgetedFee));
  const hasBillingAmount = task.taxableAmount !== null && task.taxableAmount !== undefined;
  const [billingAmount, setBillingAmount] = useState(amountText(task.taxableAmount));
  const billingLocked = task.status === TASK_STATUS.billed;

  const [formData, setFormData] = useState({
    taskName: task.task,
    category: task.category,
    client: task.client,
    assignedToId: task.assignedToId,
    assignedTo: task.assignedTo,
    priority: task.priority,
    status: isResubmit ? 'Pending Approval' : task.status,
    taskDate: task.startDate,
    completionDate: task.targetDate,
    comments: task.comments || '',
    billedById: task.billedById || '',
    billedByName: task.billedByName || '',
  });

  // A–Z, matching the same picker on the create screen.
  const taskCategories = sortText([
    'Income Tax',
    'GST',
    'Audit',
    'Certification',
    'Project Finance',
    'Accounts',
    'Advisory',
    'Office Work',
    'Consultancy',
    'Litigation',
    'MCA Work',
    'IT Related Work',
  ]);

  /**
   * Only statuses the database actually accepts.
   *
   * 'On Hold' was offered here and is NOT in the tasks_status_check constraint,
   * so choosing it failed the save outright with a Postgres 23514. The stored
   * 'Completed' state is exposed as "Bill Not Required" for completed work that
   * should never enter the billing queue.
   *
   * The two approval gates are left out on purpose: they both read as "Pending
   * for Approval", so a dropdown would show the same label twice, and moving a
   * task into a gate by hand skips the routing that decides who it goes to.
   */
  const EDITABLE_STATUSES = [
    TASK_STATUS.pending,
    TASK_STATUS.inProgress,
    TASK_STATUS.pendingForBilling,
    TASK_STATUS.billed,
    TASK_STATUS.completed,
  ];
  /**
   * Whatever the task is now stays selectable, so opening a task that sits at a
   * gate and pressing save does not quietly move it somewhere else.
   *
   * Deduplicated by LABEL rather than by value so a stored status already
   * represented by the editable choices is not shown twice.
   */
  const taskStatuses = EDITABLE_STATUSES.some(
    (v) => statusLabel(v) === statusLabel(formData.status),
  )
    ? EDITABLE_STATUSES
    : [formData.status, ...EDITABLE_STATUSES];

  useEffect(() => {
    loadData();
  }, []);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.assign-dropdown-container')) {
        setShowAssignDropdown(false);
      }
      if (!target.closest('.client-dropdown-container')) {
        setShowClientDropdown(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const loadData = async () => {
    try {
      const [usersRes, clientsRes] = await Promise.all([
        usersAPI.getAll(),
        clientsAPI.getAll(),
      ]);
      // Admins were missing from this list, so a task assigned to one could be
      // opened but never saved: the submit guard could not resolve the
      // assignee and aborted.
      setUsers(usersRes.data.filter((u: any) =>
        u.role === 'team-member' || u.role === 'Staff' || u.role === 'Team Member' ||
        isApproverRole(u.role) ||
        u.role === 'admin' || u.role === 'Admin' ||
        u.role === 'team-leader' || u.role === 'Accounts' || u.role === 'Team Leader'
      ));
      setClients(clientsRes.data);
    } catch (error) {
      console.error('Error loading data:', error);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);

    try {
      /**
       * Resolve the assignee's display name, falling back to what the task
       * already carries.
       *
       * This used to abort the save whenever `users` could not resolve the id —
       * which happens for a second after the modal opens, because the list is
       * fetched asynchronously. Pressing Save in that window failed with
       * "Please select a user", despite an assignee being shown in the field.
       * Nothing about editing a task requires the roster to have arrived: the
       * assignee is only needed for its name, and the task already has one.
       */
      const selectedUser = users.find(u => u.id === formData.assignedToId);
      const assignedToName = selectedUser?.name || formData.assignedTo || task.assignedTo;

      if (!formData.assignedToId || !assignedToName) {
        alert('Please select who this task is assigned to.');
        setLoading(false);
        return;
      }

      // Amounts, sent only when changed, so an edit to anything else never rewrites them.
      const amountUpdates: Record<string, number> = {};
      if (canEditAmounts) {
        if (expectedAmount.trim() !== amountText(task.budgetedFee)) {
          const value = parseFloat(expectedAmount);
          if (!expectedAmount.trim() || isNaN(value) || value < 0) {
            alert('Enter a valid expected amount (0 for FOC work).');
            setLoading(false);
            return;
          }
          amountUpdates.budgetedFee = value;
        }
        if (hasBillingAmount && !billingLocked && billingAmount.trim() !== amountText(task.taxableAmount)) {
          const value = parseFloat(billingAmount);
          if (!billingAmount.trim() || isNaN(value) || value < 0) {
            alert('Enter a valid billing amount (0 if there is nothing to bill).');
            setLoading(false);
            return;
          }
          // Approval writes both with the same figure; keep them together.
          amountUpdates.taxableAmount = value;
          amountUpdates.billingFees = value;
        }
      }

      const updates = {
        ...amountUpdates,
        task: formData.taskName,
        category: formData.category,
        client: formData.client,
        assignedTo: assignedToName,
        assignedToId: formData.assignedToId,
        priority: formData.priority,
        status: formData.status,
        startDate: formData.taskDate,
        targetDate: formData.completionDate,
        comments: formData.comments,
        billedById: formData.status === TASK_STATUS.billed ? formData.billedById : null,
        billedByName: formData.status === TASK_STATUS.billed ? formData.billedByName : null,
        // Going back up for sign-off answers whatever was asked for, so the
        // reply joins the thread and the server closes the open change request.
        ...(isResubmit && currentUser && resubmitNote.trim()
          ? {
            comment: {
              message: resubmitNote.trim(),
              authorId: currentUser.id,
              authorName: currentUser.name,
              authorRole: currentUser.role,
              kind: 'submission',
            },
          }
          : {}),
      };

      console.log('Updating task with data:', updates);
      const response = await tasksAPI.update(task.id, updates);

      if (response.success) {
        onSuccess();
        onClose();
      } else {
        alert(response.message || response.error || 'Failed to update task');
      }
    } catch (error) {
      console.error('Error updating task:', error);
      alert('Failed to update task. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleUserSelect = (user: any) => {
    setFormData({
      ...formData,
      assignedToId: user.id,
      assignedTo: user.name,
    });
    setAssignSearch(user.name);
    setShowAssignDropdown(false);
  };

  const handleClientSelect = (clientName: string) => {
    setFormData({
      ...formData,
      client: clientName,
    });
    setClientSearch(clientName);
    setShowClientDropdown(false);
  };

  // A–Z, matching the same two pickers on the create screen.
  const filteredUsers = sortByText(users.filter(user =>
    user.name.toLowerCase().includes(assignSearch.toLowerCase()) ||
    user.email.toLowerCase().includes(assignSearch.toLowerCase())
  ), u => u.name);

  const filteredClients = sortByText(clients.filter(client =>
    client.name.toLowerCase().includes(clientSearch.toLowerCase())
  ), c => c.name);

  const billers = ['Abhishek Patel', 'Brijesh Pitroda']
    .map(name => users.find(user => user.name.trim().toLowerCase() === name.toLowerCase()))
    .filter(Boolean);

  const NAVY = '#1b365d';
  const fieldCls =
    'w-full rounded-lg border border-[#E7EDF4] bg-white px-3.5 py-2.5 text-[0.92rem] text-foreground outline-none transition placeholder:text-muted-foreground/50 focus:border-[#1b365d] focus:ring-2 focus:ring-[#1b365d]/15';
  const labelCls = 'mb-1.5 block text-sm font-medium';

  /**
   * Selects everywhere else in the app hide the native arrow and draw their own
   * inset one; these were left as bare selects, so their chevron sat tight
   * against the field edge and looked unlike every other dropdown.
   */
  const selectWrap = (inner: React.ReactNode) => (
    <div className="relative">
      {inner}
      <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
    </div>
  );

  /** One dropdown row, shared by the client and assignee lists below. */
  const optionRow = (title: string, sub: string, onClick: () => void, key: string) => (
    <button
      key={key}
      type="button"
      onClick={onClick}
      className="w-full px-3 py-2 text-left transition-colors hover:bg-[#F4F6F9]"
    >
      <div className="text-sm font-medium" style={{ color: NAVY }}>{title}</div>
      <div className="text-xs text-muted-foreground">{sub}</div>
    </button>
  );

  const roleGroups: [string, (u: any) => boolean][] = [
    ['Partners', (u) => isApproverRole(u.role)],
    ['Accounts', (u) => ['team-leader', 'Accounts', 'Team Leader'].includes(u.role)],
    ['Staff', (u) => ['team-member', 'Staff', 'Team Member'].includes(u.role)],
  ];

  return (
    /**
     * Capped height with a scrolling body and a pinned footer, matching the
     * other modals. This was an unbounded stack of full-width fields, so on a
     * laptop the form ran past the bottom of the screen and Update Task could
     * only be reached by scrolling the modal itself.
     */
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0a1728]/60 p-4 backdrop-blur-sm">
      <div className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-[0_40px_120px_-30px_rgba(10,23,40,0.8)]">
        {/* Header - fixed */}
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[#E7EDF4] px-6 py-4">
          <div>
            <h2 className="text-base font-semibold tracking-tight" style={{ color: NAVY }}>
              {isResubmit ? 'Edit & Resubmit Task' : 'Edit Task'}
            </h2>
            {isResubmit && (
              <p className="mt-0.5 text-xs text-muted-foreground">
                Goes back for approval once you save.
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-[#F4F6F9] hover:text-[#1b365d]"
          >
            <X size={16} />
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          /**
           * Bring whatever failed validation into view. The body is its own
           * scroll container, and a browser refusing to submit because of a
           * required field below the fold gives no visible feedback at all —
           * the click just appears to do nothing.
           */
          onInvalidCapture={(e) => {
            (e.target as HTMLElement)?.scrollIntoView?.({ block: 'center' });
          }}
          className="flex min-h-0 flex-1 flex-col"
        >
          {/* Body - the only scrolling region */}
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
            <div>
              <label className={labelCls} style={{ color: NAVY }}>
                Task name <span className="text-[#c0392b]">*</span>
              </label>
              <input
                type="text"
                value={formData.taskName}
                onChange={(e) => setFormData({ ...formData, taskName: e.target.value })}
                placeholder="What needs doing"
                required
                className={fieldCls}
              />
            </div>

            {/* Client - searchable */}
            <div className="client-dropdown-container relative">
              <label className={labelCls} style={{ color: NAVY }}>
                Client <span className="text-[#c0392b]">*</span>
              </label>
              <input
                type="text"
                value={clientSearch}
                onChange={(e) => { setClientSearch(e.target.value); setShowClientDropdown(true); }}
                onFocus={() => setShowClientDropdown(true)}
                placeholder="Search or select client"
                required={!formData.client}
                className={fieldCls}
              />
              {showClientDropdown && (
                <div className="absolute z-20 mt-1.5 max-h-56 w-full overflow-y-auto rounded-lg border border-[#E7EDF4] bg-white shadow-[0_20px_50px_-20px_rgba(10,23,40,0.45)]">
                  {filteredClients.length === 0 ? (
                    <div className="p-3 text-center text-sm text-muted-foreground">No clients found</div>
                  ) : filteredClients.map((client) =>
                    optionRow(client.name, client.industry, () => handleClientSelect(client.name), client.id)
                  )}
                </div>
              )}
            </div>

            {/* Assignee - searchable, grouped by role */}
            <div className="assign-dropdown-container relative">
              <label className={labelCls} style={{ color: NAVY }}>
                Assign to <span className="text-[#c0392b]">*</span>
              </label>
              <input
                type="text"
                value={assignSearch}
                onChange={(e) => { setAssignSearch(e.target.value); setShowAssignDropdown(true); }}
                onFocus={() => setShowAssignDropdown(true)}
                placeholder="Search partner, accounts or staff"
                required={!formData.assignedToId}
                className={fieldCls}
              />
              {showAssignDropdown && (
                <div className="absolute z-20 mt-1.5 max-h-56 w-full overflow-y-auto rounded-lg border border-[#E7EDF4] bg-white shadow-[0_20px_50px_-20px_rgba(10,23,40,0.45)]">
                  {filteredUsers.length === 0 ? (
                    <div className="p-3 text-center text-sm text-muted-foreground">No people found</div>
                  ) : roleGroups.map(([heading, match]) => {
                    const group = filteredUsers.filter(match);
                    if (group.length === 0) return null;
                    return (
                      <div key={heading}>
                        <div className="bg-[#F4F6F9] px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                          {heading}
                        </div>
                        {group.map((u) => optionRow(u.name, u.email, () => handleUserSelect(u), u.id))}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Short fields pair up rather than each taking a full row */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className={labelCls} style={{ color: NAVY }}>
                  Category <span className="text-[#c0392b]">*</span>
                </label>
                {selectWrap(
                  <select
                    value={formData.category}
                    onChange={(e) => setFormData({ ...formData, category: e.target.value })}
                    required
                    className={fieldCls + ' appearance-none pr-9'}
                  >
                    <option value="">Select category</option>
                    {taskCategories.map((cat) => <option key={cat} value={cat}>{cat}</option>)}
                  </select>
                )}
              </div>
              <div>
                <label className={labelCls} style={{ color: NAVY }}>
                  Priority <span className="text-[#c0392b]">*</span>
                </label>
                {selectWrap(
                  <select
                    value={formData.priority}
                    onChange={(e) => setFormData({ ...formData, priority: e.target.value })}
                    required
                    className={fieldCls + ' appearance-none pr-9'}
                  >
                    {['Low', 'Medium', 'High', 'Urgent'].map((pr) => <option key={pr} value={pr}>{pr}</option>)}
                  </select>
                )}
              </div>
            </div>

            <div>
              <label className={labelCls} style={{ color: NAVY }}>
                Status <span className="text-[#c0392b]">*</span>
              </label>
              {selectWrap(
                <select
                  value={formData.status}
                  onChange={(e) => {
                    const status = e.target.value;
                    setFormData({
                      ...formData,
                      status,
                      ...(status === TASK_STATUS.billed
                        ? {}
                        : { billedById: '', billedByName: '' }),
                    });
                  }}
                  required
                  disabled={isResubmit}
                  className={fieldCls + ' appearance-none pr-9 disabled:cursor-not-allowed disabled:bg-[#F4F6F9] disabled:text-muted-foreground'}
                >
                  {taskStatuses.map((status) => (
                    <option key={status} value={status}>{statusLabel(status)}</option>
                  ))}
                </select>
              )}
              {isResubmit && (
                <p className="mt-1.5 text-xs text-muted-foreground">
                  Set to await approval automatically when you resubmit.
                </p>
              )}
            </div>

            {formData.status === TASK_STATUS.billed && (
              <div>
                <label className={labelCls} style={{ color: NAVY }}>
                  Billed by <span className="text-[#c0392b]">*</span>
                </label>
                {selectWrap(
                  <select
                    value={formData.billedById}
                    onChange={(e) => {
                      const biller = billers.find(user => user.id === e.target.value);
                      setFormData({
                        ...formData,
                        billedById: biller?.id || '',
                        billedByName: biller?.name || '',
                      });
                    }}
                    required
                    className={fieldCls + ' appearance-none pr-9'}
                  >
                    <option value="">Select who billed this task</option>
                    {billers.map(user => <option key={user.id} value={user.id}>{user.name}</option>)}
                  </select>
                )}
                {billers.length < 2 && (
                  <p className="mt-1.5 text-xs text-amber-700">
                    The billing users are still loading or are not active in User Management.
                  </p>
                )}
              </div>
            )}

            {canEditAmounts && (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label className={labelCls} style={{ color: NAVY }}>
                    Expected amount (₹) <span className="text-[#c0392b]">*</span>
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    inputMode="decimal"
                    value={expectedAmount}
                    onChange={(e) => setExpectedAmount(e.target.value)}
                    placeholder="0.00"
                    className={fieldCls}
                  />
                  <p className="mt-1.5 text-xs text-muted-foreground">Enter 0 for FOC work.</p>
                </div>
                {hasBillingAmount && (
                  <div>
                    <label className={labelCls} style={{ color: NAVY }}>
                      Billing amount (₹) {!billingLocked && <span className="text-[#c0392b]">*</span>}
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      inputMode="decimal"
                      value={billingAmount}
                      onChange={(e) => setBillingAmount(e.target.value)}
                      placeholder="0.00"
                      disabled={billingLocked}
                      className={fieldCls + ' disabled:cursor-not-allowed disabled:bg-[#F4F6F9] disabled:text-muted-foreground'}
                    />
                    <p className="mt-1.5 text-xs text-muted-foreground">
                      {billingLocked
                        ? 'Already billed: this is the amount on the bill and cannot be changed here.'
                        : 'The amount Accounts will invoice, set when the work was approved.'}
                    </p>
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className={labelCls} style={{ color: NAVY }}>
                  Assigned on <span className="text-[#c0392b]">*</span>
                </label>
                <input
                  type="date"
                  value={formData.taskDate}
                  onChange={(e) => setFormData({ ...formData, taskDate: e.target.value })}
                  required
                  className={fieldCls}
                />
              </div>
              <div>
                <label className={labelCls} style={{ color: NAVY }}>
                  Due <span className="text-[#c0392b]">*</span>
                </label>
                <input
                  type="date"
                  value={formData.completionDate}
                  onChange={(e) => setFormData({ ...formData, completionDate: e.target.value })}
                  required
                  className={fieldCls}
                />
              </div>
            </div>

            <div>
              <label className={labelCls} style={{ color: NAVY }}>
                Comments <span className="font-normal text-muted-foreground">(optional)</span>
              </label>
              <textarea
                value={formData.comments}
                onChange={(e) => setFormData({ ...formData, comments: e.target.value })}
                placeholder="Anything the assignee should know"
                rows={3}
                className={fieldCls + ' resize-none'}
              />
            </div>

            {/* A resubmission is a reply, so it gets somewhere to reply. Without
                this the task went back up the chain with the changes made but
                nothing said about them, and the approver had to diff it by eye
                against what they had asked for. */}
            {isResubmit && (
              <>
                {task.changesRequestedNote && (
                  <div className="rounded-xl border border-orange-200 bg-orange-50/60 p-4">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-orange-700">
                      {task.changesRequestedBy
                        ? `${task.changesRequestedBy} asked for`
                        : 'Changes requested'}
                    </p>
                    <p className="mt-1 whitespace-pre-line text-sm text-orange-900">
                      {task.changesRequestedNote}
                    </p>
                  </div>
                )}

                {currentUser && (
                  <div>
                    <label className={labelCls} style={{ color: NAVY }}>
                      What you changed{' '}
                      <span className="font-normal text-muted-foreground">(optional)</span>
                    </label>
                    <textarea
                      value={resubmitNote}
                      onChange={(e) => setResubmitNote(e.target.value)}
                      placeholder="Added to the approval thread when you resubmit…"
                      rows={3}
                      className={fieldCls + ' resize-none'}
                    />
                  </div>
                )}

                <TaskCommentThread taskId={task.id} />
              </>
            )}
          </div>

          {/* Footer - always reachable, never scrolls away */}
          <div className="flex shrink-0 items-center gap-3 border-t border-[#E7EDF4] px-6 py-4">
            <Button type="button" variant="secondary" onClick={onClose} disabled={loading} className="flex-1">
              Cancel
            </Button>
            <Button type="submit" disabled={loading} className="flex-1">
              {loading ? 'Saving...' : isResubmit ? 'Resubmit' : 'Save changes'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
