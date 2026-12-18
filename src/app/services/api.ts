import { projectId, publicAnonKey } from '/utils/supabase/info';
import { normalizeRole } from '../utils/roles';
import { clearSessionToken, currentUser, endSession, saveSessionToken, sessionHeaders, sessionToken } from '../utils/session';

// VITE_API_BASE_URL (in .env.local, never committed) points a local `npm run dev`
// at a locally running edge function, to try server changes before deploying.
// Unset everywhere else, so the deployed app always uses the live function.
const API_BASE_URL = (import.meta as any).env?.VITE_API_BASE_URL
  || `https://${projectId}.supabase.co/functions/v1/make-server-0abfa7cf`;

// Transform database snake_case to frontend camelCase
function transformTask(task: any) {
  return {
    id: task.id,
    client: task.client,
    task: task.task,
    category: task.category,
    assignedTo: task.assigned_to,
    assignedToId: task.assigned_to_id,
    priority: task.priority,
    status: task.status,
    assignmentStatus: task.assignment_status,
    startDate: task.start_date,
    targetDate: task.target_date,
    completionDate: task.completion_date,
    hoursLogged: task.hours_logged,
    budgetedFee: task.budgeted_fee,
    estimatedHours: task.estimated_hours,
    comments: task.comments,
    billingFees: task.billing_fees,
    taxableAmount: task.taxable_amount,
    billingDescription: task.billing_description,
    billedById: task.billed_by_id,
    billedByName: task.billed_by_name,
    /** The approver's intended division of this task's bill, for Accounts to
     *  raise the invoice on. A draft — the binding record is on the bill. */
    billingShares: task.billing_shares || null,
    originallyAssignedById: task.originally_assigned_by_id,
    originallyAssignedByName: task.originally_assigned_by_name,
    reassignedFromId: task.reassigned_from_id,
    reassignedFromName: task.reassigned_from_name,
    rejectionReason: task.rejection_reason,
    reassignedAt: task.reassigned_at,
    createdBy: task.created_by,
    createdById: task.created_by_id,
    // Who the approval is routed to. Null means any partner may take it — the
    // approval queue relies on that distinction to decide who can act.
    approverId: task.approver_id,
    approverName: task.approver_name,
    // Who actually signed it off, which may differ from who it was routed to.
    approvedById: task.approved_by_id,
    approvedBy: task.approved_by_name,
    approvedAt: task.approved_at,
    // The latest open change request, mirrored from the comment thread so a task
    // list can flag "you are being waited on" without a fetch per row. A set
    // changesRequestedAt is what makes it open; resubmitting clears it.
    changesRequestedAt: task.changes_requested_at,
    changesRequestedBy: task.changes_requested_by,
    changesRequestedNote: task.changes_requested_note,
    revisionCount: task.revision_count || 0,
    createdAt: task.created_at,
    updatedAt: task.updated_at,
  };
}

/**
 * One message in a task's approval thread. Snake_case off the wire, like every
 * other row the server returns.
 */
export interface TaskComment {
  id: string;
  taskId: string;
  authorId: string | null;
  authorName: string;
  authorRole?: string;
  /** What the message is: work handed over, changes wanted, sign-off, or a plain note. */
  kind: 'submission' | 'change_request' | 'approval' | 'note';
  message: string;
  createdAt: string;
}

/** What a caller supplies to add to the thread. */
export interface NewTaskComment {
  message: string;
  authorId: string;
  authorName: string;
  authorRole?: string;
  kind?: TaskComment['kind'];
}

function transformTaskComment(row: any): TaskComment {
  return {
    id: row.id,
    taskId: row.task_id,
    authorId: row.author_id,
    authorName: row.author_name,
    authorRole: row.author_role,
    kind: row.kind,
    message: row.message,
    createdAt: row.created_at,
  };
}

function transformUser(user: any) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: normalizeRole(user.role) ?? user.role,
    status: user.status,
    lastLogin: user.last_login,
    createdAt: user.created_at,
    updatedAt: user.updated_at,
  };
}

function transformClient(client: any) {
  return {
    id: client.id,
    name: client.name,
    industry: client.industry,
    gst: client.gst,
    /** The form field is `gstin`; the column is the legacy `gst`. Exposed under
     *  both names so neither side has to remember which it is. */
    gstin: client.gst,
    selectedServices: client.selected_services,
    discontinuedServices: client.discontinued_services || [],
    serviceDiscontinuedAt: client.service_discontinued_at || {},
    itrApplicable: client.itr_applicable !== false,
    /** 'Filing' or 'Non-filer' — on record, but no return is due from this firm. */
    clientType: client.client_type || 'Filing',
    contact: client.contact,
    email: client.email,
    status: client.status,
    fileNumber: client.file_number,
    pan: client.pan,
    /** Why there is no PAN, when there is none — see add-client-identity-rules.sql. */
    panMissingReason: client.pan_missing_reason,
    firmName: client.firm_name,
    itrFees: client.itr_fees || 0,
    gstFees: client.gst_fees || 0,
    gstAnnualReturnFees: client.gst_annual_return_fees || 0,
    accountingFees: client.accounting_fees || 0,
    auditFees: client.audit_fees || 0,
    companyActFees: client.company_act_fees || 0,
    tdsFees: client.tds_fees || 0,
    pfEsicPtLabourFees: client.pf_esic_pt_labour_fees || 0,
    consultancyFees: client.consultancy_fees || 0,
    totalFees: client.total_fees || 0,
    mobileNumber: client.mobile_number,
    emailId: client.email_id,
    createdAt: client.created_at,
    updatedAt: client.updated_at,
  };
}

/**
 * A refused client save, in words — for the screens that create a client in
 * passing and have no room for the full duplicate warning.
 */
export function clientSaveError(response: any): string {
  if (response?.code === 'POSSIBLE_DUPLICATE' && response.duplicates?.length) {
    const names = response.duplicates.map((d: any) => d.name).join(', ');
    return `Not added: this looks like an existing client (${names}). Check the client master before adding them again.`;
  }
  return response?.error || 'Failed to create client';
}

async function fetchAPI(endpoint: string, options: RequestInit = {}): Promise<any> {
  const token = sessionToken();
  const response = await fetch(`${API_BASE_URL}${endpoint}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${publicAnonKey}`,
      ...sessionHeaders(),
      ...options.headers,
    },
  });

  let data;
  try {
    data = await response.json();
  } catch {
    // An older edge function returns plain-text 404 for routes it does not
    // implement. Keep that distinct from a JSON "client not found" response.
    return {
      success: false,
      code: response.status === 404 ? 'ENDPOINT_NOT_AVAILABLE' : 'INVALID_API_RESPONSE',
      error: response.status === 404
        ? 'This action is not available on the server yet. The backend needs to be updated.'
        : `The server returned an unexpected response (HTTP ${response.status}). Please try again later.`,
    };
  }

  if (data?.code === 'SESSION_REQUIRED') endSession(token);
  // Changing your own password ends the old token and returns a new one.
  if (data?.success && data.sessionToken) saveSessionToken(data.sessionToken);

  if (!response.ok) {
    console.error(`API Error (${endpoint}):`, data);
    console.error('Response status:', response.status);
    console.error('Response statusText:', response.statusText);
    console.error('Error message:', data.message);
    console.error('Error code:', data.code);
    console.error('Error details:', typeof data.details === 'object' ? JSON.stringify(data.details, null, 2) : data.details);
    console.error('Error hint:', data.hint);
    console.error('Full error:', data.fullError);
    console.error('Additional info:', data.additionalInfo);

    // Return the error data instead of throwing, so caller can handle it
    return {
      success: false,
      error: data.error || 'API request failed',
      message: data.message || data.error || 'API request failed',
      code: data.code,
      details: data.details || data.additionalInfo || data.errorCode || 'No details available',
      hint: data.hint,
      fullError: data.fullError,
      ...data
    };
  }

  return data;
}

