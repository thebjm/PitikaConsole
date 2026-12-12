import { EngineDecodeError, decodeEngineMessage } from "@pitikaconsole/shared";
import { applyDisplayMessage } from "@pitikaconsole/display";
import type { Surface } from "@pitikaconsole/display";
import { DEFAULT_IDLE_CAP, browserClock } from "./castPlayback";
import type { PlaybackClock, PlaybackState } from "./castPlayback";

/** First bytes of a PitikaEngine recording (docs/ENGINE_RECORDING.md). */
export const PITIKA_RECORDING_MAGIC = "PITIKAREC1\n";

export interface PitikaRecordingHeader {
  version: number;
  protocol: string;
  width: number;
  height: number;
  timestamp?: number;
  title?: string;
}

export interface PitikaRecordingEvent {
  /** Seconds since the start (idle gaps not yet capped). */
  time: number;
  message: Uint8Array;
}

export interface PitikaRecordingFile {
  header: PitikaRecordingHeader;
  events: PitikaRecordingEvent[];
  /** The file ended in the middle of a record (the session or server stopped abruptly). */
  cutShort: boolean;
}

export class PitikaRecordingError extends Error {}

/** Read a PitikaEngine recording file. Throws PitikaRecordingError when it is not one. */
export function parsePitikaRecording(bytes: Uint8Array): PitikaRecordingFile {
  const magic = new TextEncoder().encode(PITIKA_RECORDING_MAGIC);
  if (bytes.length < magic.length || magic.some((b, i) => bytes[i] !== b)) {
    throw new PitikaRecordingError("This is not a PitikaEngine recording.");
  }
  const lineEnd = bytes.indexOf(0x0a, magic.length);
  if (lineEnd === -1 || lineEnd - magic.length > 64 * 1024) {
    throw new PitikaRecordingError("The recording header is missing.");
  }
  let header: PitikaRecordingHeader;
  try {
    header = JSON.parse(
      new TextDecoder().decode(bytes.subarray(magic.length, lineEnd)),
    ) as PitikaRecordingHeader;
  } catch {
    throw new PitikaRecordingError("The recording header is unreadable.");
  }
  if (header.version !== 1) {
    throw new PitikaRecordingError(
      `Recording format version ${String(header.version)} is newer than this PitikaConsole.`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const events: PitikaRecordingEvent[] = [];
  let at = lineEnd + 1;
  let cutShort = false;
  while (at < bytes.length) {
    if (at + 8 > bytes.length) {
      cutShort = true;
      break;
    }
    const ms = view.getUint32(at);
    const length = view.getUint32(at + 4);
    if (at + 8 + length > bytes.length) {
      cutShort = true;
      break;
    }
    events.push({ time: ms / 1000, message: bytes.subarray(at + 8, at + 8 + length) });
    at += 8 + length;
  }
  return { header, events, cutShort };
}

/** Shorten pauses longer than `cap` seconds (like asciicast playback). */
export function capRecordingIdle(
  events: readonly PitikaRecordingEvent[],
  cap: number,
): PitikaRecordingEvent[] {
  let shift = 0;
  let previous = 0;
  return events.map((event) => {
    const gap = event.time - previous;
    if (gap > cap) shift += gap - cap;
    previous = event.time;
    return { time: Math.max(0, event.time - shift), message: event.message };
  });
}

/**
 * Plays a PitikaEngine screen recording onto a Surface (the same drawing code as live sessions):
 * play / pause / speed / seek. Seeking clears the screen and redraws every message up to the new
 * position at once.
 */
export class PitikaPlayback {
  readonly file: PitikaRecordingFile;
  private readonly events: PitikaRecordingEvent[];
  private next = 0;
  private positionAtStart = 0;
  private wallAtStart = 0;
  private timer: unknown = null;
  private state: PlaybackState;
  private listeners = new Set<(state: PlaybackState) => void>();

  constructor(
    bytes: Uint8Array,
    private readonly surface: Surface,
    private readonly clock: PlaybackClock = browserClock,
    idleCap = DEFAULT_IDLE_CAP,
  ) {
    this.file = parsePitikaRecording(bytes);
    this.events = capRecordingIdle(this.file.events, idleCap);
    const duration = this.events.at(-1)?.time ?? 0;
    this.state = { playing: false, position: 0, duration, speed: 1, ended: duration === 0 };
    this.reset();
    // Show the first picture straight away.
    this.drawUntil(0);
  }

  subscribe(listener: (state: PlaybackState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get snapshot(): PlaybackState {
    return this.state;
  }

  private emit(patch: Partial<PlaybackState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  private reset(): void {
    const { width, height } = this.file.header;
    this.surface.resize(Math.max(1, width), Math.max(1, height));
    this.surface.fill(0, 0, Math.max(1, width), Math.max(1, height), [0, 0, 0, 255]);
    this.next = 0;
  }

  private drawUntil(position: number): void {
    let drew = false;
    while (this.next < this.events.length && (this.events[this.next]?.time ?? 0) <= position) {
      const event = this.events[this.next] as PitikaRecordingEvent;
      this.next += 1;
      try {
        if (applyDisplayMessage(this.surface, decodeEngineMessage(event.message))) drew = true;
      } catch (error) {
        if (!(error instanceof EngineDecodeError)) throw error;
      }
    }
    if (drew) this.surface.flush();
  }

  private currentPosition(): number {
    if (!this.state.playing) return this.state.position;
    const elapsed = (this.clock.now() - this.wallAtStart) / 1000;
    return Math.min(this.state.duration, this.positionAtStart + elapsed * this.state.speed);
  }

  private tick = (): void => {
    this.timer = null;
    if (!this.state.playing) return;
    const position = this.currentPosition();
    this.drawUntil(position);
    if (this.next >= this.events.length) {
      this.emit({ playing: false, position: this.state.duration, ended: true });
      return;
    }
    this.emit({ position });
    const upcoming = this.events[this.next]?.time ?? position;
    const wait = Math.min(250, Math.max(0, ((upcoming - position) * 1000) / this.state.speed));
    this.timer = this.clock.setTimer(this.tick, wait);
  };

  play(): void {
    if (this.state.playing) return;
    if (this.state.ended) this.seek(0);
    this.positionAtStart = this.state.position;
    this.wallAtStart = this.clock.now();
    this.emit({ playing: true, ended: false });
    this.tick();
  }

  pause(): void {
    if (!this.state.playing) return;
    const position = this.currentPosition();
    this.stopTimer();
    this.emit({ playing: false, position });
  }

  setSpeed(speed: number): void {
    const position = this.currentPosition();
    this.positionAtStart = position;
    this.wallAtStart = this.clock.now();
    this.emit({ speed, position });
  }

  seek(seconds: number): void {
    const target = Math.max(0, Math.min(this.state.duration, seconds));
    this.stopTimer();
    // Forward: keep drawing from here; backward: start again from a black screen.
    if (target < this.currentPosition() || this.next === 0) this.reset();
    this.drawUntil(target);
    this.positionAtStart = target;
    this.wallAtStart = this.clock.now();
    const ended = this.next >= this.events.length && target >= this.state.duration;
    this.emit({ position: target, ended, playing: this.state.playing && !ended });
    if (this.state.playing) this.tick();
  }

  private stopTimer(): void {
    if (this.timer !== null) this.clock.clearTimer(this.timer);
    this.timer = null;
  }

  dispose(): void {
    this.stopTimer();
    this.listeners.clear();
    this.state = { ...this.state, playing: false };
  }
}
