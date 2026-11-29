// Minimal types for the parts of guacamole-common-js 1.6.0 that PitikaConsole uses. The npm
// package ships no types, and @types/guacamole-common-js declares named exports while the 1.6.0
// ESM build has a single default export (the Guacamole namespace), so these are kept local.
declare module "guacamole-common-js" {
  namespace Guacamole {
    class Status {
      constructor(code: number, message?: string);
      code: number;
      message?: string;
      isError(): boolean;
    }

    interface Tunnel {
      onerror: ((status: Status) => void) | null;
      onstatechange: ((state: number) => void) | null;
      receiveTimeout: number;
      unstableThreshold: number;
      state: number;
      uuid: string | null;
      connect(data?: string): void;
      disconnect(): void;
    }

    class WebSocketTunnel implements Tunnel {
      constructor(url: string);
      onerror: ((status: Status) => void) | null;
      onstatechange: ((state: number) => void) | null;
      receiveTimeout: number;
      unstableThreshold: number;
      state: number;
      uuid: string | null;
      connect(data?: string): void;
      disconnect(): void;
    }

    class Display {
      getElement(): HTMLDivElement;
      getWidth(): number;
      getHeight(): number;
      getScale(): number;
      scale(scale: number): void;
      showCursor(shown: boolean): void;
      onresize: ((width: number, height: number) => void) | null;
    }

    class InputStream {
      index: number;
      onblob: ((data64: string) => void) | null;
      onend: (() => void) | null;
      sendAck(message: string, code: number): void;
    }

    class OutputStream {
      index: number;
      onack: ((status: Status) => void) | null;
      sendBlob(data64: string): void;
      sendEnd(): void;
    }

    class StringReader {
      constructor(stream: InputStream);
      ontext: ((text: string) => void) | null;
      onend: (() => void) | null;
    }

    class StringWriter {
      constructor(stream: OutputStream);
      sendText(text: string): void;
      sendEnd(): void;
      onack: ((status: Status) => void) | null;
    }

    class BlobReader {
      constructor(stream: InputStream, mimetype: string);
      getLength(): number;
      getBlob(): Blob;
      onprogress: ((length: number) => void) | null;
      onend: (() => void) | null;
    }

    class ArrayBufferWriter {
      constructor(stream: OutputStream);
      blobLength: number;
      sendData(data: ArrayBuffer): void;
      sendEnd(): void;
      onack: ((status: Status) => void) | null;
    }

    class BlobWriter {
      constructor(stream: OutputStream);
      sendBlob(blob: Blob): void;
      sendEnd(): void;
      onack: ((status: Status) => void) | null;
      onerror: ((blob: Blob, offset: number, error: DOMException) => void) | null;
      onprogress: ((blob: Blob, offset: number) => void) | null;
      oncomplete: ((blob: Blob) => void) | null;
    }

    namespace Mouse {
      class State {
        x: number;
        y: number;
        left: boolean;
        middle: boolean;
        right: boolean;
        up: boolean;
        down: boolean;
      }
      class Event {
        state: State;
      }
      class Touchscreen {
        constructor(element: Element);
        onEach(types: string[], listener: (event: Event) => void): void;
      }
    }

    class Mouse {
      constructor(element: Element);
      onEach(types: string[], listener: (event: Mouse.Event) => void): void;
    }

    namespace Keyboard {
      class ModifierState {
        alt: boolean;
        ctrl: boolean;
        shift: boolean;
        meta: boolean;
      }
    }

    class Keyboard {
      constructor(element?: Element | Document);
      modifiers: Keyboard.ModifierState;
      onkeydown: ((keysym: number) => boolean | undefined) | null;
      onkeyup: ((keysym: number) => void) | null;
      press(keysym: number): boolean;
      release(keysym: number): void;
      reset(): void;
    }

    class Client {
      constructor(tunnel: Tunnel);
      getDisplay(): Display;
      connect(data?: string): void;
      disconnect(): void;
      sendSize(width: number, height: number): void;
      sendKeyEvent(pressed: 0 | 1 | boolean, keysym: number): void;
      sendMouseState(state: Mouse.State, applyDisplayScale?: boolean): void;
      createClipboardStream(mimetype: string): OutputStream;
      createFileStream(mimetype: string, filename: string): OutputStream;
      createArgumentValueStream(mimetype: string, name: string): OutputStream;
      onstatechange: ((state: number) => void) | null;
      onerror: ((status: Status) => void) | null;
      onname: ((name: string) => void) | null;
      onclipboard: ((stream: InputStream, mimetype: string) => void) | null;
      onfile: ((stream: InputStream, mimetype: string, filename: string) => void) | null;
      onrequired: ((parameters: string[]) => void) | null;
    }

    /** Plays a recording made by guacd (recording-path), from a Blob, in the browser. */
    class SessionRecording {
      constructor(source: Blob | Tunnel, refreshInterval?: number);
      onload: (() => void) | null;
      onerror: ((message: string) => void) | null;
      onabort: (() => void) | null;
      onprogress: ((duration: number, parsedSize: number) => void) | null;
      onplay: (() => void) | null;
      onpause: (() => void) | null;
      onseek: ((position: number, current: number, total: number) => void) | null;
      connect(data?: string): void;
      disconnect(): void;
      abort(): void;
      getDisplay(): Display;
      isPlaying(): boolean;
      getPosition(): number;
      getDuration(): number;
      play(): void;
      seek(position: number, callback?: () => void): void;
      cancel(): void;
      pause(): void;
    }
  }

  export default Guacamole;
}
