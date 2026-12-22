import { useEffect, useState } from "react";
import type * as Y from "yjs";
import type { YRoom } from "./useYRoom";
import { randomSalt, sha256Hex } from "./commitReveal";

export type FairRng = {
  /** Seed in [0, 1) shared by everyone in the draw. Null until `ready`. */
  seed: number | null;
  /** True iff every participant locked into this round has a verified reveal, and there are at least `minContributors`. */
  ready: boolean;
  /** How many of this round's participants have a verified reveal. */
  contributors: number;
  /** Deterministic Fisher-Yates shuffle. Pure — same input + seed = same output. Returns a copy of the input until `ready`. */
  shuffle: <T>(arr: readonly T[]) => T[];
  /** Pick one item deterministically. Null until `ready`. */
  pick: <T>(arr: readonly T[]) => T | null;
  /**
   * Start a fresh round for the whole room: bumps the round epoch, which
   * points every peer at brand-new (empty) commit/reveal maps. Everyone
   * blind-commits again before anyone reveals — this is a full-room reroll,
   * not a private redo of just your own salt.
   */
  rerollRound: () => void;
};

/** What this client remembers about one round. Never taken from the doc. */
type Round = {
  salt: string;
  /** Members' commitments, fixed the first time all of them had committed. */
  locked: string[] | null;
  seed: number | null;
  contributors: number;
};

// Kept per doc rather than per hook instance, so remounting a component can't
// make this client accept different commitments for the same round.
const memory = new WeakMap<Y.Doc, { epochs: Map<string, number>; rounds: Map<string, Round> }>();

function memoryFor(doc: Y.Doc) {
  let store = memory.get(doc);
  if (!store) {
    store = { epochs: new Map(), rounds: new Map() };
    memory.set(doc, store);
  }
  return store;
}

/** Highest reroll count seen, so an earlier round can't be brought back. */
function epochFor(doc: Y.Doc, key: string, count: number): number {
  const { epochs } = memoryFor(doc);
  const epoch = Math.max(epochs.get(key) ?? 0, count);
  epochs.set(key, epoch);
  return epoch;
}

// Rerolls are the keys "1", "2", … in order. Anything else doesn't count.
function countRerolls(counter: { has(key: string): boolean }): number {
  let count = 0;
  while (counter.has(String(count + 1))) count++;
  return count;
}

function roundFor(doc: Y.Doc, id: string): Round {
  const { rounds } = memoryFor(doc);
  let round = rounds.get(id);
  if (!round) {
    round = { salt: randomSalt(), locked: null, seed: null, contributors: 0 };
    rounds.set(id, round);
  }
  return round;
}

