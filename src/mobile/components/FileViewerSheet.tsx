import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Check,
  Code2,
  Copy,
  ExternalLink,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Loader2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { isImageFilePath } from "@/lib/fileLinks";
import { cn } from "@/lib/utils";
import { useConnectionStore } from "../stores/connectionStore";
import { haptics, writeClipboard } from "../lib/platform";
import { MButton, Sheet } from "./ui";

const PdfPreview = lazy(() => import("./PdfPreview"));

export interface MobileFileTarget {
  path: string;
  line?: number;
  endLine?: number;
  column?: number;
}

export interface MobileInlineImage {
  dataUrl: string;
  title?: string;
  width?: number;
  height?: number;
}

interface Base64FileResult {
  mime: string;
  base64: string;
  size: number;
}

function basename(path: string): string {
  const clean = path.replace(/\/+$/, "");
  const parts = clean.split("/");
  return parts[parts.length - 1] || path;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isMarkdownPath(path: string): boolean {
  return /\.(md|mdx|markdown)$/i.test(path);
}

/**
 * Full-height sheet for viewing a file linked in the terminal (code, markdown,
 * or image) with line-number jump/highlight and Open-on-Desktop action.
 */
export function FileViewerSheet({
  file,
  onClose,
}: {
  file: MobileFileTarget | null;
  onClose: () => void;
}) {
  const invoke = useConnectionStore((s) => s.invoke);
  const activeProject = useConnectionStore((s) => s.activeProject);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [pdfData, setPdfData] = useState<string | null>(null);
  const [imageData, setImageData] = useState<{ url: string; size: number } | null>(null);
  const [mdMode, setMdMode] = useState<"rendered" | "raw">("rendered");
  const [zoomed, setZoomed] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedContent, setCopiedContent] = useState(false);
  const [openingDesktop, setOpeningDesktop] = useState(false);
  const [openedDesktop, setOpenedDesktop] = useState(false);

  const targetLineRef = useRef<HTMLDivElement | null>(null);

  const isImage = file ? isImageFilePath(file.path) : false;
  const isMarkdown = file ? isMarkdownPath(file.path) : false;

  useEffect(() => {
    if (!file) return;
    if (document.activeElement instanceof HTMLTextAreaElement) document.activeElement.blur();
    let cancelled = false;
    setLoading(true);
    setError(null);
    setText(null);
    setImageData(null);
    setPdfData(null);
    setZoomed(false);
    setOpenedDesktop(false);
    setMdMode(file.line ? "raw" : "rendered");

    const load = async () => {
      try {
        const pdf = /\.pdf$/i.test(file.path);
        if (pdf || isImageFilePath(file.path)) {
          const res = await invoke<Base64FileResult>("read_file_base64", { path: file.path });
          if (cancelled) return;
          if (pdf) {
            setPdfData(res.base64);
            return;
          }
          setImageData({
            url: `data:${res.mime};base64,${res.base64}`,
            size: res.size,
          });
        } else {
          const content = await invoke<string>("read_text_file", { path: file.path });
          if (cancelled) return;
          setText(content);
        }
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    load();
    return () => {
      cancelled = true;
    };
  }, [file, invoke]);

  const lines = useMemo(() => (text !== null ? text.split(/\r?\n/) : []), [text]);

  useEffect(() => {
    if (!file?.line || loading || text === null) return;
    if (isMarkdown && mdMode === "rendered") return;
    const raf = requestAnimationFrame(() => {
      targetLineRef.current?.scrollIntoView({ block: "center", behavior: "instant" });
    });
    return () => cancelAnimationFrame(raf);
  }, [file?.line, loading, text, isMarkdown, mdMode]);

  const displayPath = useMemo(() => {
    if (!file) return "";
    const projPath = activeProject?.path;
    if (projPath && file.path.startsWith(projPath + "/")) {
      return file.path.slice(projPath.length + 1);
    }
    return file.path;
  }, [file, activeProject?.path]);

  const lineBadge = useMemo(() => {
    if (!file?.line) return null;
    if (file.endLine && file.endLine > file.line) return `L${file.line}–${file.endLine}`;
    return file.column ? `L${file.line}:${file.column}` : `L${file.line}`;
  }, [file]);

  const copyPath = () => {
    if (!file) return;
    writeClipboard(file.path).catch(() => {});
    haptics.selection();
    setCopiedPath(true);
    setTimeout(() => setCopiedPath(false), 1600);
  };

  const copyContent = () => {
    if (text === null) return;
    writeClipboard(text).catch(() => {});
    haptics.selection();
    setCopiedContent(true);
    setTimeout(() => setCopiedContent(false), 1600);
  };

  const openOnDesktop = async () => {
    if (!file || openingDesktop) return;
    setOpeningDesktop(true);
    haptics.selection();
    try {
      if (/\.pdf$/i.test(file.path) || isImageFilePath(file.path)) {
        await invoke("open_in_finder", { path: file.path });
      } else {
        await invoke("open_file_in_editor", {
          path: file.path,
          line: file.line ?? null,
          column: file.column ?? null,
        });
      }
      setOpenedDesktop(true);
      setTimeout(() => setOpenedDesktop(false), 1800);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpeningDesktop(false);
    }
  };

  const rangeStart = file?.line ?? 0;
  const rangeEnd = file?.endLine ?? rangeStart;

  return (
    <Sheet
      open={Boolean(file)}
      onClose={onClose}
      title={file ? basename(file.path) : ""}
      icon={
        isImage ? (
          <ImageIcon className="size-4 text-primary" />
        ) : isMarkdown ? (
          <FileText className="size-4 text-primary" />
        ) : (
          <FileCode2 className="size-4 text-primary" />
        )
      }
      full
      flush
    >
      {file && (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Path + quick actions */}
          <div className="shrink-0 space-y-2 border-b border-border/60 px-4 pb-3">
            <div className="flex items-center gap-2">
              <p className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                {displayPath}
              </p>
              {lineBadge && (
                <span className="shrink-0 rounded-full bg-primary/15 px-2 py-0.5 font-mono text-[11px] font-medium text-primary">
                  {lineBadge}
                </span>
              )}
              {imageData && (
                <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">
                  {formatBytes(imageData.size)}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <MButton
                variant="secondary"
                size="sm"
                onClick={openOnDesktop}
                loading={openingDesktop}
                icon={
                  openedDesktop ? (
                    <Check className="size-3.5 text-emerald-500" />
                  ) : (
                    <ExternalLink className="size-3.5" />
                  )
                }
              >
                {openedDesktop ? "Opened" : "Open on Desktop"}
              </MButton>
              <MButton
                variant="outline"
                size="sm"
                onClick={copyPath}
                icon={
                  copiedPath ? (
                    <Check className="size-3.5 text-emerald-500" />
                  ) : (
                    <Copy className="size-3.5" />
                  )
                }
              >
                {copiedPath ? "Copied Path" : "Copy Path"}
              </MButton>
              {text !== null && (
                <MButton
                  variant="outline"
                  size="sm"
                  onClick={copyContent}
                  icon={
                    copiedContent ? (
                      <Check className="size-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="size-3.5" />
                    )
                  }
                >
                  {copiedContent ? "Copied" : "Copy"}
                </MButton>
              )}
              {isMarkdown && text !== null && (
                <MButton
                  variant="outline"
                  size="sm"
                  onClick={() => setMdMode((m) => (m === "rendered" ? "raw" : "rendered"))}
                  icon={mdMode === "rendered" ? <Code2 className="size-3.5" /> : <FileText className="size-3.5" />}
                >
                  {mdMode === "rendered" ? "Source" : "Preview"}
                </MButton>
              )}
              {imageData && (
                <MButton
                  variant="outline"
                  size="sm"
                  onClick={() => setZoomed((z) => !z)}
                  icon={zoomed ? <ZoomOut className="size-3.5" /> : <ZoomIn className="size-3.5" />}
                >
                  {zoomed ? "Fit" : "Zoom"}
                </MButton>
              )}
            </div>
          </div>

          {/* Body */}
          <div className="min-h-0 flex-1 overflow-auto overscroll-contain">
            {loading ? (
              <div className="flex h-48 items-center justify-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                Loading file…
              </div>
            ) : error ? (
              <div className="p-5">
                <div className="rounded-2xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
                  {error}
                </div>
              </div>
            ) : pdfData ? (
              <Suspense fallback={<p className="p-4">Loading PDF…</p>}>
                <PdfPreview base64={pdfData} />
              </Suspense>
            ) : imageData ? (
              <div
                className={cn(
                  "flex min-h-full items-center justify-center p-4",
                  zoomed && "items-start justify-start",
                )}
                onClick={() => setZoomed((z) => !z)}
              >
                <img
                  src={imageData.url}
                  alt={basename(file.path)}
                  className={cn(
                    "rounded-xl border border-border/50 bg-black/20 shadow-sm",
                    zoomed ? "max-w-none" : "max-h-[70vh] max-w-full object-contain",
                  )}
                />
              </div>
            ) : isMarkdown && mdMode === "rendered" && text !== null ? (
              <div className="prose prose-sm dark:prose-invert max-w-none p-5 pb-10">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
              </div>
            ) : text !== null ? (
              <div className="selectable min-w-full py-2 pb-10 font-mono text-[12px] leading-[1.55]">
                {lines.map((lineText, idx) => {
                  const num = idx + 1;
                  const highlighted = rangeStart > 0 && num >= rangeStart && num <= rangeEnd;
                  return (
                    <div
                      key={num}
                      ref={num === rangeStart ? targetLineRef : undefined}
                      className={cn(
                        "flex min-w-max px-3",
                        highlighted && "bg-primary/15",
                      )}
                    >
                      <span
                        className={cn(
                          "mr-3 w-10 shrink-0 select-none text-right text-[11px]",
                          highlighted ? "font-semibold text-primary" : "text-muted-foreground/60",
                        )}
                      >
                        {num}
                      </span>
                      <span className="whitespace-pre text-foreground">
                        {lineText || " "}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </Sheet>
  );
}

/**
 * Full-screen sheet for zooming in on an inline terminal image (Kitty, iTerm2, or Sixel).
 */
export function InlineImageSheet({
  image,
  onClose,
}: {
  image: MobileInlineImage | null;
  onClose: () => void;
}) {
  const [zoomed, setZoomed] = useState(false);

  useEffect(() => {
    setZoomed(false);
  }, [image]);

  return (
    <Sheet
      open={Boolean(image)}
      onClose={onClose}
      title={image?.title || "Terminal Image"}
      icon={<ImageIcon className="size-4 text-primary" />}
      full
      flush
    >
      {image && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between border-b border-border/60 px-4 pb-3">
            <span className="text-xs text-muted-foreground">
              {image.width && image.height ? `${image.width} × ${image.height}px` : "Tap image to zoom"}
            </span>
            <MButton
              variant="outline"
              size="sm"
              onClick={() => setZoomed((z) => !z)}
              icon={zoomed ? <ZoomOut className="size-3.5" /> : <ZoomIn className="size-3.5" />}
            >
              {zoomed ? "Fit" : "Actual Size"}
            </MButton>
          </div>
          <div
            className={cn(
              "min-h-0 flex-1 overflow-auto overscroll-contain p-4",
              zoomed ? "block" : "flex items-center justify-center",
            )}
            onClick={() => setZoomed((z) => !z)}
          >
            <img
              src={image.dataUrl}
              alt={image.title || "Terminal inline image"}
              className={cn(
                "rounded-xl border border-border/50 bg-black/20 shadow-sm",
                zoomed ? "max-w-none" : "max-h-[75vh] max-w-full object-contain",
              )}
            />
          </div>
        </div>
      )}
    </Sheet>
  );
}
