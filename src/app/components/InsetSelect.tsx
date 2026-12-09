import React from 'react';
import { ChevronDown } from 'lucide-react';

/**
 * A native select with the platform's chevron: the browser arrow hidden, ours
 * set 12px in from the right edge, as in the client and task forms
 * (clientModalUI's SelectField). The native arrow sits against the edge.
 */
export function InsetSelect({ className = '', wrapperClassName = '', ...props }:
  React.SelectHTMLAttributes<HTMLSelectElement> & { wrapperClassName?: string }) {
  return (
    <div className={`relative ${wrapperClassName}`}>
      <select {...props} className={`w-full appearance-none pr-9 ${className}`} />
      <ChevronDown size={16} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
    </div>
  );
}
