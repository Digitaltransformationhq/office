import React, { useEffect, useState } from 'react';
import { Eye, LogOut } from 'lucide-react';
import { VIEW_ONLY_EVENT, VIEW_ONLY_MESSAGE } from '../utils/session';

/** Shown across the top of every screen while an admin views a member's account. */
export function ViewingAsBanner({ name, onReturn }: { name: string; onReturn: () => void }) {
  const [blocked, setBlocked] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const onBlocked = () => {
      setBlocked(true);
      clearTimeout(timer);
      timer = setTimeout(() => setBlocked(false), 5000);
    };
    window.addEventListener(VIEW_ONLY_EVENT, onBlocked);
    return () => { clearTimeout(timer); window.removeEventListener(VIEW_ONLY_EVENT, onBlocked); };
  }, []);

  return (
    <div
      className={`flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2 text-sm ${
        blocked ? 'bg-[#c0392b] text-white' : 'bg-[#f0b429] text-[#1b365d]'
      }`}
    >
      <span className="flex min-w-0 items-center gap-2 font-medium" role="status">
        <Eye size={16} className="shrink-0" />
        {blocked ? VIEW_ONLY_MESSAGE : `Viewing as ${name} (view only)`}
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
