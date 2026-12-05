import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, TextSelect, WrapText } from "lucide-react";
import { unwrapSelection } from "@/lib/unwrapSelection";
import { cn } from "@/lib/utils";
import { haptics, writeClipboard } from "../lib/platform";
import { MButton, Sheet } from "./ui";

export interface TerminalSnapshot {
  /** Logical lines (xterm soft-wraps joined) from the terminal buffer. */
  lines: string[];
  /** Currently visible viewport text. */
  visibleText: string;
  /** Logical line index the user long-pressed on, if any. */
  focusLine?: number;
  /** Terminal column count for smart TUI unwrapping. */
  cols: number;
}

/**
 * Full-height sheet displaying the terminal's text buffer with native iOS text
 * selection handles, plus one-tap Copy Selection / Copy Line / Copy Screen / Copy All.
 */
export function TerminalCopySheet({
  snapshot,
  onClose,
}: {
  snapshot: TerminalSnapshot | null;
  onClose: () => void;
}) {
  const [unwrap, setUnwrap] = useState(false);
  const [selectedText, setSelectedText] = useState("");
  const [copiedWhat, setCopiedWhat] = useState<string | null>(null);
  const contentRef = useRef<HTMLPreElement | null>(null);
  const focusLineRef = useRef<HTMLSpanElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!snapshot) {
      setSelectedText("");
      setCopiedWhat(null);
      return;
    }
    const raf = requestAnimationFrame(() => {
      if (focusLineRef.current) {
        focusLineRef.current.scrollIntoView({ block: "center", behavior: "instant" });
      } else if (scrollerRef.current) {
        scrollerRef.current.scrollTop = scrollerRef.current.scrollHeight;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [snapshot]);

  useEffect(() => {
    if (!snapshot) return;
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !contentRef.current) {
        setSelectedText("");
        return;
      }
      const anchor = sel.anchorNode;
      if (anchor && contentRef.current.contains(anchor)) {
        setSelectedText(sel.toString());
      } else {
        setSelectedText("");
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [snapshot]);

  const displayLines = useMemo(() => {
    if (!snapshot) return [];
    if (!unwrap || snapshot.cols < 10) return snapshot.lines;
    return unwrapSelection(snapshot.lines.join("\n"), snapshot.cols).split("\n");
  }, [snapshot, unwrap]);

  const focusedLineText = useMemo(() => {
    if (!snapshot || snapshot.focusLine === undefined) return "";
    return (snapshot.lines[snapshot.focusLine] ?? "").trim();
  }, [snapshot]);

  const doCopy = async (text: string, label: string) => {
    if (!text) return;
    try {
      const final = unwrap && snapshot && snapshot.cols >= 10 ? unwrapSelection(text, snapshot.cols) : text;
      await writeClipboard(final);
      haptics.notify("success");
      setCopiedWhat(label);
      setTimeout(() => setCopiedWhat((prev) => (prev === label ? null : prev)), 1600);
    } catch {
      haptics.notify("error");
    }
  };

  return (
    <Sheet
      open={Boolean(snapshot)}
      onClose={onClose}
      title="Select & Copy"
      icon={<TextSelect className="size-4 text-primary" />}
      full
      flush
    >
      {snapshot && (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Pinned action bar */}
          <div className="shrink-0 space-y-2 border-b border-border/60 px-4 pb-3 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              {selectedText ? (
                <MButton
                  variant="default"
                  size="sm"
                  onClick={() => doCopy(selectedText, "selection")}
                  icon={
                    copiedWhat === "selection" ? (
                      <Check className="size-3.5" />
                    ) : (
                      <Copy className="size-3.5" />
                    )
                  }
                >
                  {copiedWhat === "selection" ? "Copied Selection" : "Copy Selection"}
                </MButton>
              ) : (
                focusedLineText && (
                  <MButton
                    variant="default"
                    size="sm"
                    onClick={() => doCopy(focusedLineText, "line")}
                    icon={
                      copiedWhat === "line" ? (
                        <Check className="size-3.5" />
                      ) : (
                        <Copy className="size-3.5" />
                      )
                    }
                  >
                    {copiedWhat === "line" ? "Copied Line" : "Copy Line"}
                  </MButton>
                )
              )}
              <MButton
                variant="secondary"
                size="sm"
                onClick={() => doCopy(snapshot.visibleText, "screen")}
                icon={
                  copiedWhat === "screen" ? (
                    <Check className="size-3.5 text-emerald-500" />
                  ) : (
                    <Copy className="size-3.5" />
                  )
                }
              >
                {copiedWhat === "screen" ? "Copied Screen" : "Copy Screen"}
              </MButton>
              <MButton
                variant="outline"
                size="sm"
                onClick={() => doCopy(displayLines.join("\n"), "all")}
                icon={
                  copiedWhat === "all" ? (
                    <Check className="size-3.5 text-emerald-500" />
                  ) : (
                    <Copy className="size-3.5" />
                  )
                }
              >
                {copiedWhat === "all" ? "Copied All" : "Copy All"}
              </MButton>
              <MButton
                variant={unwrap ? "secondary" : "outline"}
                size="sm"
                onClick={() => {
                  haptics.selection();
                  setUnwrap((u) => !u);
                }}
                icon={<WrapText className="size-3.5" />}
              >
                {unwrap ? "Unwrapped" : "Exact"}
              </MButton>
            </div>
          </div>

          {/* Native iOS selectable terminal text, matching terminal font & column layout */}
          <div
            ref={scrollerRef}
            className="min-h-0 flex-1 overflow-auto overscroll-contain bg-background px-3 py-3"
            style={{
              paddingBottom: "calc(max(env(safe-area-inset-bottom), 1.25rem) + 1rem)",
              WebkitOverflowScrolling: "touch",
            }}
          >
            {displayLines.length === 0 ? (
              <p className="text-sm text-muted-foreground">No terminal output yet.</p>
            ) : (
              <pre
                ref={contentRef}
                className={cn(
                  "selectable m-0 text-[12px] leading-[1.35] text-foreground",
                  unwrap ? "whitespace-pre-wrap break-words" : "w-max min-w-full whitespace-pre",
                )}
                style={{ fontFamily: '"MesloLGS NF", "SF Mono", Menlo, monospace' }}
              >
                {displayLines.map((line, idx) => {
                  const isFocused = !unwrap && snapshot.focusLine === idx;
                  const suffix = idx < displayLines.length - 1 ? "\n" : "";
                  if (isFocused) {
                    return (
                      <span key={idx} ref={focusLineRef} className="rounded bg-primary/20">
                        {line || " "}
                        {suffix}
                      </span>
                    );
                  }
                  return (
                    <span key={idx}>
                      {line}
                      {suffix}
                    </span>
                  );
                })}
              </pre>
            )}
          </div>
        </div>
      )}
    </Sheet>
  );
}
