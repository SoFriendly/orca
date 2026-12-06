import { createContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Command } from "lucide-react";
import { haptics, keyTap } from "../lib/platform";
import { useUiStore } from "../stores/uiStore";
import { MouseToggle } from "./PointingStick";

export const ShortcutDock = createContext<HTMLDivElement | null>(null);
type Direction = "up" | "down" | "left" | "right";
const ARROW: Record<Direction, string> = {
  up: "\x1b[A",
  down: "\x1b[B",
  left: "\x1b[D",
  right: "\x1b[C",
};
/** How far the thumb must travel from where it landed before it counts as a flick. */
const FLICK = 14;
/** Holding a direction repeats it, like a held key. */
const REPEAT_DELAY = 380;
const REPEAT_EVERY = 70;

const DIAL = 104;
/** Where each direction's quarter of the dial starts, for a conic gradient (0 is up, clockwise). */
const WEDGE_FROM: Record<Direction, number> = {
  up: -45,
  right: 45,
  down: 135,
  left: 225,
};
const DIRECTIONS: Direction[] = ["up", "right", "down", "left"];

/**
 * The four arrow keys as one control. Press it and it opens into a dial under
 * the thumb; lean in a direction and that quarter lights up and the arrow is
 * sent, repeating while held. Slide to another quarter without lifting.
 */
