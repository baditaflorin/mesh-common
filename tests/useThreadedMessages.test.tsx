// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import * as Y from "yjs";
import type { YRoom } from "../src/useYRoom";
import { useThreadedMessages } from "../src/useThreadedMessages";

function room(peerId: string, doc: Y.Doc = new Y.Doc()): YRoom {
  return { doc, provider: null, peerId, peerCount: 0, roomId: "test" };
}

describe("useThreadedMessages", () => {
  it("posts a top-level message", () => {
    const r = room("alice");
    const { result } = renderHook(() => useThreadedMessages<string>(r));
    act(() => result.current.post({ id: "m1", body: "hello", by: "alice", at: 100 }));
    expect(result.current.flat).toHaveLength(1);
    expect(result.current.flat[0]?.id).toBe("m1");
    expect(result.current.flat[0]?.body).toBe("hello");
    expect(result.current.flat[0]?.parent).toBeUndefined();
  });

  it("replies attach to parents and flatten depth-first", () => {
    const r = room("alice");
    const { result } = renderHook(() => useThreadedMessages<string>(r));
    act(() => {
      result.current.post({ id: "m1", body: "root", by: "alice", at: 100 });
      result.current.reply("m1", { id: "m2", body: "reply-1", by: "bob", at: 200 });
      result.current.reply("m2", { id: "m3", body: "reply-1.1", by: "alice", at: 300 });
      result.current.reply("m1", { id: "m4", body: "reply-2", by: "carol", at: 400 });
      result.current.post({ id: "m5", body: "another root", by: "bob", at: 500 });
    });
    expect(result.current.threads.map((t) => [t.node.id, t.depth])).toEqual([
      ["m1", 0],
      ["m2", 1],
      ["m3", 2],
      ["m4", 1],
      ["m5", 0],
    ]);
  });

  it("repliesOf returns direct children only", () => {
    const r = room("alice");
    const { result } = renderHook(() => useThreadedMessages<string>(r));
    act(() => {
      result.current.post({ id: "m1", body: "root", by: "alice", at: 100 });
      result.current.reply("m1", { id: "m2", body: "a", by: "bob", at: 200 });
      result.current.reply("m2", { id: "m3", body: "deeper", by: "carol", at: 300 });
    });
    expect(result.current.repliesOf("m1").map((m) => m.id)).toEqual(["m2"]);
  });

  it("post is idempotent on duplicate ids", () => {
    const r = room("alice");
    const { result } = renderHook(() => useThreadedMessages<string>(r));
    act(() => {
      result.current.post({ id: "m1", body: "first", by: "alice", at: 100 });
      result.current.post({ id: "m1", body: "second", by: "bob", at: 200 });
    });
    expect(result.current.flat).toHaveLength(1);
    expect(result.current.flat[0]?.body).toBe("first");
  });

  it("remove drops the message; replies become orphans", () => {
    const r = room("alice");
    const { result } = renderHook(() => useThreadedMessages<string>(r));
    act(() => {
      result.current.post({ id: "m1", body: "root", by: "alice", at: 100 });
      result.current.reply("m1", { id: "m2", body: "child", by: "bob", at: 200 });
    });
    act(() => result.current.remove("m1"));
    expect(result.current.flat).toHaveLength(1);
    expect(result.current.flat[0]?.id).toBe("m2");
    // m2 still references missing parent — that's intentional, callers can re-parent or filter.
    expect(result.current.flat[0]?.parent).toBe("m1");
  });

  it("byId finds messages O(n)", () => {
    const r = room("alice");
    const { result } = renderHook(() => useThreadedMessages<string>(r));
    act(() => result.current.post({ id: "m1", body: "hi", by: "alice", at: 100 }));
    expect(result.current.byId("m1")?.body).toBe("hi");
    expect(result.current.byId("nope")).toBeUndefined();
  });
});

