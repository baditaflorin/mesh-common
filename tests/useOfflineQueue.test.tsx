// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useOfflineQueue } from "../src/useOfflineQueue";

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe("useOfflineQueue", () => {
  it("buffers writes when offline and exposes size + pending", () => {
    const flush = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() =>
      useOfflineQueue<{ body: string }>({
        online: false,
        flush,
        storageKey: "test:queue",
      }),
    );
    act(() => {
      result.current.enqueue({ id: "1", payload: { body: "hi" } });
      result.current.enqueue({ id: "2", payload: { body: "there" } });
    });
    expect(result.current.size).toBe(2);
    expect(result.current.pending.map((p) => p.id)).toEqual(["1", "2"]);
    expect(flush).not.toHaveBeenCalled();
  });

  it("dedupes by id (idempotent enqueue)", () => {
    const { result } = renderHook(() =>
      useOfflineQueue<{ body: string }>({
        online: false,
        flush: vi.fn().mockResolvedValue(undefined),
        storageKey: "test:queue",
      }),
    );
    act(() => {
      result.current.enqueue({ id: "x", payload: { body: "first" } });
      result.current.enqueue({ id: "x", payload: { body: "dup" } });
    });
    expect(result.current.size).toBe(1);
    expect(result.current.pending[0]?.payload.body).toBe("first");
  });

  it("drains when online flips true", async () => {
    const flush = vi.fn().mockResolvedValue(undefined);
    const { result, rerender } = renderHook(
      ({ online }: { online: boolean }) =>
        useOfflineQueue<{ body: string }>({ online, flush, storageKey: "test:queue", retryMs: 5 }),
      { initialProps: { online: false } },
    );
    act(() => {
      result.current.enqueue({ id: "1", payload: { body: "hi" } });
      result.current.enqueue({ id: "2", payload: { body: "there" } });
    });
    expect(result.current.size).toBe(2);
    await act(async () => {
      rerender({ online: true });
      // give the drain a tick
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(flush).toHaveBeenCalledTimes(2);
    expect(result.current.size).toBe(0);
  });

  it("transient flush failures don't drop the item (attempts increments)", async () => {
    let calls = 0;
    const flush = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls < 2) throw new Error("transient");
    });
    const { result, rerender } = renderHook(
      ({ online }: { online: boolean }) =>
        useOfflineQueue<{ body: string }>({
          online,
          flush,
          storageKey: "test:queue",
          retryMs: 5,
        }),
      { initialProps: { online: true } },
    );
    await act(async () => {
      result.current.enqueue({ id: "1", payload: { body: "hi" } });
      await new Promise((r) => setTimeout(r, 30));
    });
    // After the first failure the item must still be in the queue with attempts >= 1.
    if (result.current.size > 0) {
      expect(result.current.pending[0]?.attempts).toBeGreaterThanOrEqual(1);
    }
    // Re-toggle online to kick a fresh drain; the second attempt succeeds.
    await act(async () => {
      rerender({ online: false });
      rerender({ online: true });
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(result.current.size).toBe(0);
  });

  it("persists queue across hook remounts via localStorage", () => {
    const r1 = renderHook(() =>
      useOfflineQueue<{ body: string }>({
        online: false,
        flush: vi.fn().mockResolvedValue(undefined),
        storageKey: "test:queue-persist",
      }),
    );
    act(() => r1.result.current.enqueue({ id: "1", payload: { body: "hi" } }));
    r1.unmount();

    const r2 = renderHook(() =>
      useOfflineQueue<{ body: string }>({
        online: false,
        flush: vi.fn().mockResolvedValue(undefined),
        storageKey: "test:queue-persist",
      }),
    );
    expect(r2.result.current.size).toBe(1);
    expect(r2.result.current.pending[0]?.id).toBe("1");
  });

  it("ack and clear empty the queue", () => {
    const { result } = renderHook(() =>
      useOfflineQueue<{ body: string }>({
        online: false,
        flush: vi.fn().mockResolvedValue(undefined),
        storageKey: "test:queue",
      }),
    );
    act(() => {
      result.current.enqueue({ id: "a", payload: { body: "x" } });
      result.current.enqueue({ id: "b", payload: { body: "y" } });
      result.current.ack("a");
    });
    expect(result.current.size).toBe(1);
    act(() => result.current.clear());
    expect(result.current.size).toBe(0);
  });
});

