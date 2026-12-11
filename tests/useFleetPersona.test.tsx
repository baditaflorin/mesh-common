// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetPendingHandoffForTests, useFleetPersona } from "../src/useFleetPersona";
import { FleetAvatar } from "../src/FleetAvatar";
import {
  writeFleetLocalPersona,
  writeLocalPersona,
  readLocalPersona,
  readFleetLocalPersona,
  readAnonId,
  readWriteToken,
  setRemoteCredentials,
  DEFAULT_PERSONA,
} from "../src/fleetPersona";

const APP = "harness-app";

function wipe() {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  __resetPendingHandoffForTests();
}

beforeEach(wipe);
afterEach(wipe);

function Harness({
  serviceUrl,
  fetchImpl,
  onApi,
}: {
  serviceUrl?: string;
  fetchImpl?: typeof fetch;
  onApi: (api: ReturnType<typeof useFleetPersona>) => void;
}) {
  const api = useFleetPersona({ appName: APP, serviceUrl, fetchImpl });
  onApi(api);
  return <div data-testid="label">{api.label}</div>;
}

describe("useFleetPersona", () => {
  it("starts with a default persona and `default` source", () => {
    let captured: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness onApi={(a) => (captured = a)} />);
    expect(captured!.source).toBe("default");
    expect(captured!.persona.nickname).toBe("");
    expect(captured!.label).toBe("");
  });

  it("suggests from L1 when L0 is empty", () => {
    writeFleetLocalPersona({ ...DEFAULT_PERSONA, nickname: "fleet-name" });
    let captured: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness onApi={(a) => (captured = a)} />);
    expect(captured!.source).toBe("fleet-local");
    expect(captured!.label).toBe("fleet-name");
  });

  it("L0 wins over L1 once written for this app", () => {
    writeFleetLocalPersona({ ...DEFAULT_PERSONA, nickname: "fleet" });
    writeLocalPersona(APP, { ...DEFAULT_PERSONA, nickname: "this-app" });
    let captured: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness onApi={(a) => (captured = a)} />);
    expect(captured!.source).toBe("local");
    expect(captured!.label).toBe("this-app");
  });

  it("setNickname propagates to L0 + L1 (default local-fleet mode)", () => {
    let captured: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness onApi={(a) => (captured = a)} />);
    act(() => {
      captured!.setNickname("florin");
    });
    expect(readLocalPersona(APP)?.nickname).toBe("florin");
    expect(readFleetLocalPersona()?.nickname).toBe("florin");
  });

  it("mode=off does not write L1", () => {
    let captured: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness onApi={(a) => (captured = a)} />);
    act(() => {
      captured!.setMode("off");
    });
    act(() => {
      captured!.setNickname("solo");
    });
    expect(readLocalPersona(APP)?.nickname).toBe("solo");
    expect(readFleetLocalPersona()).toBe(null);
  });

  it("mode=remote-fleet publishes to the service", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    let captured: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness serviceUrl="https://service.example" fetchImpl={fetchImpl as never} onApi={(a) => (captured = a)} />);
    act(() => {
      captured!.setMode("remote-fleet");
    });
    act(() => {
      captured!.setNickname("over-the-wire");
    });
    // Give the fire-and-forget PUT a tick to run.
    await Promise.resolve();
    const calls = fetchImpl.mock.calls;
    const put = calls.find((c) => (c[1] as RequestInit | undefined)?.method === "PUT");
    expect(put).toBeTruthy();
    const body = JSON.parse((put![1] as RequestInit).body as string);
    expect(body.nickname).toBe("over-the-wire");
    expect(body.writeToken).toMatch(/^[a-f0-9]{32}$/);
    expect(readAnonId()).toMatch(/^[a-f0-9]{32}$/);
    expect(readWriteToken()).toMatch(/^[a-f0-9]{32}$/);
  });

  it("forgetEverywhere wipes L0, L1, and remote credentials", async () => {
    writeLocalPersona(APP, { ...DEFAULT_PERSONA, nickname: "x" });
    writeFleetLocalPersona({ ...DEFAULT_PERSONA, nickname: "x" });
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true });
    let captured: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness serviceUrl="https://service.example" fetchImpl={fetchImpl as never} onApi={(a) => (captured = a)} />);
    act(() => {
      captured!.setMode("remote-fleet");
    });
    act(() => {
      captured!.setNickname("x");
    });
    await act(async () => {
      await captured!.forgetEverywhere();
    });
    expect(readLocalPersona(APP)).toBe(null);
    expect(readFleetLocalPersona()).toBe(null);
    expect(readAnonId()).toBe(null);
    expect(readWriteToken()).toBe(null);
    const del = fetchImpl.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === "DELETE");
    expect(del).toBeTruthy();
  });

  it("auto-consumes a handoff fragment on first render", () => {
    const anonId = "a".repeat(32);
    const writeToken = "b".repeat(32);
    const payload = btoa(JSON.stringify({ v: 1, anonId, writeToken, p: { nickname: "carried" } }));
    window.history.replaceState(null, "", `/#fp=${encodeURIComponent(payload)}`);
    let captured: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness onApi={(a) => (captured = a)} />);
    expect(readAnonId()).toBe(anonId);
    expect(readWriteToken()).toBe(writeToken);
    expect(captured!.label).toBe("carried");
  });

  it("buildHandoffUrl produces a URL that round-trips", () => {
    let captured: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness onApi={(a) => (captured = a)} />);
    act(() => {
      captured!.setNickname("florin");
    });
    const url = captured!.buildHandoffUrl("https://other.example");
    expect(url).toMatch(/^https:\/\/other\.example\/#fp=/);
    expect(url).toContain("#fp=");
  });
});

