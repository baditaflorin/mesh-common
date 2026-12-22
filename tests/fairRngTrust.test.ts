// @vitest-environment jsdom
/** What a hostile peer with direct write access to the doc can and can't do. */
import { describe, expect, it } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import * as Y from "yjs";
import { createMockRoom, linkMockRooms } from "../testing/createMockRoom";
import { commit, sha256Hex } from "../src/commitReveal";
import { useFairRng } from "../src/useFairRng";
import { useCommitRevealHook } from "../src/useCommitRevealHook";
import { useRoster } from "../src/useRoster";
import type { YRoom } from "../src/useYRoom";

const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 30)));

/** The fair-RNG wire format, as another peer would compute it. */
const bound = (id: string, salt: string, epoch = 0) =>
  sha256Hex(JSON.stringify(["mesh-fair-rng", 2, "mock-room", "k", epoch, id, salt]));

const commits = (room: YRoom, epoch = 0) => room.doc.getMap<string>(`k:${epoch}:commits`);
const reveals = (room: YRoom, epoch = 0) =>
  room.doc.getMap<{ salt: string; set?: string[][] }>(`k:${epoch}:reveals`);
const rounds = (room: YRoom) => room.doc.getArray<number>("k:rounds");
const epochOf = (room: YRoom) => rounds(room).length;

/** The seed everyone would derive from these (peerId, salt) pairs. */
const seedOf = async (pairs: string[][], epoch = 0) => {
  const digest = await sha256Hex(
    JSON.stringify(["mesh-fair-rng-seed", 2, "mock-room", "k", epoch, pairs]),
  );
  return parseInt(digest.slice(0, 8), 16) / 0x100000000;
};

function draw(room: YRoom, peerIds: string[]) {
  const hook = renderHook(({ ids }) => useFairRng(room, "k", { peerIds: ids }), {
    initialProps: { ids: peerIds },
  });
  return Object.assign(hook, { room });
}

