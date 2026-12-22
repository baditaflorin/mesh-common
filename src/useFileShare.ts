import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Y from "yjs";
import type { YRoom } from "./useYRoom";

/**
 * Chunked file share through the room's existing Yjs transport. Files are
 * split into base64 chunks and stored in two parallel Y types:
 *
 *   Y.Map<fileId, FileManifest>   // metadata
 *   Y.Map<fileId, Y.Array<string>> // base64 chunks, in order
 *
 * (Y.Array must be a top-level attached Y type — you can't nest it inside
 * a plain-object Y.Map value, Yjs would JSON-serialize the whole thing.)
 *
 * The receiver reassembles a `Blob` and exposes a `download(fileId)` helper.
 * "Done" means every chunk is present and they add up to `manifest.size`. No
 * file-channel protocol negotiation — we ride the room's CRDT pipe.
 *
 *   const fs = useFileShare(room);
 *   <input type="file" onChange={(e) => e.target.files?.[0] && fs.send(e.target.files[0])} />
 *   {fs.files.map((f) => <a onClick={() => fs.download(f.id)}>{f.manifest.name}</a>)}
 *
 * Honest framing:
 *  - Files live in Yjs history forever (until the room is GC'd). Don't share
 *    secrets this way. For small images / PDFs this is fine; for large or
 *    private payloads, prefer a direct WebRTC data channel.
 *  - Default chunk size is 16 KB (base64 → ~22 KB on the wire). Tune via
 *    `chunkBytes` if you have lots of small peers and want flushiness.
 *  - Caller-side back-pressure: we await Yjs transactions but don't throttle
 *    transmission; for files >5 MB the UI may jank.
 *  - Manifests come from other peers. Ones that are malformed or claim more
 *    than `maxBytes` are not listed. Entries are not signed, so any peer can
 *    replace or remove any file.
 *  - `blobOf` types the Blob as `application/octet-stream` unless the declared
 *    type is a raster image, audio, video, plain text or PDF, because a blob
 *    URL runs HTML or SVG on your app's origin. `manifest.mimeType` is the
 *    sender's claim; don't build a Blob from it without checking it.
 */

export type FileManifest = {
  name: string;
  mimeType: string;
  size: number;
  chunks: number;
  /** Stable, per-app browser id when the room provides one. */
  deviceId?: string;
  /** Ephemeral room-session author id. Prefer `deviceId` for UI attribution. */
  by: string;
  at: number;
};

export type SharedFile = {
  id: string;
  manifest: FileManifest;
  /** Bytes received so far (sum of base64-decoded chunk lengths). */
  received: number;
  /** True iff every chunk is present. */
  complete: boolean;
};

export type FileShareApi = {
  files: SharedFile[];
  send(
    blob: File | Blob,
    opts?: { name?: string; id?: string },
  ): Promise<string>;
  /** Triggers a browser download of an assembled file (must be `complete`). */
  download(fileId: string): Promise<void>;
  /** Get the assembled Blob (returns null if not yet complete). */
  blobOf(fileId: string): Promise<Blob | null>;
  /** Remove a file from the room. */
  remove(fileId: string): void;
};

export type FileShareOptions = {
  /** Prefix for the two Y.Maps used (manifests + chunks). Default "mesh:files". */
  mapName?: string;
  /** Bytes per chunk before base64. Default 16 * 1024 = 16384. */
  chunkBytes?: number;
  /** Maximum file size in bytes, for sending and receiving. Default 5 MB. */
  maxBytes?: number;
  /**
   * Yield to the browser after this many CRDT chunk writes. Default: 8.
   * This prevents a large local image from monopolizing Safari's main thread.
   */
  yieldEveryChunks?: number;
};

const PROGRESS_MS = 100;

function names(prefix: string): { manifests: string; chunks: string } {
  return { manifests: `${prefix}:manifests`, chunks: `${prefix}:chunks` };
}

/** Smallest average chunk we accept, which bounds how many a file can claim. */
const MIN_CHUNK_BYTES = 256;

const maxChunksFor = (maxBytes: number) => Math.ceil(maxBytes / MIN_CHUNK_BYTES) + 1;

/** Types a browser displays without running script on the page's origin. */
const SAFE_BLOB_TYPE =
  /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp|heic|heif)|(?:audio|video)\/[\w.-]+|text\/plain|application\/pdf)$/;

function safeBlobType(mimeType: string): string {
  // Parameters are dropped: a comma in them can change the type a browser reads.
  const base = mimeType.split(";")[0]!.trim().toLowerCase();
  return SAFE_BLOB_TYPE.test(base) ? base : "application/octet-stream";
}

