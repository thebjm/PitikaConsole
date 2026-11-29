// Uploads a file over a RemoteClient output stream, one blob per acknowledgement.
//
// Why not RemoteClient.BlobWriter: engine 1.6.0 acknowledges the `file` instruction itself
// ("OK (STREAM BEGIN)") and then every blob ("OK (DATA RECEIVED)"). BlobWriter starts reading
// straight away and treats *every* ack as "send the next chunk", so the extra first ack starts a
// second read on the same FileReader. In a busy RDP session that read is still running when
// the next ack arrives, FileReader throws InvalidStateError inside the WebSocket message
// handler, and @pitikaconsole/remote-client closes the tunnel. This sender waits for engine's first ack,
// keeps exactly one blob in flight and never runs two reads at once.

/** @pitikaconsole/remote-client 1.6.0 ArrayBufferWriter default: 6048 bytes (8064 base64 chars). */
export const UPLOAD_BLOB_BYTES = 6048;
/** How long engine gets to accept (open) the file before the upload is given up. */
export const UPLOAD_START_TIMEOUT_MS = 20_000;

export interface UploadAckStatus {
  code: number;
  message?: string;
  isError(): boolean;
}

/** The parts of RemoteClient.ArrayBufferWriter this sender drives. */
export interface UploadWriter {
  onack: ((status: UploadAckStatus) => void) | null;
  sendData(data: ArrayBuffer): void;
  sendEnd(): void;
}

export interface UploadCallbacks {
  onProgress?: (bytes: number) => void;
  onDone?: () => void;
  onError?: (status: UploadAckStatus | null, reason: string) => void;
}

export interface UploadHandle {
  /** Stop sending (ends the stream if it was still open). */
  cancel(): void;
}

function readChunk(chunk: Blob): Promise<ArrayBuffer> {
  if (typeof chunk.arrayBuffer === "function") return chunk.arrayBuffer();
  return new Promise((resolve, reject) => {
    // A fresh reader per chunk: a FileReader can only run one read at a time.
    const reader = new FileReader();
    reader.onload = () => {
      resolve(reader.result as ArrayBuffer);
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error("read failed"));
    };
    reader.readAsArrayBuffer(chunk);
  });
}

export function sendFileOverStream(
  writer: UploadWriter,
  file: Blob,
  callbacks: UploadCallbacks = {},
  options: { blobBytes?: number; startTimeoutMs?: number } = {},
): UploadHandle {
  const blobBytes = options.blobBytes ?? UPLOAD_BLOB_BYTES;
  let offset = 0;
  let started = false;
  let reading = false;
  let finished = false;
  let awaitingAck = true;

  const finish = (): void => {
    finished = true;
    clearTimeout(startTimer);
    writer.onack = null;
  };

  const startTimer = setTimeout(() => {
    if (started || finished) return;
    finish();
    writer.sendEnd();
    callbacks.onError?.(null, "The remote computer did not accept the file.");
  }, options.startTimeoutMs ?? UPLOAD_START_TIMEOUT_MS);

  const sendNext = (): void => {
    if (finished || reading) return;
    if (offset >= file.size) {
      finish();
      writer.sendEnd();
      callbacks.onProgress?.(file.size);
      callbacks.onDone?.();
      return;
    }
    const end = Math.min(offset + blobBytes, file.size);
    reading = true;
    readChunk(file.slice(offset, end)).then(
      (data) => {
        reading = false;
        if (finished) return;
        offset = end;
        awaitingAck = true;
        writer.sendData(data);
        callbacks.onProgress?.(offset);
      },
      () => {
        reading = false;
        if (finished) return;
        finish();
        writer.sendEnd();
        callbacks.onError?.(null, "Could not read the file.");
      },
    );
  };

  writer.onack = (status) => {
    if (finished) return;
    if (status.isError()) {
      finish();
      // Close our side too, so @pitikaconsole/remote-client frees the stream index.
      writer.sendEnd();
      callbacks.onError?.(status, status.message ?? "The remote computer refused the file.");
      return;
    }
    // A late "STREAM END" ack meant for an earlier stream that used the same index, or any
    // ack while no blob is outstanding, must not start a second blob in parallel.
    if (/STREAM END/i.test(status.message ?? "")) return;
    if (!awaitingAck || reading) return;
    awaitingAck = false;
    started = true;
    clearTimeout(startTimer);
    sendNext();
  };

  return {
    cancel() {
      if (finished) return;
      finish();
      writer.sendEnd();
    },
  };
}
