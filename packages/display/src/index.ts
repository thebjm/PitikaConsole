export { DisplayClient, MAX_CLIPBOARD_BYTES, UPLOAD_CHUNK, applyDisplayMessage } from "./client.js";
export type { DisplayClientOptions, DisplayCursor, DisplayTransfer, SocketLike } from "./client.js";
export { decodeRectZlib } from "./rect.js";
export { InflateError, inflateZlib } from "./inflate.js";
export { CanvasSurface, MemorySurface } from "./surface.js";
export type { Surface } from "./surface.js";
export { attachInput, mapPoint, protocolButtons } from "./input.js";
export type { AttachInputOptions, InputTarget } from "./input.js";
export { KEYSYM, keysymFor, keysymForChar } from "./keysym.js";
