import React, { useEffect, useRef, useState } from 'react';
import { FileWarning, Loader2, Minus, Plus } from 'lucide-react';

// The legacy build carries polyfills for older Android WebViews.
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

const MAX_PAGES = 50;
const MIN_ZOOM = 1;
const MAX_ZOOM = 5;
const STEP = 1.5;
/** Most pixels one page is drawn with, so a zoomed page doesn't run the phone out of memory. */
const MAX_CANVAS_PIXELS = 6_000_000;

const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/**
 * Draws a PDF's pages as images, one under another, for browsers with no PDF
 * viewer of their own. Zoom by pinching with two fingers or with the − / +
 * buttons; at 100% a page fits the width of the box. While zooming the pages
 * are stretched at once, then the pages on screen are redrawn sharp; the rest
 * stay at normal sharpness, which keeps memory in check on long files.
 * pdf.js is loaded only when this is first shown.
 */
export function PdfPages({ data }: { data: ArrayBuffer }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [pageCount, setPageCount] = useState(0);
  const [pdf, setPdf] = useState<any>(null);
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(1);           // the zoom shown right now, also mid-pinch
  const fitWidthRef = useRef(0);       // a page's width at 100%
  const canvasesRef = useRef<HTMLCanvasElement[]>([]);
  const [scrollTick, setScrollTick] = useState(0); // redraw what scrolled into view

  // Open the document.
  useEffect(() => {
    let cancelled = false;
    let task: { destroy: () => Promise<void> } | null = null;
    setStatus('loading');
    setPdf(null);
    setZoom(1);
    zoomRef.current = 1;
    (async () => {
      try {
        const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
        // pdf.js takes ownership of the buffer, so hand it a copy.
        const loading = pdfjs.getDocument({ data: data.slice(0) });
        task = loading;
        const doc = await loading.promise;
        if (cancelled) return;
        setPageCount(doc.numPages);
        setPdf(doc);
      } catch (error) {
        console.error('PDF preview failed', error);
        if (!cancelled) setStatus('failed');
      }
    })();
    return () => { cancelled = true; task?.destroy(); };
  }, [data]);

  // Draw the pages: those on screen at the current zoom, the rest at 100%.
  // A redrawn page replaces the old one only once it is drawn, so nothing flickers.
  useEffect(() => {
    const box = boxRef.current;
    const scroller = scrollRef.current;
    if (!pdf || !box || !scroller) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        if (!fitWidthRef.current) fitWidthRef.current = Math.max(200, scroller.clientWidth - 24);
        const cssWidth = fitWidthRef.current * zoom;
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        const view = scroller.getBoundingClientRect();
        const onScreen = (c?: HTMLCanvasElement) => {
          if (!c) return false;
          const r = c.getBoundingClientRect();
          return r.bottom > view.top - view.height && r.top < view.bottom + view.height;
        };
        for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES); n++) {
          const old = canvasesRef.current[n - 1];
          const page = await pdf.getPage(n);
          if (cancelled) return;
          const base = page.getViewport({ scale: 1 });
          const wanted = (onScreen(old) ? cssWidth : fitWidthRef.current) * ratio;
          const pixelWidth = Math.floor(Math.min(wanted, Math.sqrt(MAX_CANVAS_PIXELS * base.width / base.height)));
          if (old && Math.abs(old.width - pixelWidth) <= 1) continue;
          const viewport = page.getViewport({ scale: pixelWidth / base.width });
          const canvas = document.createElement('canvas');
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          canvas.className = 'mx-auto mb-3 block rounded bg-white shadow';
          canvas.style.width = `${fitWidthRef.current * zoomRef.current}px`;
          await page.render({ canvasContext: canvas.getContext('2d')!, viewport }).promise;
          if (cancelled) return;
          if (old) old.replaceWith(canvas); else box.appendChild(canvas);
          canvasesRef.current[n - 1] = canvas;
          if (n === 1) setStatus('ready');
        }
        setStatus('ready');
      } catch (error) {
        if (cancelled) return;
        console.error('PDF preview failed', error);
        setStatus('failed');
      }
    }, canvasesRef.current.length ? 200 : 0);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [pdf, zoom, scrollTick]);

  // When scrolling stops, sharpen the pages that came into view.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let timer = 0;
    const onScroll = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { if (zoomRef.current > 1) setScrollTick(t => t + 1); }, 250);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => { window.clearTimeout(timer); scroller.removeEventListener('scroll', onScroll); };
  }, []);

  // Forget the drawn pages when the document changes.
  useEffect(() => () => {
    canvasesRef.current = [];
    fitWidthRef.current = 0;
    boxRef.current?.replaceChildren();
  }, [data]);

  /** Show `next` zoom at once, keeping the point (x, y) of the box where it is. */
  const applyZoom = (next: number, x?: number, y?: number) => {
    const scroller = scrollRef.current;
    const prev = zoomRef.current;
    next = clampZoom(next);
    if (!scroller || next === prev) return next;
    const px = x ?? scroller.clientWidth / 2;
    const py = y ?? scroller.clientHeight / 2;
    const contentX = scroller.scrollLeft + px;
    const contentY = scroller.scrollTop + py;
    zoomRef.current = next;
    const width = `${fitWidthRef.current * next}px`;
    canvasesRef.current.forEach(c => { c.style.width = width; });
    const k = next / prev;
    scroller.scrollLeft = contentX * k - px;
    scroller.scrollTop = contentY * k - py;
    return next;
  };

  const zoomTo = (next: number) => setZoom(applyZoom(next));

  // Pinch with two fingers. Listeners are added by hand: a pinch must cancel
  // the browser's own handling, which React's passive touch listeners cannot.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let startDistance = 0;
    let startZoom = 1;
    const distance = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      startDistance = distance(e.touches);
      startZoom = zoomRef.current;
    };
    const onMove = (e: TouchEvent) => {
      if (e.touches.length !== 2 || !startDistance) return;
      e.preventDefault();
      const rect = scroller.getBoundingClientRect();
      const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left;
      const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2 - rect.top;
      applyZoom(startZoom * (distance(e.touches) / startDistance), midX, midY);
    };
    const onEnd = (e: TouchEvent) => {
      if (!startDistance || e.touches.length >= 2) return;
      startDistance = 0;
      setZoom(zoomRef.current);
    };
    scroller.addEventListener('touchstart', onStart, { passive: true });
    scroller.addEventListener('touchmove', onMove, { passive: false });
    scroller.addEventListener('touchend', onEnd);
    scroller.addEventListener('touchcancel', onEnd);
    return () => {
      scroller.removeEventListener('touchstart', onStart);
      scroller.removeEventListener('touchmove', onMove);
      scroller.removeEventListener('touchend', onEnd);
      scroller.removeEventListener('touchcancel', onEnd);
    };
  }, []);

  return (
    <div className="relative h-full">
      <div ref={scrollRef} className="h-full overflow-auto p-3" style={{ touchAction: 'pan-x pan-y' }}>
        <div ref={boxRef} className="min-w-full" style={{ width: 'max-content' }} />
        {status === 'ready' && pageCount > MAX_PAGES && (
          <p className="pb-14 text-center text-xs text-muted-foreground">
            Showing the first {MAX_PAGES} of {pageCount} pages. Download the file to see the rest.
          </p>
        )}
        <div className="h-12" />
      </div>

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

      {status === 'ready' && (
        <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-[#1b365d]/90 p-1 text-white shadow-lg">
          <ZoomButton label="Zoom out" onClick={() => zoomTo(zoom / STEP)} disabled={zoom <= MIN_ZOOM}><Minus size={16} /></ZoomButton>
          <button type="button" onClick={() => zoomTo(1)} title="Fit to width" aria-label="Fit to width"
            className="min-w-[56px] rounded-full px-2 py-1.5 text-xs font-semibold tabular-nums hover:bg-white/15">
            {Math.round(zoom * 100)}%
          </button>
          <ZoomButton label="Zoom in" onClick={() => zoomTo(zoom * STEP)} disabled={zoom >= MAX_ZOOM}><Plus size={16} /></ZoomButton>
        </div>
      )}
    </div>
  );
}

function ZoomButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} title={label} aria-label={label}
      className="flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/15 disabled:opacity-40">
      {children}
    </button>
  );
}
