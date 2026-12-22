// @vitest-environment jsdom
/** What a hostile peer with direct write access to the doc can and can't do. */
import { describe, expect, it } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import * as Y from "yjs";
import { createMockRoom, linkMockRooms } from "../testing/createMockRoom";
import { commit, sha256Hex } from "../src/commitReveal";
import { slotFor, useFairRng, type FairRng } from "../src/useFairRng";
import { useCommitRevealHook } from "../src/useCommitRevealHook";
import { useRoster } from "../src/useRoster";
import type { YRoom } from "../src/useYRoom";

const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 30)));

// The fair-RNG wire format, as another peer would compute it.
const commitmentOf = (members: string[], id: string, salt: string, epoch = 0) =>
  sha256Hex(JSON.stringify(["mesh-fair-rng", 3, "mock-room", "k", epoch, members, id, salt]));
const digestOf = (commitments: string[]) => sha256Hex(JSON.stringify(commitments));

type Reveal = { salt: string; set: string };
const commits = (room: YRoom, epoch = 0) => room.doc.getMap<string>(`k:${epoch}:commits`);
const reveals = (room: YRoom, epoch = 0) => room.doc.getMap<Reveal>(`k:${epoch}:reveals`);
const rerolls = (room: YRoom) => room.doc.getMap<unknown>("k:rounds");

type Hook = {
  room: YRoom;
  result: { current: FairRng };
  rerender: (props: { ids: string[] }) => void;
  unmount: () => void;
};

function draw(room: YRoom, peerIds: string[]): Hook {
  const hook = renderHook(({ ids }) => useFairRng(room, "k", { peerIds: ids }), {
    initialProps: { ids: peerIds },
  });
  return Object.assign(hook, { room });
}

/** Link a room to others and exchange what each already holds. */
function connect(room: YRoom, others: YRoom[]) {
  for (const other of others) linkMockRooms(room, other);
  act(() => {
    for (const other of others) {
      Y.applyUpdate(room.doc, Y.encodeStateAsUpdate(other.doc), "remote");
      Y.applyUpdate(other.doc, Y.encodeStateAsUpdate(room.doc), "remote");
    }
  });
}

/** Phones that show up one at a time, each mounting before it has synced. */
function joinOneByOne(ids: string[]) {
  const hooks: Hook[] = [];
  for (const [i, peerId] of ids.entries()) {
    const room = createMockRoom({ peerId });
    const list = ids.slice(0, i + 1);
    const hook = draw(room, [peerId]);
    connect(
      room,
      hooks.map((h) => h.room),
    );
    hooks.push(hook);
    for (const h of hooks) h.rerender({ ids: list });
  }
  return hooks;
}

const agree = (hooks: Hook[], contributors = hooks.length) =>
  waitFor(() => {
    for (const h of hooks) {
      expect(h.result.current.ready).toBe(true);
      expect(h.result.current.contributors).toBe(contributors);
      expect(h.result.current.seed).toBe(hooks[0]!.result.current.seed);
    }
  });

