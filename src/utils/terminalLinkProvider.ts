import { terminalLinkLine } from "@/lib/terminalLinkLine";
import type { ILinkProvider, ILink, Terminal } from "@xterm/xterm";
import { invoke } from "@tauri-apps/api/core";
import { findFileLinksInLine, resolveFilePath, type ParsedFileLink } from "@/lib/fileLinks";

/**
 * Performant file path link provider for xterm.js
 *
 * Design principles for performance:
 * 1. On-demand processing - only parses lines when user hovers (not during typing)
 * 2. LRU cache - avoids re-parsing frequently viewed lines
 * 3. Efficient regex - single pass, optimized pattern
 * 4. Lazy cache invalidation - only clears on significant buffer changes
 */

// LRU cache for parsed line results
class LRUCache<K, V> {
  private cache = new Map<K, V>();
  private readonly maxSize: number;

  constructor(maxSize: number) {
    this.maxSize = maxSize;
  }

  get(key: K): V | undefined {
    const value = this.cache.get(key);
    if (value !== undefined) {
      // Move to end (most recently used)
      this.cache.delete(key);
      this.cache.set(key, value);
    }
    return value;
  }

  set(key: K, value: V): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxSize) {
      // Delete oldest (first) entry
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) {
        this.cache.delete(firstKey);
      }
    }
    this.cache.set(key, value);
  }

  clear(): void {
    this.cache.clear();
  }
}

type CachedLink = ParsedFileLink;

export interface HoveredLinkInfo {
  path: string;
  fullPath: string;
  line?: number;
  column?: number;
}

interface ParsedLineResult {
  lineContent: string;
  links: CachedLink[];
}

export class FilePathLinkProvider implements ILinkProvider {
  private cache: LRUCache<number, ParsedLineResult>;
  private terminal: Terminal;
  private cwd: string;
  private lastBufferLength = 0;
  private writeCount = 0;
  private _hoveredLink: HoveredLinkInfo | null = null;
  private onError?: (msg: string) => void;

  constructor(terminal: Terminal, cwd: string, cacheSize = 100, onError?: (msg: string) => void) {
    this.terminal = terminal;
    this.cwd = cwd;
    this.cache = new LRUCache(cacheSize);
    this.onError = onError;

    // Invalidate cache periodically on writes, not on every write
    // This batches invalidation to reduce overhead
    terminal.onWriteParsed(() => {
      this.writeCount++;
      // Only check buffer length every 10 writes
      if (this.writeCount % 10 === 0) {
        const currentLength = terminal.buffer.active.length;
        // Clear cache if buffer changed significantly (batch output or clear)
        if (Math.abs(currentLength - this.lastBufferLength) > 50) {
          this.cache.clear();
        }
        this.lastBufferLength = currentLength;
      }
    });
  }

  /**
   * Called by xterm when user hovers over a line.
   * This is the key to performance - it's NOT called during typing.
   */
  provideLinks(
    bufferLineNumber: number,
    callback: (links: ILink[] | undefined) => void
  ): void {
    const line = terminalLinkLine(this.terminal, bufferLineNumber - 1);
    if (!line) {
      callback(undefined);
      return;
    }
    const fullContent = line.full;

    // Skip empty lines
    if (!fullContent.trim()) {
      callback(undefined);
      return;
    }

    // Check cache first (keyed by start of logical line)
    const cached = this.cache.get(line.first);
    if (cached && cached.lineContent === fullContent) {
      callback(this.createLinks(cached.links, line));
      return;
    }

    // Parse the full line for file paths
    const links = this.parseLine(fullContent);

    // Cache the result
    this.cache.set(line.first, { lineContent: fullContent, links });

    callback(this.createLinks(links, line));
  }

  private parseLine(lineContent: string): CachedLink[] {
    return findFileLinksInLine(lineContent);
  }

  private createLinks(cachedLinks: CachedLink[], line: NonNullable<ReturnType<typeof terminalLinkLine>>): ILink[] {
    return cachedLinks.map(cached => {
      return {
        range: line.range(cached.startIndex, cached.endIndex),
        text: cached.text,
        activate: (event: MouseEvent, _text: string) => {
          // Require Cmd (Mac) or Ctrl (Windows/Linux) + Click to open
          const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
          const modifierPressed = isMac ? event.metaKey : event.ctrlKey;
          console.log("[FileLink] activate called:", { path: cached.path, metaKey: event.metaKey, ctrlKey: event.ctrlKey, isMac, modifierPressed, platform: navigator.platform });
          if (modifierPressed) {
            this.handleLinkActivation(cached.path, cached.line, cached.column);
          }
        },
        hover: (event: MouseEvent, _text: string) => {
          // Show tooltip with Cmd/Ctrl+Click hint
          const target = event.target as HTMLElement;
          if (target) {
            const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
            const modifier = isMac ? '⌘' : 'Ctrl';
            target.title = `${modifier}+Click to open | Right-click for options`;
          }
          // Track hovered link for context menu
          const fullPath = resolveFilePath(cached.path, this.cwd);
          this._hoveredLink = {
            path: cached.path,
            fullPath,
            line: cached.line,
            column: cached.column,
          };
        },
        leave: () => {
          this._hoveredLink = null;
        },
      };
    });
  }

  private handleLinkActivation(
    path: string,
    line?: number,
    column?: number
  ): void {
    // Resolve relative paths against cwd
    const fullPath = resolveFilePath(path, this.cwd);

    // Try to open in editor with line/column support
    invoke("open_file_in_editor", {
      path: fullPath,
      line: line ?? null,
      column: column ?? null,
    }).catch((err) => {
      console.error("Failed to open file in editor:", err);
      this.onError?.(`Could not open file: ${err}`);
      // Fallback: reveal in file manager
      invoke("reveal_in_file_manager", { path: fullPath }).catch((err2) => {
        console.error("Failed to reveal in file manager:", err2);
      });
    });
  }

  /**
   * Update the working directory (e.g., when user cd's)
   */
  setCwd(cwd: string): void {
    this.cwd = cwd;
  }

  /**
   * Force cache clear (e.g., on terminal clear)
   */
  clearCache(): void {
    this.cache.clear();
  }

  /**
   * Get the currently hovered link info (for context menu)
   */
  getHoveredLink(): HoveredLinkInfo | null {
    return this._hoveredLink;
  }
}