// Tasks API
export const tasksAPI = {
  getAll: async () => {
    const result = await fetchAPI('/tasks');
    return {
      ...result,
      data: result.data?.map(transformTask) || [],
    };
  },

  getByUser: async (userId: string) => {
    const result = await fetchAPI(`/tasks/user/${userId}`);
    return {
      ...result,
      data: result.data?.map(transformTask) || [],
    };
  },

  create: async (task: any) => {
    const result = await fetchAPI('/tasks', {
      method: 'POST',
      body: JSON.stringify(task),
    });
    return {
      ...result,
      data: result.data ? transformTask(result.data) : null,
    };
  },

  /**
   * `updates` may carry a `comment: NewTaskComment` alongside the fields. The
   * server appends it to the approval thread once the update itself has stuck,
   * and derives the change-request bookkeeping from its `kind` — so submitting
   * work, sending it back, and signing it off are each one request.
   */
  update: async (taskId: string, updates: any) => {
    const result = await fetchAPI(`/tasks/${taskId}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
    return {
      ...result,
      data: result.data ? transformTask(result.data) : null,
    };
  },

  delete: async (taskId: string) => {
    return fetchAPI(`/tasks/${taskId}`, {
      method: 'DELETE',
    });
  },

  /** The whole approval thread for one task, oldest first. */
  getComments: async (taskId: string) => {
    const result = await fetchAPI(`/tasks/${taskId}/comments`);
    return {
      ...result,
      data: (result.data || []).map(transformTaskComment) as TaskComment[],
    };
  },

  /**
   * Add to the thread without moving the task.
   *
   * The notes that accompany a decision — submitting work, requesting changes,
   * approving — belong on `update` instead, as its `comment` field, so the note
   * and the status land in one request and cannot half-apply.
   */
  addComment: async (taskId: string, comment: NewTaskComment) => {
    const result = await fetchAPI(`/tasks/${taskId}/comments`, {
      method: 'POST',
      body: JSON.stringify(comment),
    });
    return {
      ...result,
      data: result.data ? transformTaskComment(result.data) : null,
    };
  },
};

// Users API
/**
 * Who is making this request, for the calls the server checks authority on.
 *
 * Read here rather than passed down from a dozen components: every one of them
 * would have to be given the current user and remember to forward it, and the
 * one that forgot would fail with a 403 nobody could explain. The server does
 * not trust this value: it must be the person the session token proves, or, for
 * an admin working in a member's account, that member.
 */
/**
 * The acting user as a query-string fragment, ready to append.
 *
 * A query parameter and not a body field, because the actor is not a column.
 * Sent in the body it was written to the row like any other property, and the
 * database rejected the whole update — so adding an authority check broke every
 * user edit until the server that knew to strip it was deployed. In the query
 * string an older server simply never looks, and a newer one reads it.
 */
function actorParam(): string {
  const id = actingUserId();
  return id ? `?actedById=${encodeURIComponent(id)}` : '';
}

function actingUserId(): string | undefined {
  return currentUser()?.id || undefined;
}

export const usersAPI = {
  /** Admin only: open a member's account, on the admin's own password. */
  openAccount: async (userId: string, password: string) => {
    const result = await fetchAPI(`/users/${encodeURIComponent(userId)}/open-account${actorParam()}`, {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
    if (!result.success) return result;
    const role = normalizeRole(result.data?.role);
    if (!role) return { success: false, error: 'This account has an unrecognized role.' };
    return { ...result, data: { ...result.data, role } };
  },

  getAll: async () => {
    const result = await fetchAPI('/users');
    return {
      ...result,
      data: result.data?.map(transformUser) || [],
    };
  },

  getById: async (userId: string) => {
    const result = await fetchAPI(`/users/${userId}`);
    return {
      ...result,
      data: result.data ? transformUser(result.data) : null,
    };
  },

  create: async (user: any) => {
    const result = await fetchAPI(`/users${actorParam()}`, {
      method: 'POST',
      body: JSON.stringify(user),
    });

    // Check if result indicates failure
    if (!result.success) {
      console.error('User creation failed:', result);
      return result; // Return the error response as-is
    }

    return {
      ...result,
      data: result.data ? transformUser(result.data) : null,
    };
  },

  /** Carries the actor because the server refuses a role change without one. */
  update: async (userId: string, updates: any) => {
    const result = await fetchAPI(`/users/${userId}${actorParam()}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
    return {
      ...result,
      data: result.data ? transformUser(result.data) : null,
    };
  },

  delete: async (userId: string) => {
    return fetchAPI(`/users/${userId}`, {
      method: 'DELETE',
    });
  },
};

// Clients API
export const clientsAPI = {
  delete: async (clientId: string, password: string) => {
    const result = await fetchAPI(`/clients/${encodeURIComponent(clientId)}${actorParam()}`, {
      method: 'DELETE',
      body: JSON.stringify({ password }),
    });
    if (result.code === 'ENDPOINT_NOT_AVAILABLE') {
      return { ...result, error: 'Client deletion is not enabled on the live server yet. Deploy the updated backend before trying again.' };
    }
    return result;
  },

  getAll: async () => {
    const result = await fetchAPI('/clients');
    return {
      ...result,
      data: result.data?.map(transformClient) || [],
    };
  },

  create: async (client: any) => {
    const result = await fetchAPI(`/clients${actorParam()}`, {
      method: 'POST',
      body: JSON.stringify(client),
    });
    return {
      ...result,
      data: result.data && !result.pendingApproval ? transformClient(result.data) : result.data,
    };
  },

  update: async (clientId: string, updates: any) => {
    const result = await fetchAPI(`/clients/${clientId}${actorParam()}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
    return {
      ...result,
      data: result.data && !result.pendingApproval ? transformClient(result.data) : result.data,
    };
  },
};

// ============================================
// DOCUMENT MOVEMENT REGISTER
// ============================================

export interface DocumentMovement {
  id: string;
  clientId: string;
  clientName: string;
  direction: 'IN' | 'OUT';
  documentType: string;
  transferMethod: string;
  details: string;
  recordedById: string;
  recordedByName: string;
  recordedAt: string;
  sourceInId: string | null;
}

function transformDocumentMovement(row: any): DocumentMovement {
  return {
    id: String(row.id),
    clientId: row.client_id || '',
    clientName: row.client_name,
    direction: row.direction,
    documentType: row.document_type,
    transferMethod: row.transfer_method,
    details: row.details || '',
    recordedById: row.recorded_by_id || '',
    recordedByName: row.recorded_by_name,
    recordedAt: row.recorded_at,
    sourceInId: row.source_in_id == null ? null : String(row.source_in_id),
  };
}

export const documentMovementsAPI = {
  /** The latest 500 movements, or with `all` every movement ever recorded. */
  getAll: async ({ all = false }: { all?: boolean } = {}) => {
    const query = actorParam();
    const result = await fetchAPI(`/document-movements${query}${all ? `${query ? '&' : '?'}all=1` : ''}`);
    return {
      ...result,
      data: (result.data || []).map(transformDocumentMovement) as DocumentMovement[],
    };
  },
  getByClient: async (clientId: string) => {
    const result = await fetchAPI(`/document-movements/client/${encodeURIComponent(clientId)}${actorParam()}`);
    return {
      ...result,
      data: (result.data || []).map(transformDocumentMovement) as DocumentMovement[],
    };
  },
  create: async (movement: {
    clientId: string;
    direction: 'IN' | 'OUT';
    documentType: string;
    transferMethod: string;
    details?: string;
    sourceInId?: string;
  }) => {
    const result = await fetchAPI(`/document-movements${actorParam()}`, {
      method: 'POST',
      body: JSON.stringify(movement),
    });
    return {
      ...result,
      data: result.data ? transformDocumentMovement(result.data) : null,
    };
  },
  /** Removes an In/Out entry recorded by mistake. */
  remove: async (id: string) =>
    fetchAPI(`/document-movements/${encodeURIComponent(id)}${actorParam()}`, { method: 'DELETE' }),
};

// ============================================
// CLIENT UPLOADS
// ============================================
// Clients send files through a private link; staff process them. Separate from
// the Document Register above. Server: the CLIENT UPLOADS block of the edge
// function; tables: supabase/migrations/20261209000000_add_client_uploads.sql.

export interface ClientUploadFile {
  id: string;
  clientId: string;
  period: string;
  category: string;
  fileName: string;
  sizeBytes: number;
  mimeType: string;
  clientNote: string;
  /** 'Processed' is shown as "Completed". */
  status: 'New' | 'In progress' | 'Processed' | 'Query raised';
  staffNote: string;
  taskId: string | null;
  isLate: boolean;
  duplicateOf: string | null;
  uploadedAt: string;
  statusChangedByName: string;
  statusChangedAt: string | null;
}

export interface ClientUploadPeriod {
  clientId: string;
  period: string;
  status: 'open' | 'client_confirmed' | 'closed';
  confirmedAt: string | null;
  closedAt: string | null;
  closedByName: string;
}

export interface ClientUploadLinkRow {
  id: string;
  name: string;
  firmName: string;
  status: string;
  link: { token: string; active: boolean; createdAt: string; createdByName: string; lastUsedAt: string | null } | null;
  whatsapp: ClientWhatsApp;
}

/** A client's WhatsApp consent and number (docs/whatsapp.md). */
export interface ClientWhatsApp {
  /** 91XXXXXXXXXX, or '' when the client has no usable mobile number. */
  number: string;
  optIn: boolean;
  optInAt: string | null;
  optInByName: string;
  optedOutAt: string | null;
  last: {
    direction: 'out' | 'in'; template: string | null;
    status: 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | 'received';
    error: string | null; at: string;
  } | null;
}

export interface WhatsAppMessage {
  id: string;
  direction: 'out' | 'in';
  template: string | null;
  body: string;
  status: string;
  error: string | null;
  sentByName: string;
  createdAt: string;
  statusAt: string;
}

/** What the client's own page sees: names of what they sent, never the files. */
export interface PublicUploadPage {
  clientName: string;
  period: string;
  periodStatus: 'open' | 'client_confirmed' | 'closed';
  confirmedAt: string | null;
  files: { fileName: string; category: string; sizeBytes: number; uploadedAt: string }[];
}

/** For the public page, which has no signed-in user. */
export const publicUploadAPI = {
  getPage: (token: string, period: string) =>
    fetchAPI(`/client-upload/${encodeURIComponent(token)}?period=${encodeURIComponent(period)}`) as Promise<
      { success: boolean; data?: PublicUploadPage; error?: string; code?: string }>,

  /**
   * Send one file: ask the server for a signed upload URL, put the file
   * straight into storage, then tell the server it arrived.
   */
  uploadFile: async (token: string, file: File, meta: {
    period: string; category: string; sha256: string | null; note: string; force?: boolean;
  }): Promise<{ success: boolean; error?: string; code?: string }> => {
    const start = await fetchAPI(`/client-upload/${encodeURIComponent(token)}/start`, {
      method: 'POST',
      body: JSON.stringify({
        period: meta.period, category: meta.category, fileName: file.name,
        sizeBytes: file.size, mimeType: file.type, sha256: meta.sha256, force: meta.force,
      }),
    });
    if (!start.success) return start;

    const path = String(start.data.path).split('/').map(encodeURIComponent).join('/');
    const url = `https://${projectId}.supabase.co/storage/v1/object/upload/sign/client-uploads/${path}?token=${encodeURIComponent(start.data.token)}`;
    // Sent the way supabase-js sends it: a form with the file under an empty name.
    const form = new FormData();
    form.append('cacheControl', '3600');
    form.append('', file);
    let put: Response;
    try {
      put = await fetch(url, { method: 'PUT', body: form, headers: { 'x-upsert': 'false' } });
    } catch {
      return { success: false, error: `${file.name}: the upload was interrupted. Check your internet and try again.` };
    }
    if (!put.ok) return { success: false, error: `${file.name}: the upload failed (HTTP ${put.status}). Please try again.` };

    return fetchAPI(`/client-upload/${encodeURIComponent(token)}/finish`, {
      method: 'POST',
      body: JSON.stringify({
        path: start.data.path, period: meta.period, category: meta.category, fileName: file.name,
        sizeBytes: file.size, mimeType: file.type, sha256: meta.sha256, note: meta.note,
      }),
    });
  },

  confirmPeriod: (token: string, period: string) =>
    fetchAPI(`/client-upload/${encodeURIComponent(token)}/confirm`, {
      method: 'POST',
      body: JSON.stringify({ period }),
    }),
};

export const clientUploadsAPI = {
  /** The inbox for one month. */
  getMonth: (period: string) => {
    const query = actorParam();
    return fetchAPI(`/client-uploads${query}${query ? '&' : '?'}period=${encodeURIComponent(period)}`) as Promise<{
      success: boolean; error?: string;
      data?: {
        period: string;
        uploads: ClientUploadFile[];
        periods: ClientUploadPeriod[];
        clients: { id: string; name: string; hasLink: boolean }[];
        newByPeriod: Record<string, number>;
      };
    }>;
  },

  /** Everything one client has sent, by the client's name as tasks store it. */
  getForClient: (clientName: string) => {
    const query = actorParam();
    return fetchAPI(`/client-uploads/for-client${query}${query ? '&' : '?'}name=${encodeURIComponent(clientName)}`) as Promise<{
      success: boolean; error?: string;
      data?: { clientIds: string[]; uploads: ClientUploadFile[]; periods: ClientUploadPeriod[] };
    }>;
  },

  /** A short-lived link to view (or download) one file. */
  fileUrl: (id: string, download = false) => {
    const query = actorParam();
    return fetchAPI(`/client-uploads/${encodeURIComponent(id)}/file${query}${download ? `${query ? '&' : '?'}download=1` : ''}`) as Promise<{
      success: boolean; error?: string; data?: { url: string };
    }>;
  },

  update: (id: string, changes: Partial<{ status: string; staffNote: string; taskId: string | null }>) =>
    fetchAPI(`/client-uploads/${encodeURIComponent(id)}${actorParam()}`, {
      method: 'PUT',
      body: JSON.stringify(changes),
    }),

  /** Close a month (e.g. the return is filed) or reopen it. */
  setPeriodStatus: (clientId: string, period: string, status: 'open' | 'closed') =>
    fetchAPI(`/client-upload-periods${actorParam()}`, {
      method: 'PUT',
      body: JSON.stringify({ clientId, period, status }),
    }),

  getLinks: () => fetchAPI(`/client-upload-links${actorParam()}`) as Promise<{
    success: boolean; error?: string; data?: { canManage: boolean; whatsappReady?: boolean; clients: ClientUploadLinkRow[] };
  }>,

  /** Creates the client's link, or with `regenerate` replaces it (partners and admin). */
  createLink: (clientId: string, regenerate = false) =>
    fetchAPI(`/client-upload-links${actorParam()}`, {
      method: 'POST',
      body: JSON.stringify({ clientId, regenerate }),
    }) as Promise<{ success: boolean; error?: string; data?: { token: string; active: boolean } }>,

  setLinkActive: (clientId: string, active: boolean) =>
    fetchAPI(`/client-upload-links/${encodeURIComponent(clientId)}${actorParam()}`, {
      method: 'PUT',
      body: JSON.stringify({ active }),
    }),
};

// ============================================
// DOCUMENT VAULT — docs/document-vault.md
// ============================================
// The only calls that prove who is signed in, with the token from login.

export interface VaultClient { id: string; name: string; hasPan: boolean; numberConfirmed: boolean }

export interface VaultDocument {
  id: string;
  docType: string;
  period: string | null;
  title: string;
  label: string;
  fileName: string;
  sizeBytes: number;
  /** The client can get it on WhatsApp. */
  share: boolean;
  uploadedByName: string;
  uploadedAt: string;
}

/** A document a client asked for that WhatsApp could not send at once. */
export interface VaultRequest {
  id: string;
  clientId: string;
  clientName: string;
  number: string;
  docType: string;
  period: string | null;
  label: string;
  /** 'ready': uploaded, and goes when the client next writes. */
  status: 'open' | 'ready';
  verified: boolean;
  note: string;
  createdAt: string;
}

const vaultFetch = async (endpoint: string, options: RequestInit = {}) => {
  try {
    return await fetchAPI(endpoint, { ...options, headers: { 'x-kaps-session': sessionToken() } });
  } catch {
    // A server without the vault refuses the session header, which the browser
    // reports just like having no internet.
    const serverIsUp = await fetch(`${API_BASE_URL}/health`, { headers: { Authorization: `Bearer ${publicAnonKey}` } })
      .then(r => r.ok, () => false);
    return {
      success: false,
      error: serverIsUp
        ? 'The Document Vault is not on the server yet. The server needs to be updated first.'
        : 'Could not reach the server. Check your internet and try again.',
    };
  }
};

const VAULT_MIME: Record<string, string> = {
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  jpeg: 'image/jpeg', jpg: 'image/jpeg', pdf: 'application/pdf', png: 'image/png',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export const documentVaultAPI = {
  getOverview: () => vaultFetch('/client-documents') as Promise<{
    success: boolean; error?: string; data?: { clients: VaultClient[]; requests: VaultRequest[] };
  }>,

  getDocuments: (clientId: string) => vaultFetch(`/client-documents/client/${encodeURIComponent(clientId)}`) as Promise<{
    success: boolean; error?: string; data?: VaultDocument[];
  }>,

  /** Store a file, and answer the client if they were waiting for it. */
  upload: async (file: File, meta: {
    clientId: string; docType: string; period: string | null; title: string; share: boolean; requestId?: string;
  }): Promise<{ success: boolean; error?: string; data?: { outcome: string } }> => {
    const details = { ...meta, fileName: file.name, sizeBytes: file.size };
    const start = await vaultFetch('/client-documents/start', { method: 'POST', body: JSON.stringify(details) });
    if (!start.success) return start;

    const path = String(start.data.path).split('/').map(encodeURIComponent).join('/');
    const url = `https://${projectId}.supabase.co/storage/v1/object/upload/sign/client-documents/${path}?token=${encodeURIComponent(start.data.token)}`;
    // WhatsApp refuses a file whose type is missing, as some computers leave it.
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const form = new FormData();
    form.append('cacheControl', '0');
    form.append('', new File([file], file.name, { type: VAULT_MIME[ext] || file.type }));
    let put: Response;
    try {
      put = await fetch(url, { method: 'PUT', body: form, headers: { 'x-upsert': 'false' } });
    } catch {
      return { success: false, error: 'The upload was interrupted. Check your internet and try again.' };
    }
    if (!put.ok) return { success: false, error: `The upload failed (HTTP ${put.status}). Please try again.` };

    return vaultFetch('/client-documents/finish', { method: 'POST', body: JSON.stringify({ ...details, path: start.data.path }) });
  },

  fileUrl: (id: string) => vaultFetch(`/client-documents/${encodeURIComponent(id)}/file`) as Promise<{
    success: boolean; error?: string; data?: { url: string };
  }>,

  setShare: (id: string, share: boolean) => vaultFetch(`/client-documents/${encodeURIComponent(id)}`, {
    method: 'PUT', body: JSON.stringify({ share }),
  }) as Promise<{ success: boolean; error?: string }>,

  remove: (id: string) => vaultFetch(`/client-documents/${encodeURIComponent(id)}`, { method: 'DELETE' }) as Promise<{
    success: boolean; error?: string;
  }>,

  closeRequest: (id: string) => vaultFetch(`/client-document-requests/${encodeURIComponent(id)}/close`, { method: 'PUT' }) as Promise<{
    success: boolean; error?: string;
  }>,
};

// ============================================
// WHATSAPP (Cloud API) — docs/whatsapp.md
// ============================================

export const whatsappAPI = {
  /** Record the client's consent (or withdraw it), and/or the number to use. */
  updateClient: (clientId: string, changes: { optIn?: boolean; number?: string }) =>
    fetchAPI(`/whatsapp/clients/${encodeURIComponent(clientId)}${actorParam()}`, {
      method: 'PUT',
      body: JSON.stringify(changes),
    }) as Promise<{ success: boolean; error?: string }>,

  /** Send the client their upload link as an approved WhatsApp template. */
  sendUploadLink: (clientId: string) =>
    fetchAPI(`/whatsapp/send-upload-link${actorParam()}`, {
      method: 'POST',
      body: JSON.stringify({ clientId }),
    }) as Promise<{ success: boolean; error?: string }>,

  getMessages: (clientId: string) => {
    const query = actorParam();
    return fetchAPI(`/whatsapp/messages${query}${query ? '&' : '?'}clientId=${encodeURIComponent(clientId)}`) as Promise<{
      success: boolean; error?: string; data?: WhatsAppMessage[];
    }>;
  },
};

// ============================================
// DSC REGISTER (inside Docs Manager)
// ============================================
// Table: supabase/sql/add-dsc-register.sql. The list never carries passwords;
// an admin reveals one at a time with getPassword.

export interface DscRecord {
  id: string;
  holderName: string;
  companyName: string;
  clientId: string;
  dscClass: string;
  /** YYYY-MM-DD, or '' when the expiry is unknown. */
  expiryDate: string;
  hasPassword: boolean;
  notes: string;
  needsReview: boolean;
  reviewNote: string;
  source: string;
  updatedAt: string;
  updatedByName: string;
  /** The most recent In/Out of this token; null if none recorded. */
  lastMovement: DscMovement | null;
}

export interface DscMovement {
  id: string;
  dscId: string;
  direction: 'IN' | 'OUT';
  transferMethod: string;
  details: string;
  recordedByName: string;
  recordedAt: string;
}

function transformDscMovement(row: any): DscMovement {
  return {
    id: String(row.id),
    dscId: String(row.dsc_id),
    direction: row.direction,
    transferMethod: row.transfer_method || '',
    details: row.details || '',
    recordedByName: row.recorded_by_name || '',
    recordedAt: row.recorded_at,
  };
}

export type DscInput = Partial<{
  holderName: string;
  companyName: string;
  clientId: string;
  dscClass: string;
  expiryDate: string;
  password: string;
  notes: string;
  needsReview: boolean;
  reviewNote: string;
}>;

function transformDsc(row: any): DscRecord {
  return {
    id: String(row.id),
    holderName: row.holder_name || '',
    companyName: row.company_name || '',
    clientId: row.client_id || '',
    dscClass: row.dsc_class || '',
    expiryDate: row.expiry_date || '',
    hasPassword: Boolean(row.has_password),
    notes: row.notes || '',
    needsReview: Boolean(row.needs_review),
    reviewNote: row.review_note || '',
    source: row.source || '',
    updatedAt: row.updated_at || '',
    updatedByName: row.updated_by_name || '',
    lastMovement: row.last_movement ? transformDscMovement(row.last_movement) : null,
  };
}

export const dscRegisterAPI = {
  getMovements: async (id: string) => {
    const result = await fetchAPI(`/dsc-register/${encodeURIComponent(id)}/movements${actorParam()}`);
    return { ...result, data: (result.data || []).map(transformDscMovement) as DscMovement[] };
  },
  recordMovement: async (id: string, movement: { direction: 'IN' | 'OUT'; transferMethod: string; details?: string }) => {
    const result = await fetchAPI(`/dsc-register/${encodeURIComponent(id)}/movements${actorParam()}`, {
      method: 'POST', body: JSON.stringify(movement),
    });
    return { ...result, data: result.data ? transformDscMovement(result.data) : null };
  },
  /** Removes a token In/Out entry recorded by mistake. */
  removeMovement: async (id: string, movementId: string) =>
    fetchAPI(`/dsc-register/${encodeURIComponent(id)}/movements/${encodeURIComponent(movementId)}${actorParam()}`, { method: 'DELETE' }),
  getAll: async () => {
    const result = await fetchAPI(`/dsc-register${actorParam()}`);
    return { ...result, data: (result.data || []).map(transformDsc) as DscRecord[] };
  },
  getPassword: async (id: string) => {
    const result = await fetchAPI(`/dsc-register/${encodeURIComponent(id)}/password${actorParam()}`);
    return { ...result, data: result.data ? String(result.data.password ?? '') : '' };
  },
  create: async (input: DscInput) => {
    const result = await fetchAPI(`/dsc-register${actorParam()}`, { method: 'POST', body: JSON.stringify(input) });
    return { ...result, data: result.data ? transformDsc(result.data) : null };
  },
  update: async (id: string, input: DscInput) => {
    const result = await fetchAPI(`/dsc-register/${encodeURIComponent(id)}${actorParam()}`, { method: 'PUT', body: JSON.stringify(input) });
    return { ...result, data: result.data ? transformDsc(result.data) : null };
  },
  remove: async (id: string) => fetchAPI(`/dsc-register/${encodeURIComponent(id)}${actorParam()}`, { method: 'DELETE' }),
};

export const clientApprovalsAPI = {
  getSettings: async () => fetchAPI(`/approval-settings${actorParam()}`),
  updateSetting: async (actionKey: string, setting: { enabled: boolean; approverId: string | null }) =>
    fetchAPI(`/approval-settings/${encodeURIComponent(actionKey)}${actorParam()}`, {
      method: 'PUT', body: JSON.stringify(setting),
    }),
  getPending: async () => fetchAPI(`/client-approvals${actorParam()}`),
  decide: async (requestId: string, decision: 'Approved' | 'Rejected', note?: string) =>
    fetchAPI(`/client-approvals/${encodeURIComponent(requestId)}/decision${actorParam()}`, {
      method: 'POST', body: JSON.stringify({ decision, note }),
    }),
};

// ============================================
// ITR REGISTER
// ============================================
// clients (PAN) -> itr_filings (one row per client per financial year).
// There is no ITR client table: see docs/itr-register.md.

/** Every state a return can be in. Ordered as the work flows. */
export const ITR_STATUSES = [
  'Pending',
  'Data Requested',
  'Data Not Provided',
  'Data Received',
  'In Preparation',
  'Ready to File',
  'Filed',
  'Not Applicable',
] as const;

export type ItrStatus = typeof ITR_STATUSES[number];

export const ITR_FORMS = ['ITR-1', 'ITR-2', 'ITR-3', 'ITR-4', 'ITR-5', 'ITR-6', 'ITR-7'] as const;

/**
 * How a client's papers reached the office.
 *
 * A closed list, so the answer can be counted. Left as free text it would fill
 * up with 'whatsapp', 'Whatsapp' and 'on wtsp', which is no use to anyone
 * looking at how the year's data actually came in.
 */
export const ITR_DATA_MEDIUMS = [
  'In person',
  'Collected from client',
  'Courier / Post',
  'Email',
  'WhatsApp',
  'Cloud link',
  'Pen drive',
  'Downloaded from portal',
  'Other',
] as const;

export type ItrDataMedium = typeof ITR_DATA_MEDIUMS[number];

/** The bit of explanation each option needs, where the name alone is ambiguous. */
export const ITR_DATA_MEDIUM_HINTS: Partial<Record<ItrDataMedium, string>> = {
  'In person': 'client brought it in',
  'Collected from client': 'someone from the office fetched it',
  'Cloud link': 'Drive, Dropbox, a shared folder',
  'Pen drive': 'including a Tally backup on a disk',
  'Downloaded from portal': 'AIS / 26AS / TIS',
};

/** One return, for one client, for one year. */
export interface ItrFiling {
  id: string;
  clientId: string;
  clientName: string;
  pan: string | null;
  fileNumber: string | null;
  /** 'Non-filer' clients should not appear here; surfaced so the UI can say so if they do. */
  clientType: string;
  financialYear: string;
  itrForm: string | null;
  status: ItrStatus;
  /** The control list's own words, kept verbatim — see the importer. */
  dataNote: string | null;
  /** How the papers reached the office. Null means it was never recorded —
   *  which is true of every return that came in from the control list. */
  dataMedium: ItrDataMedium | null;
  statusNote: string | null;
  partnerRemark: string | null;
  regime: 'Old' | 'New' | null;
  /** May be null even when filed: two rows on the sheet say only "DONE". */
  filedOn: string | null;
  acknowledgementNo: string | null;
  isAudit: boolean;
  /** Business income other than speculation or F&O — moves the due date to 31 August. */
  businessIncome: boolean;
  dueDate: string | null;
  cpc: boolean;
  itrV: boolean;
  computation: boolean;
  financialStatement: boolean;
  challan: boolean;
  wpGroup: string | null;

  /** Where the invoice has got to. Set by Accounts, not by the ITR desk. */
  billingStatus: 'Not Ready' | 'Pending' | 'Billed' | 'Returned';
  billNumber: string | null;
  billDate: string | null;
  billingRemarks: string | null;
  billedByName: string | null;
  billedAt: string | null;
  /** Why Accounts sent it back. Kept after correction — the record is the point. */
  returnedReason: string | null;
  returnedByName: string | null;
  returnedAt: string | null;
  returnCount: number;
  responsiblePersonId: string | null;
  responsiblePersonName: string | null;
  remarks: string | null;
  updatedByName: string | null;
}

function transformItrFiling(row: any): ItrFiling {
  return {
    id: row.id,
    clientId: row.client_id,
    clientName: row.clients?.name || row.client_id,
    pan: row.clients?.pan ?? null,
    fileNumber: row.clients?.file_number ?? null,
    clientType: row.clients?.client_type || 'Filing',
    financialYear: row.financial_year,
    itrForm: row.itr_form,
    status: row.status,
    dataNote: row.data_note,
    dataMedium: row.data_medium,
    statusNote: row.status_note,
    partnerRemark: row.partner_remark,
    regime: row.regime,
    filedOn: row.filed_on,
    acknowledgementNo: row.acknowledgement_no,
    isAudit: !!row.is_audit,
    businessIncome: !!row.business_income,
    dueDate: row.due_date,
    cpc: !!row.cpc,
    itrV: !!row.itr_v,
    computation: !!row.computation,
    financialStatement: !!row.financial_statement,
    challan: !!row.challan,
    wpGroup: row.wp_group,
    billingStatus: row.billing_status || 'Not Ready',
    billNumber: row.bill_number,
    billDate: row.bill_date,
    billingRemarks: row.billing_remarks,
    billedByName: row.billed_by_name,
    billedAt: row.billed_at,
    returnedReason: row.returned_reason,
    returnedByName: row.returned_by_name,
    returnedAt: row.returned_at,
    returnCount: row.return_count || 0,
    responsiblePersonId: row.responsible_person_id,
    responsiblePersonName: row.responsible_person_name,
    remarks: row.remarks,
    updatedByName: row.updated_by_name,
  };
}

export const itrAPI = {
  /** Every return for one financial year, in a single request. */
  getRegister: async (financialYear: string) => {
    const result = await fetchAPI(`/itr/register?fy=${encodeURIComponent(financialYear)}`);
    return {
      ...result,
      data: {
        financialYear,
        filings: (result.data?.filings || []).map(transformItrFiling) as ItrFiling[],
      },
    };
  },

  getFinancialYears: async () => {
    const result = await fetchAPI('/itr/financial-years');
    return { ...result, data: (result.data || []) as string[] };
  },

  /**
   * Returns waiting on Accounts, and the ones Accounts sent back.
   * `fy` is optional — omit it to see every year at once.
   */
  getBillingQueue: async (financialYear?: string) => {
    const qs = financialYear ? `?fy=${encodeURIComponent(financialYear)}` : '';
    const result = await fetchAPI(`/itr/billing-queue${qs}`);
    return { ...result, data: (result.data || []).map(transformItrFiling) as ItrFiling[] };
  },

  /** Accounts raises the invoice. */
  markBilled: async (filingId: string, details: {
    billNumber: string;
    billDate?: string;
    acknowledgementNo?: string;
    remarks?: string;
    billedById?: string;
    billedByName?: string;
  }) => {
    const result = await fetchAPI(`/itr/filings/${encodeURIComponent(filingId)}/bill`, {
      method: 'PUT',
      body: JSON.stringify(details),
    });
    return { ...result, data: result.data ? transformItrFiling(result.data) : null };
  },

  /** Accounts sends it back for correction. The reason is required. */
  returnForCorrection: async (filingId: string, details: {
    reason: string;
    returnedById?: string;
    returnedByName?: string;
  }) => {
    const result = await fetchAPI(`/itr/filings/${encodeURIComponent(filingId)}/return`, {
      method: 'PUT',
      body: JSON.stringify(details),
    });
    return { ...result, data: result.data ? transformItrFiling(result.data) : null };
  },

  /** Create or update one return. Upsert on (client, year). */
  saveFiling: async (filing: Partial<ItrFiling> & { clientId: string; financialYear: string }) => {
    const result = await fetchAPI('/itr/filings', {
      method: 'PUT',
      body: JSON.stringify(filing),
    });
    return { ...result, data: result.data ? transformItrFiling(result.data) : null };
  },
};

// ============================================
// PERSONAL TO-DO LIST
// ============================================

/** One line on somebody's private list. */
export interface Todo {
  id: string;
  userId: string;
  body: string;
  done: boolean;
  /** The day it was ticked, in the OWNER's local reckoning — not the server's. */
  doneOn: string | null;
  doneAt: string | null;
  /** The day this line is for, if any — 'YYYY-MM-DD'. Null is the normal case. */
  dueOn: string | null;
  /** An hour on that day, if one was set — 'HH:MM'. */
  dueTime: string | null;
  position: number;
  createdAt: string;
}

function transformTodo(row: any): Todo {
  return {
    id: row.id,
    userId: row.user_id,
    body: row.body,
    done: !!row.done,
    doneOn: row.done_on,
    doneAt: row.done_at,
    dueOn: row.due_on ?? null,
    // Postgres hands back 'HH:MM:SS'; an <input type="time"> wants 'HH:MM'.
    dueTime: row.due_time ? String(row.due_time).slice(0, 5) : null,
    position: row.position ?? 0,
    createdAt: row.created_at,
  };
}

/**
 * A private daily list. Every call carries the owner, and the server matches on
 * it, so one person's list can never be reached through another's session.
 */
export const todosAPI = {
  /** Everything open, plus the last week of ticked items for the caller to
   *  filter down to its own idea of today. */
  getMine: async (userId: string) => {
    const result = await fetchAPI(`/todos?userId=${encodeURIComponent(userId)}`);
    return { ...result, data: (result.data || []).map(transformTodo) as Todo[] };
  },

  /**
   * Everything ticked off, newest day first — the dashboard panel read the long
   * way round. Paged by day: hand `before` the previous page's `nextBefore` and
   * no day is ever split across two pages. `q` is matched by the server, so a
   * search reaches items that have not been paged in yet. `from`/`to` bound the
   * window for a report and are independent of the paging cursor.
   */
  getArchive: async (
    userId: string,
    opts: { before?: string | null; q?: string; from?: string; to?: string } = {},
  ) => {
    const params = new URLSearchParams({ userId });
    if (opts.before) params.set('before', opts.before);
    if (opts.q?.trim()) params.set('q', opts.q.trim());
    if (opts.from) params.set('from', opts.from);
    if (opts.to) params.set('to', opts.to);
    const result = await fetchAPI(`/todos/archive?${params.toString()}`);
    return {
      ...result,
      data: (result.data || []).map(transformTodo) as Todo[],
      nextBefore: (result.nextBefore ?? null) as string | null,
      hasMore: !!result.hasMore,
    };
  },

  /** `due` is optional throughout: most lines never carry a date. */
  add: async (userId: string, body: string, due: { dueOn?: string; dueTime?: string } = {}) => {
    const result = await fetchAPI('/todos', {
      method: 'POST',
      body: JSON.stringify({ userId, body, ...due }),
    });
    return { ...result, data: result.data ? transformTodo(result.data) : null };
  },

  /** `doneOn` must be the browser's local date — see the Todo interface.
   *  Passing `dueOn: ''` clears the date, and the time with it. */
  update: async (id: string, userId: string, patch: {
    body?: string; done?: boolean; doneOn?: string; dueOn?: string; dueTime?: string;
  }) => {
    const result = await fetchAPI(`/todos/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ userId, ...patch }),
    });
    return { ...result, data: result.data ? transformTodo(result.data) : null };
  },

  delete: async (id: string, userId: string) =>
    fetchAPI(`/todos/${encodeURIComponent(id)}?userId=${encodeURIComponent(userId)}`, { method: 'DELETE' }),
};

// ============================================
// CLIENT DISCUSSIONS
// ============================================

/** One recorded conversation with a client. */
export interface ClientDiscussion {
  id: string;
  clientId: string;
  /** The day the conversation happened. */
  discussedOn: string;
  mode: 'In person' | 'Phone' | 'WhatsApp' | 'Email' | 'Video call' | 'Other';
  note: string;
  participants: string | null;
  followUp: string | null;
  recordedById: string | null;
  recordedByName: string;
  /** The day it was written down — not the same thing as `discussedOn`, and the
   *  gap between them is what tells you how contemporaneous the note is. */
  createdAt: string;
}

function transformDiscussion(row: any): ClientDiscussion {
  return {
    id: row.id,
    clientId: row.client_id,
    discussedOn: row.discussed_on,
    mode: row.mode,
    note: row.note,
    participants: row.participants,
    followUp: row.follow_up,
    recordedById: row.recorded_by_id,
    recordedByName: row.recorded_by_name,
    createdAt: row.created_at,
  };
}

/**
 * The discussion log.
 *
 * Note what is missing: there is no `update`. Entries cannot be edited, because
 * a note that can be rewritten later is no use as a record of what was said at
 * the time. A correction is a new entry.
 */
export const discussionsAPI = {
  /** The whole thread for one client, newest conversation first. */
  getForClient: async (clientId: string) => {
    const result = await fetchAPI(`/clients/${encodeURIComponent(clientId)}/discussions`);
    return { ...result, data: (result.data || []).map(transformDiscussion) as ClientDiscussion[] };
  },

  /** `{ [clientId]: lastDiscussedOn }` across the whole book, for the register. */
  getLatestDates: async () => {
    const result = await fetchAPI('/client-discussions/latest');
    return { ...result, data: (result.data || {}) as Record<string, string> };
  },

  record: async (clientId: string, entry: {
    discussedOn?: string;
    mode?: string;
    note: string;
    participants?: string;
    followUp?: string;
    recordedById?: string;
    recordedByName: string;
  }) => {
    const result = await fetchAPI(`/clients/${encodeURIComponent(clientId)}/discussions`, {
      method: 'POST',
      body: JSON.stringify(entry),
    });
    return { ...result, data: result.data ? transformDiscussion(result.data) : null };
  },

  /** Admin only. The one way anything leaves the log. */
  delete: async (id: string) => fetchAPI(`/client-discussions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

// ============================================
// ACCOUNTING CONTROL
// ============================================

export interface AccountingControlItem {
  id: string;
  financialYear: string;
  particulars: number;
  accountType: string;
  reviewFrequency: string;
  partyName: string;
  responsiblePerson: string;
  sales: boolean;
  purchase: boolean;
  bank: boolean;
  suspense: boolean;
  monthlyChecks: Record<string, Partial<Record<'sales' | 'purchase' | 'bank' | 'suspense', boolean>>>;
  remarks: string;
  updatedAt: string;
}

function transformAccountingItem(row: any): AccountingControlItem {
  return {
    id: String(row.id),
    financialYear: row.financial_year,
    particulars: Number(row.particulars),
    accountType: row.account_type,
    reviewFrequency: row.review_frequency,
    partyName: row.party_name,
    responsiblePerson: row.responsible_person,
    sales: Boolean(row.sales),
    purchase: Boolean(row.purchase),
    bank: Boolean(row.bank),
    suspense: Boolean(row.suspense),
    monthlyChecks: row.monthly_checks || {},
    remarks: row.remarks || '',
    updatedAt: row.updated_at,
  };
}

export const accountingAPI = {
  getAll: async (financialYear = '2026-27') => {
    const result = await fetchAPI(`/accounting-control?financialYear=${encodeURIComponent(financialYear)}`);
    return { ...result, data: (result.data || []).map(transformAccountingItem) as AccountingControlItem[] };
  },
  update: async (id: string, updates: Partial<Pick<AccountingControlItem, 'sales' | 'purchase' | 'bank' | 'suspense' | 'remarks' | 'responsiblePerson'>>) => {
    const result = await fetchAPI(`/accounting-control/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
    return { ...result, data: result.data ? transformAccountingItem(result.data) : null };
  },
  updateMonth: async (
    id: string,
    month: string,
    field: 'sales' | 'purchase' | 'bank' | 'suspense',
    value: boolean,
  ) => {
    const result = await fetchAPI(`/accounting-control/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ month, field, value }),
    });
    return { ...result, data: result.data ? transformAccountingItem(result.data) : null };
  },
  /**
   * Bulk update from an Excel sheet parsed in the browser. Only existing rows
   * are changed; ticks are applied to `month`.
   */
  importExcel: async (payload: {
    financialYear: string;
    month: string;
    rows: Array<{
      id: string;
      accountType?: string;
      reviewFrequency?: string;
      responsiblePerson?: string;
      remarks?: string;
      ticks?: Partial<Record<'sales' | 'purchase' | 'bank' | 'suspense', boolean>>;
    }>;
  }) => fetchAPI('/accounting-control/import', { method: 'POST', body: JSON.stringify(payload) }),
};

// ============================================
// GST COMPLIANCE REGISTER
// ============================================
// See docs/gst-compliance.md.

/** One GST registration — a GSTIN held under a client's PAN. */
export interface GstRegistration {
  id: string;
  clientId: string;
  clientName: string;
  pan: string | null;
  /** The office's own code for this registration ("167", "DNG-BHV"). */
  codeNo: string | null;
  gstin: string;
  tradeName: string | null;
  state: string | null;
  filingFrequency: 'Monthly' | 'Quarterly' | 'Composition' | 'Annual' | 'Irregular' | 'Not Applicable';
  responsiblePersonId: string | null;
  responsiblePersonName: string | null;
  billingFrequency: string | null;
  contactPerson: string | null;
  mobileNumber: string | null;
  emailId: string | null;
  cashLedger: number;
  creditLedger: number;
  reclaimedAmount: number;
  status: 'Active' | 'Suspended' | 'Cancelled';
  notes: string | null;
  selectedServices: string[];
  discontinuedServices: string[];
  serviceDiscontinuedAt: Record<string, string>;
}

/** Every state a cell of the register can be in. Ordered as the work flows. */
export const GST_FILING_STATUSES = [
  'Pending',
  'Message Sent',
  'Data Not Provided',
  'Data Received',
  'OTP Awaited',
  'Challan Sent',
  'Nil',
  'Filed',
  'Not Applicable',
  'Discontinued',
] as const;

export type GstFilingStatus = typeof GST_FILING_STATUSES[number];

/** One return, for one registration, for one period. */
export interface GstFiling {
  id: string;
  registrationId: string;
  returnType: 'GSTR-1' | 'GSTR-3B' | 'GSTR-4' | 'GSTR-9' | 'GSTR-9C' | 'CMP-08' | 'Other';
  financialYear: string;
  periodKey: string;
  periodLabel: string;
  periodStart: string | null;
  periodEnd: string | null;
  dueDate: string | null;
  status: GstFilingStatus;
  dataReceivedOn: string | null;
  filedOn: string | null;
  arn: string | null;
  updatedByName: string | null;
  remarks: string | null;
  updatedAt: string | null;
  /** Generated by the register when Discontinued carries into an empty month. */
  carriedForward?: boolean;
}

function transformGstRegistration(row: any): GstRegistration {
  return {
    id: row.id,
    clientId: row.client_id,
    // Embedded from the joined client, so the grid can show who a GSTIN belongs
    // to without a second request per row.
    clientName: row.clients?.name || row.trade_name || row.gstin,
    pan: row.clients?.pan ?? null,
    codeNo: row.code_no,
    gstin: row.gstin,
    tradeName: row.trade_name,
    state: row.state,
    filingFrequency: row.filing_frequency,
    responsiblePersonId: row.responsible_person_id,
    responsiblePersonName: row.responsible_person_name,
    billingFrequency: row.billing_frequency,
    contactPerson: row.contact_person,
    mobileNumber: row.mobile_number,
    emailId: row.email_id,
    cashLedger: Number(row.cash_ledger) || 0,
    creditLedger: Number(row.credit_ledger) || 0,
    reclaimedAmount: Number(row.reclaimed_amount) || 0,
    status: row.status,
    notes: row.notes,
    selectedServices: row.clients?.selected_services || [],
    discontinuedServices: row.clients?.discontinued_services || [],
    serviceDiscontinuedAt: row.clients?.service_discontinued_at || {},
  };
}

function transformGstFiling(row: any): GstFiling {
  return {
    id: row.id,
    registrationId: row.registration_id,
    returnType: row.return_type,
    financialYear: row.financial_year,
    periodKey: row.period_key,
    periodLabel: row.period_label,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    dueDate: row.due_date,
    status: row.status,
    dataReceivedOn: row.data_received_on,
    filedOn: row.filed_on,
    arn: row.arn,
    updatedByName: row.updated_by_name,
    remarks: row.remarks,
    updatedAt: row.updated_at,
    carriedForward: row.carried_forward === true,
  };
}

export const gstAPI = {
  /**
   * The whole register for one financial year in a single request.
   *
   * The grid is 136 rows by 24 columns; fetching each registration's filings
   * separately would be 136 round trips to render one screen.
   */
  getRegister: async (financialYear: string) => {
    const result = await fetchAPI(`/gst/register?fy=${encodeURIComponent(financialYear)}`);
    const registrations: GstRegistration[] = (result.data?.registrations || []).map(transformGstRegistration);
    // A client with several GSTINs (a TDS registration, another state) would
    // otherwise show the same client name on every row. Those rows show each
    // registration's own name, e.g. "Neelkanth Metals (TDS)".
    const perClient = new Map<string, number>();
    for (const r of registrations) perClient.set(r.clientId, (perClient.get(r.clientId) || 0) + 1);
    for (const r of registrations) {
      if ((perClient.get(r.clientId) || 0) > 1 && r.tradeName?.trim()) r.clientName = r.tradeName.trim();
    }
    return {
      ...result,
      data: {
        financialYear,
        registrations,
        filings: (result.data?.filings || []).map(transformGstFiling),
      },
    };
  },

  getFinancialYears: async () => {
    const result = await fetchAPI('/gst/financial-years');
    return { ...result, data: (result.data || []) as string[] };
  },

  /**
   * The portal login for one registration. Always an explicit act against a
   * named registration — credentials are never part of a list payload.
   */
  getCredentials: async (registrationId: string) => {
    const result = await fetchAPI(`/gst/registrations/${encodeURIComponent(registrationId)}/credentials`);
    return {
      ...result,
      data: result.data
        ? { userId: result.data.portal_user_id, password: result.data.portal_password }
        : null,
    };
  },

  createRegistration: async (registration: Partial<GstRegistration> & { clientId: string; gstin: string }) => {
    const result = await fetchAPI('/gst/registrations', {
      method: 'POST',
      body: JSON.stringify(registration),
    });
    return { ...result, data: result.data ? transformGstRegistration(result.data) : null };
  },

  updateRegistration: async (registrationId: string, updates: Partial<GstRegistration>) => {
    const result = await fetchAPI(`/gst/registrations/${encodeURIComponent(registrationId)}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
    return { ...result, data: result.data ? transformGstRegistration(result.data) : null };
  },

  /**
   * Bulk refresh from the office GST workbook. The workbook is parsed in the
   * browser; the server performs the authoritative GSTIN match and upsert.
   */
  importWorkbook: async (payload: {
    financialYear: string;
    registrations: Array<Record<string, unknown>>;
    filings: Array<Record<string, unknown>>;
    preserveThrough: string;
    updatedById?: string;
    updatedByName?: string;
  }) => fetchAPI('/gst/import-workbook', {
    method: 'PUT',
    body: JSON.stringify(payload),
  }),

  getImportSettings: async () => fetchAPI('/gst/import-workbook/settings'),

  getImportHistory: async () => fetchAPI('/gst/import-workbook/history'),

  rollbackWorkbookImport: async (importId: string, actor?: { id: string; name: string } | null) =>
    fetchAPI(`/gst/import-workbook/${encodeURIComponent(importId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ updatedById: actor?.id, updatedByName: actor?.name }),
    }),

  /**
   * Set the state of one cell. Upsert: most periods have no row until someone
   * first touches them, so this creates as often as it updates.
   */
  saveFiling: async (filing: {
    registrationId: string;
    returnType: GstFiling['returnType'];
    financialYear: string;
    periodKey: string;
    periodLabel: string;
    periodStart?: string | null;
    periodEnd?: string | null;
    dueDate?: string | null;
    status: GstFilingStatus;
    filedOn?: string | null;
    dataReceivedOn?: string | null;
    arn?: string | null;
    remarks?: string | null;
    updatedById?: string;
    updatedByName?: string;
  }) => {
    const result = await fetchAPI('/gst/filings', {
      method: 'PUT',
      body: JSON.stringify(filing),
    });
    return { ...result, data: result.data ? transformGstFiling(result.data) : null };
  },
};

// Login API
export const loginAPI = {
  login: async (credentials: {
    email: string;
    password: string;
    /** Optional: only the browser can obtain these, and only with permission.
     *  IP and device are read from the request headers server-side. */
    latitude?: number;
    longitude?: number;
  }) => {
    const result = await fetchAPI('/login', {
      method: 'POST',
      body: JSON.stringify(credentials),
    });
    // Kept apart from the user's details, which screens read and pass around.
    if (result.success && result.data) {
      const { sessionToken: token, ...user } = result.data;
      if (token) saveSessionToken(token); else clearSessionToken();
      return { ...result, data: user };
    }
    return result;
  },

  changePassword: (email: string, currentPassword: string, newPassword: string) =>
    fetchAPI('/change-password', {
      method: 'POST',
      body: JSON.stringify({ email, currentPassword, newPassword }),
    }),

  /** Every user's sign-ins. Admin only. */
  getAllLoginHistory: async () => {
    return fetchAPI('/login-history');
  },

  getLoginHistory: async (userId: string) => {
    return fetchAPI(`/login-history/${userId}`);
  },
};

// Assignments API
export const assignmentsAPI = {
  create: async (assignment: any) => {
    return fetchAPI('/assignments', {
      method: 'POST',
      body: JSON.stringify(assignment),
    });
  },

  getMyAssignments: async (userId: string) => {
    return fetchAPI(`/assignments/user/${userId}`);
  },

  getAll: async () => {
    return fetchAPI('/assignments');
  },

  updateStatus: async (assignmentId: string, status: string, notes?: string) => {
    return fetchAPI(`/assignments/${assignmentId}/status`, {
      method: 'PUT',
      body: JSON.stringify({ status, notes }),
    });
  },
};

/**
 * Leave API.
 *
 * The leave components each called `fetch('/api/leave/...')` directly — a
 * relative path on the site's own domain, where nothing is served. Those
 * requests have always failed, which is why the approval queue was permanently
 * empty. Everything else in the app goes through fetchAPI, which targets the
 * edge function; leave now does too.
 */
/**
 * The leave endpoints return raw rows in snake_case, while the components read
 * camelCase — leave.leaveType, leave.fromDate, leave.totalDays. Every one of
 * those would have come back undefined, so the approval queue would have
 * rendered blank columns even once the tables existed. Mapped here, the same
 * way tasks, users and clients already are.
 */
function transformLeave(l: any) {
  return {
    ...l,
    leaveType: l.leave_type,
    fromDate: l.from_date,
    toDate: l.to_date,
    isHalfDay: l.is_half_day,
    totalDays: l.total_days,
    approvedById: l.approved_by_id,
    approvedByName: l.approved_by_name,
    approvedAt: l.approved_at,
    rejectionReason: l.rejection_reason,
    createdAt: l.created_at,
    // /leave/pending already adds userName and userEmail from the joined user.
    userName: l.userName || l.user_name,
  };
}

export const leaveAPI = {
  getPending: async () => {
    const result = await fetchAPI('/leave/pending');
    return { ...result, data: (result.data || []).map(transformLeave) };
  },

  getByUser: async (userId: string) => {
    const result = await fetchAPI(`/leave/user/${userId}`);
    return { ...result, data: (result.data || []).map(transformLeave) };
  },

  getBalance: async (userId: string) => {
    return fetchAPI(`/leave/balance/${userId}`);
  },

  apply: async (application: any) => {
    return fetchAPI('/leave/apply', {
      method: 'POST',
      body: JSON.stringify(application),
    });
  },

  /** approverId must be the real user id ('user:7') — it is written to a column with an FK. */
  approve: async (leaveId: string, approverId: string, comments?: string) => {
    return fetchAPI(`/leave/${leaveId}/approve`, {
      method: 'PUT',
      body: JSON.stringify({ approverId, comments }),
    });
  },

  reject: async (leaveId: string, approverId: string, rejectionReason: string, comments?: string) => {
    return fetchAPI(`/leave/${leaveId}/reject`, {
      method: 'PUT',
      body: JSON.stringify({ approverId, rejectionReason, comments }),
    });
  },
};

// Notifications API
export const notificationsAPI = {
  getMyNotifications: async (userId: string) => {
    return fetchAPI(`/notifications/${userId}`);
  },

  markAsRead: async (notificationId: string) => {
    return fetchAPI(`/notifications/${notificationId}/read`, {
      method: 'PUT',
    });
  },

  markAllAsRead: async (userId: string) => {
    return fetchAPI(`/notifications/${userId}/read-all`, {
      method: 'PUT',
    });
  },

  dismiss: async (notificationId: string) => {
    return fetchAPI(`/notifications/${encodeURIComponent(notificationId)}`, {
      method: 'DELETE',
    });
  },
};

// Inquiries API
export const inquiriesAPI = {
  getPending: async () => {
    return fetchAPI('/inquiries/pending');
  },

  getAll: async () => {
    return fetchAPI('/inquiries');
  },

  getByUser: async (userId: string) => {
    return fetchAPI(`/inquiries/user/${userId}`);
  },

  create: async (inquiry: any) => {
    return fetchAPI('/inquiries', {
      method: 'POST',
      body: JSON.stringify(inquiry),
    });
  },

  update: async (inquiryId: string, data: any) => {
    return fetchAPI(`/inquiries/${inquiryId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },

  /** Permanently delete finished inquiries. The server skips any still open. */
  clear: async (ids: Array<string | number>) => {
    return fetchAPI(`/inquiries/clear${actorParam()}`, {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
  },

  updateStatus: async (inquiryId: string, data: any) => {
    return fetchAPI(`/inquiries/${inquiryId}/status`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },

  approve: async (inquiryId: string, data: any) => {
    return fetchAPI(`/inquiries/${inquiryId}/approve`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  reject: async (inquiryId: string, reason: string) => {
    return fetchAPI(`/inquiries/${inquiryId}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  // Communication methods
  getCommunications: async (inquiryId: string) => {
    return fetchAPI(`/inquiries/${inquiryId}/communications`);
  },

  addCommunication: async (inquiryId: string, data: {
    message: string;
    senderId: string;
    senderName: string;
    senderRole: string;
  }) => {
    return fetchAPI(`/inquiries/${inquiryId}/communications`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },
};

// Calendar Events API
export const calendarAPI = {
  getAll: async () => {
    return fetchAPI('/calendar-events');
  },

  create: async (event: any) => {
    return fetchAPI('/calendar-events', {
      method: 'POST',
      body: JSON.stringify(event),
    });
  },

  update: async (eventId: string, updates: any) => {
    return fetchAPI(`/calendar-events/${eventId}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  },

  delete: async (eventId: string) => {
    return fetchAPI(`/calendar-events/${eventId}`, {
      method: 'DELETE',
    });
  },
};

// Announcements API
export const announcementsAPI = {
  getAll: async () => {
    return fetchAPI('/announcements');
  },

  getActive: async () => {
    return fetchAPI('/announcements/active');
  },

  create: async (announcement: any) => {
    return fetchAPI('/announcements', {
      method: 'POST',
      body: JSON.stringify(announcement),
    });
  },

  update: async (announcementId: string, updates: any) => {
    return fetchAPI(`/announcements/${announcementId}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  },

  delete: async (announcementId: string) => {
    return fetchAPI(`/announcements/${announcementId}`, {
      method: 'DELETE',
    });
  },

  toggle: async (announcementId: string) => {
    return fetchAPI(`/announcements/${announcementId}/toggle`, {
      method: 'PUT',
    });
  },

  /** Live urgent alerts aimed at this user that they haven't acknowledged yet. */
  getPendingUrgent: async (userId: string) => {
    return fetchAPI(`/announcements/urgent/pending?userId=${encodeURIComponent(userId)}`);
  },

  acknowledge: async (announcementId: string, userId: string) => {
    return fetchAPI(`/announcements/${announcementId}/acknowledge`, {
      method: 'POST',
      body: JSON.stringify({ userId }),
    });
  },

  /** Who has and hasn't read an urgent alert: { acknowledged, pending }. */
  getAcknowledgements: async (announcementId: string) => {
    return fetchAPI(`/announcements/${announcementId}/acknowledgements`);
  },
};

// Billing Records API
/** One person's slice of one bill. */
export interface BillShare {
  userId: string;
  name: string;
  percent: number;
  amount: number;
}

export const billingAPI = {
  /**
   * Carries the actor, because the server decides how much of each bill's
   * division to send back: everything for an admin, only their own line for a
   * partner or director. Without it a bill arrives with no division at all,
   * which is the safe way round.
   */
  getAll: async () => {
    return fetchAPI(`/billing-records${actorParam()}`);
  },

  getById: async (recordId: string) => {
    return fetchAPI(`/billing-records/${recordId}`);
  },

  create: async (billingData: {
    taskId: string;
    billNumber: string;
    billDate?: string;
    /**
     * Required — the server rejects the request without it. Now that billing is
     * the only fee-capture step in the lifecycle, this is where the amount is
     * recorded; it was previously missing from this type while still being sent.
     */
    taxableAmount: number;
    remarks?: string;
    billedBy: string;
    /** How this bill divides between partners and directors. Must total 100. */
    shares?: BillShare[];
    billedById: string;
  }) => {
    return fetchAPI('/billing-records', {
      method: 'POST',
      body: JSON.stringify(billingData),
    });
  },


  delete: async (recordId: string) => {
    return fetchAPI(`/billing-records/${recordId}`, {
      method: 'DELETE',
    });
  },
};
