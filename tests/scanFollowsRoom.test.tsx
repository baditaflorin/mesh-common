// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  createMeshConfig,
  makeScanPayload,
  MeshShell,
  parseScanPayload,
  QRExchange,
  useQRScanner,
  type ParsedScan,
  type YRoom,
} from "../src/index";

/** What the camera sees; null while it sees no code. */
let inView: string | null = null;
vi.mock("jsqr", () => ({ default: () => (inView ? { data: inView } : null) }));

const BEN = "ben-room";
const ANA = "ana-room";
const EGGS = [1, 2, 3, 4, 5].map((n) => `mesh://egg-hunt/STEP#${n}`);

function newRoom(roomId: string, more: Partial<YRoom> = {}): YRoom {
  const doc = new Y.Doc();
  return { doc, provider: null, peerId: String(doc.clientID), peerCount: 0, roomId, ...more };
}

/** Ana's phone, in her own room, with her name entered. */
function anaPhone(room = ANA) {
  const phone = newRoom(room);
  phone.doc.getMap("names").set(phone.peerId, "Ana");
  return phone;
}

type Scan = { room: string; name: string; scan: ParsedScan };

/** An app the way they are written: a name, a scanner, a paste box. */
function setup(ben = newRoom(BEN), roomMarkers?: string[]) {
  const scans: Scan[] = [];
  const phones: Record<string, YRoom> = { [BEN]: ben };
  let chooseRoom: (room: string) => void = () => {};

  function OwnPasteBox({ room }: { room: YRoom }) {
    const [name, setName] = useState("");
    const [text, setText] = useState("");
    const count = (raw: string) => {
      const scan = parseScanPayload(raw);
      if (scan) scans.push({ room: room.roomId, name, scan });
      return scan !== null;
    };
    const scanner = useQRScanner({ onScan: (r) => void count(r.text), roomMarkers });
    return (
      <>
        <input aria-label="name" value={name} onChange={(e) => setName(e.target.value)} />
        <input aria-label="own paste box" value={text} onChange={(e) => setText(e.target.value)} />
        <button
          onClick={() => {
            if (scanner.followRoom(text) || count(text)) setText("");
          }}
        >
          own use
        </button>
        <video ref={scanner.videoRef} />
        <button onClick={() => void scanner.start()}>camera</button>
      </>
    );
  }

  function Exchange({ room }: { room: YRoom }) {
    const [name, setName] = useState("");
    return (
      <>
        <input aria-label="name" value={name} onChange={(e) => setName(e.target.value)} />
        <QRExchange
          myPayload={makeScanPayload(room.roomId, room.peerId)}
          onScan={(scan) => scans.push({ room: room.roomId, name, scan })}
        />
      </>
    );
  }

  function App({ feature: Feature }: { feature: typeof Exchange }) {
    const [roomId, setRoomId] = useState(BEN);
    chooseRoom = setRoomId;
    const room = (phones[roomId] ??= newRoom(roomId));
    return (
      <MeshShell config={config()} roomId={roomId} onRoomChange={setRoomId} room={room}>
        <output data-testid="room">{roomId}</output>
        <Feature room={room} />
      </MeshShell>
    );
  }

  return {
    scans,
    exchange: () => render(<App feature={Exchange} />),
    ownPasteBox: () => render(<App feature={OwnPasteBox} />),
    chooseRoom: (room: string) => act(() => chooseRoom(room)),
    /** What Ben's phone will find when it enters this room. */
    meet: (room: YRoom) => void (phones[room.roomId] = room),
    /** The connection to somebody in the room Ben is in now comes up. */
    receive: (from: YRoom) =>
      act(() => Y.applyUpdate(phones[from.roomId]!.doc, Y.encodeStateAsUpdate(from.doc))),
  };
}

let shellConfig: ReturnType<typeof createMeshConfig> | null = null;
const config = () =>
  (shellConfig ??= createMeshConfig({
    appName: "mesh-scan-test",
    description: "test app",
    accentHex: "#123456",
    version: "1.0.0",
    commit: "test",
  }));

const roomNow = () => screen.getByTestId("room").textContent;
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const typeName = (name: string) =>
  fireEvent.change(screen.getByLabelText("name"), { target: { value: name } });
