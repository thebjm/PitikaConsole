import RemoteClient from "@pitikaconsole/remote-client";
import { describe, expect, it, vi } from "vitest";
import { sendFileOverStream } from "./upload";
import type { UploadAckStatus, UploadWriter } from "./upload";

/** engine 1.6.0 rdp/upload.c answers: file → "OK (STREAM BEGIN)", blob → "OK (DATA RECEIVED)",
 * end → "OK (STREAM END)", all with status 0. */
const ok = (message: string): UploadAckStatus => ({ code: 0, message, isError: () => false });
const fail = (code: number, message: string): UploadAckStatus => ({
  code,
  message,
  isError: () => true,
});

class FakeWriter implements UploadWriter {
  onack: ((status: UploadAckStatus) => void) | null = null;
  readonly blobs: number[] = [];
  ends = 0;
  sendData(data: ArrayBuffer): void {
    this.blobs.push(data.byteLength);
  }
  sendEnd(): void {
    this.ends += 1;
  }
  ack(status: UploadAckStatus): void {
    this.onack?.(status);
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("sendFileOverStream (engine ack pattern)", () => {
  it("waits for engine to open the file, keeps one blob in flight and ends exactly once", async () => {
    const writer = new FakeWriter();
    const progress: number[] = [];
    const done = vi.fn();
    sendFileOverStream(
      writer,
      new Blob([new Uint8Array(250).fill(1)]),
      { onProgress: (b) => progress.push(b), onDone: done },
      { blobBytes: 100 },
    );
    await flush();
    expect(writer.blobs).toEqual([]); // nothing before "STREAM BEGIN"
    writer.ack(ok("OK (STREAM BEGIN)"));
    await flush();
    expect(writer.blobs).toEqual([100]);
    // An extra ack while a blob is outstanding (or being read) must not start a second one.
    writer.ack(ok("OK (DATA RECEIVED)"));
    writer.ack(ok("OK (DATA RECEIVED)"));
    await flush();
    expect(writer.blobs).toEqual([100, 100]);
    writer.ack(ok("OK (DATA RECEIVED)"));
    await flush();
    expect(writer.blobs).toEqual([100, 100, 50]);
    expect(writer.ends).toBe(0);
    writer.ack(ok("OK (DATA RECEIVED)"));
    await flush();
    expect(writer.ends).toBe(1);
    expect(done).toHaveBeenCalledTimes(1);
    expect(progress.at(-1)).toBe(250);
    // engine's "STREAM END" ack (and anything later) is ignored.
    writer.ack(ok("OK (STREAM END)"));
    writer.ack(ok("OK (DATA RECEIVED)"));
    await flush();
    expect(writer.ends).toBe(1);
    expect(writer.blobs).toHaveLength(3);
  });

  it("ignores a late STREAM END meant for an earlier stream with the same index", async () => {
    const writer = new FakeWriter();
    sendFileOverStream(writer, new Blob([new Uint8Array(10)]), {}, { blobBytes: 100 });
    writer.ack(ok("OK (STREAM END)"));
    await flush();
    expect(writer.blobs).toEqual([]);
    writer.ack(ok("OK (STREAM BEGIN)"));
    await flush();
    expect(writer.blobs).toEqual([10]);
  });

  it("stops on an error ack (server limit, drive off, engine write failure) and closes the stream", async () => {
    const writer = new FakeWriter();
    const onError = vi.fn();
    sendFileOverStream(writer, new Blob([new Uint8Array(300)]), { onError }, { blobBytes: 100 });
    writer.ack(ok("OK (STREAM BEGIN)"));
    await flush();
    writer.ack(fail(0x020d, "Upload larger than the server limit"));
    await flush();
    writer.ack(ok("OK (DATA RECEIVED)"));
    await flush();
    expect(writer.blobs).toEqual([100]);
    expect(writer.ends).toBe(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 0x020d }),
      "Upload larger than the server limit",
    );
  });

  it("sends an empty file as just an end, and gives up when engine never answers", async () => {
    const empty = new FakeWriter();
    const done = vi.fn();
    sendFileOverStream(empty, new Blob([]), { onDone: done });
    empty.ack(ok("OK (STREAM BEGIN)"));
    await flush();
    expect(empty.blobs).toEqual([]);
    expect(empty.ends).toBe(1);
    expect(done).toHaveBeenCalledOnce();

    vi.useFakeTimers();
    try {
      const silent = new FakeWriter();
      const onError = vi.fn();
      sendFileOverStream(
        silent,
        new Blob([new Uint8Array(5)]),
        { onError },
        { startTimeoutMs: 50 },
      );
      vi.advanceTimersByTime(60);
      expect(onError).toHaveBeenCalledWith(null, "The remote computer did not accept the file.");
      expect(silent.ends).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("why not RemoteClient.BlobWriter", () => {
  it("BlobWriter breaks on engine's extra STREAM BEGIN ack: two reads on one FileReader", async () => {
    // A minimal output stream: BlobWriter → ArrayBufferWriter → stream.sendBlob/onack.
    const sent: string[] = [];
    const stream = {
      index: 0,
      onack: null as ((status: unknown) => void) | null,
      sendBlob: (data: string) => sent.push(data),
      sendEnd: () => undefined,
    };
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- stub stream
    const writer = new RemoteClient.BlobWriter(stream);
    writer.sendBlob(new Blob([new Uint8Array(3 * 6048)]));
    // The first chunk is read asynchronously; wait for it (generously, CI can be slow).
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    }, 2000);
    const okStatus = new RemoteClient.Status(0, "OK");
    // engine opened the file (STREAM BEGIN): BlobWriter takes it as "chunk 1 received" and
    // starts reading chunk 2 ...
    stream.onack?.(okStatus);
    // ... then the real ack for chunk 1 arrives while that read is still running.
    expect(() => {
      stream.onack?.(okStatus);
    }).toThrow(/state/i);
  });
});
