import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import * as Y from "yjs";
import { MeshDialog } from "./ui/MeshDialog";
import type { PeerAwareProvider, YRoom } from "./useYRoom";

/** A scanned or pasted link that belongs to another room of this app. */
export type RoomMove = {
  /** The payload as it was scanned: handed to the app again after the move. */
  text: string;
  roomId: string;
  peerId: string;
};

type RoomFollow = {
  roomId: string;
  /** True from the moment a move starts (or is asked about) until it is over. */
  isBusy: () => boolean;
  begin: (move: RoomMove) => void;
  /** Set once the app is in the scan's room and knows who was scanned. */
  arrived: RoomMove | null;
  /** Hands out the arrived scan, once. */
  take: () => RoomMove | null;
};

const RoomFollowContext = createContext<RoomFollow | null>(null);

/** Null outside `MeshShell`: a scan then stays in the current room. */
export function useRoomFollow(): RoomFollow | null {
  return useContext(RoomFollowContext);
}

/** A `YRoom.peerId` is a Yjs client id; markers such as "STEP" are not. */
export function isMeshPeerId(peerId: string): boolean {
  return /^\d{1,10}$/.test(peerId);
}

const CHECK_MS = 250;
/** Without entries of the scanned person, how long after the room answered. */
const ANSWERED_MS = 2_000;
/** After this the scan is handed over even if the other phone never answered. */
const GIVE_UP_MS = 20_000;

/** Ids of everyone else who has written something this phone knows about. */
function otherWriters(doc: Y.Doc): number[] {
  return [...Y.decodeStateVector(Y.encodeStateVector(doc)).keys()].filter(
    (id) => id !== doc.clientID,
  );
}

/** Somebody else is, or was, in the room, so leaving it loses something. */
function isShared(room: YRoom | null): boolean {
  return room !== null && (room.peerCount > 0 || otherWriters(room.doc).length > 0);
}

/** Has this phone received what the scanned person wrote? For a marker: anyone. */
function hasEntriesOf(room: YRoom, peerId: string): boolean {
  const writers = otherWriters(room.doc);
  return isMeshPeerId(peerId) ? writers.includes(Number(peerId)) : writers.length > 0;
}

/**
 * Has anybody in the room sent what they have? Presence alone can be 15 seconds
 * late for somebody who has written nothing, so ask the connections too.
 */
function hasAnswer(room: YRoom): boolean {
  const provider = room.provider as PeerAwareProvider | null;
  const connections = [...(provider?.room?.webrtcConns?.values() ?? [])];
  return room.peerCount > 0 || connections.some((connection) => connection.synced);
}

type Props = {
  roomId: string;
  room: YRoom | null;
  onRoomChange: (next: string) => void;
  children: ReactNode;
};

/**
 * Takes the app to the room of a code scanned inside it, then hands the same
 * scan to the app again. Everyone opens the plain link in a room of their own,
 * so without this two people who scan each other never meet.
 *
 * The room changes in place, like typing it in Settings, so what somebody has
 * typed stays. `useQRScanner` does the rest; `MeshShell` mounts this.
 */
export function MeshRoomFollow({ roomId, room, onRoomChange, children }: Props) {
  const [move, setMove] = useState<
    (RoomMove & { step: "asking" | "moving" | "arrived" }) | null
  >(null);
  // Read between renders by the camera loop, which must not start a second move.
  const busyRef = useRef(false);
  const arrivedRef = useRef<RoomMove | null>(null);
  const roomRef = useRef(room);
  const onRoomChangeRef = useRef(onRoomChange);
  useEffect(() => {
    roomRef.current = room;
    onRoomChangeRef.current = onRoomChange;
  }, [room, onRoomChange]);

  const end = useCallback(() => {
    busyRef.current = false;
    arrivedRef.current = null;
    setMove(null);
  }, []);

  const go = useCallback(({ text, roomId, peerId }: RoomMove) => {
    setMove({ text, roomId, peerId, step: "moving" });
    onRoomChangeRef.current(roomId);
  }, []);

  const begin = useCallback(
    (next: RoomMove) => {
      if (busyRef.current) return;
      busyRef.current = true;
      if (isShared(roomRef.current)) setMove({ ...next, step: "asking" });
      else go(next);
    },
    [go],
  );

  const take = useCallback(() => {
    const scan = arrivedRef.current;
    if (scan) end();
    return scan;
  }, [end]);

  // Another room was chosen meanwhile, or the app kept its own: drop the scan.
  useEffect(() => {
    if (move && move.step !== "asking" && move.roomId !== roomId) end();
  }, [move, roomId, end]);

  // Apps look the scanned person up in the shared data (a card, a profile), so
  // wait for it. One more check after it came lets the app render it first.
  useEffect(() => {
    if (move?.step !== "moving") return;
    let waited = 0;
    let answered = 0;
    let known = false;
    const timer = setInterval(() => {
      waited += CHECK_MS;
      const here = roomRef.current;
      const there = here?.roomId === move.roomId;
      if (there && hasAnswer(here)) answered += CHECK_MS;
      const ready = known || answered >= ANSWERED_MS || waited >= GIVE_UP_MS;
      known = there && hasEntriesOf(here, move.peerId);
      if (!ready) return;
      clearInterval(timer);
      if (!there) return end();
      arrivedRef.current = { text: move.text, roomId: move.roomId, peerId: move.peerId };
      setMove({ ...move, step: "arrived" });
    }, CHECK_MS);
    return () => clearInterval(timer);
  }, [move, end]);

  const isBusy = useCallback(() => busyRef.current, []);
  const arrived = move?.step === "arrived" ? move : null;
  const value = useMemo(
    () => ({ roomId, isBusy, begin, arrived, take }),
    [roomId, isBusy, begin, arrived, take],
  );

  return (
    <RoomFollowContext.Provider value={value}>
      {children}
      {move?.step === "moving" ? (
        <p className="mesh-room-move" role="status">
          Joining their room…
        </p>
      ) : null}
      <MeshDialog
        open={move?.step === "asking"}
        onOpenChange={(open) => {
          if (!open) end();
        }}
        title="Join their room?"
        description="This code is from another room. If you go, you leave the people and entries in this one."
        footer={
          <>
            <button type="button" className="mesh-btn mesh-btn-ghost" onClick={end}>
              Stay here
            </button>
            <button
              type="button"
              className="mesh-btn mesh-btn-primary"
              onClick={() => move && go(move)}
            >
              Join their room
            </button>
          </>
        }
      >
        {null}
      </MeshDialog>
    </RoomFollowContext.Provider>
  );
}