describe("useThreadedMessages with hostile peer records", () => {
  // Peers write straight into the shared Y.Map, so these records bypass
  // post()/reply() exactly as a modified client would.
  function seed(doc: Y.Doc, records: Record<string, unknown>) {
    const map = doc.getMap<unknown>("mesh:threads");
    doc.transact(() => {
      for (const [k, v] of Object.entries(records)) map.set(k, v);
    });
  }

  it("ignores a record whose id differs from its key (the duplicate-id loop)", () => {
    const doc = new Y.Doc();
    seed(doc, {
      r: { id: "r", body: "root", by: "alice", at: 1 },
      // Claims to be "r" and to reply to "r": without the key check the walk
      // re-enters "r" forever.
      evil: { id: "r", parent: "r", body: "loop", by: "mallory", at: 2 },
    });
    const r = room("alice", doc);
    const { result } = renderHook(() => useThreadedMessages<string>(r));
    expect(result.current.flat.map((m) => m.body)).toEqual(["root"]);
    expect(result.current.threads.map((t) => [t.node.id, t.depth])).toEqual([["r", 0]]);
  });

  it("renders self-parent and two-node cycles without throwing", () => {
    const doc = new Y.Doc();
    seed(doc, {
      root: { id: "root", body: "root", by: "alice", at: 1 },
      self: { id: "self", parent: "self", body: "me", by: "mallory", at: 2 },
      a: { id: "a", parent: "b", body: "a", by: "mallory", at: 3 },
      b: { id: "b", parent: "a", body: "b", by: "mallory", at: 4 },
    });
    const r = room("alice", doc);
    const { result } = renderHook(() => useThreadedMessages<string>(r));
    // Unreachable from any root, so not in the rendered tree; still in flat.
    expect(result.current.threads.map((t) => t.node.id)).toEqual(["root"]);
    expect(result.current.flat).toHaveLength(4);
  });

  it("walks a 10,000-deep reply chain without overflowing the stack", () => {
    const doc = new Y.Doc();
    const depth = 10_000; // the old recursive walk overflowed below 5,000 in plain Node
    const records: Record<string, unknown> = { m0: { id: "m0", body: "0", by: "a", at: 0 } };
    for (let i = 1; i <= depth; i++) {
      records[`m${i}`] = { id: `m${i}`, parent: `m${i - 1}`, body: String(i), by: "a", at: i };
    }
    seed(doc, records);
    const r = room("alice", doc);
    const { result } = renderHook(() => useThreadedMessages<string>(r));
    expect(result.current.threads).toHaveLength(depth + 1);
    expect(result.current.threads[depth]?.depth).toBe(depth);
    expect(result.current.threads[depth]?.node.id).toBe(`m${depth}`);
  });

  it("keeps siblings in chronological order after the iterative walk", () => {
    const doc = new Y.Doc();
    seed(doc, {
      r: { id: "r", body: "root", by: "a", at: 1 },
      c3: { id: "c3", parent: "r", body: "c3", by: "a", at: 30 },
      c1: { id: "c1", parent: "r", body: "c1", by: "a", at: 10 },
      c2: { id: "c2", parent: "r", body: "c2", by: "a", at: 20 },
      g1: { id: "g1", parent: "c1", body: "g1", by: "a", at: 40 },
    });
    const r = room("alice", doc);
    const { result } = renderHook(() => useThreadedMessages<string>(r));
    expect(result.current.threads.map((t) => [t.node.id, t.depth])).toEqual([
      ["r", 0],
      ["c1", 1],
      ["g1", 2],
      ["c2", 1],
      ["c3", 1],
    ]);
  });

  it("drops records with the wrong shape", () => {
    const doc = new Y.Doc();
    seed(doc, {
      ok: { id: "ok", body: "fine", by: "alice", at: 1 },
      nul: null,
      str: "not an object",
      nan: { id: "nan", body: "x", by: "m", at: Number.NaN },
      inf: { id: "inf", body: "x", by: "m", at: Number.POSITIVE_INFINITY },
      strAt: { id: "strAt", body: "x", by: "m", at: "100" },
      noBy: { id: "noBy", body: "x", at: 2 },
      numParent: { id: "numParent", parent: 7, body: "x", by: "m", at: 3 },
    });
    const r = room("alice", doc);
    const { result } = renderHook(() => useThreadedMessages<string>(r));
    expect(result.current.flat.map((m) => m.id)).toEqual(["ok"]);
    expect(result.current.byId("nan")).toBeUndefined();
  });

  it("picks up a hostile write that arrives after mount", () => {
    const doc = new Y.Doc();
    seed(doc, { r: { id: "r", body: "root", by: "alice", at: 1 } });
    const r = room("alice", doc);
    const { result } = renderHook(() => useThreadedMessages<string>(r));
    act(() => seed(doc, { evil: { id: "r", parent: "r", body: "loop", by: "mallory", at: 2 } }));
    expect(result.current.threads.map((t) => t.node.id)).toEqual(["r"]);
  });
});