describe("useFleetPersona handoff gate", () => {
  const mine = { anonId: "d".repeat(32), writeToken: "e".repeat(32) };
  const theirs = { anonId: "a1".repeat(16), writeToken: "b2".repeat(16) };
  function linkTo(creds: { anonId: string; writeToken: string }, nickname: string) {
    const payload = btoa(JSON.stringify({ v: 1, ...creds, p: { nickname } }));
    window.history.replaceState(null, "", `/#r=room&fp=${encodeURIComponent(payload)}`);
  }

  it("a link cannot silently replace existing credentials", () => {
    setRemoteCredentials(mine.anonId, mine.writeToken);
    writeFleetLocalPersona({ ...DEFAULT_PERSONA, nickname: "me" });
    linkTo(theirs, "mallory");
    let api: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness onApi={(a) => (api = a)} />);
    expect(readAnonId()).toBe(mine.anonId);
    expect(readWriteToken()).toBe(mine.writeToken);
    expect(readFleetLocalPersona()?.nickname).toBe("me");
    expect(api!.label).toBe("me");
    expect(api!.pendingHandoff).toEqual({
      persona: expect.objectContaining({ nickname: "mallory" }),
      anonIdPrefix: theirs.anonId.slice(0, 8),
    });
    expect(JSON.stringify(api!.pendingHandoff)).not.toContain(theirs.writeToken);
    // The token left the address bar; the room parameter stayed.
    expect(window.location.hash).toBe("#r=room");
  });

  it("acceptHandoff switches identity; every instance sees the result", () => {
    setRemoteCredentials(mine.anonId, mine.writeToken);
    linkTo(theirs, "carried");
    let first: ReturnType<typeof useFleetPersona> | null = null;
    let second: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness onApi={(a) => (first = a)} />);
    render(<Harness onApi={(a) => (second = a)} />);
    expect(second!.pendingHandoff?.anonIdPrefix).toBe(theirs.anonId.slice(0, 8));
    act(() => second!.acceptHandoff());
    expect(readAnonId()).toBe(theirs.anonId);
    expect(readWriteToken()).toBe(theirs.writeToken);
    expect(readFleetLocalPersona()?.nickname).toBe("carried");
    expect(first!.pendingHandoff).toBe(null);
    expect(first!.label).toBe("carried");
  });

  it("dismissHandoff keeps the current identity", () => {
    setRemoteCredentials(mine.anonId, mine.writeToken);
    linkTo(theirs, "mallory");
    let api: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness onApi={(a) => (api = a)} />);
    act(() => api!.dismissHandoff());
    expect(api!.pendingHandoff).toBe(null);
    expect(readAnonId()).toBe(mine.anonId);
    expect(readWriteToken()).toBe(mine.writeToken);
    act(() => api!.acceptHandoff());
    expect(readAnonId()).toBe(mine.anonId);
  });

  it("a link carrying this browser's own credentials applies without asking", () => {
    setRemoteCredentials(mine.anonId, mine.writeToken);
    linkTo(mine, "me-elsewhere");
    let api: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness onApi={(a) => (api = a)} />);
    expect(api!.pendingHandoff).toBe(null);
    expect(readFleetLocalPersona()?.nickname).toBe("me-elsewhere");
  });

  it("importHandoff goes through the same gate", () => {
    setRemoteCredentials(mine.anonId, mine.writeToken);
    let api: ReturnType<typeof useFleetPersona> | null = null;
    render(<Harness onApi={(a) => (api = a)} />);
    linkTo(theirs, "mallory");
    let consumed = false;
    act(() => {
      consumed = api!.importHandoff();
    });
    expect(consumed).toBe(true);
    expect(readAnonId()).toBe(mine.anonId);
    expect(api!.pendingHandoff?.persona.nickname).toBe("mallory");
    expect(window.location.hash).toBe("#r=room");
  });
});

describe("FleetAvatar", () => {
  it("renders an SVG even with default persona", () => {
    const { container } = render(<FleetAvatar appName={APP} />);
    expect(container.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg/);
  });

  it("uses the persona avatarSeed when present", () => {
    writeLocalPersona(APP, { ...DEFAULT_PERSONA, nickname: "florin", avatarSeed: "stable-seed" });
    const { container, rerender } = render(<FleetAvatar appName={APP} />);
    const before = container.querySelector("img")!.getAttribute("src");

    // Changing nickname must NOT change the avatar (seed is stable).
    writeLocalPersona(APP, { ...DEFAULT_PERSONA, nickname: "renamed", avatarSeed: "stable-seed" });
    rerender(<FleetAvatar appName={APP} />);
    const after = container.querySelector("img")!.getAttribute("src");
    expect(after).toBe(before);
  });

  it("falls back to nickname seed when avatarSeed is empty", () => {
    writeLocalPersona(APP, { ...DEFAULT_PERSONA, nickname: "florin" });
    const { container } = render(<FleetAvatar appName={APP} />);
    expect(container.querySelector("img")?.getAttribute("alt")).toBe("florin");
  });
});
