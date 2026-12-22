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

/** A participant set: (peerId, commitment) pairs, sorted by peerId. */
type Pair = [string, string];

/** What this client remembers about one round. Never taken from the doc. */
type Round = {
  salt: string;
  /** Fixed the first time every listed peer had committed. Never replaced. */
  locked: Pair[] | null;
  /** Result per participant set, so a later write can't undo an opened one. */
  results: Map<string, { seed: number | null; contributors: number }>;
};

type History = {
  /** Highest round number seen, so an older round can't be brought back. */
  epoch: number;
  /** Peers whose different set has already caused a redraw. */
  conflicts: Set<string>;
  /** Peers whose leaving has already caused a redraw. */
  deserters: Set<string>;
};

// Kept per doc rather than per hook instance, so remounting a component can't
// make this client accept a different set of participants for the same round.
const stores = new WeakMap<
  Y.Doc,
  { rounds: Map<string, Round>; histories: Map<string, History> }
>();

function memoryFor(doc: Y.Doc) {
  let store = stores.get(doc);
  if (!store) {
    store = { rounds: new Map(), histories: new Map() };
    stores.set(doc, store);
  }
  return store;
}

function historyFor(doc: Y.Doc, key: string, peerId: string): History {
  const { histories } = memoryFor(doc);
  const id = JSON.stringify([key, peerId]);
  let history = histories.get(id);
  if (!history) {
    history = { epoch: 0, conflicts: new Set(), deserters: new Set() };
    histories.set(id, history);
  }
  return history;
}

function roundFor(doc: Y.Doc, key: string, epoch: number, peerId: string): Round {
  const { rounds } = memoryFor(doc);
  const id = JSON.stringify([key, epoch, peerId]);
  let round = rounds.get(id);
  if (!round) {
    round = { salt: randomSalt(), locked: null, results: new Map() };
    rounds.set(id, round);
  }
  return round;
}

// Anything read from the doc may be junk, so only strings are ever taken.
function saltOf(reveal: unknown): string | null {
  const salt = (reveal as { salt?: unknown } | null | undefined)?.salt;
  return typeof salt === "string" ? salt : null;
}

/** The set a peer says it drew from, if well formed and including that peer. */
function setOf(reveal: unknown, peerId: string): Pair[] | null {
  const set = (reveal as { set?: unknown } | null | undefined)?.set;
  if (!Array.isArray(set)) return null;
  const out: Pair[] = [];
  for (const pair of set) {
    if (!Array.isArray(pair)) return null;
    const [id, hash] = pair as unknown[];
    if (typeof id !== "string" || typeof hash !== "string") return null;
    if (out.length > 0 && !(out[out.length - 1]![0] < id)) return null;
    out.push([id, hash]);
  }
  return out.some(([id]) => id === peerId) ? out : null;
}

/** The set most listed peers drew from; null if nobody has, or on a tie. */
function agreedSet(reveals: Y.Map<unknown>, members: readonly string[]): Pair[] | null {
  const votes = new Map<string, { set: Pair[]; count: number }>();
  for (const id of members) {
    const set = setOf(reveals.get(id), id);
    if (!set) continue;
    const text = JSON.stringify(set);
    votes.set(text, { set, count: (votes.get(text)?.count ?? 0) + 1 });
  }
  const [first, second] = [...votes.values()].sort((a, b) => b.count - a.count);
  return first && first.count !== second?.count ? first.set : null;
}

