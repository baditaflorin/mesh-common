import { useEffect, useRef, useState } from "react";
import type { YRoom } from "./useYRoom";
import { randomSalt, sha256Hex, verifyReveal } from "./commitReveal";

export type CommitRevealStatus = "idle" | "committed" | "revealed";

export type CommitRevealEntry<T> = {
  peerId: string;
  hash?: string;
  reveal?: { salt: string; payload: T };
  /** Did we lock in a payload locally even before the network confirmed? */
  pending?: boolean;
};

export type CommitRevealState<T> = {
  /** Commit a payload. Salt is generated + persisted locally; only the hash is published. */
  commit: (payload: T) => Promise<void>;
  /** Reveal this peer's previously-committed payload. */
  reveal: () => Promise<void>;
  /** This peer's commit hash (if any). */
  myHash: string | null;
  /** This peer's revealed payload (if reveal() succeeded). */
  myReveal: T | null;
  /**
   * Per-peer entries — both phases visible. `reveal` appears only once it has
   * been checked against that same peer's commitment.
   */
  entries: Record<string, CommitRevealEntry<T>>;
  /** This peer's lifecycle status. */
  status: CommitRevealStatus;
  /** Has this peer's revealed payload been verified against its commit hash? */
  verified: boolean;
};

const SECRET_KEY = (prefix: string, key: string, peerId: string) =>
  `${prefix}:cr-secret:${key}:${peerId}`;

type Stored<T> = { salt: string; payload: T };

/** Commitment bound to its owner, so copying it into another slot fails. */
const boundHash = (roomId: string, key: string, peerId: string, salt: string, payload: string) =>
  sha256Hex(JSON.stringify(["mesh-commit-reveal", 2, roomId, key, peerId, salt, payload]));

/** JSON text of a peer's value, or null if it can't be one (a BigInt, say). */
function textOf(value: unknown): string | null {
  try {
    return JSON.stringify(value) ?? null;
  } catch {
    return null;
  }
}

/**
 * Generic commit-reveal flow. Each peer commits a hash, stores the salt+payload
 * privately in localStorage, then later reveals. Other peers verify the reveal
 * matches the original commit. Powers fair RNG, sealed votes, sealed roles,
 * pictionary's "drawer pre-commits to a word" check.
 *
 * A reveal counts only if it matches the commitment under the same peerId.
 * Commitments are not signed, and a peer may re-commit until your app closes
 * the voting phase.
 *
 * Per-peer storage is keyed by peerId so two pages in the same browser
 * context (the Playwright testing pattern) keep their secrets separate.
 */
export function useCommitRevealHook<T>(
  room: YRoom | null,
  storagePrefix: string,
  key: string,
): CommitRevealState<T> {
  const [, rerender] = useState(0);

  useEffect(() => {
    if (!room) return;
    const commits = room.doc.getMap<string>(`${key}:commits`);
    const reveals = room.doc.getMap<{ salt: string; payload: T }>(`${key}:reveals`);
    const cb = () => rerender((n) => n + 1);
    commits.observe(cb);
    reveals.observe(cb);
    return () => {
      commits.unobserve(cb);
      reveals.unobserve(cb);
    };
  }, [room, key]);

  const commits = room?.doc.getMap<string>(`${key}:commits`);
  const reveals = room?.doc.getMap<{ salt: string; payload: T }>(`${key}:reveals`);
  const myHash = (room && commits?.get(room.peerId)) ?? null;
  const myReveal = (room && reveals?.get(room.peerId)?.payload) ?? null;
  const status: CommitRevealStatus = myReveal ? "revealed" : myHash ? "committed" : "idle";

  // Signatures of the (commitment, reveal) pairs that check out.
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const results = useRef(new Map<string, boolean>());

  const pairs: Array<{ peerId: string; hash: string; reveal: Stored<T>; sig: string }> = [];
  reveals?.forEach((reveal, peerId) => {
    const hash = commits?.get(peerId);
    if (typeof hash !== "string" || typeof reveal?.salt !== "string") return;
    const sig = textOf([hash, reveal.salt, reveal.payload]);
    if (sig !== null) pairs.push({ peerId, hash, reveal, sig });
  });
  const pending = JSON.stringify([key, room?.roomId, pairs.map((p) => [p.peerId, p.sig])]);

  useEffect(() => {
    if (!room) return;
    let cancelled = false;
    void (async () => {
      const ok = new Set<string>();
      for (const { peerId, hash, reveal, sig } of pairs) {
        const id = JSON.stringify([room.roomId, key, peerId, sig]);
        let result = results.current.get(id);
        if (result === undefined) {
          const payload = JSON.stringify(reveal.payload);
          result =
            (await boundHash(room.roomId, key, peerId, reveal.salt, payload)) === hash ||
            // Commitments made by builds before peer binding.
            (await verifyReveal(hash, { salt: reveal.salt, payload }));
          results.current.set(id, result);
        }
        if (result) ok.add(id);
      }
      if (!cancelled) setChecked(ok);
    })();
    return () => {
      cancelled = true;
    };
    // `pending` covers `pairs`, which is rebuilt on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending]);

  const isChecked = (peerId: string, sig: string) =>
    checked.has(JSON.stringify([room?.roomId, key, peerId, sig]));

  const entries: Record<string, CommitRevealEntry<T>> = {};
  commits?.forEach((hash, peerId) => {
    entries[peerId] = { peerId, hash };
  });
  let verified = false;
  for (const { peerId, reveal, sig } of pairs) {
    if (!isChecked(peerId, sig)) continue;
    entries[peerId] = { ...entries[peerId]!, reveal };
    if (peerId === room?.peerId) verified = true;
  }

  return {
    myHash,
    myReveal,
    entries,
    status,
    verified,
    commit: async (payload) => {
      if (!room || !commits) return;
      const salt = randomSalt();
      const hash = await boundHash(room.roomId, key, room.peerId, salt, JSON.stringify(payload));
      try {
        localStorage.setItem(
          SECRET_KEY(storagePrefix, key, room.peerId),
          JSON.stringify({ salt, payload } as Stored<T>),
        );
      } catch {
        /* private mode etc */
      }
      commits.set(room.peerId, hash);
    },
    reveal: async () => {
      if (!room || !reveals) return;
      let stored: Stored<T> | null = null;
      try {
        const raw = localStorage.getItem(SECRET_KEY(storagePrefix, key, room.peerId));
        if (raw) stored = JSON.parse(raw) as Stored<T>;
      } catch {
        /* ignore */
      }
      if (!stored) return;
      reveals.set(room.peerId, stored);
    },
  };
}
