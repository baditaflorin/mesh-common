// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import * as Y from "yjs";
import { CrdtInspector } from "../src/CrdtInspector";
import type { YRoom } from "../src/useYRoom";

afterEach(cleanup);

describe("CrdtInspector", () => {
  it("lists a shared type written after it opened, with the same room object", () => {
    const room = {
      doc: new Y.Doc(),
      peerId: "me",
      peerCount: 1,
    } as unknown as YRoom;
    render(<CrdtInspector room={room} enabled />);
    expect(screen.queryByText(/late-map/)).toBeNull();
    act(() => {
      room.doc.getMap("late-map").set("a", 1);
    });
    expect(screen.getByText(/late-map/)).toBeTruthy();
  });
});