/**
 * Fair RNG — commit-reveal group entropy. Powers fortune-cookie,
 * secret-mission, uno-lite deck shuffle, fair-team draws.
 *
 * 1. Each peer publishes a commitment: SHA-256 over the room, key, round,
 *    its own peerId and a secret salt. A copied commitment verifies for
 *    nobody but its owner.
 * 2. Once everyone in `peerIds` has committed, each listed phone *locks* that
 *    set of commitments, then publishes its salt together with the set. It
 *    never locks a second set for the same round.
 * 3. When every locked participant has a matching reveal, the seed is
 *    SHA-256 over all (peerId, salt) pairs. Until then `seed` is null.
 *
 * If two listed phones locked different sets (someone joined, woke up or
 * synced late), everyone starts a new round with fresh salts. A phone that
 * isn't in `peerIds` only watches: it follows the set that most listed peers
 * drew from.
 *
 * What this does and doesn't protect. A phone in `peerIds` only shows results
 * built from a set it locked before revealing its own salt, so nobody can
 * choose or steer that result. Writes to the doc are not signed, though: a
 * hostile peer can stall a round, force a redraw (and redraw until it likes
 * the result), pose as a peer that has not written yet, or edit whatever
 * `peerIds` is built from to leave a phone out, which then only watches.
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
  // The round number is this array's length: it can grow but can't be set to
  // an arbitrary value that would stop further rounds.
  const rounds = doc ? doc.getArray<number>(`${key}:rounds`) : null;
  const history = doc ? historyFor(doc, key, peerId) : null;
  if (history && rounds) history.epoch = Math.max(history.epoch, rounds.length);
  const epoch = history?.epoch ?? 0;
  const round = doc ? roundFor(doc, key, epoch, peerId) : null;

  const commitsName = `${key}:${epoch}:commits`;
  const revealsName = `${key}:${epoch}:reveals`;

  useEffect(() => {
    if (!doc) return;
    const types = [doc.getArray(`${key}:rounds`), doc.getMap(commitsName), doc.getMap(revealsName)];
    const changed = () => setVersion((n) => n + 1);
    types.forEach((t) => t.observe(changed));
    changed(); // pick up anything written between render and subscribe
    return () => types.forEach((t) => t.unobserve(changed));
  }, [doc, key, commitsName, revealsName]);

  const members = [...new Set(peerIds)].sort();
  // A listed phone only ever uses the set it locked itself; others watch.
  const playing = participate && members.includes(peerId);
  const snapshot = doc
    ? JSON.stringify([
        members,
        participate,
        rounds!.length,
        [...doc.getMap<unknown>(commitsName).entries()].map(([id, h]) => [
          id,
          typeof h === "string" ? h : null,
        ]),
        [...doc.getMap<unknown>(revealsName).entries()].map(([id, r]) => [
          id,
          saltOf(r),
          setOf(r, id),
        ]),
      ])
    : "";

  useEffect(() => {
    if (!room || !doc || !rounds || !history || !round) return;
    let cancelled = false;
    const changed = () => setVersion((n) => n + 1);
    const commits = doc.getMap<unknown>(commitsName);
    const reveals = doc.getMap<unknown>(revealsName);
    const commitmentOf = (id: string, salt: string) =>
      sha256Hex(JSON.stringify(["mesh-fair-rng", 2, room.roomId, key, epoch, id, salt]));
    const growTo = (length: number) => {
      if (rounds.length < length) rounds.push(Array<number>(length - rounds.length).fill(0));
    };

    const advance = async () => {
      // Another peer removed rounds: put the count back.
      if (participate && rounds.length < epoch) {
        growTo(epoch);
        return;
      }

      if (participate) {
        const mine = await commitmentOf(peerId, round.salt);
        if (cancelled) return;
        // Also restores our commitment if another peer overwrote it.
        if (commits.get(peerId) !== mine) commits.set(peerId, mine);
      }

      if (playing && !round.locked) {
        const hashes = members.map((id) => commits.get(id));
        if (hashes.every((h) => typeof h === "string")) {
          round.locked = members.map((id, i): Pair => [id, hashes[i] as string]);
          changed();
        }
      }

      // Safe to publish once locked: the set our result uses can't change.
      if (participate && round.locked) {
        const current = reveals.get(peerId);
        const published = JSON.stringify(setOf(current, peerId));
        if (saltOf(current) !== round.salt || published !== JSON.stringify(round.locked)) {
          reveals.set(peerId, { salt: round.salt, set: round.locked });
        }
      }

      const set = playing ? round.locked : agreedSet(reveals, members);
      if (!set) return;
      const id = JSON.stringify(set);
      const known = round.results.get(id);
      const opened: Pair[] = [];
      let seed = known?.seed ?? null;
      if (seed === null) {
        for (const [peer, hash] of set) {
          const salt = saltOf(reveals.get(peer));
          if (salt !== null && (await commitmentOf(peer, salt)) === hash) opened.push([peer, salt]);
        }
        if (cancelled) return;
        if (opened.length === set.length) {
          const digest = await sha256Hex(
            JSON.stringify(["mesh-fair-rng-seed", 2, room.roomId, key, epoch, opened]),
          );
          seed = parseInt(digest.slice(0, 8), 16) / 0x100000000;
        }
        if (known?.seed !== seed || known?.contributors !== opened.length) {
          round.results.set(id, { seed, contributors: opened.length });
          changed();
        }
      }

      if (cancelled || !playing) return;
      // Redraw when another listed phone locked a different set, or when a
      // locked one left before revealing. Each peer can cause one of each, so
      // lists that never agree can't redraw forever.
      const conflicts = members.filter((other) => {
        if (other === peerId || history.conflicts.has(other)) return false;
        const theirs = setOf(reveals.get(other), other);
        return theirs !== null && JSON.stringify(theirs) !== id;
      });
      const deserters =
        seed !== null
          ? []
          : set
              .map(([peer]) => peer)
              .filter(
                (peer) =>
                  !members.includes(peer) &&
                  !history.deserters.has(peer) &&
                  !opened.some(([o]) => o === peer),
              );
      if (conflicts.length === 0 && deserters.length === 0) return;
      conflicts.forEach((peer) => history.conflicts.add(peer));
      deserters.forEach((peer) => history.deserters.add(peer));
      growTo(epoch + 1);
    };

    void advance();
    return () => {
      cancelled = true;
    };
    // `snapshot` covers everything read from the doc and `peerIds`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, peerId, commitsName, snapshot]);

  const chosen = !doc ? null : playing ? round!.locked : agreedSet(doc.getMap(revealsName), members);
  const result = chosen ? round!.results.get(JSON.stringify(chosen)) : undefined;
  const contributors = result?.contributors ?? 0;
  const ready =
    result !== undefined &&
    result.seed !== null &&
    peerIds.length > 0 &&
    contributors >= minContributors;
  const seed = ready ? result.seed : null;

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

  const rerollRound = () => {
    if (rounds) rounds.push(Array<number>(Math.max(1, epoch + 1 - rounds.length)).fill(0));
  };

  return { seed, ready, contributors, shuffle, pick, rerollRound };
}
