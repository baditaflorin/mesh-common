// @vitest-environment jsdom
import { act, render, waitFor } from "@testing-library/react";
import { useEffect, useMemo } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A provider whose awareness behaves like y-protocols: publishing a new local
// state tells every "change" listener, the publisher's own tab included.
const harness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const states = new Map<number, Record<string, unknown>>();
  let published = 0;
  const emit = () => listeners.forEach((listener) => listener());
  const provider = {
    awareness: {
      clientID: 1,
      getStates: () => states,
      setLocalStateField: (key: string) => {
        states.set(1, { [key]: { t: ++published } });
        emit();
      },
      on: (_event: string, listener: () => void) => listeners.add(listener),
      off: (_event: string, listener: () => void) => listeners.delete(listener),
    },
    destroy: () => undefined,
  };
  return {
    provider,
    emit,
    join: (id: number) => {
      states.set(id, {});
      emit();
    },
    reset: () => {
      listeners.clear();
      states.clear();
      states.set(1, {});
      published = 0;
    },
  };
});

vi.mock("../src/yjsRoom", () => ({
  createRoomSync: () => ({
    doc: { destroy: () => undefined },
    provider: harness.provider,
    signalingUrl: "ws://test",
    peerId: "self",
    deviceId: "device-self",
  }),
}));

vi.mock("../src/iceConfig", async () => ({
  ...(await vi.importActual<typeof import("../src/iceConfig")>("../src/iceConfig")),
  iceStorage: () => ({}),
  maybeFetchTurnCredentials: async () => undefined,
}));

import { createClockSync } from "../src/clockSync";
import type { MeshConfig } from "../src/MeshConfig";
import { useYRoom, type YRoom } from "../src/useYRoom";

const config = {
  storagePrefix: "mesh-test",
  signalingUrl: "ws://test",
  turnTokenUrl: "http://127.0.0.1:1/test",
} as MeshConfig;

const seen = { rooms: [] as YRoom[], renders: 0, clocks: 0 };

// The pattern the mesh apps use: a clock that lives as long as `room` does.
function ClockUser({ room }: { room: YRoom }) {
  const clock = useMemo(() => {
    seen.clocks += 1;
    return createClockSync(room.provider);
  }, [room]);
  useEffect(() => () => clock.destroy(), [clock]);
  return null;
}

function App({ withClock }: { withClock: boolean }) {
  const room = useYRoom(config, "room");
  seen.renders += 1;
  if (room && seen.rooms.at(-1) !== room) seen.rooms.push(room);
  return room && withClock ? <ClockUser room={room} /> : null;
}

beforeEach(() => {
  harness.reset();
  Object.assign(seen, { rooms: [], renders: 0, clocks: 0 });
});

describe("useYRoom object identity", () => {
  it("keeps the room object through presence changes, and still re-renders", async () => {
    render(<App withClock={false} />);
    await waitFor(() => expect(seen.rooms).toHaveLength(1));
    const before = seen.renders;

    act(() => harness.emit());
    act(() => harness.emit());

    expect(seen.rooms).toHaveLength(1);
    expect(seen.renders).toBeGreaterThan(before);
  });

  it("gives a new object when the peer count changes", async () => {
    render(<App withClock={false} />);
    await waitFor(() => expect(seen.rooms).toHaveLength(1));

    act(() => harness.join(2));

    expect(seen.rooms.map((room) => room.peerCount)).toEqual([0, 1]);
  });

  it("does not loop when a clock keyed on the room publishes presence", async () => {
    render(<App withClock />);
    await waitFor(() => expect(seen.clocks).toBe(1));
    await act(() => new Promise<void>((done) => setTimeout(done, 50)));

    expect(seen.clocks).toBe(1);
    expect(seen.rooms).toHaveLength(1);
  });
});