/** The manifest another peer wrote, or null if we won't handle it. */
function readManifest(value: unknown, maxBytes: number): FileManifest | null {
  if (!value || typeof value !== "object") return null;
  const m = value as Partial<FileManifest>;
  if (typeof m.name !== "string" || typeof m.mimeType !== "string") return null;
  if (typeof m.by !== "string" || !Number.isFinite(m.at)) return null;
  if (m.deviceId !== undefined && typeof m.deviceId !== "string") return null;
  const { size, chunks } = m;
  if (typeof size !== "number" || !Number.isInteger(size)) return null;
  if (size < 0 || size > maxBytes) return null;
  if (typeof chunks !== "number" || !Number.isInteger(chunks)) return null;
  if (chunks < 1 || chunks > Math.min(maxChunksFor(maxBytes), Math.max(1, size))) return null;
  // A copy of the checked fields only; extra ones may hold anything.
  const { name, mimeType, by, at, deviceId } = m as FileManifest;
  return { name, mimeType, size, chunks, by, at, deviceId };
}

/** Exact decoded size of a base64 chunk, or NaN if it isn't one. */
function decodedLength(chunk: unknown): number {
  if (typeof chunk !== "string" || chunk.length % 4 !== 0) return NaN;
  const padding = chunk.endsWith("==") ? 2 : chunk.endsWith("=") ? 1 : 0;
  return (chunk.length / 4) * 3 - padding;
}

const sumLengths = (chunks: readonly unknown[]) =>
  chunks.reduce<number>((total, chunk) => total + decodedLength(chunk), 0);

function safeFileName(name: string): string {
  // Path separators, control characters and bidi overrides.
  return name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069/\\]/g, "_").slice(0, 255);
}

function newId(): string {
  const buf = new Uint8Array(8);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return typeof btoa === "function"
    ? btoa(bin)
    : Buffer.from(bin, "binary").toString("base64");
}

