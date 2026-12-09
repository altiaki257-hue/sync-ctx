import { foldKey } from "./paths";

/** In-process async mutex per key; callers for the same canonical path are serialized in arrival order. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
    const k = foldKey(key);
    const prev = this.tails.get(k) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.tails.set(k, tail);
    try {
      return await next;
    } finally {
      if (this.tails.get(k) === tail) this.tails.delete(k);
    }
  }
}