// FNV-1a. Only names a member set in the doc; commitments bind the full list.
function shortHash(text: string, basis: number): string {
  let hash = basis;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** The doc key holding `peerId`'s entry for the round played by `members`. */
export function slotFor(members: readonly string[], peerId: string): string {
  const text = JSON.stringify(members);
  return `${shortHash(text, 0x811c9dc5)}${shortHash(text, 0x050c5d1f)}:${peerId}`;
}

// Anything read from the doc may be junk, so only strings are ever taken.
const asString = (value: unknown): string | null => (typeof value === "string" ? value : null);

const saltOf = (reveal: unknown) => asString((reveal as { salt?: unknown } | null)?.salt);

/** Digest of the commitments a peer says it locked before revealing. */
const setOf = (reveal: unknown) => asString((reveal as { set?: unknown } | null)?.set);

/**
 * Fair RNG — commit-reveal group entropy. Powers fortune-cookie,
 * secret-mission, uno-lite deck shuffle, fair-team draws.
 *
 * A round belongs to one reroll count and one exact set of `peerIds`. When the
 * set changes, that is a different round with fresh salts; when an earlier set
 * comes back, so does its result.
 *
 * 1. Each listed phone publishes a commitment: SHA-256 over the room, key,
 *    reroll count, member list, its own peerId and a secret salt. A copied
 *    commitment verifies for nobody but its owner.
 * 2. Once every member has committed, a listed phone *locks* those
 *    commitments, then publishes its salt and a digest of what it locked.
 * 3. The seed is SHA-256 over all the salts, and only once every member's salt
 *    matches its locked commitment and every member declares the same set.
 *    Until then `seed` is null.
 *
 * A phone that isn't in `peerIds`, or has `autoContribute: false`, only
 * watches: it needs every member to declare the set it sees in the doc.
 *
 * What this does and doesn't protect. A playing phone only shows results
 * built from commitments locked before it revealed its own salt, so nobody can
 * choose that result. Writes to the doc are not signed, though: a hostile peer
 * can stall a round or make phones disagree, try other results by rerolling or
 * changing the roster until it likes one, pose as a peer that has not written
 * yet, rewrite the entries of a peer that has left (changing what a late
 * watcher sees), or edit whatever `peerIds` is built from to leave a phone
 * out, which then only watches.
 *
 * The draw waits for every listed peer, so `peerIds` must be the same on every
 * phone. Phones that see a player the others don't stay at `seed: null` until
 * the lists match (`useRoster` can differ when a phone's clock is far off).
 * Pass a live list; if you freeze one, refresh it when you reroll, or a peer
 * that has left keeps `seed` null.
 *
 * Every phone in a room must run a build with this same scheme.
 *
 * `peerIds` should be the room's live roster (e.g. `useRoster().present`).
 */
export function useFairRng(
  room: YRoom | null,
  key: string,
  opts: {
    /** Peers required to commit + reveal before the round is trusted. */
    peerIds: readonly string[];
    minContributors?: number;
    autoContribute?: boolean;
  },
): FairRng {
  const { peerIds } = opts;
  const minContributors = opts.minContributors ?? 1;
  const participate = opts.autoContribute !== false;
  const [, setVersion] = useState(0);

  const doc = room?.doc ?? null;
  const peerId = room?.peerId ?? "";
  // One key per reroll, so no single write can jump the count, and two phones
  // restoring or bumping it write the same keys.
  const counter = doc ? doc.getMap<true>(`${key}:rounds`) : null;
  const rerolls = counter ? countRerolls(counter) : 0;
  const epoch = doc ? epochFor(doc, key, rerolls) : 0;
  const members = [...new Set(peerIds)].sort();
  const membersText = JSON.stringify(members);
  // A listed phone only ever uses commitments it locked itself; others watch.
  const playing = participate && members.includes(peerId);
  // Watching and playing are remembered apart, so a draw seen while watching
  // is never carried over once this phone plays.
  const round = doc ? roundFor(doc, JSON.stringify([key, epoch, members, peerId, playing])) : null;

  const commitsName = `${key}:${epoch}:commits`;
  const revealsName = `${key}:${epoch}:reveals`;

  const countTo = (length: number) => {
    doc?.transact(() => {
      for (let i = 1; i <= length; i++) {
        if (!counter!.has(String(i))) counter!.set(String(i), true);
      }
    });
  };

  useEffect(() => {
    if (!doc) return;
    const maps = [`${key}:rounds`, commitsName, revealsName].map((n) => doc.getMap(n));
    const changed = () => setVersion((n) => n + 1);
    maps.forEach((m) => m.observe(changed));
    changed(); // pick up anything written between render and subscribe
    return () => maps.forEach((m) => m.unobserve(changed));
  }, [doc, key, commitsName, revealsName]);

  const snapshot = doc
    ? JSON.stringify([
        membersText,
        playing,
        rerolls,
        members.map((id) => {
          const slot = slotFor(members, id);
          const reveal = doc.getMap<unknown>(revealsName).get(slot);
          return [
            asString(doc.getMap<unknown>(commitsName).get(slot)),
            saltOf(reveal),
            setOf(reveal),
          ];
        }),
      ])
    : "";

  useEffect(() => {
    if (!room || !doc || !round) return;
    let cancelled = false;
    const commits = doc.getMap<unknown>(commitsName);
    const reveals = doc.getMap<unknown>(revealsName);
    const mine = slotFor(members, peerId);
    const commitmentOf = (id: string, salt: string) =>
      sha256Hex(
        JSON.stringify(["mesh-fair-rng", 3, room.roomId, key, epoch, members, id, salt]),
      );

    const advance = async () => {
      // Another peer removed reroll keys: put them back.
      if (participate && rerolls < epoch) {
        countTo(epoch);
        return;
      }

      if (playing) {
        const commitment = await commitmentOf(peerId, round.salt);
        if (cancelled) return;
        // Also restores our commitment if another peer overwrote it.
        if (commits.get(mine) !== commitment) commits.set(mine, commitment);
      }

      const current = members.map((id) => asString(commits.get(slotFor(members, id))));
      const complete = current.length > 0 && current.every((h) => h !== null);
      if (playing && complete) round.locked ??= current as string[];
      const set = playing ? round.locked : complete ? (current as string[]) : null;
      if (!set) return;

      const digest = await sha256Hex(JSON.stringify(set));
      if (cancelled) return;
      // Safe to publish once locked: the set our result uses can't change.
      if (playing) {
        const published = reveals.get(mine);
        if (saltOf(published) !== round.salt || setOf(published) !== digest) {
          reveals.set(mine, { salt: round.salt, set: digest });
        }
      }
      if (round.seed !== null) return;

      const salts: string[] = [];
      for (const [i, id] of members.entries()) {
        const reveal = reveals.get(slotFor(members, id));
        const salt = saltOf(reveal);
        if (salt === null || setOf(reveal) !== digest) continue;
        if ((await commitmentOf(id, salt)) === set[i]) salts.push(salt);
      }
      if (cancelled) return;
      let seed: number | null = null;
      if (salts.length === members.length) {
        const hash = await sha256Hex(
          JSON.stringify(["mesh-fair-rng-seed", 3, room.roomId, key, epoch, members, salts]),
        );
        seed = parseInt(hash.slice(0, 8), 16) / 0x100000000;
      }
      if (seed === null && salts.length === round.contributors) return;
      round.seed ??= seed;
      round.contributors = salts.length;
      setVersion((n) => n + 1);
    };

    void advance();
    return () => {
      cancelled = true;
    };
    // `snapshot` covers everything read from the doc and `peerIds`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, peerId, commitsName, snapshot]);

  const contributors = round?.contributors ?? 0;
  const ready =
    round !== null &&
    round.seed !== null &&
    members.length > 0 &&
    contributors >= minContributors;
  const seed = ready ? round.seed : null;

  // Lazy seeded PRNG (mulberry32-ish) — deterministic from the seed.
  const makePrng = (seed: number) => {
    let s = Math.floor(seed * 0xffffffff) >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  const shuffle = <T,>(arr: readonly T[]): T[] => {
    const out = arr.slice();
    if (seed === null) return out;
    const rng = makePrng(seed);
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = out[i] as T;
      out[i] = out[j] as T;
      out[j] = tmp;
    }
    return out;
  };

  const pick = <T,>(arr: readonly T[]): T | null => {
    if (seed === null || arr.length === 0) return null;
    const rng = makePrng(seed);
    return arr[Math.floor(rng() * arr.length)] as T;
  };

  // Reads the count when called, so a callback held by a timer keeps working.
  const rerollRound = () => {
    if (doc) countTo(epochFor(doc, key, countRerolls(counter!)) + 1);
  };

  return { seed, ready, contributors, shuffle, pick, rerollRound };
}
