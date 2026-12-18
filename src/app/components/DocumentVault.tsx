import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, Loader2, Search, X } from 'lucide-react';
import {
  documentVaultAPI, type VaultClient, type VaultDocument, type VaultRequest,
} from '../services/api';
import { useLiveData } from '../hooks/useLiveData';
import { useToast } from './Toast';
import { InsetSelect } from './InsetSelect';
import { sortByText } from '../utils/sorting';
import { formatBytes, formatUploadedAt } from '../utils/clientUploads';
import {
  DOCUMENT_ACCEPT, DOCUMENT_TYPES, documentFileProblem, monthOptions, periodKind, yearOptions,
} from '../utils/clientDocuments';

/**
 * Document Vault: finished documents the office keeps for each client (ITR, GST
 * returns, certificates). Clients ask for them on WhatsApp; what is here is sent
 * automatically, and what is missing appears at the top as a request. Uploading
 * the missing document answers the request.
 *
 * The other direction from Client Uploads, which holds what clients send us.
 * Guide: docs/document-vault.md.
 */

const NAVY = '#1b365d';
const LIST_LIMIT = 100;

/** What to tell staff after an upload, by what the server did with it. */
const OUTCOME: Record<string, string> = {
  saved: 'Document saved.',
  sent: 'Document saved and sent to the client on WhatsApp.',
  told: 'Document saved. The client was told on WhatsApp and gets it when they reply.',
  ready: 'Document saved. The client gets it when they next write on WhatsApp.',
  manual: 'Document saved, but WhatsApp could not send it. Please send it to the client yourself.',
};

type UploadTarget = { client: VaultClient; request?: VaultRequest };

