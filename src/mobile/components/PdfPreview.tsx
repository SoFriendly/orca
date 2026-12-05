import { useEffect, useRef, useState } from "react";
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from "lucide-react";

GlobalWorkerOptions.workerSrc = workerUrl;

export default function PdfPreview({ base64 }: { base64: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [zoomed, setZoomed] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const task = getDocument({ data: Uint8Array.from(atob(base64), c => c.charCodeAt(0)) });
    task.promise.then(doc => { if (active) setPdf(doc); })
      .catch(err => { if (active) setError(String(err)); });
    return () => { active = false; void task.destroy(); };
  }, [base64]);

  useEffect(() => {
    const el = canvas.current;
    if (!el || !pdf) return;
    let active = true;
    let render: RenderTask | undefined;
    pdf.getPage(page).then(async sheet => {
      if (!active) return;
      const size = sheet.getViewport({ scale: 1 });
      const width = Math.min(2200, Math.max(800, el.clientWidth * window.devicePixelRatio));
      const viewport = sheet.getViewport({ scale: width / Math.max(size.width, size.height) });
      el.width = viewport.width;
      el.height = viewport.height;
      render = sheet.render({ canvas: el, viewport });
      await render.promise;
    }).catch(err => { if (active) setError(String(err)); });
    return () => { active = false; render?.cancel(); };
  }, [pdf, page, zoomed]);

  if (error) return <p role="alert" className="p-4 text-sm text-destructive">{error}</p>;
  return (
    <div className="flex min-h-full flex-col items-center gap-2 p-2">
      {pdf ? (
        <>
          <div className="sticky top-0 z-10 flex items-center rounded-lg bg-card px-1 text-sm shadow">
            <button type="button" aria-label="Previous page" disabled={page === 1} className="p-3 disabled:opacity-30" onClick={() => setPage(page - 1)}><ChevronLeft size={18} /></button>
            <span aria-live="polite">Page {page} of {pdf.numPages}</span>
            <button type="button" aria-label="Next page" disabled={page === pdf.numPages} className="p-3 disabled:opacity-30" onClick={() => setPage(page + 1)}><ChevronRight size={18} /></button>
            <button type="button" aria-label={zoomed ? "Fit page" : "Zoom in"} className="p-3" onClick={() => setZoomed(!zoomed)}>{zoomed ? <ZoomOut size={18} /> : <ZoomIn size={18} />}</button>
          </div>
          <canvas ref={canvas} aria-label={`PDF page ${page}`} className={zoomed ? "h-auto w-[200%] max-w-none self-start bg-white" : "h-auto w-full bg-white"} />
        </>
      ) : <p role="status">Loading PDF…</p>}
    </div>
  );
}