function ArrowStick({ onArrow }: { onArrow: (data: string) => void }) {
  const origin = useRef<{ x: number; y: number } | null>(null);
  const direction = useRef<Direction | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [leaning, setLeaning] = useState<Direction | null>(null);
  /** Centre of the open dial, in the body's coordinates; null while closed. */
  const [dial, setDial] = useState<{ x: number; y: number } | null>(null);

  const stop = () => {
    clearTimeout(timer.current);
    origin.current = null;
    direction.current = null;
    setLeaning(null);
    setDial(null);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  const lean = (next: Direction | null) => {
    if (next === direction.current) return;
    clearTimeout(timer.current);
    direction.current = next;
    setLeaning(next);
    if (!next) return;
    const fire = () => {
      haptics.selection();
      onArrow(ARROW[next]);
    };
    fire();
    const repeat = () => {
      fire();
      timer.current = setTimeout(repeat, REPEAT_EVERY);
    };
    timer.current = setTimeout(repeat, REPEAT_DELAY);
  };

  return (
    <>
      <button
        aria-label="Arrow keys: press and lean up, down, left or right"
        className="relative flex size-10 shrink-0 touch-none items-center justify-center rounded-full text-foreground"
        style={{ opacity: dial ? 0 : 1 }}
        onPointerDown={(e) => {
          // Don't take focus from the terminal, or the keyboard drops.
          e.preventDefault();
          origin.current = { x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
          // Open the dial over the button, kept whole inside the screen (the
          // keyboard is right below).
          const button = e.currentTarget.getBoundingClientRect();
          const body = document.body.getBoundingClientRect();
          const half = DIAL / 2 + 4;
          const clamp = (v: number, max: number) =>
            Math.min(Math.max(v, half), max - half);
          setDial({
            x: clamp(button.left + button.width / 2 - body.left, body.width),
            y: clamp(button.top + button.height / 2 - body.top, body.height),
          });
          haptics.impact("light");
        }}
        onPointerMove={(e) => {
          if (!origin.current) return;
          const dx = e.clientX - origin.current.x;
          const dy = e.clientY - origin.current.y;
          if (Math.hypot(dx, dy) < FLICK) return lean(null);
          lean(
            Math.abs(dx) > Math.abs(dy)
              ? dx > 0
                ? "right"
                : "left"
              : dy > 0
                ? "down"
                : "up",
          );
        }}
        onPointerUp={stop}
        onPointerCancel={stop}
        // See keyTap: without these the keyboard drops when the finger lifts.
        onTouchEnd={(e) => e.cancelable && e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
      >
        <svg viewBox="0 0 28 28" className="size-7" fill="none" aria-hidden>
          <circle
            cx="14"
            cy="14"
            r="12.25"
            stroke="currentColor"
            strokeWidth="1.5"
            opacity="0.9"
          />
          <g fill="currentColor">
            <path d="M14 3.6l2.6 3.3h-5.2z" opacity="0.75" />
            <path d="M14 24.4l-2.6-3.3h5.2z" opacity="0.75" />
            <path d="M3.6 14l3.3-2.6v5.2z" opacity="0.75" />
            <path d="M24.4 14l-3.3 2.6v-5.2z" opacity="0.75" />
            <circle cx="14" cy="14" r="4.4" />
          </g>
        </svg>
      </button>
      {dial &&
        createPortal(
          <div
            aria-hidden
            className="m-dial pointer-events-none absolute"
            style={{
              left: dial.x - DIAL / 2,
              top: dial.y - DIAL / 2,
              width: DIAL,
              height: DIAL,
            }}
          >
            {leaning && (
              <div
                className="absolute inset-0 rounded-full"
                style={{
                  background: `conic-gradient(from ${WEDGE_FROM[leaning]}deg, hsl(var(--info)) 0deg 90deg, transparent 90deg)`,
                }}
              />
            )}
            {DIRECTIONS.map((d, i) => (
              <div
                key={d}
                className="absolute inset-0"
                style={{ transform: `rotate(${i * 90}deg)` }}
              >
                <div
                  className="m-dial-arrow"
                  style={{
                    opacity: leaning === d ? 1 : 0.28,
                    borderBottomColor:
                      leaning === d ? "#0b0b0f" : "currentColor",
                  }}
                />
              </div>
            ))}
            <div className="m-dial-knob" />
          </div>,
          document.body,
        )}
    </>
  );
}

export function CommandKey({ onArm }: { onArm: () => void }) {
  const cmd = useUiStore(s => s.cmd);
  useEffect(() => () => { useUiStore.setState({ cmd: false }); }, []);
  return <button aria-label="Command" aria-pressed={cmd} className={`m-capsule-key ${cmd ? "m-capsule-key-on" : ""}`}
    {...keyTap(() => {
      useUiStore.setState({ cmd: !cmd });
      if (!cmd) onArm();
    }, { opensKeyboard: !cmd })}>
    <Command aria-hidden className="size-5 shrink-0" strokeWidth={2} />
  </button>;
}

export function ShortcutNavigation({
  onArrow,
  onKeyboard,
}: {
  onArrow: (s: string) => void;
  onKeyboard: () => void;
}) {
  const keyboardOpen = useUiStore((s) => s.keyboardOpen);
  return (
    <div className="m-capsule m-capsule-right shrink-0">
      <ArrowStick onArrow={onArrow} />
      <button
        {...keyTap(() => {
          if (keyboardOpen)
            (document.activeElement as HTMLElement | null)?.blur();
          else onKeyboard();
        }, { opensKeyboard: !keyboardOpen })}
        aria-label={keyboardOpen ? "Hide keyboard" : "Show keyboard"}
        aria-pressed={keyboardOpen}
        className="m-capsule-key"
      >
        {/* Drawn to the arrow stick's size, so the two read as a pair. */}
        <svg
          viewBox="0 0 28 28"
          className="size-7"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <rect x="3" y="4.5" width="22" height="13.5" rx="3" />
          <path d="M7.5 9h.01M11.8 9h.01M16.1 9h.01M20.4 9h.01M7.5 13.3h.01M20.4 13.3h.01M11.5 13.3h5" />
          <path
            d={
              keyboardOpen
                ? "M10.5 22l3.5 2.6 3.5-2.6"
                : "M10.5 24.6L14 22l3.5 2.6"
            }
          />
        </svg>
      </button>
      <MouseToggle />
    </div>
  );
}