describe("useFairRng against a hostile peer", () => {
  const both = ["alice", "mallory"];

  it("does not accept a copy of another peer's commitment and reveal", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = draw(room, both);
    const alice = slotFor(both, "alice");
    const mallory = slotFor(both, "mallory");
    await waitFor(() => expect(commits(room).get(alice)).toBeDefined());
    act(() => void commits(room).set(mallory, commits(room).get(alice)!));
    await waitFor(() => expect(reveals(room).get(alice)).toBeDefined());
    act(() => void reveals(room).set(mallory, reveals(room).get(alice)!));
    await settle();
    expect(result.current.ready).toBe(false);
    expect(result.current.seed).toBeNull();
  });

  it("gives no seed while a participant withholds its reveal", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = draw(room, both);
    const hash = await commitmentOf(both, "mallory", "m1");
    act(() => void commits(room).set(slotFor(both, "mallory"), hash));
    await waitFor(() => expect(result.current.contributors).toBe(1));
    expect(result.current.seed).toBeNull();
    expect(result.current.shuffle([1, 2, 3, 4, 5])).toEqual([1, 2, 3, 4, 5]);
    expect(result.current.pick([1, 2])).toBeNull();
  });

  it("ignores an entry overwritten after the commitments are locked", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = draw(room, both);
    const alice = slotFor(both, "alice");
    const mallory = slotFor(both, "mallory");
    const genuine = await commitmentOf(both, "mallory", "first");
    const forged = await commitmentOf(both, "mallory", "chosen-later");
    act(() => void commits(room).set(mallory, genuine));
    await waitFor(() => expect(reveals(room).get(alice)).toBeDefined());
    const set = reveals(room).get(alice)!.set;
    const forgedSet = await digestOf([commits(room).get(alice)!, forged]);

    act(() => {
      commits(room).set(mallory, forged);
      reveals(room).set(mallory, { salt: "chosen-later", set: forgedSet });
    });
    await settle();
    expect(result.current.seed).toBeNull();

    act(() => void reveals(room).set(mallory, { salt: "first", set }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    const seed = result.current.seed;

    act(() => void reveals(room).set(mallory, { salt: "chosen-later", set: forgedSet }));
    await settle();
    expect(result.current.seed).toBe(seed);
  });

  it("gives no seed when a member declares a different set", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = draw(room, both);
    const hash = await commitmentOf(both, "mallory", "m1");
    act(() => {
      commits(room).set(slotFor(both, "mallory"), hash);
      reveals(room).set(slotFor(both, "mallory"), { salt: "m1", set: "something else" });
    });
    await settle();
    expect(result.current.seed).toBeNull();
  });

  it("restores its own commitment and reveal when they are overwritten", async () => {
    const room = createMockRoom({ peerId: "alice" });
    draw(room, ["alice"]);
    const slot = slotFor(["alice"], "alice");
    await waitFor(() => expect(reveals(room).get(slot)).toBeDefined());
    const hash = commits(room).get(slot);
    const salt = reveals(room).get(slot)!.salt;
    act(() => {
      commits(room).set(slot, "0".repeat(64));
      reveals(room).set(slot, { salt: "not-mine", set: "x" });
    });
    await waitFor(() => {
      expect(commits(room).get(slot)).toBe(hash);
      expect(reveals(room).get(slot)!.salt).toBe(salt);
    });
  });

  it("draws afresh for a new list, and brings the old result back with the old list", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result, rerender } = draw(room, ["alice"]);
    await waitFor(() => expect(result.current.ready).toBe(true));
    const solo = result.current.seed;

    // Entries planted against the finished draw don't join it.
    act(() => void commits(room).set(slotFor(["alice"], "mallory"), "planted"));
    rerender({ ids: both });
    expect(result.current.seed).toBeNull();
    rerender({ ids: ["alice"] });
    expect(result.current.seed).toBe(solo);
  });

  it("cannot be handed a chosen draw by being left out and put back", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result, rerender } = draw(room, ["alice"]);
    await waitFor(() => expect(result.current.ready).toBe(true));
    const aliceSalt = reveals(room).get(slotFor(["alice"], "alice"))!.salt;

    // Mallory picks her salt knowing Alice's, then lists them both.
    const hash = await commitmentOf(both, "mallory", "chosen");
    rerender({ ids: ["mallory"] });
    act(() => void commits(room).set(slotFor(both, "mallory"), hash));
    await settle();
    rerender({ ids: both });
    await waitFor(() => expect(reveals(room).get(slotFor(both, "alice"))).toBeDefined());
    // The new list is a new round, and Alice has a salt Mallory hasn't seen.
    expect(reveals(room).get(slotFor(both, "alice"))!.salt).not.toBe(aliceSalt);
  });

  it("does not let an earlier reroll be brought back", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = draw(room, ["alice"]);
    await waitFor(() => expect(result.current.ready).toBe(true));
    const first = result.current.seed;
    act(() => result.current.rerollRound());
    await waitFor(() => expect(result.current.ready).toBe(true));
    const second = result.current.seed;
    expect(second).not.toBe(first);

    act(() => void rerolls(room).delete("1"));
    await waitFor(() => expect(rerolls(room).size).toBe(1));
    expect(result.current.seed).toBe(second);
  });

  it("rerolls every time a held rerollRound is called", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result } = draw(room, ["alice"]);
    await waitFor(() => expect(result.current.ready).toBe(true));
    const held = result.current.rerollRound;
    for (const count of [1, 2, 3]) {
      act(() => held());
      expect(rerolls(room).size).toBe(count);
      await waitFor(() => expect(result.current.ready).toBe(true));
    }
  });

  it("drops a draw it only watched once the phone plays", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const { result, rerender } = renderHook(
      ({ play }) => useFairRng(room, "k", { peerIds: both, autoContribute: play }),
      { initialProps: { play: false } },
    );
    // Mallory writes both halves of a draw of her choosing.
    const forged = [
      await commitmentOf(both, "alice", "a"),
      await commitmentOf(both, "mallory", "m"),
    ];
    const set = await digestOf(forged);
    act(() => {
      for (const [i, id] of both.entries()) {
        commits(room).set(slotFor(both, id), forged[i]!);
        reveals(room).set(slotFor(both, id), { salt: id[0]!, set });
      }
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    rerender({ play: true });
    await settle();
    expect(result.current.seed).toBeNull();
  });

  it("keeps the same result across a remount", async () => {
    const room = createMockRoom({ peerId: "alice" });
    const first = draw(room, ["alice"]);
    await waitFor(() => expect(first.result.current.ready).toBe(true));
    const seed = first.result.current.seed;
    first.unmount();
    expect(draw(room, ["alice"]).result.current.seed).toBe(seed);
  });

  it("shows a late watcher nothing rather than a rewritten draw", async () => {
    const ids = ["alice", "bob", "mallory"];
    const hooks = joinOneByOne(ids);
    await agree(hooks);
    hooks[2]!.unmount();
    // After the draw Mallory swaps in a commitment and salt of her choosing.
    const room = hooks[2]!.room;
    const hash = await commitmentOf(ids, "mallory", "chosen");
    const set = await digestOf(
      ids.map((id) => (id === "mallory" ? hash : commits(room).get(slotFor(ids, id))!)),
    );
    act(() => {
      commits(room).set(slotFor(ids, "mallory"), hash);
      reveals(room).set(slotFor(ids, "mallory"), { salt: "chosen", set });
    });

    const late = draw(createMockRoom({ peerId: "late" }), ids);
    connect(late.room, [hooks[0]!.room]);
    await settle();
    expect(late.result.current.seed).toBeNull();
  });
});