function base64ToBytes(b64: string): Uint8Array {
  const bin =
    typeof atob === "function"
      ? atob(b64)
      : Buffer.from(b64, "base64").toString("binary");
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function useFileShare(
  room: YRoom | null,
  opts?: FileShareOptions,
): FileShareApi {
  const mapName = opts?.mapName ?? "mesh:files";
  const chunkBytes = opts?.chunkBytes ?? 16 * 1024;
  const maxBytes = opts?.maxBytes ?? 5 * 1024 * 1024;
  const yieldEveryChunks = Math.max(1, Math.floor(opts?.yieldEveryChunks ?? 8));

  const [files, setFiles] = useState<SharedFile[]>([]);

  useEffect(() => {
    if (!room) {
      setFiles([]);
      return;
    }
    const { manifests: mName, chunks: cName } = names(mapName);
    const manifests = room.doc.getMap<FileManifest>(mName);
    const chunksMap = room.doc.getMap<Y.Array<string>>(cName);

    // Running byte count per file, so a new chunk doesn't re-read the others.
    const totals = new WeakMap<Y.Array<string>, { count: number; bytes: number }>();
    const totalOf = (arr: Y.Array<string>) => {
      let total = totals.get(arr);
      if (!total) {
        total = { count: arr.length, bytes: sumLengths(arr.toArray()) };
        totals.set(arr, total);
      }
      return total;
    };

    const collect = () => {
      const out: SharedFile[] = [];
      for (const [id, value] of manifests.entries()) {
        const manifest = readManifest(value, maxBytes);
        if (!manifest) continue;
        const arr = chunksMap.get(id);
        const total = arr instanceof Y.Array ? totalOf(arr) : { count: 0, bytes: 0 };
        // Drop files whose chunks are junk or exceed what the manifest claims.
        if (!(total.bytes <= manifest.size)) continue;
        out.push({
          id,
          manifest,
          received: total.bytes,
          complete: total.count === manifest.chunks && total.bytes === manifest.size,
        });
      }
      return out.sort((a, b) => a.manifest.at - b.manifest.at);
    };

    // Files appearing, finishing or going away render at once; progress
    // alone renders at most every PROGRESS_MS.
    let shown = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = (out: SharedFile[]) => {
      clearTimeout(timer);
      timer = undefined;
      shown = JSON.stringify(out.map((f) => [f.id, f.complete, f.manifest]));
      setFiles(out);
    };
    const update = () => {
      const out = collect();
      if (JSON.stringify(out.map((f) => [f.id, f.complete, f.manifest])) !== shown) show(out);
      else timer ??= setTimeout(() => show(collect()), PROGRESS_MS);
    };

    const onChunks = (events: Array<Y.YEvent<any>>) => {
      for (const event of events) {
        if (!(event.target instanceof Y.Array)) continue;
        const total = totals.get(event.target);
        if (!total) continue;
        const delta = event.changes.delta;
        const retain = delta[0]?.retain;
        const rest = retain === undefined ? delta : delta.slice(1);
        const added = rest.length === 1 ? rest[0]!.insert : undefined;
        // Only a plain append can be added on; anything else is recounted.
        if ((retain ?? 0) === total.count && Array.isArray(added)) {
          total.count += added.length;
          total.bytes += sumLengths(added);
        } else {
          totals.delete(event.target);
        }
      }
      update();
    };

    show(collect());
    manifests.observeDeep(update);
    chunksMap.observeDeep(onChunks);
    return () => {
      clearTimeout(timer);
      manifests.unobserveDeep(update);
      chunksMap.unobserveDeep(onChunks);
    };
  }, [room, mapName, maxBytes]);

  const send = useCallback<FileShareApi["send"]>(
    async (blob, sendOpts) => {
      if (!room) throw new Error("useFileShare: room is null");
      if (blob.size > maxBytes)
        throw new Error(
          `useFileShare: file too large (${blob.size} > ${maxBytes})`,
        );
      const id = sendOpts?.id ?? newId();
      const name =
        sendOpts?.name ?? (blob instanceof File ? blob.name : "file");
      const buf = new Uint8Array(await blob.arrayBuffer());
      const total = Math.ceil(buf.length / chunkBytes) || 1;
      if (total > maxChunksFor(maxBytes))
        throw new Error(`useFileShare: chunkBytes ${chunkBytes} is too small for this file`);

      const { manifests: mName, chunks: cName } = names(mapName);
      const manifests = room.doc.getMap<FileManifest>(mName);
      const chunksMap = room.doc.getMap<Y.Array<string>>(cName);

      const manifest: FileManifest = {
        name,
        mimeType: blob.type || "application/octet-stream",
        size: buf.length,
        chunks: total,
        deviceId: room.deviceId,
        by: room.peerId,
        at: Date.now(),
      };

      const chunksArr = new Y.Array<string>();
      // Attach Y.Array to the doc by inserting it as a top-level value.
      room.doc.transact(() => {
        manifests.set(id, manifest);
        chunksMap.set(id, chunksArr);
      });

      for (let i = 0; i < total; i++) {
        const slice = buf.subarray(
          i * chunkBytes,
          Math.min((i + 1) * chunkBytes, buf.length),
        );
        const b64 = bytesToBase64(slice);
        room.doc.transact(() => {
          chunksArr.push([b64]);
        });
        if ((i + 1) % yieldEveryChunks === 0 && i + 1 < total) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        }
      }

      return id;
    },
    [room, mapName, chunkBytes, maxBytes, yieldEveryChunks],
  );

  const blobOf = useCallback<FileShareApi["blobOf"]>(
    async (fileId) => {
      if (!room) return null;
      const { manifests: mName, chunks: cName } = names(mapName);
      const manifest = readManifest(room.doc.getMap(mName).get(fileId), maxBytes);
      const arr = room.doc.getMap<Y.Array<string>>(cName).get(fileId);
      if (!manifest || !(arr instanceof Y.Array)) return null;
      if (arr.length !== manifest.chunks) return null;
      const chunks = arr.toArray();
      // Checked before decoding, so an oversized file costs no memory.
      if (sumLengths(chunks) !== manifest.size) return null;
      const parts: BlobPart[] = [];
      for (const b64 of chunks) {
        let bytes: Uint8Array;
        try {
          bytes = base64ToBytes(b64);
        } catch {
          return null;
        }
        // Copy into a fresh ArrayBuffer so the TS lib's strict BlobPart type matches.
        const ab = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        );
        parts.push(new Uint8Array(ab as ArrayBuffer));
      }
      return new Blob(parts, { type: safeBlobType(manifest.mimeType) });
    },
    [room, mapName, maxBytes],
  );

  const download = useCallback<FileShareApi["download"]>(
    async (fileId) => {
      const blob = await blobOf(fileId);
      if (!blob || typeof document === "undefined") return;
      const manifests = room!.doc.getMap<FileManifest>(names(mapName).manifests);
      const name = safeFileName(readManifest(manifests.get(fileId), maxBytes)?.name ?? "") || fileId;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
    },
    [blobOf, room, mapName, maxBytes],
  );

  const remove = useCallback<FileShareApi["remove"]>(
    (fileId) => {
      if (!room) return;
      const { manifests: mName, chunks: cName } = names(mapName);
      room.doc.transact(() => {
        room.doc.getMap<FileManifest>(mName).delete(fileId);
        room.doc.getMap<Y.Array<string>>(cName).delete(fileId);
      });
    },
    [room, mapName],
  );

  return useMemo(
    () => ({ files, send, download, blobOf, remove }),
    [files, send, download, blobOf, remove],
  );
}
