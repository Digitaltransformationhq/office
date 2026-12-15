import React from 'react';
import { Eye, LogOut } from 'lucide-react';

/** Shown across the top of every screen while an admin is in a member's account. */
export function ViewingAsBanner({ name, onReturn }: { name: string; onReturn: () => void }) {
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 bg-[#f0b429] px-4 py-2 text-sm text-[#1b365d]">
      <span className="flex min-w-0 items-center gap-2 font-medium" role="status">
        <Eye size={16} className="shrink-0" />
        Viewing as {name}. Changes you make are saved under their name.
      </span>
      <button
        onClick={onReturn}
        className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[#1b365d] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#142a4a]"
      >
        <LogOut size={13} /> Return to admin
      </button>
    </div>
  );
}
