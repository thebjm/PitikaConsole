# @pitikaconsole/display

PitikaEngine's own browser client, written for PitikaConsole (© 2026 Bhaskar J Mudoi, Apache-2.0).
It speaks the PitikaEngine display protocol (`docs/ENGINE_PROTOCOL.md`) over the
`/api/v1/tunnels/engine` WebSocket:

- `DisplayClient`: opens the tunnel, draws screen updates onto a `Surface`, acknowledges frames,
  and sends keyboard, mouse, resize and clipboard messages.
- `CanvasSurface`: a `Surface` backed by an HTML `<canvas>`.
- `attachInput()`: keyboard (X11 keysyms, see `keysym.ts`), mouse, wheel and touch (Pointer
  Events) on an element, with scale-to-fit coordinate mapping.

It replaces nothing yet: the Classic engine path (`@pitikaconsole/remote-client`) is unchanged.
No code from other remote-desktop clients was used; the keysym numbers are the public X11 values.
