import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Buffer writes when isolated, replay when reconnected. Designed for apps that
 * survive flaky transit / school wifi: the user keeps typing, you keep queuing,
 * and once `online` flips back to true the queue drains through your `flush`.
 *
 * Persistence is opt-in: pass a `storageKey` and the queue survives reloads in
 * localStorage. Without one the queue lives in memory only. Every `mesh-*`
 * app on GitHub Pages shares one origin, and so one localStorage, so the key
 * must name your app and room; otherwise another app (or another room) loads
 * your items and replays them through its own `flush`. Each enqueued item
 * carries an idempotency key — if the network was up but your peer didn't
 * receive the ack (CRDT replicated, ack lost), replay is a no-op as long as
 * your `flush` is idempotent.
 *
 *   const queue = useOfflineQueue<MsgDraft>({
 *     online,
 *     flush: async (item) => sendToRoom(item),
 *     storageKey: `${cfg.storagePrefix}:queue:${roomId}`,
 *     validate: (p): p is MsgDraft => MsgDraft.safeParse(p).success,
 *   });
 *
 *   onSend(() => queue.enqueue({ id: makeId(), body }));
 *   queue.size  // "waiting to send (3)"
 *   queue.pending  // array view, e.g. to render
 *
 * Honest framing: this is at-least-once delivery, not exactly-once. Make `flush`
 * idempotent. The id is the natural caller-controlled idempotency key.
 */

export type QueueItem<T> = {
  /** Caller-controlled idempotency key. Used to dedupe + report progress. */
  id: string;
  payload: T;
  /** Local timestamp when enqueued (for stale-drop policies). */
  enqueuedAt: number;
  /** How many delivery attempts have been made. */
  attempts: number;
};

export type OfflineQueueOptions<T> = {
  /** Live online signal — when this flips true we drain. */
  online: boolean;
  /** Idempotent delivery. Throw / reject to retry later. */
  flush: (item: QueueItem<T>) => Promise<void>;
  /**
   * localStorage key; include your app and room (see above). Omit or pass
   * null for an in-memory queue. Changing the key swaps to that key's queue.
   * Default: none (in-memory). Up to 0.13.0 the default was the shared key
   * `mesh-offline-queue`, which leaked items between apps; it is no longer read.
   */
  storageKey?: string | null;
  /**
   * Check a persisted payload before it is loaded. localStorage is shared by
   * every app on the origin, so treat what comes back as untrusted. Items
   * that fail are dropped. Default: accept any payload.
   */
  validate?: (payload: unknown) => boolean;
  /** ms between drain attempts when items are still queued. Default 1_000. */
  retryMs?: number;
  /** Drop items older than this. Default Infinity (never). */
  maxAgeMs?: number;
  /** Cap on queue length. Drops oldest beyond this. Default 200. */
  maxItems?: number;
};

export type OfflineQueueApi<T> = {
  size: number;
  pending: ReadonlyArray<QueueItem<T>>;
  enqueue: (item: { id: string; payload: T }) => void;
  /** Remove an item by id (caller did an out-of-band success). */
  ack: (id: string) => void;
  /** Drop everything. */
  clear: () => void;
};

function loadFromStorage<T>(
  key: string | null | undefined,
  validate?: (payload: unknown) => boolean,
): QueueItem<T>[] {
  if (!key || typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: QueueItem<T>[] = [];
    const seen = new Set<string>();
    for (const it of parsed) {
      if (!it || typeof it !== "object") continue;
      const { id, payload, enqueuedAt, attempts } = it as Record<string, unknown>;
      if (typeof id !== "string" || seen.has(id)) continue;
      if (typeof enqueuedAt !== "number" || !Number.isFinite(enqueuedAt)) continue;
      if (!("payload" in it)) continue;
      if (validate) {
        let ok = false;
        try {
          ok = validate(payload) === true;
        } catch {
          ok = false;
        }
        if (!ok) continue;
      }
      seen.add(id);
      out.push({
        id,
        payload: payload as T,
        enqueuedAt,
        attempts: typeof attempts === "number" && Number.isFinite(attempts) && attempts >= 0 ? attempts : 0,
      });
    }
    return out;
  } catch {
    return [];
  }
}

function saveToStorage<T>(key: string | null | undefined, items: QueueItem<T>[]): void {
  if (!key || typeof localStorage === "undefined") return;
  try {
    if (items.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(items));
  } catch {
    /* quota errors are non-fatal — the queue stays in memory */
  }
}

