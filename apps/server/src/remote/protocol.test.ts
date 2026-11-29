import { describe, expect, it } from "vitest";
import {
  RemoteParser,
  RemoteProtocolError,
  base64DecodedLength,
  codePointLength,
  encodeInstruction,
} from "./protocol.js";

describe("RemoteClient instruction encoding", () => {
  it("encodes length-prefixed elements", () => {
    expect(encodeInstruction("size", 1024, 768)).toBe("4.size,4.1024,3.768;");
    expect(encodeInstruction("nop")).toBe("3.nop;");
    expect(encodeInstruction("", "ping", "12")).toBe("0.,4.ping,2.12;");
    expect(encodeInstruction("name", "")).toBe("4.name,0.;");
  });

  it("counts Unicode code points, not bytes or UTF-16 units", () => {
    expect(codePointLength("abc")).toBe(3);
    expect(codePointLength("é")).toBe(1);
    expect(codePointLength("😀")).toBe(1);
    expect(codePointLength("a😀b")).toBe(3);
    expect(encodeInstruction("clipboard", "😀é")).toBe("9.clipboard,2.😀é;");
  });

  it("round-trips through the parser, including separators inside values", () => {
    const parser = new RemoteParser();
    const text = encodeInstruction("key", "a,b;c.d", "1") + encodeInstruction("x", "😀😀");
    const out = parser.receive(text);
    expect(out.map((i) => [i.opcode, i.args])).toEqual([
      ["key", ["a,b;c.d", "1"]],
      ["x", ["😀😀"]],
    ]);
    expect(out[0]?.raw).toBe(encodeInstruction("key", "a,b;c.d", "1"));
    expect(parser.pending).toBe(0);
  });
});

describe("streaming parser", () => {
  it("handles instructions split anywhere, one character at a time", () => {
    const text = encodeInstruction("mouse", 10, 20, 1) + encodeInstruction("😀", "é😀");
    const parser = new RemoteParser();
    const seen: string[] = [];
    for (const char of text) {
      for (const instruction of parser.receive(char)) seen.push(instruction.raw);
    }
    expect(seen.join("")).toBe(text);
    expect(seen).toHaveLength(2);
  });

  it("waits for a surrogate pair split across chunks", () => {
    const text = encodeInstruction("t", "😀");
    const parser = new RemoteParser();
    const cut = text.indexOf("😀") + 1; // between the two UTF-16 halves
    expect(parser.receive(text.slice(0, cut))).toEqual([]);
    expect(parser.receive(text.slice(cut))[0]?.args).toEqual(["😀"]);
  });

  it("parses the empty internal opcode used for tunnel pings", () => {
    const parser = new RemoteParser();
    const [ping] = parser.receive("0.,4.ping,13.1764331200000;");
    expect(ping?.opcode).toBe("");
    expect(ping?.args).toEqual(["ping", "1764331200000"]);
  });

  it("rejects malformed input", () => {
    expect(() => new RemoteParser().receive("x.size;")).toThrow(RemoteProtocolError);
    expect(() => new RemoteParser().receive("4.size!")).toThrow(RemoteProtocolError);
    expect(() => new RemoteParser().receive("2.ab;x")).toThrow(RemoteProtocolError);
    expect(() => new RemoteParser().receive("2.ab-")).toThrow(RemoteProtocolError);
    expect(() => new RemoteParser().receive("9999999999.a")).toThrow(RemoteProtocolError);
  });

  it("enforces the instruction size and element limits", () => {
    const small = new RemoteParser({ maxInstructionLength: 32 });
    expect(() => small.receive(`5.blob,40.${"a".repeat(20)}`)).toThrow(RemoteProtocolError);
    const partial = new RemoteParser({ maxInstructionLength: 32 });
    expect(() => partial.receive(`4.blob,1.0,999.${"a".repeat(40)}`)).toThrow(RemoteProtocolError);
    const few = new RemoteParser({ maxElements: 3 });
    expect(() => few.receive(encodeInstruction("a", 1, 2, 3))).toThrow(RemoteProtocolError);
    expect(new RemoteParser({ maxElements: 3 }).receive(encodeInstruction("a", 1, 2))).toHaveLength(
      1,
    );
  });
});

describe("base64DecodedLength", () => {
  it("matches Buffer decoding", () => {
    for (const size of [0, 1, 2, 3, 4, 5, 100, 6048]) {
      const encoded = Buffer.alloc(size, 7).toString("base64");
      expect(base64DecodedLength(encoded)).toBe(size);
    }
  });
});
