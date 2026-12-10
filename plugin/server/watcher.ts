import { statSync } from "node:fs";
import path from "node:path";
import { inspectContext } from "sync-ctx/core";
import { discoverSources, type DiscoveredSource } from "./discovery";
import { describeFailure } from "./errors";
import { foldKey, realpath } from "./paths";

export type WatchEvent = { type: "changed"; sources: string[]; at: number } | { type: "error"; message: string };

export interface WatcherOptions {
  /** Poll period. Changes are reported on the first poll after they stop, so this is also the debounce. */
  intervalMs?: number;
  /** Test seam; defaults to the bounded discovery walk. */
  discover?: (root: string) => DiscoveredSource[];
  now?: () => number;
}

interface RootWatch {
  root: string;
  /** Listener -> optional callback run when the watch is closed from outside (closeRoot/closeAll), not on unsubscribe. */
  listeners: Map<(event: WatchEvent) => void, (() => void) | undefined>;
  timer: ReturnType<typeof setInterval>;
  /** Per source: the files whose stats make up its signature, that signature, and the inspect error if it is broken. */
  tracked: Map<string, Tracked>;
  pending: Set<string>;
  pendingTicks: number;
  lastError: string | undefined;
}

const DEFAULT_INTERVAL_MS = 1500;
const MAX_DEFER_TICKS = 4;

interface Tracked {
  deps: string[];
  sig: string;
  error: string | undefined;
}

// Dependency paths are root-relative POSIX from the core; anything else is not a file this root owns.
function statSig(root: string, rel: string): string {
  if (path.isAbsolute(rel) || rel.split("/").includes("..")) return "invalid";
  try {
    const st = statSync(path.join(root, ...rel.split("/")));
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "missing";
  }
}

/**
 * I11/I12: one stat-polling loop per canonical root, shared by every subscriber. It only ever calls readdir/lstat
 * and closes each call immediately, so it holds no directory handle and never blocks deleting the workspace on
 * Windows. A source is watched together with its `dependencies` (its `@include`s).
 */
export class WatcherHub {
  private readonly watches = new Map<string, RootWatch>();
  private readonly intervalMs: number;
  private readonly discover: (root: string) => DiscoveredSource[];
  private readonly now: () => number;

  constructor(options: WatcherOptions = {}) {
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.discover = options.discover ?? discoverSources;
    this.now = options.now ?? Date.now;
  }

  get rootCount(): number {
    return this.watches.size;
  }

  listenerCount(root: string): number {
    return this.watches.get(this.keyOf(root))?.listeners.size ?? 0;
  }

  /** Returns an idempotent unsubscribe; the last one for a root stops its polling. `onClose` fires if the root is closed under the listener. */
  subscribe(root: string, listener: (event: WatchEvent) => void, onClose?: () => void): () => void {
    const key = this.keyOf(root);
    let w = this.watches.get(key);
    if (!w) {
      w = this.start(root);
      this.watches.set(key, w);
    }
    w.listeners.set(listener, onClose);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const cur = this.watches.get(key);
      if (!cur) return;
      cur.listeners.delete(listener);
      if (cur.listeners.size === 0) this.stop(key, cur);
    };
  }

  closeRoot(root: string): void {
    const key = this.keyOf(root);
    const w = this.watches.get(key);
    if (w) this.stop(key, w);
  }

  closeAll(): void {
    for (const [key, w] of [...this.watches]) this.stop(key, w);
  }

  private keyOf(root: string): string {
    let canonical = path.resolve(root);
    try {
      canonical = realpath(canonical);
    } catch {
      // A deleted workspace still maps to the key it was registered under.
    }
    return foldKey(canonical);
  }

  private stop(key: string, w: RootWatch): void {
    clearInterval(w.timer);
    const closers = [...w.listeners.values()];
    w.listeners.clear();
    this.watches.delete(key);
    for (const close of closers) {
      try {
        close?.();
      } catch {
        // One failing closer must not keep the others from running.
      }
    }
  }

  private start(root: string): RootWatch {
    const w: RootWatch = {
      root,
      listeners: new Map(),
      timer: undefined as unknown as ReturnType<typeof setInterval>,
      tracked: new Map(),
      pending: new Set(),
      pendingTicks: 0,
      lastError: undefined,
    };
    let running = false;
    const emit = (event: WatchEvent): void => {
      for (const l of [...w.listeners.keys()]) {
        try {
          l(event);
        } catch {
          // One failing subscriber must not starve the others or stop the loop.
        }
      }
    };
    const tick = (): void => {
      if (running) return;
      running = true;
      try {
        const changed = this.scan(w, true);
        w.lastError = undefined;
        for (const s of changed) w.pending.add(s);
        if (changed.length > 0) w.pendingTicks++;
        // Flush once the files stop changing, or after MAX_DEFER_TICKS of continuous churn.
        if (w.pending.size > 0 && (changed.length === 0 || w.pendingTicks >= MAX_DEFER_TICKS)) {
          const sources = [...w.pending].sort();
          w.pending.clear();
          w.pendingTicks = 0;
          emit({ type: "changed", sources, at: this.now() });
        }
      } catch (err) {
        const message = describeFailure(err, "the workspace");
        if (message !== w.lastError) {
          w.lastError = message;
          emit({ type: "error", message });
        }
      } finally {
        running = false;
      }
    };
    try {
      this.scan(w, false);
    } catch {
      // The first poll reports the failure.
    }
    w.timer = setInterval(tick, this.intervalMs);
    w.timer.unref?.();
    return w;
  }

  /** Re-lists sources, compares stat signatures, and returns the sources that were added, removed or modified. */
  private scan(w: RootWatch, report: boolean): string[] {
    const found = this.discover(w.root);
    const names = new Set(found.map((f) => f.rel));
    const changed: string[] = [];
    for (const rel of [...w.tracked.keys()]) {
      if (!names.has(rel)) {
        w.tracked.delete(rel);
        changed.push(rel);
      }
    }
    for (const { rel, abs } of found) {
      const prev = w.tracked.get(rel);
      // A broken source is re-inspected every scan: its missing include may be created, which changes no stat it tracks.
      if (prev && prev.error === undefined && this.sigOf(w.root, prev.deps) === prev.sig) continue;
      const next = this.inspect(w.root, rel, abs);
      w.tracked.set(rel, next);
      const same = prev !== undefined && prev.sig === next.sig && prev.error === next.error && prev.deps.join("\n") === next.deps.join("\n");
      if (!same && report) changed.push(rel);
    }
    return changed;
  }

  private inspect(root: string, rel: string, abs: string): Tracked {
    let deps = [rel];
    let error: string | undefined;
    try {
      deps = inspectContext(abs, { root }).dependencies;
    } catch (err) {
      error = describeFailure(err, rel);
    }
    return { deps, sig: this.sigOf(root, deps), error };
  }

  private sigOf(root: string, deps: string[]): string {
    return deps.map((d) => statSig(root, d)).join("|");
  }
}
