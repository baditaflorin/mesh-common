// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useRoomLifecycle } from "../src/useRoomLifecycle";
import type { YRoom } from "../src/useYRoom";

describe("useRoomLifecycle with y-webrtc's status events", () => {
  it("follows { connected } in both directions", () => {
    let emit: (event: { connected: boolean }) => void = () => undefined;
    const room = {
      provider: {
        connected: false,
        on: (_event: string, listener: typeof emit) => {
          emit = listener;
        },
        off: () => undefined,
      },
    } as unknown as YRoom;
    const { result } = renderHook(() => useRoomLifecycle(room));
    expect(result.current.status).toBe("joining");

    act(() => emit({ connected: true }));
    expect(result.current.status).toBe("connected");

    act(() => emit({ connected: false }));
    expect(result.current.status).toBe("disconnected");
  });
});