describe("useFairRng: every phone ends on the same result", () => {
  it("as phones join one at a time, without any reroll", async () => {
    const hooks = joinOneByOne(["alice", "bob", "carol", "dave"]);
    await agree(hooks);
    await settle();
    expect(rerolls(hooks[0]!.room).size).toBe(0);
  });

  it("after a phone sleeps through a reroll and wakes", async () => {
    const all = ["alice", "bob", "carol"];
    const [a, b, c] = joinOneByOne(all) as [Hook, Hook, Hook];
    await agree([a, b, c]);
    const before = a.result.current.seed;

    c.unmount();
    for (const h of [a, b]) h.rerender({ ids: ["alice", "bob"] });
    await agree([a, b]);
    act(() => a.result.current.rerollRound());
    await agree([a, b]);

    // Her screen comes back: same phone, same memory.
    const woken = draw(c.room, all);
    for (const h of [a, b]) h.rerender({ ids: all });
    await agree([a, b, woken]);
    expect(a.result.current.seed).not.toBe(before);
  });

  it("for a watcher that arrives after a player left", async () => {
    const [a, b, c] = joinOneByOne(["alice", "bob", "carol"]) as [Hook, Hook, Hook];
    await agree([a, b, c]);
    c.unmount();
    for (const h of [a, b]) h.rerender({ ids: ["alice", "bob"] });

    const room = createMockRoom({ peerId: "watcher" });
    const watcher = renderHook(() =>
      useFairRng(room, "k", { peerIds: ["alice", "bob"], autoContribute: false }),
    );
    connect(room, [a.room, b.room]);
    await agree([a, Object.assign(watcher, { room }) as unknown as Hook], 2);
  });

  it("lets a phone outside a frozen list watch the room's result", async () => {
    const a = draw(createMockRoom({ peerId: "alice" }), ["alice"]);
    await waitFor(() => expect(a.result.current.ready).toBe(true));

    // A late phone draws alone before syncing, then learns the frozen list.
    const late = draw(createMockRoom({ peerId: "late" }), ["late"]);
    await waitFor(() => expect(late.result.current.ready).toBe(true));
    connect(late.room, [a.room]);
    late.rerender({ ids: ["alice"] });
    await agree([a, late], 1);
  });

  it("does not let deleting reroll keys inflate the count", async () => {
    const ids = ["alice", "bob", "carol", "dave"];
    const hooks = joinOneByOne(ids);
    await agree(hooks);
    act(() => hooks[0]!.result.current.rerollRound());
    await agree(hooks);
    for (let i = 0; i < 6; i++) {
      act(() => void rerolls(hooks[1]!.room).delete("1"));
      await settle();
    }
    expect(hooks.map((h) => rerolls(h.room).size)).toEqual([1, 1, 1, 1]);
    await agree(hooks);
  });

  it("with a live roster", async () => {
    const rooms: YRoom[] = [];
    const phones: Hook[] = [];
    for (const [i, peerId] of ["alice", "bob", "carol"].entries()) {
      const room = createMockRoom({ peerId, deviceId: `device-${peerId}` });
      const hook = renderHook(() => {
        const roster = useRoster(room, { heartbeatMs: 25 });
        return useFairRng(room, "k", { peerIds: roster.present });
      });
      connect(room, rooms);
      rooms.push(room);
      phones.push(Object.assign(hook, { room }) as unknown as Hook);
      await agree(phones, i + 1);
    }
    const seed = phones[0]!.result.current.seed;
    await act(() => new Promise<void>((r) => setTimeout(r, 200)));
    expect(phones.map((p) => p.result.current.seed)).toEqual([seed, seed, seed]);
    expect(rerolls(rooms[0]!).size).toBe(0);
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
    const members = ["alice", "x"];
    const slot = slotFor(members, "x");
    act(() => {
      (commits(room) as Y.Map<unknown>).set(slot, 1n);
      (reveals(room) as Y.Map<unknown>).set(slot, { salt: 1n, set: 2n });
      (commits(room) as Y.Map<unknown>).set("y", { nested: 1n });
    });
    const { result } = draw(room, members);
    await settle();
    expect(result.current.seed).toBeNull();

    const hash = await commitmentOf(members, "x", "s");
    act(() => void commits(room).set(slot, hash));
    await waitFor(() => expect(reveals(room).get(slotFor(members, "alice"))).toBeDefined());
    const { set } = reveals(room).get(slotFor(members, "alice"))!;
    act(() => void reveals(room).set(slot, { salt: "s", set }));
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
    const first = result.current.seed;
    act(() => {
      rerolls(room).set("junk", 1n);
      rerolls(room).set(String(Number.MAX_SAFE_INTEGER), "huge");
    });
    await settle();
    // Keys that aren't the next reroll change nothing.
    expect(result.current.seed).toBe(first);
    const before = result.current.seed;
    act(() => result.current.rerollRound());
    expect(result.current.seed).not.toBe(before);
    await waitFor(() => expect(result.current.ready).toBe(true));
  });
});
