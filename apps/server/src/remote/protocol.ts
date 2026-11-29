// The RemoteClient wire format: instructions are comma-separated elements ending in ";", and every
// element is "<length>.<value>" where <length> counts Unicode code points (not bytes, not UTF-16
// units). Example: "4.size,4.1024,3.768;". The parser is streaming: text can arrive in any slices.

export interface RemoteInstruction {
  opcode: string;
  args: string[];
  /** The instruction exactly as received, including the trailing ";" (for cheap forwarding). */
  raw: string;
}

export class RemoteProtocolError extends Error {
  override readonly name = "RemoteProtocolError";
}

export interface RemoteParserLimits {
  /** Longest accepted instruction, in UTF-16 units of the decoded text. */
  maxInstructionLength: number;
  /** Most elements (opcode + arguments) in one instruction. */
  maxElements: number;
}

export const DEFAULT_PARSER_LIMITS: RemoteParserLimits = {
  maxInstructionLength: 256 * 1024,
  maxElements: 512,
};

/** Number of Unicode code points in a string (what RemoteClient length prefixes count). */
export function codePointLength(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    // A high surrogate followed by a low surrogate is one code point.
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
    count += 1;
  }
  return count;
}

/** Encode one instruction: encodeInstruction("size", "1024", "768") → "4.size,4.1024,3.768;". */
export function encodeInstruction(opcode: string, ...args: (string | number)[]): string {
  const parts = [opcode, ...args.map(String)].map(
    (element) => `${String(codePointLength(element))}.${element}`,
  );
  return `${parts.join(",")};`;
}

/**
 * Advance `count` code points from `start` in `text`. Returns the end index, or -1 when the text
 * ends first (more data needed).
 */
function advanceCodePoints(text: string, start: number, count: number): number {
  let index = start;
  for (let remaining = count; remaining > 0; remaining -= 1) {
    if (index >= text.length) return -1;
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      // Need the low surrogate too; if it has not arrived yet, wait for more data.
      if (index + 1 >= text.length) return -1;
      index += 2;
    } else {
      index += 1;
    }
  }
  return index;
}

/**
 * Streaming parser. Feed decoded text with receive(); complete instructions come back in order.
 * Malformed input throws RemoteProtocolError (the caller should close the connection).
 */
export class RemoteParser {
  private buffer = "";
  private readonly limits: RemoteParserLimits;

  constructor(limits: Partial<RemoteParserLimits> = {}) {
    this.limits = { ...DEFAULT_PARSER_LIMITS, ...limits };
  }

  /** Bytes of text waiting for the rest of an instruction. */
  get pending(): number {
    return this.buffer.length;
  }

  receive(text: string): RemoteInstruction[] {
    this.buffer += text;
    const out: RemoteInstruction[] = [];
    let start = 0;
    for (;;) {
      const parsed = this.parseOne(start);
      if (parsed === null) break;
      out.push(parsed.instruction);
      start = parsed.end;
    }
    this.buffer = this.buffer.slice(start);
    if (this.buffer.length > this.limits.maxInstructionLength) {
      throw new RemoteProtocolError("Instruction too long");
    }
    return out;
  }

  private parseOne(start: number): { instruction: RemoteInstruction; end: number } | null {
    const text = this.buffer;
    const elements: string[] = [];
    let index = start;
    for (;;) {
      // Length prefix: decimal digits, then ".".
      let lengthEnd = index;
      while (lengthEnd < text.length) {
        const code = text.charCodeAt(lengthEnd);
        if (code < 0x30 || code > 0x39) break;
        lengthEnd += 1;
        if (lengthEnd - index > 9) throw new RemoteProtocolError("Element length too large");
      }
      if (lengthEnd >= text.length) return null;
      if (lengthEnd === index || text[lengthEnd] !== ".") {
        throw new RemoteProtocolError("Expected an element length");
      }
      const length = Number(text.slice(index, lengthEnd));
      if (length > this.limits.maxInstructionLength) {
        throw new RemoteProtocolError("Element too long");
      }
      const valueStart = lengthEnd + 1;
      const valueEnd = advanceCodePoints(text, valueStart, length);
      if (valueEnd === -1 || valueEnd >= text.length) return null;
      elements.push(text.slice(valueStart, valueEnd));
      if (elements.length > this.limits.maxElements) {
        throw new RemoteProtocolError("Too many elements");
      }
      const terminator = text[valueEnd];
      if (terminator === ";") {
        const [opcode = "", ...args] = elements;
        return {
          instruction: { opcode, args, raw: text.slice(start, valueEnd + 1) },
          end: valueEnd + 1,
        };
      }
      if (terminator !== ",") throw new RemoteProtocolError("Expected ',' or ';'");
      index = valueEnd + 1;
    }
  }
}

/** Decoded size of a base64 string (blob payloads), without decoding it. */
export function base64DecodedLength(value: string): number {
  const length = value.length;
  if (length === 0) return 0;
  let padding = 0;
  if (value.endsWith("==")) padding = 2;
  else if (value.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((length * 3) / 4) - padding);
}