function paste(text: string, box = "paste payload", button = "use") {
  fireEvent.change(screen.getByLabelText(box), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: button }));
}
const pasteOwn = (text: string) => paste(text, "own paste box", "own use");

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  inView = null;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe("a person's code from another room", () => {
  it.each(["exchange", "ownPasteBox"] as const)(
    "takes the app there and counts once, after their entries came (%s)",
    async (kind) => {
      const ana = anaPhone();
      const ben = setup();
      ben[kind]();
      typeName("Ben");
      const code = makeScanPayload(ANA, ana.peerId, "Ana");
      if (kind === "exchange") paste(code);
      else pasteOwn(code);

      expect(roomNow()).toBe(ANA);
      expect(screen.getByText("Joining their room…")).toBeTruthy();
      await wait(5_000);
      expect(ben.scans).toEqual([]);

      ben.receive(ana);
      await wait(1_000);
      expect(ben.scans).toEqual([
        { room: ANA, name: "Ben", scan: { roomId: ANA, peerId: ana.peerId, extra: "Ana" } },
      ]);
      expect(screen.queryByText("Joining their room…")).toBeNull();
      await wait(60_000);
      expect(ben.scans).toHaveLength(1);
    },
  );

  it.each(["", "index.html"])("is recognised whatever the page is called (/%s)", (page) => {
    const ben = setup();
    ben.exchange();
    paste(`${window.location.origin}/${page}#r=${ANA}&p=42&x=Ana`);
    expect(roomNow()).toBe(ANA);
  });

  it("counts for somebody who is there but has written nothing", async () => {
    const connection = { synced: true };
    const provider = { room: { webrtcConns: new Map([["ana", connection]]) } };
    const ben = setup();
    ben.meet(newRoom(ANA, { provider: provider as unknown as YRoom["provider"] }));
    ben.exchange();
    paste(makeScanPayload(ANA, "42"));
    await wait(1_000);
    expect(ben.scans).toEqual([]);
    await wait(2_000);
    expect(ben.scans).toHaveLength(1);
  });

  it("still counts when the other phone never answers", async () => {
    const ben = setup();
    ben.exchange();
    paste(makeScanPayload(ANA, "42", "Ana"));
    await wait(19_000);
    expect(ben.scans).toEqual([]);
    await wait(2_000);
    expect(ben.scans).toHaveLength(1);
  });

  it("is dropped when another room is chosen meanwhile", async () => {
    const ben = setup();
    ben.exchange();
    paste(makeScanPayload(ANA, "42", "Ana"));
    ben.chooseRoom("third-room");
    await wait(30_000);
    expect(roomNow()).toBe("third-room");
    expect(ben.scans).toEqual([]);
  });
});

describe("leaving a room with other people's entries", () => {
  function shared() {
    const ben = newRoom(BEN);
    const mia = newRoom(BEN);
    mia.doc.getMap("names").set(mia.peerId, "Mia");
    Y.applyUpdate(ben.doc, Y.encodeStateAsUpdate(mia.doc));
    return ben;
  }

  it.each([
    ["somebody wrote something", shared],
    ["somebody is there", () => newRoom(BEN, { peerCount: 1 })],
  ])("asks first when %s", async (_why, room) => {
    const ana = anaPhone();
    const ben = setup(room());
    ben.exchange();
    const code = makeScanPayload(ANA, ana.peerId, "Ana");

    paste(code);
    expect(roomNow()).toBe(BEN);
    fireEvent.click(screen.getByRole("button", { name: "Stay here" }));
    await wait(30_000);
    expect(roomNow()).toBe(BEN);
    expect(ben.scans).toEqual([]);

    paste(code);
    fireEvent.click(screen.getByRole("button", { name: "Join their room" }));
    expect(roomNow()).toBe(ANA);
    ben.receive(ana);
    await wait(1_000);
    expect(ben.scans).toHaveLength(1);
  });

  it("does not ask about what only this phone wrote", () => {
    const own = newRoom(BEN);
    own.doc.getMap("names").set(own.peerId, "Ben");
    setup(own).exchange();
    paste(makeScanPayload(ANA, "42", "Ana"));
    expect(roomNow()).toBe(ANA);
  });
});

