import { HANDOFF_HASH_KEY } from "./fleetPersona";
import type { MeshConfig } from "./MeshConfig";

/** The room every visitor without a link used to share. */
const OLD_SHARED_ROOM = "default";

/** Digits and lowercase letters without the pairs people mix up (0/o, 1/i/l). */
const ROOM_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const ROOM_GROUPS = 3;
const ROOM_GROUP_LENGTH = 4;

const roomKey = (storagePrefix: string) => `${storagePrefix}:room`;

/**
 * Written the first time this code picks a room. A saved "default" without it
 * is the old fallback; one saved after it was typed or came from a link.
 */
const settledKey = (storagePrefix: string) => `${storagePrefix}:room-settled`;

/**
 * A new private room name such as `k7mq-2xrd-9wpt`: about 59 random bits, so
 * two strangers do not land in the same room and nobody can guess one, yet
 * short enough to read aloud.
 */
export function generateMeshRoomId(): string {
  // Bytes past the last full multiple of the alphabet would favour its start.
  const limit = 256 - (256 % ROOM_ALPHABET.length);
  const groups: string[] = [];
  const bytes = new Uint8Array(1);
  while (groups.length < ROOM_GROUPS) {
    let group = "";
    while (group.length < ROOM_GROUP_LENGTH) {
      crypto.getRandomValues(bytes);
      if (bytes[0]! < limit) group += ROOM_ALPHABET[bytes[0]! % ROOM_ALPHABET.length];
    }
    groups.push(group);
  }
  return groups.join("-");
}

/**
 * If the URL hash contains `r=<roomId>&p=<peerId>&x=<extra>` (the format
 * emitted by `makeScanPayload` and the invite button), save the room and stash
 * the peer+extra in sessionStorage for `useIncomingScanLink` to consume. Then
 * clear the hash so a reload doesn't re-fire the deep link.
 *
 * Returns whether the link named a room. Safe to call again: the first call
 * consumes the link.
 */
export function applyMeshRoomLink(storagePrefix: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.location.hash;
    const hash = raw.startsWith("#") ? raw.slice(1) : raw;
    if (!hash.includes("=")) return false;
    const params = new URLSearchParams(hash);
    const r = params.get("r");
    const p = params.get("p");
    const x = params.get("x");
    if (!r && !p && !x) return false;
    if (r) {
      localStorage.setItem(roomKey(storagePrefix), r);
      localStorage.setItem(settledKey(storagePrefix), "1");
    }
    if (p) {
      sessionStorage.setItem(
        `${storagePrefix}:incoming-scan`,
        JSON.stringify({ peerId: p, extra: x, roomId: r, ts: Date.now() }),
      );
    }
    // Clean the URL so reloads don't re-process and the user sees a tidy bar.
    // A fleet-identity handoff (`fp=`) in the same link is kept: the persona
    // hook consumes it on mount and removes it then.
    const handoff = hash
      .split("&")
      .filter((part) => part.split("=", 1)[0] === HANDOFF_HASH_KEY);
    const cleanUrl =
      window.location.origin +
      window.location.pathname +
      window.location.search +
      (handoff.length ? `#${handoff.join("&")}` : "");
    window.history.replaceState(null, "", cleanUrl);
    return Boolean(r);
  } catch {
    /* localStorage / URL parsing failures are non-fatal */
    return false;
  }
}

/**
 * The room an app opens in:
 *
 *   const [roomId, setRoomId] = useState(() => initialMeshRoomId(config));
 *
 *   1. the room named by the link that opened the page (`#r=…`),
 *   2. else the room this browser was in last (typed, linked or generated),
 *   3. else a new private one.
 *
 * Without a link nobody is ever put in a room with strangers. A "default" left
 * by a version that did that counts as no choice and is replaced once; typing
 * "default" or opening a link to it still works.
 *
 * The result is saved at once, so a second tab opens in the same room.
 */
export function initialMeshRoomId(
  config: Pick<MeshConfig, "storagePrefix">,
): string {
  const { storagePrefix } = config;
  // `createMeshConfig` has already done this; apps with a hand-written config
  // have not.
  applyMeshRoomLink(storagePrefix);
  try {
    const saved = localStorage.getItem(roomKey(storagePrefix));
    const settled = localStorage.getItem(settledKey(storagePrefix)) !== null;
    localStorage.setItem(settledKey(storagePrefix), "1");
    if (saved?.trim() && (settled || saved !== OLD_SHARED_ROOM)) return saved;
    const fresh = generateMeshRoomId();
    localStorage.setItem(roomKey(storagePrefix), fresh);
    return fresh;
  } catch {
    // Storage blocked: still never a shared room, just not remembered.
    return generateMeshRoomId();
  }
}
