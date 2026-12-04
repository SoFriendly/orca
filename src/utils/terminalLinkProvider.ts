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
    const buffer = this.terminal.buffer.active;
    // bufferLineNumber is 1-based, convert to 0-based for buffer access
    const lineIndex = bufferLineNumber - 1;
    const line = buffer.getLine(lineIndex);

    if (!line) {
      callback(undefined);
      return;
    }

    // Collect the full logical line by joining wrapped lines
    const [lineContents, startLineIndex] = this.getWrappedLineContent(lineIndex);
    const fullContent = lineContents.join('');

    // Skip empty lines
    if (!fullContent.trim()) {
      callback(undefined);
      return;
    }

    // Check cache first (keyed by start of logical line)
    const cached = this.cache.get(startLineIndex);
    if (cached && cached.lineContent === fullContent) {
      callback(this.createLinks(cached.links, startLineIndex, lineContents));
      return;
    }

    // Parse the full line for file paths
    const links = this.parseLine(fullContent);

    // Cache the result
    this.cache.set(startLineIndex, { lineContent: fullContent, links });

    callback(this.createLinks(links, startLineIndex, lineContents));
  }

  /**
   * Get the full content of a logical line by joining wrapped lines.
   * Returns [array of line strings, starting buffer line index (0-based)].
   */
  private getWrappedLineContent(lineIndex: number): [string[], number] {
    const buffer = this.terminal.buffer.active;

    // Walk up to find the start of the logical line
    let startIdx = lineIndex;
    while (startIdx > 0) {
      const l = buffer.getLine(startIdx);
      if (!l || !l.isWrapped) break;
      startIdx--;
    }

    // Collect all lines in this logical line
    const lines: string[] = [];
    let idx = startIdx;
    while (idx < buffer.length) {
      const l = buffer.getLine(idx);
      if (!l) break;
      lines.push(l.translateToString(true));
      idx++;
      const nextLine = buffer.getLine(idx);
      if (!nextLine || !nextLine.isWrapped) break;
    }

    return [lines, startIdx];
  }

  private parseLine(lineContent: string): CachedLink[] {
    return findFileLinksInLine(lineContent);
  }

  private createLinks(cachedLinks: CachedLink[], startLineIndex: number, lineContents: string[]): ILink[] {
    // Build cumulative lengths for mapping string index to line/col
    const cumulativeLengths: number[] = [0];
    for (let i = 0; i < lineContents.length; i++) {
      cumulativeLengths.push(cumulativeLengths[i] + lineContents[i].length);
    }

    return cachedLinks.map(cached => {
      // Find which line the start index falls on
      let startLine = 0;
      for (let i = lineContents.length - 1; i >= 0; i--) {
        if (cached.startIndex >= cumulativeLengths[i]) {
          startLine = i;
          break;
        }
      }
      const startCol = cached.startIndex - cumulativeLengths[startLine];

      // Find which line the end index falls on
      let endLine = 0;
      for (let i = lineContents.length - 1; i >= 0; i--) {
        if (cached.endIndex > cumulativeLengths[i]) {
          endLine = i;
          break;
        }
      }
      const endCol = cached.endIndex - cumulativeLengths[endLine];

      return {
        range: {
          // xterm ranges are 1-based, so +1 for both x and y
          start: { x: startCol + 1, y: startLineIndex + startLine + 1 },
          end: { x: endCol + 1, y: startLineIndex + endLine + 1 },
        },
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
