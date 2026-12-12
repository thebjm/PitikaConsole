#!/usr/bin/env node
// FAKE PitikaEngine for tests only (not the real engine). It speaks the stdio framing of
// docs/ENGINE_PROTOCOL.md just well enough to exercise the server's engine manager. The test picks a
// behaviour through the START width: 111 = crash with exit code 7 right after START, 222 = report
// ERROR, 333 = never answer, anything else = READY (display) and echo input back.
import process from "node:process";

// The fake has no --capabilities answer: PitikaConsole must report it as "not available".
if (process.argv[2] !== "session") process.exit(1);

let buffered = Buffer.alloc(0);
let started = false;

function send(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.concat([Buffer.of(opcode), Buffer.from(payload)]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  process.stdout.write(Buffer.concat([head, body]));
}

function onMessage(message) {
  const opcode = message[0];
  const payload = message.subarray(1);
  if (!started) {
    if (opcode !== 0x01) process.exit(2);
    started = true;
    const start = JSON.parse(payload.toString("utf8"));
    if (start.width === 111) process.exit(7);
    if (start.width === 222) {
      send(0x03, JSON.stringify({ code: "fake_refused", message: "The fake engine refused." }));
      process.exit(0);
    }
    if (start.width === 333) return;
    if (start.protocol === "telnet") {
      // Terminal session: say what START carried, without ever printing the password itself.
      send(0x02, JSON.stringify({ kind: "terminal" }));
      const has = typeof start.password === "string" && start.password !== "" ? "received" : "none";
      send(
        0x30,
        `FAKE telnet ${start.host}:${start.port} user=${start.username} password=${has} ` +
          `term=${start.options?.terminalType} size=${start.cols}x${start.rows}\r\n`,
      );
      return;
    }
    if (start.protocol === "vnc" || start.protocol === "rdp") {
      // Display session: say what START carried (as clipboard text), never the password itself.
      send(0x02, JSON.stringify({ kind: "display" }));
      const has = typeof start.password === "string" && start.password !== "" ? "received" : "none";
      send(
        0x24,
        Buffer.concat([
          Buffer.of(0),
          Buffer.from(
            `FAKE ${start.protocol} ${start.host}:${start.port} password=${has} size=${start.width}x${start.height} ` +
              `options=${JSON.stringify(start.options)} user=${start.username}` +
              (start.compress === true ? " compress=on" : ""),
          ),
        ]),
      );
      // A tiny screen (E4: something for a recording to hold): SIZE, one red RECT_FILL, FRAME_END.
      const size = Buffer.alloc(4);
      size.writeUInt16BE(64, 0);
      size.writeUInt16BE(48, 2);
      send(0x10, size);
      send(0x12, Buffer.from([0, 0, 0, 0, 0, 64, 0, 48, 255, 0, 0, 255]));
      send(0x15, Buffer.from([0, 0, 0, 1]));
      // E4 shared drive: put a file in its Download folder, as Windows would.
      if (start.options?.drive?.path) {
        import("node:fs").then((fs) => {
          fs.writeFileSync(
            `${start.options.drive.path}/Download/from-windows.txt`,
            "hello from the fake RDP server\n",
          );
        });
      }
      return;
    }
    send(0x05, JSON.stringify({ level: "info", message: "fake log line" }));
    send(0x02, JSON.stringify({ kind: "display" }));
    send(0x10, Buffer.from([0x01, 0x00, 0x00, 0xc8])); // SIZE 256x200
    // A control message the server must never relay to the browser.
    send(0x01, "{}");
    return;
  }
  if (opcode === 0x06) {
    send(0x04, JSON.stringify({ reason: "stopped" }));
    process.exit(0);
  }
  if (opcode === 0x24) send(0x24, payload); // clipboard echo
  if (opcode === 0x31) send(0x30, payload); // terminal echo
  if (opcode === 0x20) send(0x15, Buffer.from([0, 0, 0, payload[4] ?? 0])); // key -> FRAME_END
}

process.stdin.on("data", (chunk) => {
  buffered = Buffer.concat([buffered, chunk]);
  while (buffered.length >= 4) {
    const length = buffered.readUInt32BE(0);
    if (buffered.length < 4 + length) break;
    const message = buffered.subarray(4, 4 + length);
    buffered = buffered.subarray(4 + length);
    onMessage(message);
  }
});
process.stdin.on("end", () => process.exit(0));
