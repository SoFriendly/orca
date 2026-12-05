import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import { parseFileUri, resolveFilePath } from "@/lib/fileLinks";
import { previewOnMac, surface } from "../lib/desktopSurface";

type Message = { role: "user" | "assistant"; text: string };
type Page = { messages: Message[]; before: number | null };

export function ConversationHistory({
  terminal,
  title,
  cwd,
  onLive,
}: {
  terminal: string;
  title: string;
  cwd: string;
  onLive: () => void;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [before, setBefore] = useState<number | null | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const pending = useRef(false);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const load = useCallback(
    async (cursor?: number) => {
      if (pending.current) return;
      const token = ++request.current;
      pending.current = true;
      setLoading(true);
      setError("");
      try {
        const page = await surface<Page>("history", {
          terminal,
          title,
          before: cursor ?? null,
        });
        if (token !== request.current) return;
        const el = scroll.current;
        anchor.current =
          el && cursor !== undefined
            ? { height: el.scrollHeight, top: el.scrollTop }
            : null;
        setMessages((m) => [...page.messages, ...m]);
        setBefore(page.before);
      } catch (e) {
        if (token === request.current) setError(String(e));
      } finally {
        if (token === request.current) {
          pending.current = false;
          setLoading(false);
        }
      }
    },
    [terminal, title],
  );
  useEffect(() => {
    void load();
    return () => {
      request.current++;
      pending.current = false;
    };
  }, [load]);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || !messages.length) return;
    el.scrollTop = anchor.current
      ? anchor.current.top + el.scrollHeight - anchor.current.height
      : Math.max(0, el.scrollHeight - el.clientHeight * 1.5);
    if (el.scrollTop < 180 && before != null) void load(before);
  }, [messages, before, load]);
  const open = (href: string) => {
    if (/^https?:\/\//i.test(href)) {
      void openUrl(href);
      return;
    }
    let local = href.replace(/#L\d+(?:-L?\d+)?$/, "");
    try { local = decodeURIComponent(local); } catch { /* Literal percent in a filename. */ }
    const path = parseFileUri(href)?.path ?? resolveFilePath(local, cwd);
    if (path) void previewOnMac(path);
  };
  return (
    <div className="absolute inset-0 z-10 flex min-h-0 flex-col bg-background">
      <div className="flex items-center justify-between border-b px-3 py-2 text-xs">
        <span>Conversation</span>
        <button className="text-primary" onClick={onLive}>
          Live terminal ↓
        </button>
      </div>
      <div
        ref={scroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3"
        style={{ overflowAnchor: "none" }}
        onScroll={(e) => {
          if (e.currentTarget.scrollTop < 240 && before != null && !error)
            void load(before);
        }}
      >
        {error && (
          <button
            className="py-3 text-sm text-destructive"
            onClick={() => void load(before ?? undefined)}
          >
            {error} · Retry
          </button>
        )}
        {loading && !messages.length && (
          <p role="status">Loading conversation…</p>
        )}
        {messages.map((m, i) => (
          <article key={messages.length - i} className="border-b py-3 text-sm">
            <div className="mb-1 text-xs font-semibold text-muted-foreground">
              {m.role === "user" ? "You" : "Codex"}
            </div>
            <div className="prose prose-sm dark:prose-invert max-w-none break-words [&_pre]:overflow-x-auto">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                urlTransform={(url) => url}
                components={{
                  a: ({ href, children }) => (
                    <button
                      className="text-left text-primary underline"
                      onClick={() => href && open(href)}
                    >
                      {children}
                    </button>
                  ),
                  img: ({ alt, src }) => (
                    <button
                      className="text-primary underline"
                      onClick={() => typeof src === "string" && open(src)}
                    >
                      {alt || "Image"}
                    </button>
                  ),
                }}
              >
                {m.text}
              </ReactMarkdown>
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}