export function DocumentVault() {
  const { showError, showSuccess } = useToast();
  const [clients, setClients] = useState<VaultClient[] | null>(null);
  const [requests, setRequests] = useState<VaultRequest[]>([]);
  const [problem, setProblem] = useState('');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [uploading, setUploading] = useState<UploadTarget | null>(null);

  const load = async () => {
    const result = await documentVaultAPI.getOverview();
    if (result.success && result.data) {
      setClients(sortByText(result.data.clients, c => c.name));
      setRequests(result.data.requests);
      setProblem('');
    } else setProblem(result.error || 'Could not load the Document Vault.');
  };
  useEffect(() => { load(); }, []);
  useLiveData(['client-documents'], load);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (clients || []).filter(c => !q || c.name.toLowerCase().includes(q));
  }, [clients, search]);
  const selected = clients?.find(c => c.id === selectedId) || null;

  const closeRequest = async (r: VaultRequest) => {
    if (!window.confirm(`Remove this request from the list?\n\n${r.clientName}: ${r.label}\n\nDo this once you have dealt with it another way. WhatsApp will not send it.`)) return;
    const result = await documentVaultAPI.closeRequest(r.id);
    if (!result.success) { showError(result.error || 'Could not update the request.'); return; }
    showSuccess('Request removed.');
    load();
  };

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-[1.5rem] font-semibold tracking-tight" style={{ color: NAVY }}>Document Vault</h1>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Finished documents for each client, which they can ask for on WhatsApp
        </p>
      </div>

      {problem && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{problem}</p>}

      {!clients ? (
        !problem && <p className="flex items-center gap-2 py-10 text-sm text-muted-foreground"><Loader2 size={16} className="animate-spin" /> Loading…</p>
      ) : (
        <>
          <Requests requests={requests} onClose={closeRequest}
            onUpload={r => {
              const client = clients.find(c => c.id === r.clientId);
              if (client) setUploading({ client, request: r });
            }} />

          <div className="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)] lg:items-start">
            <aside className={`${selected ? 'hidden' : 'block'} overflow-hidden rounded-xl border border-[#E7EDF4] bg-white lg:block`}>
              <div className="relative border-b border-[#E7EDF4] p-3">
                <Search size={15} className="absolute left-6 top-1/2 -translate-y-1/2 text-muted-foreground" />
                <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search client" aria-label="Search client"
                  className="w-full rounded-lg border border-[#E7EDF4] py-2 pl-9 pr-3 text-sm" />
              </div>
              {shown.length === 0 ? (
                <p className="px-4 py-8 text-center text-sm text-muted-foreground">No clients match.</p>
              ) : (
                <ul className="max-h-[65vh] divide-y divide-[#F1F4F8] overflow-y-auto">
                  {shown.slice(0, LIST_LIMIT).map(c => (
                    <li key={c.id}>
                      <button type="button" onClick={() => setSelectedId(c.id)} aria-current={c.id === selectedId}
                        className={`block w-full truncate border-l-[3px] px-4 py-3 text-left text-sm font-medium ${c.id === selectedId ? 'border-[#1b365d] bg-[rgba(27,54,93,0.05)]' : 'border-transparent hover:bg-[#F9FBFD]'}`}
                        style={{ color: NAVY }}>
                        {c.name}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {shown.length > LIST_LIMIT && (
                <p className="border-t border-[#F1F4F8] px-4 py-2.5 text-xs text-muted-foreground">Showing {LIST_LIMIT} of {shown.length}. Search to find a client.</p>
              )}
            </aside>

            <section className={`${selected ? 'block' : 'hidden'} min-w-0 lg:block`}>
              {selected ? (
                <ClientDocuments key={selected.id} client={selected} onBack={() => setSelectedId(null)} onUpload={() => setUploading({ client: selected })} />
              ) : (
                <p className="rounded-xl border border-[#E7EDF4] bg-white px-4 py-16 text-center text-sm text-muted-foreground">Choose a client to see or add documents.</p>
              )}
            </section>
          </div>
        </>
      )}

      {uploading && (
        <UploadDialog target={uploading} onClose={() => setUploading(null)}
          onDone={outcome => {
            const message = OUTCOME[outcome] || OUTCOME.saved;
            if (outcome === 'manual') showError(message); else showSuccess(message);
            setSelectedId(uploading.client.id);
            setUploading(null);
            load();
          }} />
      )}
    </div>
  );
}

/** What clients asked for that was not here. */
function Requests({ requests, onUpload, onClose }: {
  requests: VaultRequest[]; onUpload: (r: VaultRequest) => void; onClose: (r: VaultRequest) => void;
}) {
  if (!requests.length) {
    return <p className="rounded-xl border border-[#E7EDF4] bg-white px-4 py-3 text-sm text-muted-foreground">No client is waiting for a document.</p>;
  }
  return (
    <section className="overflow-hidden rounded-xl border border-[#E7EDF4] bg-white">
      <h2 className="border-b border-[#E7EDF4] px-5 py-3 text-sm font-semibold" style={{ color: NAVY }}>
        Clients waiting for a document ({requests.length})
      </h2>
      <ul className="max-h-[40vh] divide-y divide-[#F1F4F8] overflow-y-auto">
        {requests.map(r => (
          <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
            <div className="min-w-0 flex-1 basis-60">
              <p className="text-sm font-semibold" style={{ color: NAVY }}>{r.clientName}</p>
              <p className="text-sm">{r.label}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">Asked {formatUploadedAt(r.createdAt)} from +{r.number}</p>
              {r.status === 'ready' && <p className="mt-0.5 text-xs text-emerald-700">Uploaded. It goes when the client next writes on WhatsApp.</p>}
              {r.status === 'open' && r.note && <p className="mt-0.5 text-xs text-orange-700">{r.note}</p>}
            </div>
            <div className="flex gap-2">
              {r.status === 'open' && <Button primary onClick={() => onUpload(r)}>Upload</Button>}
              <Button onClick={() => onClose(r)}>Remove</Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ClientDocuments({ client, onBack, onUpload }: { client: VaultClient; onBack: () => void; onUpload: () => void }) {
  const { showError, showSuccess } = useToast();
  const [documents, setDocuments] = useState<VaultDocument[] | null>(null);
  const [problem, setProblem] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = async () => {
    const result = await documentVaultAPI.getDocuments(client.id);
    if (result.success && result.data) { setDocuments(result.data); setProblem(''); }
    else setProblem(result.error || 'Could not load the documents.');
  };
  useEffect(() => { load(); }, [client.id]);
  useLiveData(['client-documents'], load);

  // By kind A–Z ("Other document" last), then newest period, then newest upload.
  const ordered = useMemo(() => DOCUMENT_TYPES.flatMap(t => (documents || [])
    .filter(d => d.docType === t.id)
    .sort((a, b) => (b.period || '').localeCompare(a.period || '') || a.title.localeCompare(b.title) || b.uploadedAt.localeCompare(a.uploadedAt))), [documents]);

  const open = async (d: VaultDocument) => {
    // Opened before the request, or the browser blocks it as a pop-up.
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    const result = await documentVaultAPI.fileUrl(d.id);
    if (!result.success || !result.data) { tab?.close(); showError(result.error || 'Could not open the document.'); return; }
    if (tab) tab.location.href = result.data.url; else window.location.href = result.data.url;
  };

  const act = async (d: VaultDocument, work: () => Promise<{ success: boolean; error?: string }>, done: string) => {
    setBusyId(d.id);
    const result = await work();
    setBusyId(null);
    if (!result.success) { showError(result.error || 'Could not save.'); return; }
    showSuccess(done);
    load();
  };

  const remove = (d: VaultDocument) => {
    if (!window.confirm(`Delete this document permanently?\n\n${client.name}: ${d.label}\n${d.fileName}\n\nIt cannot be recovered.`)) return;
    act(d, () => documentVaultAPI.remove(d.id), 'Document deleted.');
  };

  const notReady = !client.hasPan ? 'This client has no PAN on record, so WhatsApp cannot check who is asking and will not send documents. Add the PAN in Clients.'
    : !client.numberConfirmed ? 'WhatsApp is not set up for this client, so documents will not be sent. Press "WhatsApp on" for them in Client Uploads, under Upload links.'
      : '';

  return (
    <div className="overflow-hidden rounded-xl border border-[#E7EDF4] bg-white">
      <button type="button" onClick={onBack} className="flex items-center gap-1 px-5 pt-3 text-xs font-medium text-muted-foreground hover:text-foreground lg:hidden">
        <ChevronLeft size={14} /> All clients
      </button>
      <header className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
        <h2 className="min-w-0 text-base font-semibold" style={{ color: NAVY }}>{client.name}</h2>
        <Button primary onClick={onUpload}>Upload document</Button>
      </header>
      {notReady && <p className="mx-5 mb-4 rounded-lg border border-orange-200 bg-orange-50 px-3 py-2 text-xs text-orange-800">{notReady}</p>}

      {problem ? <p role="alert" className="border-t border-[#E7EDF4] px-5 py-8 text-sm text-red-700">{problem}</p>
        : !documents ? <p className="flex items-center gap-2 border-t border-[#E7EDF4] px-5 py-8 text-sm text-muted-foreground"><Loader2 size={16} className="animate-spin" /> Loading…</p>
          : ordered.length === 0 ? <p className="border-t border-[#E7EDF4] px-5 py-10 text-center text-sm text-muted-foreground">No documents yet.</p>
            : (
              <ul className="divide-y divide-[#F1F4F8] border-t border-[#E7EDF4]">
                {ordered.map(d => (
                  <li key={d.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
                    <div className="min-w-0 flex-1 basis-60">
                      <p className="text-sm font-semibold" style={{ color: NAVY }}>{d.label}</p>
                      <p className="truncate text-xs text-muted-foreground" title={d.fileName}>{d.fileName}{d.sizeBytes ? `, ${formatBytes(d.sizeBytes)}` : ''}</p>
                      <p className="text-xs text-muted-foreground">Added {formatUploadedAt(d.uploadedAt)}{d.uploadedByName ? ` by ${d.uploadedByName}` : ''}</p>
                    </div>
                    <label className="flex items-center gap-2 text-xs">
                      <input type="checkbox" checked={d.share} disabled={busyId === d.id}
                        onChange={() => act(d, () => documentVaultAPI.setShare(d.id, !d.share), d.share ? 'WhatsApp will not send this document.' : 'The client can get this on WhatsApp.')} />
                      Client can get it on WhatsApp
                    </label>
                    <div className="flex gap-2">
                      <Button onClick={() => open(d)}>View</Button>
                      <Button onClick={() => remove(d)} disabled={busyId === d.id}>Delete</Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
    </div>
  );
}

function UploadDialog({ target, onClose, onDone }: {
  target: UploadTarget; onClose: () => void; onDone: (outcome: string) => void;
}) {
  const { client, request } = target;
  const [docType, setDocType] = useState(request?.docType || '');
  const [period, setPeriod] = useState(request?.period || '');
  const [title, setTitle] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [share, setShare] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);

  const kind = periodKind(docType);
  const options = kind === 'year' ? yearOptions() : kind === 'month' ? monthOptions() : [];
  // A request can be for a period older than the list.
  if (period && kind !== 'none' && !options.some(o => o.value === period)) options.push({ value: period, label: period });
  const complete = Boolean(docType && file && (kind === 'none' || period) && (docType !== 'other' || title.trim()));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file || !complete || busy) return;
    const bad = documentFileProblem(file);
    if (bad) { setProblem(bad); return; }
    setProblem('');
    setBusy(true);
    const result = await documentVaultAPI.upload(file, {
      clientId: client.id, docType, period: kind === 'none' ? null : period, title: title.trim(), share, requestId: request?.id,
    });
    setBusy(false);
    if (result.success) onDone(result.data?.outcome || 'saved');
    else setProblem(result.error || 'The upload failed. Please try again.');
  };

  const field = 'w-full rounded-lg border border-[#E7EDF4] bg-white py-2 pl-3 text-sm';
  return (
    <dialog ref={dialog} aria-labelledby="vault-upload-title" onClose={onClose} onCancel={e => { if (busy) e.preventDefault(); }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl bg-white p-0 shadow-xl backdrop:bg-black/40">
      <form onSubmit={save}>
        <div className="flex items-start justify-between gap-3 border-b border-[#F1F4F8] px-5 py-4">
          <div className="min-w-0">
            <h2 id="vault-upload-title" className="text-sm font-semibold" style={{ color: NAVY }}>Upload a document for {client.name}</h2>
            {request && <p className="mt-0.5 text-xs text-muted-foreground">They asked for: {request.label}</p>}
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="rounded-full p-1 hover:bg-[#F4F6F9]"><X size={18} /></button>
        </div>
        <div className="space-y-4 px-5 py-4">
          <label className="block text-xs font-medium">
            <span className="mb-1 block">Kind of document</span>
            <InsetSelect required value={docType} onChange={e => { setDocType(e.target.value); if (periodKind(e.target.value) !== kind) setPeriod(''); }} className={field}>
              <option value="" disabled>Choose</option>
              {DOCUMENT_TYPES.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
            </InsetSelect>
          </label>
          {kind !== 'none' && (
            <label className="block text-xs font-medium">
              <span className="mb-1 block">{kind === 'year' ? 'Financial year' : 'Month'}</span>
              <InsetSelect required value={period} onChange={e => setPeriod(e.target.value)} className={field}>
                <option value="" disabled>Choose</option>
                {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </InsetSelect>
              {kind === 'month' && <span className="mt-1 block font-normal text-muted-foreground">For a quarterly return, choose the last month of the quarter.</span>}
            </label>
          )}
          {docType === 'other' && (
            <label className="block text-xs font-medium">
              <span className="mb-1 block">Name (the client sees this)</span>
              <input required value={title} onChange={e => setTitle(e.target.value)} maxLength={100} placeholder="e.g. Udyam certificate" className={`${field} pr-3`} />
            </label>
          )}
          <label className="block text-xs font-medium">
            <span className="mb-1 block">File (PDF, Word, Excel, JPG or PNG)</span>
            <input required type="file" accept={DOCUMENT_ACCEPT} onChange={e => { setFile(e.target.files?.[0] || null); setProblem(''); }} className="block w-full text-sm" />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={share} onChange={e => setShare(e.target.checked)} />
            Client can get it on WhatsApp
          </label>
          {share && (
            <p className="rounded-lg bg-[#F4F6F9] px-3 py-2 text-xs text-muted-foreground">
              If the client is waiting for this document, WhatsApp sends it as soon as you save. Check that the file belongs to {client.name}.
            </p>
          )}
          {problem && <p role="alert" className="text-sm text-red-700">{problem}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-[#F1F4F8] px-5 py-3">
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button primary submit disabled={!complete || busy}>{busy ? 'Uploading…' : 'Save document'}</Button>
        </div>
      </form>
    </dialog>
  );
}

function Button({ children, onClick, disabled, primary, submit }: {
  children: React.ReactNode; onClick?: () => void; disabled?: boolean; primary?: boolean; submit?: boolean;
}) {
  return (
    <button type={submit ? 'submit' : 'button'} onClick={onClick} disabled={disabled}
      className={`rounded-full px-4 py-2 text-xs font-semibold transition-colors disabled:opacity-50 ${primary ? 'bg-[#1b365d] text-white hover:bg-[#142a4a]' : 'border border-[#E7EDF4] bg-white hover:bg-[#F4F6F9]'}`}
      style={primary ? undefined : { color: NAVY }}>
      {children}
    </button>
  );
}
