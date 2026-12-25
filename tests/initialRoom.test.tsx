// @vitest-environment jsdom
import { StrictMode, useState } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMeshConfig,
  generateMeshRoomId,
  initialMeshRoomId,
  MeshShell,
  SettingsDrawer,
} from "../src/index";

const PREFIX = "mesh-room-test";
const ROOM_KEY = `${PREFIX}:room`;
const PRIVATE_ROOM = /^[2-9a-hjkmnp-z]{4}(-[2-9a-hjkmnp-z]{4}){2}$/;

/** What an app with a hand-written config passes: nothing has read the hash. */
const bare = { storagePrefix: PREFIX };

function openPage(hash = "") {
  window.history.replaceState(null, "", `/${hash}`);
}

function meshConfig() {
  return createMeshConfig({
    appName: PREFIX,
    description: "test app",
    accentHex: "#123456",
    version: "1.0.0",
    commit: "test",
  });
}

function wipe() {
  localStorage.clear();
  sessionStorage.clear();
  openPage();
}

beforeEach(wipe);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  wipe();
});

describe("generateMeshRoomId", () => {
  it("makes short names without look-alike characters", () => {
    for (let i = 0; i < 200; i++) expect(generateMeshRoomId()).toMatch(PRIVATE_ROOM);
  });

  it("does not repeat", () => {
    const names = new Set(Array.from({ length: 2000 }, () => generateMeshRoomId()));
    expect(names.size).toBe(2000);
  });

  it("uses every character about equally often", () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 3000; i++) {
      for (const c of generateMeshRoomId().replaceAll("-", "")) {
        counts.set(c, (counts.get(c) ?? 0) + 1);
      }
    }
    // 36,000 characters over 31 symbols: about 1,161 each, sigma about 34.
    expect(counts.size).toBe(31);
    for (const n of counts.values()) {
      expect(n).toBeGreaterThan(950);
      expect(n).toBeLessThan(1400);
    }
  });

  it("never uses Math.random", () => {
    const spy = vi.spyOn(Math, "random");
    generateMeshRoomId();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("initialMeshRoomId", () => {
  it("gives a first visit to the plain link its own room and remembers it", () => {
    const room = initialMeshRoomId(bare);
    expect(room).toMatch(PRIVATE_ROOM);
    expect(localStorage.getItem(ROOM_KEY)).toBe(room);
    expect(initialMeshRoomId(bare)).toBe(room);

    localStorage.clear();
    expect(initialMeshRoomId(bare)).not.toBe(room);
  });

  it("replaces a 'default' left by an earlier version", () => {
    localStorage.setItem(ROOM_KEY, "default");
    expect(initialMeshRoomId(bare)).toMatch(PRIVATE_ROOM);
  });

  it.each(["", "   "])("treats an emptied room field (%j) as no choice", (saved) => {
    localStorage.setItem(ROOM_KEY, saved);
    expect(initialMeshRoomId(bare)).toMatch(PRIVATE_ROOM);
  });

  it("keeps a room somebody typed or joined before", () => {
    localStorage.setItem(ROOM_KEY, "team lunch");
    expect(initialMeshRoomId(bare)).toBe("team lunch");
  });

  it("keeps 'default' once somebody typed it", () => {
    initialMeshRoomId(bare);
    localStorage.setItem(ROOM_KEY, "default"); // App.tsx saves what Settings sets.
    expect(initialMeshRoomId(bare)).toBe("default");
  });

  it.each([
    ["with createMeshConfig", meshConfig],
    ["with a hand-written config", () => bare],
  ])("lets an invite link win over the saved room, %s", (_name, config) => {
    localStorage.setItem(ROOM_KEY, "my own room");
    openPage("#r=k7mq-2xrd-9wpt&p=peer-1&x=Ana");
    expect(initialMeshRoomId(config())).toBe("k7mq-2xrd-9wpt");
    expect(window.location.hash).toBe("");
    expect(JSON.parse(sessionStorage.getItem(`${PREFIX}:incoming-scan`)!)).toMatchObject({
      peerId: "peer-1",
      extra: "Ana",
      roomId: "k7mq-2xrd-9wpt",
    });

    // A reload of the cleaned address stays in the joined room.
    expect(initialMeshRoomId(config())).toBe("k7mq-2xrd-9wpt");
  });

  it.each([
    ["with createMeshConfig", meshConfig],
    ["with a hand-written config", () => bare],
  ])("follows a link that names 'default', %s", (_name, config) => {
    openPage("#r=default");
    expect(initialMeshRoomId(config())).toBe("default");
    expect(initialMeshRoomId(config())).toBe("default");
  });

  it("keeps apps on the same origin apart", () => {
    expect(initialMeshRoomId(bare)).not.toBe(initialMeshRoomId({ storagePrefix: "mesh-other" }));
  });

  it("gives one room when React calls the initializer twice", () => {
    function App() {
      const [roomId] = useState(() => initialMeshRoomId(bare));
      return <output>{roomId}</output>;
    }
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    expect(screen.getByRole("status").textContent).toBe(localStorage.getItem(ROOM_KEY));
  });

  it("still avoids a shared room when storage is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    expect(initialMeshRoomId(bare)).toMatch(PRIVATE_ROOM);
  });
});

describe("SettingsDrawer", () => {
  it("does not let a phone keyboard capitalise a room name", () => {
    const config = meshConfig();
    render(
      <SettingsDrawer config={config} open onClose={() => {}} roomId="k7mq-2xrd-9wpt" onRoomChange={() => {}} />,
    );
    expect(screen.getByLabelText("Room ID").getAttribute("autocapitalize")).toBe("none");
  });
});

describe("MeshShell", () => {
  it("follows an invite opened in a tab that already shows the app", () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    // jsdom cannot reload; it reports that through console.error.
    vi.spyOn(console, "error").mockImplementation(() => {});
    const config = meshConfig();
    render(
      <MeshShell config={config} roomId={initialMeshRoomId(config)} onRoomChange={() => {}}>
        <p>Feature</p>
      </MeshShell>,
    );
    openPage("#r=friends-room&p=peer-1");
    act(() => {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(localStorage.getItem(ROOM_KEY)).toBe("friends-room");
    expect(window.location.hash).toBe("");
  });
});
