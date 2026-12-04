// A scrolling area with pull-to-refresh.
import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { haptics } from "../lib/platform";

/** How far past the top the content must be pulled before letting go refreshes. */
const TRIGGER = 72;

/**
 * A screen's scrolling area (see `.m-scroll`) that refreshes when pulled down.
 *
 * The stretch itself is the system's: WebKit rubber-bands a scroller past its
 * top and reports that as a negative scroll position, so this only has to watch
 * for it. Where there is no rubber-banding (Android), nothing happens and the
 * screen's own refresh button is the way.
 */
export function RefreshScroll({
  onRefresh,
  className,
  style,
  children,
}: {
  onRefresh: () => Promise<unknown> | void;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const indicator = useRef<HTMLDivElement>(null);
  const pulled = useRef(0);
  const armed = useRef(false);
  const [refreshing, setRefreshing] = useState(false);

  const show = (amount: number) => {
    const el = indicator.current;
    if (!el) return;
    const progress = Math.min(amount / TRIGGER, 1);
    el.style.opacity = String(progress);
    el.style.transform = `translateY(${Math.min(amount, TRIGGER) / 2}px) rotate(${progress * 270}deg)`;
  };

  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (refreshing) return;
    pulled.current = Math.max(0, -e.currentTarget.scrollTop);
    show(pulled.current);
    const past = pulled.current >= TRIGGER;
    if (past && !armed.current) haptics.impact("light");
    armed.current = past;
  };

  const onRelease = async () => {
    if (refreshing || !armed.current) return;
    armed.current = false;
    setRefreshing(true);
    try {
      // Long enough to see that something happened, even when the answer is instant.
      await Promise.all([onRefresh(), new Promise((resolve) => setTimeout(resolve, 500))]);
    } catch {
      // The screen reports its own errors.
    } finally {
      setRefreshing(false);
      show(0);
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={indicator}
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-1 z-10 -ml-3 text-muted-foreground"
        style={refreshing ? { opacity: 1, transform: `translateY(${TRIGGER / 2}px)` } : { opacity: 0 }}
      >
        <Loader2 className={cn("size-6", refreshing && "animate-spin")} />
      </div>
      <div className={cn("m-scroll", className)} style={style} onScroll={onScroll} onTouchEnd={onRelease}>
        {/* A hair taller than the area, so it rubber-bands (and can be pulled) even when the content is short. */}
        <div
          style={{
            minHeight: "calc(100% + 1px)",
            // Make room for the spinner while it turns, rather than have it sit on the first row.
            paddingTop: refreshing ? TRIGGER / 2 + 28 : 0,
            transition: "padding-top 0.2s ease-out",
          }}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
