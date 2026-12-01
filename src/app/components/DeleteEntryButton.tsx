import React, { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { useToast } from './Toast';

/**
 * Bin icon for removing a register entry made by mistake. The first click only
 * asks; the entry is deleted on the second, so a stray click cannot remove one.
 */
export function DeleteEntryButton({ label, onDelete }: {
  label: string;
  /** Deletes the entry; throw to report a failure. */
  onDelete: () => Promise<void>;
}) {
  const { showError } = useToast();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!confirming) {
    return (
      <button type="button" onClick={() => setConfirming(true)} aria-label={label} title={label} className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-red-50 hover:text-red-600">
        <Trash2 size={14} />
      </button>
    );
  }

  const confirm = async () => {
    setBusy(true);
    try {
      await onDelete();
    } catch (caught) {
      showError(caught instanceof Error ? caught.message : 'Could not delete the entry.');
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <button type="button" disabled={busy} onClick={confirm} className="rounded-md bg-red-600 px-2 py-1 text-[0.7rem] font-semibold text-white hover:bg-red-700 disabled:opacity-60">{busy ? 'Deleting…' : 'Delete'}</button>
      <button type="button" disabled={busy} onClick={() => setConfirming(false)} className="text-[0.7rem] text-muted-foreground hover:underline disabled:opacity-60">Cancel</button>
    </span>
  );
}
