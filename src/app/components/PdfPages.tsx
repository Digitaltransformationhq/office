import React, { useEffect, useRef, useState } from 'react';
import { FileWarning, Loader2 } from 'lucide-react';

// The legacy build carries polyfills for older Android WebViews.
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

const MAX_PAGES = 50;

/**
 * Draws a PDF's pages as images, one under another, scaled to the width of
 * the box, for browsers with no PDF viewer of their own. pdf.js is loaded only
 * when this is first shown.
 */
export function PdfPages({ data }: { data: ArrayBuffer }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [pageCount, setPageCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let task: { destroy: () => Promise<void> } | null = null;
    const box = boxRef.current;
    if (!box) return;
    box.replaceChildren();
    setStatus('loading');

    (async () => {
      try {
        const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
        // pdf.js takes ownership of the buffer, so hand it a copy.
        const loading = pdfjs.getDocument({ data: data.slice(0) });
        task = loading;
        const pdf = await loading.promise;
        if (cancelled) return;
        setPageCount(pdf.numPages);

        const width = Math.max(200, box.clientWidth - 24);
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES); n++) {
          const page = await pdf.getPage(n);
          if (cancelled) return;
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: (width / base.width) * ratio });
          const canvas = document.createElement('canvas');
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          canvas.style.width = `${Math.floor(viewport.width / ratio)}px`;
          canvas.className = 'mx-auto mb-3 block max-w-full rounded bg-white shadow';
          box.appendChild(canvas);
          await page.render({ canvasContext: canvas.getContext('2d')!, viewport }).promise;
          if (n === 1 && !cancelled) setStatus('ready');
        }
        if (!cancelled) setStatus('ready');
      } catch (error) {
        console.error('PDF preview failed', error);
        if (!cancelled) setStatus('failed');
      }
    })();

    return () => { cancelled = true; task?.destroy(); };
  }, [data]);

  return (
    <div className="relative h-full overflow-auto p-3">
      <div ref={boxRef} />
      {status === 'loading' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <Loader2 size={28} className="animate-spin text-muted-foreground" />
          <p className="mt-2 text-sm text-muted-foreground">Opening PDF…</p>
        </div>
      )}
      {status === 'failed' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center">
          <FileWarning size={32} className="text-red-500" />
          <p className="mt-2 text-sm font-semibold text-red-700">This PDF could not be shown here. Use Download to open it.</p>
        </div>
      )}
      {status === 'ready' && pageCount > MAX_PAGES && (
        <p className="pb-2 text-center text-xs text-muted-foreground">
          Showing the first {MAX_PAGES} of {pageCount} pages. Download the file to see the rest.
        </p>
      )}
    </div>
  );
}