describe("everything else stays in this room", () => {
  it("plays the printed eggs of the egg hunt from any private room", () => {
    const ben = setup();
    ben.ownPasteBox();
    EGGS.forEach(pasteOwn);
    expect(roomNow()).toBe(BEN);
    expect(ben.scans.map((s) => s.scan)).toEqual(
      [1, 2, 3, 4, 5].map((n) => ({ roomId: "egg-hunt", peerId: "STEP", extra: String(n) })),
    );
    expect(ben.scans.every((s) => s.room === BEN)).toBe(true);
  });

  it.each([
    ["a code of this same room", () => makeScanPayload(BEN, "42", "Ana")],
    ["a marker instead of a person", () => makeScanPayload(ANA, "STEP", "1")],
    ["a link of another app", () => `https://example.org/mesh-other/#r=${ANA}&p=42&x=Ana`],
    ["an old mesh:// code of a person", () => `mesh://${ANA}/42#Ana`],
  ])("%s", (_what, payload) => {
    const ben = setup();
    ben.exchange();
    paste(payload());
    expect(roomNow()).toBe(BEN);
    expect(ben.scans).toHaveLength(1);
    expect(screen.queryByText("Joining their room…")).toBeNull();
  });

  it("a text that is no code at all", () => {
    const ben = setup();
    ben.exchange();
    paste(`${window.location.origin}/#hello`);
    expect(screen.getByText(/not a recognized payload/)).toBeTruthy();
    expect(roomNow()).toBe(BEN);
  });

  it("any code, outside MeshShell", () => {
    const onScan = vi.fn();
    render(<QRExchange myPayload="x" onScan={onScan} />);
    paste(makeScanPayload(ANA, "42", "Ana"));
    expect(onScan).toHaveBeenCalledTimes(1);
  });
});

it("follows a marker the app names as belonging to its room", async () => {
  const host = anaPhone();
  const ben = setup(newRoom(BEN), ["STAMP"]);
  ben.ownPasteBox();
  pasteOwn(makeScanPayload(ANA, "STAMP", "77"));
  expect(roomNow()).toBe(ANA);
  ben.receive(host);
  await wait(1_000);
  expect(ben.scans.map((s) => s.scan)).toEqual([{ roomId: ANA, peerId: "STAMP", extra: "77" }]);
});

describe("the camera", () => {
  async function openCamera() {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [] }) },
    });
    const video = HTMLVideoElement.prototype;
    vi.spyOn(video, "play").mockResolvedValue();
    vi.spyOn(video, "readyState", "get").mockReturnValue(4);
    vi.spyOn(video, "videoWidth", "get").mockReturnValue(4);
    vi.spyOn(video, "videoHeight", "get").mockReturnValue(4);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: () => {},
      getImageData: () => ({ data: new Uint8ClampedArray(64), width: 4, height: 4 }),
    } as unknown as CanvasRenderingContext2D);
    fireEvent.click(screen.getByRole("button", { name: "camera" }));
    await wait(300);
  }

  it("held on a code from another room moves once and counts only there", async () => {
    const ana = anaPhone();
    const ben = setup();
    ben.ownPasteBox();
    await openCamera();
    inView = makeScanPayload(ANA, ana.peerId, "Ana");
    await wait(6_000);
    expect(roomNow()).toBe(ANA);
    expect(ben.scans).toEqual([]);
    ben.receive(ana);
    await wait(1_000);
    expect(ben.scans).toHaveLength(1);
    expect(ben.scans[0]!.room).toBe(ANA);
  });

  it("asks once about the same code, not every second", async () => {
    const ben = setup(newRoom(BEN, { peerCount: 1 }));
    ben.ownPasteBox();
    await openCamera();
    inView = makeScanPayload(ANA, "42", "Ana");
    await wait(500);
    fireEvent.click(screen.getByRole("button", { name: "Stay here" }));
    await wait(10_000);
    expect(screen.queryByRole("button", { name: "Stay here" })).toBeNull();
    expect(ben.scans).toEqual([]);
    expect(roomNow()).toBe(BEN);
  });

  it("reads an egg at once", async () => {
    const ben = setup();
    ben.ownPasteBox();
    await openCamera();
    inView = EGGS[0]!;
    await wait(300);
    expect(ben.scans.map((s) => s.scan.extra)).toEqual(["1"]);
    expect(roomNow()).toBe(BEN);
  });
});
