import React, { useState } from 'react';
import { usersAPI } from '../services/api';
import type { SessionUser } from '../utils/session';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';

/** Asks for the admin's own password, then opens the member's account. */
export function OpenAccountModal({ member, onClose, onOpened }: {
  member: { id: string; name: string };
  onClose: () => void;
  onOpened: (member: SessionUser) => void;
}) {
  const [password, setPassword] = useState('');
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (opening || !password) return;
    setOpening(true);
    setError('');
    try {
      const response = await usersAPI.openAccount(member.id, password);
      if (response.success && response.data) {
        onOpened(response.data);
        return;
      }
      setError(response.error || 'Could not open this account');
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    }
    setPassword('');
    setOpening(false);
  };

  return (
    <Dialog open onOpenChange={open => { if (!open && !opening) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Open {member.name}'s account?</DialogTitle>
          <DialogDescription>
            You will see what {member.name} sees and can make changes. Changes are saved under{' '}
            {member.name}'s name. Their password stays the same, and opening the account is
            recorded in Login History.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <div>
            <label htmlFor="open-account-password" className="mb-1 block text-sm font-medium">Your admin password</label>
            <input id="open-account-password" type="password" autoComplete="current-password" required autoFocus
              value={password} onChange={e => setPassword(e.target.value)} disabled={opening}
              className="w-full rounded-lg border border-[#E7EDF4] px-3 py-2" />
            {error && <p role="alert" className="mt-1.5 text-sm text-[#c0392b]">{error}</p>}
          </div>
          <div className="flex justify-end gap-3">
            <button type="button" disabled={opening} onClick={onClose}
              className="rounded-full border px-4 py-2 text-sm disabled:opacity-50">Cancel</button>
            <button type="submit" disabled={opening || !password}
              className="rounded-full bg-[#1b365d] px-4 py-2 text-sm text-white disabled:opacity-50">
              {opening ? 'Opening…' : 'Open account'}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
