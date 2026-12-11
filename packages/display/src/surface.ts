/**
 * Where screen updates are drawn. `CanvasSurface` draws on an HTML canvas; tests use an in-memory
 * surface. Colours are RGBA bytes; the protocol always sends full-alpha pixels for the desktop.
 */
export interface Surface {
  readonly width: number;
  readonly height: number;
  /** New desktop size; the contents are cleared. */
  resize(width: number, height: number): void;
  putPixels(x: number, y: number, width: number, height: number, rgba: Uint8Array): void;
  fill(x: number, y: number, width: number, height: number, rgba: readonly number[]): void;
  copy(srcX: number, srcY: number, width: number, height: number, dstX: number, dstY: number): void;
  /** End of a frame: make everything drawn so far visible. */
  flush(): void;
}

interface CanvasLike {
  width: number;
  height: number;
  getContext(kind: "2d", options?: { alpha?: boolean }): CanvasRenderingContext2D | null;
}

/** Draws onto a `<canvas>`; the canvas pixel size always equals the remote desktop size. */
export class CanvasSurface implements Surface {
  private readonly context: CanvasRenderingContext2D;

  constructor(private readonly canvas: CanvasLike) {
    const context = canvas.getContext("2d", { alpha: false });
    if (context === null) throw new Error("This browser cannot draw on a canvas.");
    this.context = context;
  }

  get width(): number {
    return this.canvas.width;
  }

  get height(): number {
    return this.canvas.height;
  }

  resize(width: number, height: number): void {
    this.canvas.width = width;
    this.canvas.height = height;
    this.context.fillStyle = "#000";
    this.context.fillRect(0, 0, width, height);
  }

  putPixels(x: number, y: number, width: number, height: number, rgba: Uint8Array): void {
    if (width === 0 || height === 0) return;
    const pixels = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, width * height * 4);
    this.context.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), x, y);
  }

  fill(x: number, y: number, width: number, height: number, rgba: readonly number[]): void {
    const [r = 0, g = 0, b = 0, a = 255] = rgba;
    this.context.fillStyle = `rgba(${String(r)},${String(g)},${String(b)},${String(a / 255)})`;
    this.context.fillRect(x, y, width, height);
  }

  copy(
    srcX: number,
    srcY: number,
    width: number,
    height: number,
    dstX: number,
    dstY: number,
  ): void {
    if (width === 0 || height === 0) return;
    const image = this.context.getImageData(srcX, srcY, width, height);
    this.context.putImageData(image, dstX, dstY);
  }

  flush(): void {
    // Canvas draws immediately; nothing is buffered.
  }
}

/** In-memory RGBA surface (tests, screenshots). */
export class MemorySurface implements Surface {
  width = 0;
  height = 0;
  pixels = new Uint8Array(0);
  flushes = 0;

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8Array(width * height * 4);
  }

  private clip(x: number, y: number, width: number, height: number) {
    const x2 = Math.min(this.width, x + width);
    const y2 = Math.min(this.height, y + height);
    return { x, y, x2, y2 };
  }

  putPixels(x: number, y: number, width: number, height: number, rgba: Uint8Array): void {
    const c = this.clip(x, y, width, height);
    for (let row = c.y; row < c.y2; row++) {
      for (let col = c.x; col < c.x2; col++) {
        const from = ((row - y) * width + (col - x)) * 4;
        this.pixels.set(rgba.subarray(from, from + 4), (row * this.width + col) * 4);
      }
    }
  }

  fill(x: number, y: number, width: number, height: number, rgba: readonly number[]): void {
    const c = this.clip(x, y, width, height);
    for (let row = c.y; row < c.y2; row++) {
      for (let col = c.x; col < c.x2; col++) this.pixels.set(rgba, (row * this.width + col) * 4);
    }
  }

  copy(
    srcX: number,
    srcY: number,
    width: number,
    height: number,
    dstX: number,
    dstY: number,
  ): void {
    const source = new Uint8Array(width * height * 4);
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const from = ((srcY + row) * this.width + srcX + col) * 4;
        source.set(this.pixels.subarray(from, from + 4), (row * width + col) * 4);
      }
    }
    this.putPixels(dstX, dstY, width, height, source);
  }

  flush(): void {
    this.flushes++;
  }

  pixel(x: number, y: number): number[] {
    const at = (y * this.width + x) * 4;
    return [...this.pixels.subarray(at, at + 4)];
  }
}