describe("useFairRng against a hostile peer", () => {
  it("does not accept a copy of another peer's commitment and reveal", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = draw(room, ["alice", "mallory"]);
    await waitFor(() => expect(commits(room).get("alice")).toBeDefined());
    act(() => void commits(room).set("mallory", commits(room).get("alice")!));
    await waitFor(() => expect(reveals(room).get("alice")).toBeDefined());
    act(() => void reveals(room).set("mallory", reveals(room).get("alice")!));
    await settle();
    expect(result.current.ready).toBe(false);
    expect(result.current.seed).toBeNull();
  });

  it("gives no seed while a participant withholds its reveal", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = draw(room, ["alice", "mallory"]);
    const hash = await bound("mallory", "m1");
    act(() => void commits(room).set("mallory", hash));
    await waitFor(() => expect(result.current.contributors).toBe(1));
    expect(result.current.seed).toBeNull();
    expect(result.current.shuffle([1, 2, 3, 4, 5])).toEqual([1, 2, 3, 4, 5]);
    expect(result.current.pick([1, 2])).toBeNull();
  });

  it("ignores an entry overwritten after the set is locked", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = draw(room, ["alice", "bob"]);
    const genuine = await bound("bob", "bob-salt");
    const forged = await bound("bob", "chosen-later");
    act(() => void commits(room).set("bob", genuine));
    await waitFor(() => expect(reveals(room).get("alice")).toBeDefined());

    act(() => {
      commits(room).set("bob", forged);
      reveals(room).set("bob", { salt: "chosen-later" });
    });
    await settle();
    expect(result.current.seed).toBeNull();

    act(() => void reveals(room).set("bob", { salt: "bob-salt" }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    const seed = result.current.seed;

    act(() => void reveals(room).set("bob", { salt: "chosen-later" }));
    await settle();
    expect(result.current.seed).toBe(seed);
  });

  it("restores its own commitment and reveal when they are overwritten", async () => {
    const room = createMockRoom({ peerId: "alice" });
    draw(room, ["alice"]);
    await waitFor(() => expect(reveals(room).get("alice")).toBeDefined());
    const hash = commits(room).get("alice");
    const salt = reveals(room).get("alice")!.salt;
    act(() => {
      commits(room).set("alice", "0".repeat(64));
      reveals(room).set("alice", { salt: "not-mine" });
    });
    await waitFor(() => {
      expect(commits(room).get("alice")).toBe(hash);
      expect(reveals(room).get("alice")!.salt).toBe(salt);
    });
  });

  it("starts a new round for a participant who arrives after the draw", async () => {
    const roomA = createMockRoom({ peerId: "alice" });
    const roomB = createMockRoom({ peerId: "bob" });
    const a = draw(roomA, ["alice"]);
    await waitFor(() => expect(a.result.current.ready).toBe(true));

    const unlink = linkMockRooms(roomA, roomB);
    const b = draw(roomB, ["alice", "bob"]);
    a.rerender({ ids: ["alice", "bob"] });
    // The link only relays new writes, so hand bob the state alice already has.
    act(() => Y.applyUpdate(roomB.doc, Y.encodeStateAsUpdate(roomA.doc), "remote"));

    await waitFor(() => {
      expect(epochOf(roomA)).toBeGreaterThan(0);
      expect(a.result.current.ready).toBe(true);
      expect(b.result.current.ready).toBe(true);
      expect(a.result.current.contributors).toBe(2);
      expect(b.result.current.seed).toBe(a.result.current.seed);
    });
    unlink();
  });

  it("never adds a late entry to a finished draw", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result, rerender } = draw(room, ["alice"]);
    await waitFor(() => expect(result.current.ready).toBe(true));
    const seed = result.current.seed;
    const ground = await bound("mallory", "ground");
    act(() => {
      commits(room).set("mallory", ground);
      reveals(room).set("mallory", { salt: "ground" });
    });
    rerender({ ids: ["alice", "mallory"] });
    await settle();
    expect(result.current.seed).toBe(seed);

    // Claiming a set of its own forces a new round, with new commitments.
    act(() => {
      reveals(room).set("mallory", { salt: "ground", set: [["mallory", ground]] });
    });
    await waitFor(() => expect(epochOf(room)).toBe(1));
    expect(result.current.seed).toBeNull();
  });

  it("starts a new round when a locked participant leaves without revealing", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result, rerender } = draw(room, ["alice", "bob"]);
    const hash = await bound("bob", "b1");
    act(() => void commits(room).set("bob", hash));
    await waitFor(() => expect(result.current.contributors).toBe(1));
    rerender({ ids: ["alice"] });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(epochOf(room)).toBe(1);
  });

  it("cannot be handed a chosen draw by being left out and put back", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result, rerender } = draw(room, ["alice"]);
    await waitFor(() => expect(result.current.ready).toBe(true));
    const aliceHash = commits(room).get("alice")!;
    const aliceSalt = reveals(room).get("alice")!.salt;

    // Alice's salt is public. Mallory picks hers knowing it, then lists both.
    const hash = await bound("mallory", "chosen");
    const forged = await seedOf([
      ["alice", aliceSalt],
      ["mallory", "chosen"],
    ]);
    rerender({ ids: ["mallory"] });
    act(() => {
      commits(room).set("mallory", hash);
      reveals(room).set("mallory", {
        salt: "chosen",
        set: [
          ["alice", aliceHash],
          ["mallory", hash],
        ],
      });
    });
    await settle();
    rerender({ ids: ["alice", "mallory"] });
    await settle();
    expect(result.current.seed).not.toBe(forged);
    expect(epochOf(room)).toBe(1);
  });

  it("lets a phone outside the list watch the room's result", async () => {
    const roomA = createMockRoom({ peerId: "alice" });
    const a = draw(roomA, ["alice"]);
    await waitFor(() => expect(a.result.current.ready).toBe(true));

    // A late phone draws alone before syncing, then learns the frozen list.
    const roomB = createMockRoom({ peerId: "late" });
    const b = draw(roomB, ["late"]);
    await waitFor(() => expect(b.result.current.ready).toBe(true));
    act(() => Y.applyUpdate(roomB.doc, Y.encodeStateAsUpdate(roomA.doc), "remote"));
    b.rerender({ ids: ["alice"] });

    await waitFor(() => expect(b.result.current.seed).toBe(a.result.current.seed));
    expect(epochOf(roomB)).toBe(0);
  });

  it("does not let an older round be brought back", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = draw(room, ["alice"]);
    await waitFor(() => expect(result.current.ready).toBe(true));
    const first = result.current.seed;
    act(() => result.current.rerollRound());
    await waitFor(() => expect(result.current.ready).toBe(true));
    const second = result.current.seed;
    expect(second).not.toBe(first);

    act(() => rounds(room).delete(0, rounds(room).length));
    await waitFor(() => expect(epochOf(room)).toBe(1));
    expect(result.current.seed).toBe(second);
  });

  it("keeps the same result across a remount", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const first = draw(room, ["alice"]);
    await waitFor(() => expect(first.result.current.ready).toBe(true));
    const seed = first.result.current.seed;
    first.unmount();
    const second = draw(room, ["alice"]);
    expect(second.result.current.seed).toBe(seed);
  });
});

