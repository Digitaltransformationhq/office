import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import { clientUploadsAPI, type ClientUploadFile, type ClientUploadPeriod } from '../services/api';
import { useLiveData } from '../hooks/useLiveData';
import { ClientUploadFileList } from './ClientUploadFileList';
import { periodLabelLong, periodStatusLabel, periodStatusColor } from '../utils/clientUploads';

const NAVY = '#1b365d';

/**
 * What the client has sent through their upload link, shown on a task.
 *
 * Tasks carry no month, so every month the client has sent appears, newest
 * first, with the latest open. Files pinned to this task are listed on their
 * own at the top.
 */
export function TaskClientUploads({ clientName, taskId }: { clientName: string; taskId: string }) {
  const [uploads, setUploads] = useState<ClientUploadFile[]>([]);
  const [periods, setPeriods] = useState<ClientUploadPeriod[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [openPeriod, setOpenPeriod] = useState<string | null>(null);

  const load = async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    const result = await clientUploadsAPI.getForClient(clientName);
    if (result.success && result.data) {
      setUploads(result.data.uploads);
      setPeriods(result.data.periods);
      setFailed(false);
    } else if (!silent) {
      setFailed(true);
    }
    if (!silent) setLoading(false);
  };

  useEffect(() => { setOpenPeriod(null); load(); }, [clientName]);
  useLiveData(['client-uploads'], () => load({ silent: true }));

  const months = useMemo(() => [...new Set(uploads.map(u => u.period))].sort().reverse(), [uploads]);
  const pinned = uploads.filter(u => u.taskId === taskId);
  const shownPeriod = openPeriod ?? months[0] ?? null;

  const replace = (file: ClientUploadFile) => setUploads(list => list.map(u => (u.id === file.id ? file : u)));

  return (
    <>
      <p className="mb-2 mt-5 text-[0.62rem] font-semibold uppercase tracking-[0.1em] text-muted-foreground">Client uploads</p>
      <div className="overflow-hidden rounded-xl border border-[#E7EDF4]">
        {loading ? (
          <p className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground"><Loader2 size={14} className="animate-spin" /> Loading…</p>
        ) : failed ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">Could not load the client's uploads.</p>
        ) : months.length === 0 ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            This client has not uploaded anything. Create their upload link in Client Uploads → Upload links.
          </p>
        ) : (
          <div className="divide-y divide-[#F1F4F8]">
            {pinned.length > 0 && (
              <div className="bg-[#FBFCFE]">
                <p className="px-4 pt-3 text-sm font-semibold" style={{ color: NAVY }}>Pinned to this task ({pinned.length})</p>
                <ClientUploadFileList files={pinned} onChanged={replace} taskId={taskId} />
              </div>
            )}
            {months.map(period => {
              const files = uploads.filter(u => u.period === period);
              const status = periods.find(p => p.period === period)?.status || 'open';
              const newCount = files.filter(f => f.status === 'New').length;
              const isOpen = shownPeriod === period;
              return (
                <div key={period}>
                  <button type="button" onClick={() => setOpenPeriod(isOpen ? '' : period)}
                    className="flex w-full flex-wrap items-center gap-2 px-4 py-2.5 text-left hover:bg-[#F9FBFD]">
                    <span className="flex-1 text-sm font-semibold" style={{ color: NAVY }}>
                      {periodLabelLong(period)} <span className="font-normal text-muted-foreground">· {files.length} {files.length === 1 ? 'file' : 'files'}</span>
                    </span>
                    {newCount > 0 && <span className="rounded-full bg-[#1b365d] px-2 py-0.5 text-[0.65rem] font-semibold text-white">{newCount} new</span>}
                    <span className={`rounded-md border px-1.5 py-0.5 text-[0.65rem] font-medium ${periodStatusColor(period, status)}`}>
                      {periodStatusLabel(period, status)}
                    </span>
                    <ChevronDown size={15} className={`text-muted-foreground transition-transform ${isOpen ? 'rotate-180' : ''}`} />
                  </button>
                  {isOpen && (
                    <div className="border-t border-[#F1F4F8] bg-[#FBFCFE]">
                      <ClientUploadFileList files={files} onChanged={replace} taskId={taskId} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
