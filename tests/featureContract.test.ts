// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { z } from "zod";
import { createMockRoom } from "../testing/createMockRoom";
import { useTypedMap, useTypedArray, defineFeatureContract } from "../src/featureContract";

describe("defineFeatureContract", () => {
  it("is a typed identity wrapper", () => {
    const c = defineFeatureContract({
      a: z.string(),
      b: z.object({ n: z.number() }),
    });
    expect(c.a).toBeDefined();
    expect(c.b).toBeDefined();
  });
});

describe("useTypedMap", () => {
  const ballot = z.object({ vote: z.enum(["yes", "no"]), round: z.number() });

  it("validates writes via .set", () => {
    const room = createMockRoom();
    const { result } = renderHook(() => useTypedMap(room, "b", ballot));
    act(() => result.current.set("alice", { vote: "yes", round: 1 }));
    expect(result.current.get("alice")).toEqual({ vote: "yes", round: 1 });
    expect(() => result.current.set("bob", { vote: "maybe" } as never)).toThrow();
  });

  it("safeSet returns ok / error without throwing", () => {
    const room = createMockRoom();
    const { result } = renderHook(() => useTypedMap(room, "b", ballot));
    act(() => {
      const r = result.current.safeSet("alice", { vote: "weird" });
      expect(r.ok).toBe(false);
    });
    act(() => {
      const r = result.current.safeSet("alice", { vote: "no", round: 2 });
      expect(r.ok).toBe(true);
    });
    expect(result.current.get("alice")).toEqual({ vote: "no", round: 2 });
  });

  it("filters out invalid entries written by a hostile/old peer", () => {
    const room = createMockRoom();
    const onInvalid = vi.fn();
    // Bypass validation by writing directly to the underlying Y.Map.
    room.doc.getMap<unknown>("b").set("malicious", { vote: "junk" });
    room.doc.getMap<unknown>("b").set("good", { vote: "yes", round: 1 });
    const { result } = renderHook(() => useTypedMap(room, "b", ballot, { onInvalid }));
    expect(result.current.size).toBe(1);
    expect(result.current.keys()).toEqual(["good"]);
    expect(result.current.lastInvalid.malicious).toMatch(/vote/);
    expect(onInvalid).toHaveBeenCalledWith("malicious", expect.any(String), expect.anything());
  });

  it("re-renders when underlying map changes", () => {
    const room = createMockRoom();
    const { result } = renderHook(() => useTypedMap(room, "b", ballot));
    expect(result.current.size).toBe(0);
    act(() => {
      room.doc.getMap<unknown>("b").set("c", { vote: "yes", round: 1 });
    });
    expect(result.current.size).toBe(1);
  });
});

describe("useTypedArray", () => {
  const log = z.object({ msg: z.string(), at: z.number() });

  it("filters and reports invalid items by index", () => {
    const room = createMockRoom();
    const arr = room.doc.getArray<unknown>("log");
    arr.push([{ msg: "first", at: 1 }, { broken: true }, { msg: "third", at: 3 }]);
    const { result } = renderHook(() => useTypedArray(room, "log", log));
    expect(result.current.size).toBe(2);
    expect(result.current.items[0]?.msg).toBe("first");
    expect(result.current.items[1]?.msg).toBe("third");
    expect(result.current.lastInvalid).toEqual([{ index: 1, error: expect.any(String) }]);
  });

  it("push validates", () => {
    const room = createMockRoom();
    const { result } = renderHook(() => useTypedArray(room, "log", log));
    expect(() => result.current.push({ msg: "ok", at: 2 })).not.toThrow();
    expect(() => result.current.push({ msg: 1 } as never)).toThrow();
  });

  describe("delete uses indexes into the filtered items", () => {
    function setup(raw: unknown[]) {
      const room = createMockRoom();
      const arr = room.doc.getArray<unknown>("list");
      arr.push(raw);
      const hook = renderHook(() => useTypedArray(room, "list", z.string()));
      return { arr, hook };
    }

    it("delete(0) removes the first valid item, not a peer's invalid entry", () => {
      const { arr, hook } = setup([123, "a", "b"]);
      expect(hook.result.current.items).toEqual(["a", "b"]);
      act(() => hook.result.current.delete(0));
      expect(arr.toArray()).toEqual([123, "b"]);
      expect(hook.result.current.items).toEqual(["b"]);
    });

    it("delete(1) and ranges skip interleaved invalid entries", () => {
      const { arr, hook } = setup(["a", { bad: 1 }, "b", null, "c"]);
      act(() => hook.result.current.delete(1));
      expect(arr.toArray()).toEqual(["a", { bad: 1 }, null, "c"]);
      act(() => hook.result.current.delete(0, 2));
      expect(arr.toArray()).toEqual([{ bad: 1 }, null]);
    });

    it("a count past the end deletes only the existing items", () => {
      const { arr, hook } = setup([7, "a", "b"]);
      act(() => hook.result.current.delete(1, 10));
      expect(arr.toArray()).toEqual([7, "a"]);
    });

    it("ignores out-of-range, negative and non-integer arguments", () => {
      const { arr, hook } = setup([7, "a", "b"]);
      for (const [i, c] of [
        [5, 1],
        [-1, 1],
        [0.5, 1],
        [0, 0],
        [0, -2],
        [Number.NaN, 1],
      ] as const) {
        act(() => hook.result.current.delete(i, c));
      }
      expect(arr.toArray()).toEqual([7, "a", "b"]);
    });

    it("still deletes the rendered item when a remote insert shifts positions", () => {
      const { arr, hook } = setup([{ x: 1 }, "a", "b"]);
      const staleDelete = hook.result.current.delete;
      // A peer inserts at the front after our render but before the click.
      act(() => arr.insert(0, ["z", 99]));
      act(() => staleDelete(0));
      expect(arr.toArray()).toEqual(["z", 99, { x: 1 }, "b"]);
    });

    it("deletes in one transaction", () => {
      const { arr, hook } = setup([0, "a", 1, "b", 2, "c"]);
      let updates = 0;
      arr.doc!.on("update", () => updates++);
      act(() => hook.result.current.delete(0, 3));
      expect(arr.toArray()).toEqual([0, 1, 2]);
      expect(updates).toBe(1);
    });
  });
});
