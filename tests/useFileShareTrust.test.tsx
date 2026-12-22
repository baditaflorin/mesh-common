// @vitest-environment jsdom
/** Manifests and chunks written by another peer, straight into the doc. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import * as Y from "yjs";
import { createMockRoom } from "../testing/createMockRoom";
import { useFileShare, type FileShareOptions } from "../src/useFileShare";
import type { YRoom } from "../src/useYRoom";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const b64 = (text: string) => btoa(text);

function plant(room: YRoom, id: string, manifest: Record<string, unknown>, chunks: unknown[]) {
  const arr = new Y.Array<string>();
  room.doc.transact(() => {
    room.doc.getMap("mesh:files:manifests").set(id, {
      name: "f.bin",
      mimeType: "application/octet-stream",
      size: 3,
      chunks: 1,
      by: "mallory",
      at: 1,
      ...manifest,
    });
    room.doc.getMap<Y.Array<string>>("mesh:files:chunks").set(id, arr);
    arr.push(chunks as string[]);
  });
  return arr;
}

function share(opts?: FileShareOptions) {
  const room = createMockRoom({ peerId: "alice" });
  const hook = renderHook(() => useFileShare(room, opts));
  const listed = () => hook.result.current.files.map((f) => f.id);
  return { room, listed, ...hook };
}

describe("useFileShare against a hostile sender", () => {
  it("ignores manifests it can't trust", () => {
    const { room, listed } = share({ maxBytes: 1000 });
    act(() => {
      plant(room, "ok", {}, [b64("abc")]);
      plant(room, "many-chunks", { size: 1000, chunks: 100_000 }, []);
      plant(room, "too-big", { size: 1001 }, []);
      plant(room, "negative", { size: -1 }, []);
      plant(room, "no-chunks", { chunks: 0 }, []);
      plant(room, "name", { name: { toString: 1 } }, []);
      plant(room, "type", { mimeType: 7 }, []);
      plant(room, "at", { at: "yesterday" }, []);
      room.doc.getMap("mesh:files:manifests").set("nothing", null);
    });
    expect(listed()).toEqual(["ok"]);
  });

  it("does not crash on extra manifest fields it can't serialise", () => {
    const { room, listed, result } = share();
    act(() => void plant(room, "f", { extra: 1n }, [b64("abc")]));
    expect(listed()).toEqual(["f"]);
    expect(result.current.files[0]!.manifest).not.toHaveProperty("extra");
  });

  it("drops a file whose chunks are junk or bigger than claimed", async () => {
    const { room, listed, result } = share();
    act(() => {
      plant(room, "bigger", {}, [b64("abcdef")]);
      plant(room, "not-text", {}, [{ length: 4 }]);
      plant(room, "odd", {}, ["abc"]);
    });
    expect(listed()).toEqual([]);
    for (const id of ["bigger", "not-text", "odd"]) {
      expect(await result.current.blobOf(id)).toBeNull();
    }
  });

  it("only completes a file whose bytes add up", async () => {
    const { room, result } = share();
    act(() => void plant(room, "short", { size: 9 }, [b64("abc")]));
    expect(result.current.files[0]?.complete).toBe(false);
    expect(await result.current.blobOf("short")).toBeNull();

    act(() => void plant(room, "short", {}, ["!!!!"]));
    expect(await result.current.blobOf("short")).toBeNull();
  });

  it.each([
    ["text/html", "application/octet-stream"],
    ["image/svg+xml", "application/octet-stream"],
    ["application/xhtml+xml", "application/octet-stream"],
    ["audio/x, text/html", "application/octet-stream"],
    ["audio/x+xml", "application/octet-stream"],
    ["image/png;a=1, text/html", "image/png"],
    ["IMAGE/JPEG", "image/jpeg"],
    ["audio/webm;codecs=opus", "audio/webm"],
    ["video/mp4", "video/mp4"],
    ["text/plain;charset=utf-8", "text/plain"],
  ])("types a Blob declared as %s as %s", async (declared, actual) => {
    const { room, result } = share();
    act(() => void plant(room, "f", { mimeType: declared }, [b64("abc")]));
    expect((await result.current.blobOf("f"))?.type).toBe(actual);
  });

  it("strips path and direction characters from the download name", async () => {
    const { room, result } = share();
    act(() => void plant(room, "f", { name: "../a\\b\u202egpj.exe\n" }, [b64("abc")]));
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
    let downloaded = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloaded = this.download;
    });
    await result.current.download("f");
    expect(downloaded).toBe(".._a_b_gpj.exe_");
  });

  it("counts each new chunk without re-reading the earlier ones", () => {
    vi.useFakeTimers();
    const { room, result } = share();
    let arr!: Y.Array<string>;
    act(() => {
      arr = plant(room, "f", { size: 3 * 20, chunks: 20 }, [b64("abc")]);
    });
    const reread = vi.spyOn(arr, "toArray");
    for (let i = 1; i < 20; i++) act(() => arr.push([b64("abc")]));
    expect(reread).not.toHaveBeenCalled();
    expect(result.current.files[0]).toMatchObject({ received: 60, complete: true });

    // Anything but an append is recounted.
    act(() =>
      room.doc.transact(() => {
        arr.delete(0, 1);
        arr.insert(0, [b64("a")]);
      }),
    );
    act(() => vi.advanceTimersByTime(100));
    expect(result.current.files[0]).toMatchObject({ received: 58, complete: false });
  });

  it("renders progress at most once per interval", () => {
    vi.useFakeTimers();
    const room = createMockRoom({ peerId: "alice" });
    let renders = 0;
    const { result } = renderHook(() => {
      renders++;
      return useFileShare(room);
    });
    let arr!: Y.Array<string>;
    act(() => {
      arr = plant(room, "f", { size: 3 * 100, chunks: 100 }, []);
    });
    const before = renders;
    for (let i = 0; i < 50; i++) act(() => arr.push([b64("abc")]));
    expect(renders).toBe(before);
    act(() => vi.advanceTimersByTime(100));
    expect(renders).toBe(before + 1);
    expect(result.current.files[0]?.received).toBe(150);
  });

  it("refuses to send a file that receivers would ignore", async () => {
    const { result } = share({ chunkBytes: 1, maxBytes: 4096 });
    await expect(result.current.send(new Blob([new Uint8Array(4096)]))).rejects.toThrow(
      /chunkBytes/,
    );
  });

  it("still lists a normal file once it is complete", async () => {
    const { listed, result } = share({ chunkBytes: 4 });
    await act(() => result.current.send(new Blob(["hello world"]), { id: "ok" }));
    await waitFor(() => expect(result.current.files[0]?.complete).toBe(true));
    expect(listed()).toEqual(["ok"]);
  });
});