describe("useFairRng: every phone ends on the same result", () => {
  function phones(ids: string[]) {
    const rooms = ids.map((peerId) => createMockRoom({ peerId }));
    for (const [i, a] of rooms.entries()) for (const b of rooms.slice(i + 1)) linkMockRooms(a, b);
    return { rooms, hooks: rooms.map((room) => draw(room, ids)) };
  }
  const agree = (hooks: Array<{ result: { current: ReturnType<typeof useFairRng> } }>) =>
    waitFor(() => {
      for (const h of hooks) {
        expect(h.result.current.ready).toBe(true);
        expect(h.result.current.seed).toBe(hooks[0]!.result.current.seed);
      }
    });

  it("after one phone sleeps through a reroll and wakes", async () => {
    const all = ["alice", "bob", "carol"];
    const { hooks } = phones(all);
    const [a, b, c] = hooks as [(typeof hooks)[0], (typeof hooks)[0], (typeof hooks)[0]];
    await agree(hooks);

    // Carol drops off the roster (her hook stops being driven) and the rest reroll.
    c.unmount();
    a.rerender({ ids: ["alice", "bob"] });
    b.rerender({ ids: ["alice", "bob"] });
    act(() => a.result.current.rerollRound());
    await agree([a, b]);

    // Her screen comes back: same phone, same memory.
    const woken = draw(c.room, all);
    a.rerender({ ids: all });
    b.rerender({ ids: all });
    await agree([a, b, woken]);
    expect(woken.result.current.contributors).toBe(3);
  });

  it("for a watcher who arrives after a player left", async () => {
    const { rooms, hooks } = phones(["alice", "bob", "carol"]);
    await agree(hooks);
    hooks[2]!.unmount();

    const room = createMockRoom({ peerId: "watcher" });
    linkMockRooms(room, rooms[0]!);
    const watcher = renderHook(() =>
      useFairRng(room, "k", { peerIds: ["alice", "bob"], autoContribute: false }),
    );
    act(() => Y.applyUpdate(room.doc, Y.encodeStateAsUpdate(rooms[0]!.doc), "remote"));
    hooks[0]!.rerender({ ids: ["alice", "bob"] });
    hooks[1]!.rerender({ ids: ["alice", "bob"] });
    await agree([hooks[0]!, watcher]);
    expect(watcher.result.current.contributors).toBe(3);
  });

  it("shows a watcher nothing when listed peers are split evenly", async () => {
    const room = createMockRoom({ peerId: "watcher" });
    for (const id of ["alice", "mallory"]) {
      const hash = await bound(id, "s");
      commits(room).set(id, hash);
      reveals(room).set(id, { salt: "s", set: [[id, hash]] });
    }
    const { result } = renderHook(() =>
      useFairRng(room, "k", { peerIds: ["alice", "mallory"], autoContribute: false }),
    );
    await settle();
    expect(result.current.seed).toBeNull();
  });

  it("shows a late watcher nothing rather than a rewritten draw", async () => {
    const { rooms, hooks } = phones(["alice", "bob", "mallory"]);
    await agree(hooks);
    hooks[2]!.unmount();
    // After the draw Mallory swaps in a commitment and salt of her choosing.
    const hash = await bound("mallory", "chosen");
    act(() => {
      commits(rooms[2]!).set("mallory", hash);
      const old = reveals(rooms[2]!).get("mallory")!;
      reveals(rooms[2]!).set("mallory", {
        salt: "chosen",
        set: old.set!.map(([id, h]) => [id!, id === "mallory" ? hash : h!]),
      });
    });

    const room = createMockRoom({ peerId: "late" });
    const late = draw(room, ["alice", "bob", "mallory"]);
    act(() => Y.applyUpdate(room.doc, Y.encodeStateAsUpdate(rooms[0]!.doc), "remote"));
    await settle();
    expect(late.result.current.seed).toBeNull();
  });
});

