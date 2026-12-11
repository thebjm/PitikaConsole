import { ENGINE_BUTTONS } from "@pitikaconsole/shared";
import type { DisplayClient } from "./client.js";
import { keysymFor } from "./keysym.js";

/** The part of an element attachInput uses (tests pass a fake). */
export type InputTarget = Pick<
  HTMLElement,
  "addEventListener" | "removeEventListener" | "getBoundingClientRect"
> &
  Partial<Pick<HTMLElement, "setPointerCapture" | "focus">>;

export interface AttachInputOptions {
  /** Remote desktop size, for mapping element coordinates (scale-to-fit, letterboxing). */
  remoteSize: () => { width: number; height: number };
  /** False while input should be ignored (e.g. view-only). */
  enabled?: () => boolean;
  /** Keys the page should keep (return true to let the browser handle the event). */
  passThrough?: (event: KeyboardEvent) => boolean;
}

/** Browser `MouseEvent.buttons` bitmask → protocol bitmask (browser: 1 left, 2 right, 4 middle). */
export function protocolButtons(browserButtons: number): number {
  let out = 0;
  if (browserButtons & 1) out |= ENGINE_BUTTONS.left;
  if (browserButtons & 2) out |= ENGINE_BUTTONS.right;
  if (browserButtons & 4) out |= ENGINE_BUTTONS.middle;
  if (browserButtons & 8) out |= ENGINE_BUTTONS.back;
  if (browserButtons & 16) out |= ENGINE_BUTTONS.forward;
  return out;
}

/**
 * Element position → remote desktop position. The element shows the whole desktop scaled to fit
 * and centred (object-fit: contain), so letterbox bars are taken into account.
 */
export function mapPoint(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  remote: { width: number; height: number },
): { x: number; y: number } {
  if (remote.width === 0 || remote.height === 0 || rect.width === 0 || rect.height === 0) {
    return { x: 0, y: 0 };
  }
  const scale = Math.min(rect.width / remote.width, rect.height / remote.height);
  const offsetX = (rect.width - remote.width * scale) / 2;
  const offsetY = (rect.height - remote.height * scale) / 2;
  const x = (clientX - rect.left - offsetX) / scale;
  const y = (clientY - rect.top - offsetY) / scale;
  return {
    x: Math.max(0, Math.min(remote.width - 1, Math.round(x))),
    y: Math.max(0, Math.min(remote.height - 1, Math.round(y))),
  };
}

/**
 * Wire keyboard, mouse, wheel and touch on `target` to `client`. Touch uses Pointer Events: one
 * finger moves and clicks like a left button. Returns a function that removes every listener.
 */
export function attachInput(
  target: InputTarget,
  client: DisplayClient,
  options: AttachInputOptions,
): () => void {
  const enabled = options.enabled ?? (() => true);
  const position = (event: { clientX: number; clientY: number }) =>
    mapPoint(event.clientX, event.clientY, target.getBoundingClientRect(), options.remoteSize());
  let wheelRemainder = 0;

  const onKey = (down: boolean) => (event: KeyboardEvent) => {
    if (!enabled() || options.passThrough?.(event) === true) return;
    const keysym = keysymFor(event);
    if (keysym === null) return;
    event.preventDefault();
    client.key(down, keysym, event.code);
  };
  const keydown = onKey(true);
  const keyup = onKey(false);
  const pointer = (event: PointerEvent) => {
    if (!enabled()) return;
    if (event.type === "pointerdown") {
      target.focus?.({ preventScroll: true });
      target.setPointerCapture?.(event.pointerId);
    }
    event.preventDefault();
    const { x, y } = position(event);
    client.pointer(x, y, protocolButtons(event.buttons));
  };
  const wheel = (event: WheelEvent) => {
    if (!enabled()) return;
    event.preventDefault();
    // One notch ≈ 100 px in line/pixel modes; send whole notches.
    const pixels =
      event.deltaMode === 1
        ? event.deltaY * 33
        : event.deltaMode === 2
          ? event.deltaY * 400
          : event.deltaY;
    wheelRemainder += pixels;
    const notches = Math.trunc(wheelRemainder / 100);
    if (notches !== 0) {
      wheelRemainder -= notches * 100;
      client.wheel(notches);
    }
  };
  const blur = () => {
    client.releaseAll();
  };
  const contextmenu = (event: Event) => {
    event.preventDefault();
  };

  const listeners: [string, EventListener, AddEventListenerOptions?][] = [
    ["keydown", keydown as EventListener],
    ["keyup", keyup as EventListener],
    ["pointerdown", pointer as EventListener],
    ["pointermove", pointer as EventListener],
    ["pointerup", pointer as EventListener],
    ["pointercancel", pointer as EventListener],
    ["wheel", wheel as EventListener, { passive: false }],
    ["blur", blur],
    ["contextmenu", contextmenu],
  ];
  for (const [type, listener, opts] of listeners) target.addEventListener(type, listener, opts);
  return () => {
    for (const [type, listener] of listeners) target.removeEventListener(type, listener);
    client.releaseAll();
  };
}
