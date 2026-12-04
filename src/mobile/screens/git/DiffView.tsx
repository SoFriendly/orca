import { useMemo, useState } from "react";
import type { FileDiff } from "@/types";
import { cn } from "@/lib/utils";

export const MONO_FONT = '"MesloLGS NF", "SF Mono", Menlo, monospace';

// A lockfile or generated file can run to tens of thousands of lines; render a
// screenful and let the reader ask for the rest.
const FIRST_ROWS = 400;
const MORE_ROWS = 2000;

type Row = { kind: "hunk" | "context" | "addition" | "deletion"; text: string };

function toRows(diff: FileDiff): Row[] {
  const rows: Row[] = [];
  for (const hunk of diff.hunks || []) {
    rows.push({
      kind: "hunk",
      text: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
    });
    for (const line of hunk.lines || []) {
      if (line) rows.push({ kind: line.type, text: line.content });
    }
  }
  return rows;
}

const SIGN = { hunk: "", context: " ", addition: "+", deletion: "-" } as const;

/** One file's diff: selectable, monospace, scrolls sideways rather than wrapping. */
export function DiffView({ diff, className }: { diff: FileDiff | undefined; className?: string }) {
  const rows = useMemo(() => (diff ? toRows(diff) : []), [diff]);
  const [limit, setLimit] = useState(FIRST_ROWS);

  if (rows.length === 0) {
    return (
      <div
        className={cn("rounded-lg border border-border bg-background p-3 text-xs text-muted-foreground", className)}
        style={{ fontFamily: MONO_FONT }}
      >
        No diff available
      </div>
    );
  }

  const hidden = rows.length - limit;
  return (
    <div className={cn("overflow-hidden rounded-lg border border-border bg-background", className)}>
      <div className="overflow-x-auto overscroll-x-contain">
        <div className="selectable w-max min-w-full py-1 text-xs leading-[1.5]" style={{ fontFamily: MONO_FONT }}>
          {rows.slice(0, limit).map((row, i) => (
            <div
              key={i}
              className={cn(
                "whitespace-pre px-3",
                row.kind === "addition" && "bg-success-soft text-success",
                row.kind === "deletion" && "bg-destructive-soft text-destructive",
                row.kind === "context" && "text-foreground",
                row.kind === "hunk" && "py-0.5 text-info"
              )}
            >
              {row.kind === "hunk" ? row.text : `${SIGN[row.kind]} ${row.text}`}
            </div>
          ))}
        </div>
      </div>
      {hidden > 0 && (
        <button
          className="m-pressable h-11 w-full border-t border-border text-sm font-medium text-primary"
          onClick={() => setLimit((n) => n + MORE_ROWS)}
        >
          Show more ({hidden.toLocaleString()} more lines)
        </button>
      )}
    </div>
  );
}