export function useOfflineQueue<T>(opts: OfflineQueueOptions<T>): OfflineQueueApi<T> {
  const {
    online,
    flush,
    storageKey = null,
    validate,
    retryMs = 1_000,
    maxAgeMs = Infinity,
    maxItems = 200,
  } = opts;

  const validateRef = useRef(validate);
  validateRef.current = validate;
  const [items, setItems] = useState<QueueItem<T>[]>(() => loadFromStorage<T>(storageKey, validate));
  // Counts the times the queue went from empty to not empty. A drain loop ends
  // when it finds the queue empty, so this has to start the next one:
  // `items.length` alone misses it when the last send and the next enqueue both
  // happen before React renders.
  const [refills, setRefills] = useState(0);
  const itemsRef = useRef(items);
  const inFlight = useRef<Set<string>>(new Set());
  // The previous drain loop. A new loop waits for it, so two loops never
  // flush at once and a cancelled loop can't leave the queue stuck.
  const loopRef = useRef<Promise<void>>(Promise.resolve());
  const flushRef = useRef(flush);
  flushRef.current = flush;

  // The key the in-memory items belong to. On a key change (room switch) the
  // new key's queue is loaded before anything else in this render can write,
  // so one room's items are never saved under another room's key.
  const keyRef = useRef(storageKey);
  if (keyRef.current !== storageKey) {
    keyRef.current = storageKey;
    const loaded = loadFromStorage<T>(storageKey, validateRef.current);
    itemsRef.current = loaded;
    inFlight.current = new Set();
    setItems(loaded);
  }

  const commit = useCallback(
    (next: QueueItem<T>[]) => {
      const trimmed = next.length > maxItems ? next.slice(next.length - maxItems) : next;
      if (itemsRef.current.length === 0 && trimmed.length > 0) setRefills((n) => n + 1);
      itemsRef.current = trimmed;
      setItems(trimmed);
      saveToStorage(storageKey, trimmed);
    },
    [storageKey, maxItems],
  );

  const enqueue = useCallback(
    (item: { id: string; payload: T }) => {
      const existing = itemsRef.current;
      // Idempotency: drop dup ids.
      if (existing.some((i) => i.id === item.id)) return;
      const next: QueueItem<T>[] = [
        ...existing,
        { id: item.id, payload: item.payload, enqueuedAt: Date.now(), attempts: 0 },
      ];
      commit(next);
    },
    [commit],
  );

  const ack = useCallback(
    (id: string) => {
      commit(itemsRef.current.filter((i) => i.id !== id));
    },
    [commit],
  );

  const clear = useCallback(() => commit([]), [commit]);

  // Drain loop
  useEffect(() => {
    if (!online) return;
    if (itemsRef.current.length === 0) return;

    let cancelled = false;
    let retryHandle: ReturnType<typeof setTimeout> | null = null;
    let wake: (() => void) | null = null;
    const key = storageKey;
    const previous = loopRef.current;

    const drain = async () => {
      await previous;
      while (!cancelled && itemsRef.current.length > 0) {
        // Drop too-old items first.
        if (Number.isFinite(maxAgeMs)) {
          const cutoff = Date.now() - maxAgeMs;
          const fresh = itemsRef.current.filter((i) => i.enqueuedAt >= cutoff);
          if (fresh.length !== itemsRef.current.length) commit(fresh);
          if (fresh.length === 0) break;
        }
        const head = itemsRef.current[0]!;
        if (inFlight.current.has(head.id)) break;
        inFlight.current.add(head.id);
        try {
          await flushRef.current({ ...head, attempts: head.attempts + 1 });
          inFlight.current.delete(head.id);
          if (keyRef.current !== key) {
            // The key changed mid-flush: settle the delivered item in the
            // old key's storage only and leave the new key's queue alone.
            saveToStorage(key, loadFromStorage<T>(key).filter((i) => i.id !== head.id));
            break;
          }
          commit(itemsRef.current.filter((i) => i.id !== head.id));
        } catch {
          inFlight.current.delete(head.id);
          if (keyRef.current !== key) break;
          commit(
            itemsRef.current.map((i) =>
              i.id === head.id ? { ...i, attempts: i.attempts + 1 } : i,
            ),
          );
          // Back off and retry. Cleanup wakes this wait, so a cancelled loop
          // always finishes and the next loop can start.
          await new Promise<void>((resolve) => {
            wake = resolve;
            retryHandle = setTimeout(resolve, retryMs);
          });
          wake = null;
        }
      }
    };

    const loop = drain().catch(() => {
      /* flush errors are handled above; never reject the chain */
    });
    loopRef.current = loop;
    return () => {
      cancelled = true;
      if (retryHandle) clearTimeout(retryHandle);
      (wake as (() => void) | null)?.();
    };
  }, [online, items.length, refills, commit, retryMs, maxAgeMs, storageKey]);

  return { size: items.length, pending: items, enqueue, ack, clear };
}