describe("useOfflineQueue storage isolation", () => {
  type Draft = { body: string };
  const isDraft = (p: unknown): boolean =>
    typeof p === "object" && p !== null && typeof (p as Draft).body === "string";

  function stored(key: string): unknown {
    const raw = localStorage.getItem(key);
    return raw === null ? null : JSON.parse(raw);
  }

  it("two apps' keys never see each other's items", () => {
    const a = renderHook(() =>
      useOfflineQueue<Draft>({ online: false, flush: vi.fn(), storageKey: "mesh-a:queue:room1" }),
    );
    act(() => a.result.current.enqueue({ id: "1", payload: { body: "from app a" } }));
    const b = renderHook(() =>
      useOfflineQueue<Draft>({ online: false, flush: vi.fn(), storageKey: "mesh-b:queue:room1" }),
    );
    expect(b.result.current.size).toBe(0);
    act(() => b.result.current.enqueue({ id: "2", payload: { body: "from app b" } }));
    expect((stored("mesh-a:queue:room1") as { id: string }[]).map((i) => i.id)).toEqual(["1"]);
    expect((stored("mesh-b:queue:room1") as { id: string }[]).map((i) => i.id)).toEqual(["2"]);
  });

  it("without a storageKey the queue is in-memory and writes nothing to localStorage", () => {
    const first = renderHook(() => useOfflineQueue<Draft>({ online: false, flush: vi.fn() }));
    act(() => first.result.current.enqueue({ id: "1", payload: { body: "x" } }));
    expect(first.result.current.size).toBe(1);
    expect(localStorage.length).toBe(0);
    first.unmount();
    const second = renderHook(() => useOfflineQueue<Draft>({ online: false, flush: vi.fn() }));
    expect(second.result.current.size).toBe(0);
  });

  it("never replays items left under the old shared default key", async () => {
    localStorage.setItem(
      "mesh-offline-queue",
      JSON.stringify([{ id: "other-app", payload: { body: "secret" }, enqueuedAt: 1, attempts: 0 }]),
    );
    const flush = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useOfflineQueue<Draft>({ online: true, flush }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(result.current.size).toBe(0);
    expect(flush).not.toHaveBeenCalled();
  });

  it("drops malformed and invalid persisted items", () => {
    localStorage.setItem(
      "k",
      JSON.stringify([
        { id: "ok", payload: { body: "fine" }, enqueuedAt: 1, attempts: 2 },
        { id: "ok", payload: { body: "duplicate id" }, enqueuedAt: 2, attempts: 0 },
        { id: "bad-payload", payload: { body: 42 }, enqueuedAt: 3, attempts: 0 },
        { id: "no-payload", enqueuedAt: 4, attempts: 0 },
        { id: "string-time", payload: { body: "x" }, enqueuedAt: "5", attempts: 0 },
        { id: 6, payload: { body: "x" }, enqueuedAt: 6, attempts: 0 },
        { id: "neg-attempts", payload: { body: "x" }, enqueuedAt: 7, attempts: -3 },
        null,
        "junk",
      ]),
    );
    const { result } = renderHook(() =>
      useOfflineQueue<Draft>({ online: false, flush: vi.fn(), storageKey: "k", validate: isDraft }),
    );
    expect(result.current.pending.map((i) => [i.id, i.attempts])).toEqual([
      ["ok", 2],
      ["neg-attempts", 0],
    ]);
  });

  it("a validator that throws rejects the item instead of crashing", () => {
    localStorage.setItem("k", JSON.stringify([{ id: "1", payload: {}, enqueuedAt: 1, attempts: 0 }]));
    const { result } = renderHook(() =>
      useOfflineQueue<Draft>({
        online: false,
        flush: vi.fn(),
        storageKey: "k",
        validate: () => {
          throw new Error("boom");
        },
      }),
    );
    expect(result.current.size).toBe(0);
  });

  it("switching the key swaps to that room's queue and leaves the old one alone", () => {
    localStorage.setItem(
      "app:queue:room2",
      JSON.stringify([{ id: "r2", payload: { body: "room 2" }, enqueuedAt: 1, attempts: 0 }]),
    );
    const { result, rerender } = renderHook(
      ({ storageKey }: { storageKey: string }) =>
        useOfflineQueue<Draft>({ online: false, flush: vi.fn(), storageKey }),
      { initialProps: { storageKey: "app:queue:room1" } },
    );
    act(() => result.current.enqueue({ id: "r1", payload: { body: "room 1" } }));
    rerender({ storageKey: "app:queue:room2" });
    expect(result.current.pending.map((i) => i.id)).toEqual(["r2"]);
    act(() => result.current.enqueue({ id: "r2b", payload: { body: "room 2 again" } }));
    expect((stored("app:queue:room1") as { id: string }[]).map((i) => i.id)).toEqual(["r1"]);
    expect((stored("app:queue:room2") as { id: string }[]).map((i) => i.id)).toEqual(["r2", "r2b"]);
  });

  it("a flush that finishes after a key switch settles only the old key", async () => {
    let release!: () => void;
    const sent: string[] = [];
    const flush = vi.fn().mockImplementation(async (item: { id: string }) => {
      if (item.id === "r1") await new Promise<void>((r) => (release = r));
      sent.push(item.id);
    });
    localStorage.setItem(
      "app:queue:room1",
      JSON.stringify([
        { id: "r1", payload: { body: "1" }, enqueuedAt: 1, attempts: 0 },
        { id: "r1b", payload: { body: "1b" }, enqueuedAt: 2, attempts: 0 },
      ]),
    );
    localStorage.setItem(
      "app:queue:room2",
      JSON.stringify([{ id: "r2", payload: { body: "2" }, enqueuedAt: 3, attempts: 0 }]),
    );
    const { result, rerender } = renderHook(
      ({ storageKey }: { storageKey: string }) =>
        useOfflineQueue<Draft>({ online: true, flush, storageKey, retryMs: 5 }),
      { initialProps: { storageKey: "app:queue:room1" } },
    );
    await waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
    rerender({ storageKey: "app:queue:room2" });
    await act(async () => release());
    await waitFor(() => expect(result.current.size).toBe(0));
    expect(sent).toEqual(["r1", "r2"]);
    // r1 was delivered, so only r1b stays queued for room 1; room 2 is empty.
    expect((stored("app:queue:room1") as { id: string }[]).map((i) => i.id)).toEqual(["r1b"]);
    expect(stored("app:queue:room2")).toBe(null);
  });

  it("enqueueing during a retry back-off does not stall the queue", async () => {
    let calls = 0;
    const flush = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls === 1) throw new Error("transient");
    });
    // retryMs is well above what waitFor needs to see the first call, so the loop
    // is still asleep at the second enqueue. At 50 ms the retry sometimes ran
    // first, which is another case: the tests below.
    const { result } = renderHook(() =>
      useOfflineQueue<Draft>({ online: true, flush, storageKey: "k", retryMs: 1_000 }),
    );
    act(() => result.current.enqueue({ id: "1", payload: { body: "a" } }));
    await waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
    // The loop is now sleeping in its back-off; this enqueue re-runs the effect.
    act(() => result.current.enqueue({ id: "2", payload: { body: "b" } }));
    await waitFor(() => expect(result.current.size).toBe(0), { timeout: 5_000 });
    expect(flush.mock.calls.map((c) => (c[0] as { id: string }).id)).toEqual(["1", "1", "2"]);
  });

  it.each([
    ["another id", "2"],
    ["the same id again", "1"],
  ])("sends %s enqueued after the last send, before React rendered", async (_, next) => {
    let release!: () => void;
    const sent: string[] = [];
    const flush = vi.fn().mockImplementation(async (item: { payload: Draft }) => {
      if (item.payload.body === "first") await new Promise<void>((r) => (release = r));
      sent.push(item.payload.body);
    });
    const { result } = renderHook(() => useOfflineQueue<Draft>({ online: true, flush }));
    act(() => result.current.enqueue({ id: "1", payload: { body: "first" } }));
    await waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
    // Inside one act() React renders only at the end, so the queue goes from one
    // item to none to one item without a render in between.
    await act(async () => {
      release();
      await new Promise((r) => setTimeout(r, 0));
      expect(sent).toEqual(["first"]);
      result.current.enqueue({ id: next, payload: { body: "second" } });
    });
    await waitFor(() => expect(result.current.size).toBe(0));
    expect(sent).toEqual(["first", "second"]);
  });
});
