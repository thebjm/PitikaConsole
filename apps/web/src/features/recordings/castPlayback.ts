import { capIdle, parseAsciicast, parseResize } from "@pitikaconsole/shared";
import type { AsciicastEvent, AsciicastFile } from "@pitikaconsole/shared";

/** Where playback writes: an xterm.js terminal in the app, a fake in tests. */
export interface CastSink {
  reset(cols: number, rows: number): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
}

export interface PlaybackClock {
  now(): number;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export const browserClock: PlaybackClock = {
  now: () => performance.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface PlaybackState {
  playing: boolean;
  /** Seconds into the (idle-capped) recording. */
  position: number;
  duration: number;
  speed: number;
  ended: boolean;
}

/** Longest pause kept during playback (seconds); longer idle gaps are shortened to this. */
export const DEFAULT_IDLE_CAP = 2;

/**
 * Plays an asciicast v2 recording into a terminal: play / pause / speed / seek. Seeking resets
 * the terminal and replays every event up to the new position at once (asciicast has no
 * keyframes), which is fast enough for recordings of normal size. Input events are never shown
 * (PitikaConsole does not record them, and a foreign file's "i" events are skipped too).
 */
export class CastPlayback {
  readonly file: AsciicastFile;
  private readonly events: AsciicastEvent[];
  private next = 0;
  private positionAtStart = 0;
  private wallAtStart = 0;
  private timer: unknown = null;
  private state: PlaybackState;
  private listeners = new Set<(state: PlaybackState) => void>();

  constructor(
    text: string,
    private readonly sink: CastSink,
    private readonly clock: PlaybackClock = browserClock,
    idleCap = DEFAULT_IDLE_CAP,
  ) {
    this.file = parseAsciicast(text);
    this.events = capIdle(
      this.file.events.filter((e) => e.type === "o" || e.type === "r"),
      idleCap,
    );
    const duration = this.events.at(-1)?.time ?? 0;
    this.state = { playing: false, position: 0, duration, speed: 1, ended: duration === 0 };
    this.sink.reset(this.file.header.width, this.file.header.height);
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

  private apply(event: AsciicastEvent): void {
    if (event.type === "o") {
      this.sink.write(event.data);
    } else {
      const size = parseResize(event.data);
      if (size) this.sink.resize(size.cols, size.rows);
    }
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
    let batch = "";
    while (this.next < this.events.length && (this.events[this.next]?.time ?? 0) <= position) {
      const event = this.events[this.next] as AsciicastEvent;
      if (event.type === "o") {
        batch += event.data;
      } else {
        if (batch !== "") this.sink.write(batch);
        batch = "";
        this.apply(event);
      }
      this.next += 1;
    }
    if (batch !== "") this.sink.write(batch);
    if (this.next >= this.events.length) {
      this.emit({ playing: false, position: this.state.duration, ended: true });
      return;
    }
    this.emit({ position });
    const upcoming = this.events[this.next]?.time ?? position;
    // Wake for the next event, but at least a few times a second so the slider moves.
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

  /** Jump to `seconds`: reset the terminal and replay everything up to that point. */
  seek(seconds: number): void {
    const target = Math.max(0, Math.min(this.state.duration, seconds));
    this.stopTimer();
    this.sink.reset(this.file.header.width, this.file.header.height);
    this.next = 0;
    let batch = "";
    while (this.next < this.events.length && (this.events[this.next]?.time ?? 0) <= target) {
      const event = this.events[this.next] as AsciicastEvent;
      if (event.type === "o") batch += event.data;
      else {
        if (batch !== "") this.sink.write(batch);
        batch = "";
        this.apply(event);
      }
      this.next += 1;
    }
    if (batch !== "") this.sink.write(batch);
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

export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(h > 0 ? 2 : 1, "0");
  return `${h > 0 ? `${String(h)}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
