import { createWebPlatform } from "./web";

export type { ClipboardAccess, KeyValueStorage, Platform } from "./types";

/** The single platform instance. Native wrappers swap this module, not the UI. */
export const platform = createWebPlatform();
