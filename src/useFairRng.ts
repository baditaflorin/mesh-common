import { useEffect, useState } from "react";
import type * as Y from "yjs";
import type { YRoom } from "./useYRoom";
import { randomSalt, sha256Hex } from "./commitReveal";
import { ROSTER_KEY } from "./useRoster";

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
  /** peerId → commitment, frozen the first time every listed peer had committed. */
  locked: ReadonlyMap<string, string> | null;
  seed: number | null;
  contributors: number;
};

type History = {
  /** Highest round number seen, so an older round can't be brought back. */
  epoch: number;
  /** Peers that have been locked into, or caused, a round. */
  seen: Set<string>;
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
    history = { epoch: 0, seen: new Set(), deserters: new Set() };
    histories.set(id, history);
  }
  return history;
}

function roundFor(doc: Y.Doc, key: string, epoch: number, peerId: string): Round {
  const { rounds } = memoryFor(doc);
  const id = JSON.stringify([key, epoch, peerId]);
  let round = rounds.get(id);
  if (!round) {
    round = { salt: randomSalt(), locked: null, seed: null, contributors: 0 };
    rounds.set(id, round);
  }
  return round;
}

function readEpoch(map: Y.Map<unknown>): number {
  const value = map.get("epoch");
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * True when the room keeps a roster and this peer's own heartbeat is gone from
 * it, so a `peerIds` without us can't be trusted yet.
 */
function missingFromRoster(doc: Y.Doc, peerId: string): boolean {
  const roster = doc.getMap<unknown>(ROSTER_KEY);
  const beat = roster.get(peerId);
  return roster.size > 0 && !(typeof beat === "number" && Date.now() - beat < 60_000);
}

function saltOf(reveal: unknown): string | null {
  const salt = (reveal as { salt?: unknown } | null | undefined)?.salt;
  return typeof salt === "string" ? salt : null;
}

/**
 * Fair RNG — commit-reveal group entropy. Powers fortune-cookie,
 * secret-mission, uno-lite deck shuffle, fair-team draws.
 *
 * 1. Each peer publishes a commitment: SHA-256 over the room, key, round,
 *    its own peerId and a secret salt. A copied commitment verifies for
 *    nobody but its owner.
 * 2. Once everyone in `peerIds` has committed, each client *locks* that set of
 *    commitments and only then reveals its salt. Later writes to the doc,
 *    including overwritten entries and extra peers, cannot change the locked
 *    set.
 * 3. When every locked participant has a matching reveal, the seed is
 *    SHA-256 over all (peerId, salt) pairs. Until then `seed` is null.
 *
 * A peer in `peerIds` that shows up after the lock starts a new round, so it
 * contributes entropy without being able to choose it after seeing everyone
 * else's. A peer that isn't in `peerIds` only watches.
 *
 * What this does and doesn't protect. If your phone is in `peerIds` when the
 * round locks, nobody can choose or steer that round's result. Writes to the
 * doc are not signed, though, so a hostile peer can still stall a round, force
 * a redraw (and redraw until it likes the result), pose as a peer that has not
 * written yet, or edit whatever `peerIds` is built from to leave a phone out.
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
  const epochMap = doc ? doc.getMap<unknown>(`${key}:round`) : null;
  const history = doc ? historyFor(doc, key, peerId) : null;
  if (history && epochMap) history.epoch = Math.max(history.epoch, readEpoch(epochMap));
  const epoch = history?.epoch ?? 0;
  const round = doc ? roundFor(doc, key, epoch, peerId) : null;

  const commitsName = `${key}:${epoch}:commits`;
  const revealsName = `${key}:${epoch}:reveals`;

  useEffect(() => {
    if (!doc) return;
    const maps = [`${key}:round`, commitsName, revealsName].map((n) => doc.getMap(n));
    const changed = () => setVersion((n) => n + 1);
    maps.forEach((m) => m.observe(changed));
    changed(); // pick up anything written between render and subscribe
    return () => maps.forEach((m) => m.unobserve(changed));
  }, [doc, key, commitsName, revealsName]);

  const members = [...new Set(peerIds)].sort();
  const included = members.includes(peerId);
  const hidden = doc !== null && participate && !included && missingFromRoster(doc, peerId);
  const snapshot = doc
    ? JSON.stringify([
        members,
        participate,
        hidden,
        readEpoch(epochMap!),
        [...doc.getMap(commitsName).entries()],
        [...doc.getMap(revealsName).entries()].map(([id, r]) => [id, saltOf(r)]),
      ])
    : "";

  useEffect(() => {
    if (!room || !doc || !epochMap || !history || !round) return;
    let cancelled = false;
    const changed = () => setVersion((n) => n + 1);
    const commits = doc.getMap<unknown>(commitsName);
    const reveals = doc.getMap<unknown>(revealsName);
    const commitmentOf = (id: string, salt: string) =>
      sha256Hex(JSON.stringify(["mesh-fair-rng", 2, room.roomId, key, epoch, id, salt]));

    const advance = async () => {
      // Someone wrote an older round number: put the current one back.
      if (participate && readEpoch(epochMap) < epoch) {
        epochMap.set("epoch", epoch);
        return;
      }

      if (participate) {
        const mine = await commitmentOf(peerId, round.salt);
        if (cancelled) return;
        // Also restores our commitment if another peer overwrote it.
        if (commits.get(peerId) !== mine) commits.set(peerId, mine);
      }

      // A lock of just ourselves, taken before we had synced, on a list we turn
      // out not to be in: drop it and watch the room's round instead.
      const solo = round.locked?.size === 1 && round.locked.has(peerId);
      if (solo && !included && !hidden && members.length > 0) {
        round.locked = null;
        round.seed = null;
        round.contributors = 0;
        changed();
      }
      if (!round.locked && !hidden && members.length > 0) {
        const hashes = members.map((id) => commits.get(id));
        if (hashes.every((h) => typeof h === "string")) {
          round.locked = new Map(members.map((id, i) => [id, hashes[i] as string]));
          members.forEach((id) => history.seen.add(id));
        }
      }
      const locked = round.locked;
      if (!locked) return;

      // Safe to publish: the set our seed is built from can no longer change.
      if (participate && saltOf(reveals.get(peerId)) !== round.salt) {
        reveals.set(peerId, { salt: round.salt });
      }

      const opened: Array<[string, string]> = [];
      if (round.seed === null) {
        for (const [id, hash] of locked) {
          const salt = saltOf(reveals.get(id));
          if (salt !== null && (await commitmentOf(id, salt)) === hash) opened.push([id, salt]);
        }
        if (cancelled) return;
        if (opened.length === locked.size) {
          const digest = await sha256Hex(
            JSON.stringify(["mesh-fair-rng-seed", 2, room.roomId, key, epoch, opened]),
          );
          round.seed = parseInt(digest.slice(0, 8), 16) / 0x100000000;
          round.contributors = opened.length;
          changed();
        } else if (round.contributors !== opened.length) {
          round.contributors = opened.length;
          changed();
        }
      }

      if (cancelled || !participate || !included) return;
      // Redraw when a new participant has committed, or when a locked one left
      // before revealing and would block the round. Each peer can cause one of
      // each, so a flapping roster can't redraw forever.
      const newcomers = members.filter(
        (id) => !locked.has(id) && !history.seen.has(id) && typeof commits.get(id) === "string",
      );
      const deserters =
        round.seed !== null
          ? []
          : [...locked.keys()].filter(
              (id) =>
                !members.includes(id) &&
                !history.deserters.has(id) &&
                !opened.some(([o]) => o === id),
            );
      if (newcomers.length === 0 && deserters.length === 0) return;
      newcomers.forEach((id) => history.seen.add(id));
      deserters.forEach((id) => history.deserters.add(id));
      if (readEpoch(epochMap) <= epoch) epochMap.set("epoch", epoch + 1);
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
    peerIds.length > 0 &&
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

  const rerollRound = () => {
    epochMap?.set("epoch", epoch + 1);
  };

  return { seed, ready, contributors, shuffle, pick, rerollRound };
}
