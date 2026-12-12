/**
 * Plays PitikaEngine sound (RDP, E4): signed 16-bit little-endian PCM chunks scheduled back to back
 * with Web Audio. Browsers start audio only after a user gesture, so `resume()` is called from
 * clicks/keys on the remote screen; chunks arriving while the context is suspended are dropped
 * (playing them late would only add delay).
 */
export class EngineAudio {
  private context: AudioContext | null = null;
  private nextTime = 0;
  private closed = false;

  private ensure(): AudioContext | null {
    if (this.closed) return null;
    if (this.context === null) {
      const scope = window as unknown as {
        AudioContext?: typeof AudioContext;
        webkitAudioContext?: typeof AudioContext;
      };
      const Context = scope.AudioContext ?? scope.webkitAudioContext;
      if (Context === undefined) return null;
      try {
        this.context = new Context();
      } catch {
        return null;
      }
    }
    return this.context;
  }

  /** Call from a user gesture so the browser lets sound play. */
  resume(): void {
    const context = this.ensure();
    if (context !== null && context.state === "suspended")
      void context.resume().catch(() => undefined);
  }

  play(rate: number, channels: number, pcm: Uint8Array): void {
    const context = this.ensure();
    if (context === null || context.state !== "running") return;
    if (channels < 1 || channels > 2 || rate < 8000 || rate > 192_000) return;
    const frames = Math.floor(pcm.byteLength / (2 * channels));
    if (frames === 0) return;
    const buffer = context.createBuffer(channels, frames, rate);
    const view = new DataView(pcm.buffer, pcm.byteOffset, frames * 2 * channels);
    for (let c = 0; c < channels; c++) {
      const out = buffer.getChannelData(c);
      for (let i = 0; i < frames; i++) out[i] = view.getInt16((i * channels + c) * 2, true) / 32768;
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const now = context.currentTime;
    // Too far behind (or first chunk): start shortly from now; too far ahead: drop to catch up.
    if (this.nextTime < now + 0.02) this.nextTime = now + 0.08;
    if (this.nextTime > now + 1) return;
    source.start(this.nextTime);
    this.nextTime += buffer.duration;
  }

  close(): void {
    this.closed = true;
    void this.context?.close().catch(() => undefined);
    this.context = null;
  }
}
