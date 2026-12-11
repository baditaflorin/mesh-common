// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMeshConfig } from "../src/MeshConfig";
import { MeshShell } from "../src/MeshShell";
import { readAnonId, readWriteToken, setRemoteCredentials } from "../src/fleetPersona";
import { __resetPendingHandoffForTests } from "../src/useFleetPersona";

const config = createMeshConfig({
  appName: "mesh-handoff-shell-test",
  description: "test app",
  accentHex: "#123456",
  version: "1.0.0",
  commit: "test",
});

const mine = { anonId: "d".repeat(32), writeToken: "e".repeat(32) };
const theirs = { anonId: "f".repeat(32), writeToken: "9".repeat(32) };

function openLinkFrom(creds: { anonId: string; writeToken: string }) {
  const payload = btoa(JSON.stringify({ v: 1, ...creds, p: { nickname: "mallory" } }));
  window.history.replaceState(null, "", `/#fp=${encodeURIComponent(payload)}`);
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  __resetPendingHandoffForTests();
  vi.unstubAllGlobals();
});

describe("MeshShell and fleet-identity handoff links", () => {
  it("removes the token on mount and asks before switching identity", async () => {
    setRemoteCredentials(mine.anonId, mine.writeToken);
    openLinkFrom(theirs);
    render(
      <MeshShell config={config} roomId="room" onRoomChange={() => {}}>
        <p>Feature</p>
      </MeshShell>,
    );
    expect(window.location.href).not.toContain("fp=");
    expect(await screen.findByText(/A link wants to switch this browser/)).toBeTruthy();
    expect(readAnonId()).toBe(mine.anonId);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Keep my identity" }));
    });
    expect(screen.queryByText(/A link wants to switch this browser/)).toBe(null);
    expect(readAnonId()).toBe(mine.anonId);
    expect(readWriteToken()).toBe(mine.writeToken);
  });

  it("Switch identity applies the link", async () => {
    setRemoteCredentials(mine.anonId, mine.writeToken);
    openLinkFrom(theirs);
    render(
      <MeshShell config={config} roomId="room" onRoomChange={() => {}}>
        <p>Feature</p>
      </MeshShell>,
    );
    await screen.findByText(/A link wants to switch this browser/);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Switch identity" }));
    });
    expect(readAnonId()).toBe(theirs.anonId);
    expect(readWriteToken()).toBe(theirs.writeToken);
  });

  it("apps that opt out of fleet identity are left alone", () => {
    setRemoteCredentials(mine.anonId, mine.writeToken);
    openLinkFrom(theirs);
    render(
      <MeshShell config={config} roomId="room" onRoomChange={() => {}} fleetIdentityServiceUrl={null}>
        <p>Feature</p>
      </MeshShell>,
    );
    expect(screen.queryByText(/A link wants to switch this browser/)).toBe(null);
    expect(readAnonId()).toBe(mine.anonId);
  });

  it("createMeshConfig keeps fp when it cleans a room deep link", () => {
    openLinkFrom(theirs);
    const hash = window.location.hash;
    window.history.replaceState(null, "", `/${hash.replace("#", "#r=deep-room&")}`);
    createMeshConfig({
      appName: "mesh-handoff-deeplink-test",
      description: "test",
      accentHex: "#123456",
      version: "1.0.0",
      commit: "test",
    });
    expect(window.location.hash).toBe(hash);
    expect(localStorage.getItem("mesh-handoff-deeplink-test:room")).toBe("deep-room");
  });
});