describe("useFairRng with a live roster", () => {
  it("settles on one shared draw as phones join one at a time", async () => {
    const rooms: YRoom[] = [];
    const phones: Array<{ result: { current: ReturnType<typeof useFairRng> } }> = [];
    const unlinks: Array<() => void> = [];
    const join = (peerId: string) => {
      const room = createMockRoom({ peerId, deviceId: `device-${peerId}` });
      for (const other of rooms) unlinks.push(linkMockRooms(room, other));
      phones.push(
        renderHook(() => {
          const roster = useRoster(room, { heartbeatMs: 25 });
          return useFairRng(room, "k", { peerIds: roster.present });
        }),
      );
      // The newcomer mounts on an empty doc and syncs afterwards, as on a phone.
      act(() => {
        for (const other of rooms) {
          Y.applyUpdate(room.doc, Y.encodeStateAsUpdate(other.doc), "remote");
          Y.applyUpdate(other.doc, Y.encodeStateAsUpdate(room.doc), "remote");
        }
      });
      rooms.push(room);
    };

    for (const [i, id] of ["alice", "bob", "carol"].entries()) {
      join(id);
      await waitFor(() => {
        for (const p of phones) {
          expect(p.result.current.contributors).toBe(i + 1);
          expect(p.result.current.ready).toBe(true);
          expect(p.result.current.seed).toBe(phones[0]!.result.current.seed);
        }
      });
    }

    // At most one redraw per arrival, and none once everyone is in.
    const epoch = epochOf(rooms[0]!);
    expect(epoch).toBeLessThanOrEqual(2);
    const seed = phones[0]!.result.current.seed;
    await act(() => new Promise<void>((r) => setTimeout(r, 200)));
    expect(rooms.map(epochOf)).toEqual([epoch, epoch, epoch]);
    expect(phones.map((p) => p.result.current.seed)).toEqual([seed, seed, seed]);
    unlinks.forEach((u) => u());
  });

  it("does not redraw forever when two tabs take turns in the roster", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { rerender } = draw(room, ["alice", "tab1"]);
    const addCommit = async (id: string) => {
      const epoch = epochOf(room);
      const hash = await bound(id, "s", epoch);
      act(() => void commits(room, epoch).set(id, hash));
      await settle();
    };
    for (let i = 0; i < 6; i++) {
      const tab = i % 2 ? "tab2" : "tab1";
      rerender({ ids: ["alice", tab] });
      await addCommit(tab);
    }
    const epoch = epochOf(room);
    for (let i = 0; i < 4; i++) {
      const tab = i % 2 ? "tab2" : "tab1";
      rerender({ ids: ["alice", tab] });
      await addCommit(tab);
    }
    expect(epochOf(room)).toBe(epoch);
  });
});

describe("useCommitRevealHook against a hostile peer", () => {
  type Vote = { vote: "yes" | "no" };

  async function ballot() {
    const room = createMockRoom({ peerId: "alice" });
    const hook = renderHook(() => useCommitRevealHook<Vote>(room, "app", "ballot"));
    await act(() => hook.result.current.commit({ vote: "yes" }));
    await act(() => hook.result.current.reveal());
    await waitFor(() => expect(hook.result.current.verified).toBe(true));
    const hashes = room.doc.getMap<string>("ballot:commits");
    const opens = room.doc.getMap<{ salt: string; payload: Vote }>("ballot:reveals");
    return { ...hook, hashes, opens };
  }

  it("does not count a copied commitment and reveal", async () => {
    const { result, hashes, opens } = await ballot();
    act(() => {
      hashes.set("mallory", hashes.get("alice")!);
      opens.set("mallory", opens.get("alice")!);
    });
    await settle();
    expect(result.current.entries.mallory?.reveal).toBeUndefined();
    expect(result.current.entries.alice?.reveal?.payload).toEqual({ vote: "yes" });
  });

  it("does not count a reveal that was changed or never committed", async () => {
    const { result, opens } = await ballot();
    act(() => {
      opens.set("alice", { ...opens.get("alice")!, payload: { vote: "no" } });
      opens.set("nobody", { salt: "s", payload: { vote: "no" } });
    });
    await settle();
    expect(result.current.entries.alice?.reveal).toBeUndefined();
    expect(result.current.entries.nobody).toBeUndefined();
    expect(result.current.verified).toBe(false);
  });

  it("still opens commitments made before they were bound to a peer", async () => {
    const { result, hashes, opens } = await ballot();
    const old = await commit(JSON.stringify({ vote: "no" }), "old-salt");
    act(() => {
      hashes.set("bob", old.hash);
      opens.set("bob", { salt: "old-salt", payload: { vote: "no" } });
    });
    await waitFor(() =>
      expect(result.current.entries.bob?.reveal?.payload).toEqual({ vote: "no" }),
    );
  });
});

describe("junk written by a peer", () => {
  it("does not crash the draw", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = draw(room, ["alice"]);
    act(() => {
      (commits(room) as Y.Map<unknown>).set("x", 1n);
      (reveals(room) as Y.Map<unknown>).set("x", { salt: 1n, set: [[1n, 2n]] });
      (reveals(room) as Y.Map<unknown>).set("y", { salt: "s", set: [["y", 1n]] });
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
  });

  it("does not crash commit-reveal", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = renderHook(() => useCommitRevealHook<unknown>(room, "app", "ballot"));
    act(() => {
      room.doc.getMap("ballot:commits").set("x", "00");
      room.doc.getMap("ballot:reveals").set("x", { salt: "s", payload: 1n });
    });
    await settle();
    expect(result.current.entries.x?.reveal).toBeUndefined();
  });

  it("does not stop later rerolls", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = draw(room, ["alice"]);
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => void (rounds(room) as Y.Array<unknown>).push([Number.MAX_SAFE_INTEGER, "junk"]));
    await waitFor(() => expect(result.current.ready).toBe(true));
    const before = result.current.seed;
    act(() => result.current.rerollRound());
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.seed).not.toBe(before);
  });
});
