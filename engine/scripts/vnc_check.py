#!/usr/bin/env python3
"""Drive the real pitika-engine binary over its stdin/stdout protocol against a real VNC server,
rebuild the screen from the display messages, and compare it with the X server's own screen.

Used for manual and CI checks of PitikaEngine VNC (E2). Needs Pillow (with XCB for --xdisplay).

  vnc_check.py --engine target/debug/pitika-engine --port 5911 [--password pw] \
      [--option key=value ...] [--xdisplay :11] [--type text] [--click x,y] [--clip text] \
      [--expect-error code] [--save out.png]

Prints one JSON line with what happened; exits 0 on success.
"""
import argparse
import json
import os
import select
import struct
import subprocess
import sys
import time

from PIL import Image, ImageChops, ImageGrab, ImageStat


def frame(op, payload=b""):
    return struct.pack(">I", 1 + len(payload)) + bytes([op]) + payload


class Engine:
    def __init__(self, binary, start):
        self.p = subprocess.Popen(
            [binary, "session"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE
        )
        self.buf = b""
        self.send(0x01, json.dumps(start).encode())

    def send(self, op, payload=b""):
        self.p.stdin.write(frame(op, payload))
        self.p.stdin.flush()

    def messages(self, timeout):
        """Yields (op, payload) until `timeout` seconds pass without data or the engine exits."""
        fd = self.p.stdout.fileno()
        deadline = time.time() + timeout
        while True:
            while len(self.buf) >= 4:
                (n,) = struct.unpack(">I", self.buf[:4])
                if len(self.buf) < 4 + n:
                    break
                body = self.buf[4 : 4 + n]
                self.buf = self.buf[4 + n :]
                yield body[0], body[1:]
            left = deadline - time.time()
            if left <= 0:
                return
            r, _, _ = select.select([fd], [], [], left)
            if not r:
                return
            chunk = os.read(fd, 1 << 20)
            if not chunk:
                return
            self.buf += chunk


class Screen:
    def __init__(self):
        self.img = Image.new("RGBA", (1, 1))
        self.counts = {}
        self.frames = 0
        self.ready = None
        self.error = None
        self.bye = None
        self.logs = []
        self.clipboard = []
        self.cursor = None
        self.bells = 0

    def apply(self, op, p, engine):
        name = {
            0x02: "READY", 0x03: "ERROR", 0x04: "BYE", 0x05: "LOG", 0x10: "SIZE", 0x11: "RECT_RAW",
            0x12: "RECT_FILL", 0x13: "RECT_COPY", 0x14: "CURSOR", 0x15: "FRAME_END", 0x16: "BELL",
            0x24: "CLIPBOARD",
        }.get(op, hex(op))
        self.counts[name] = self.counts.get(name, 0) + 1
        if op == 0x02:
            self.ready = json.loads(p)
        elif op == 0x03:
            self.error = json.loads(p)
        elif op == 0x04:
            self.bye = json.loads(p)
        elif op == 0x05:
            self.logs.append(json.loads(p))
        elif op == 0x10:
            w, h = struct.unpack(">HH", p[:4])
            self.img = Image.new("RGBA", (w, h), (0, 0, 0, 255))
        elif op == 0x11:
            x, y, w, h = struct.unpack(">HHHH", p[:8])
            assert len(p) == 8 + w * h * 4, "RECT_RAW length"
            self.img.paste(Image.frombytes("RGBA", (w, h), p[8:]), (x, y))
        elif op == 0x12:
            x, y, w, h, r, g, b, a = struct.unpack(">HHHHBBBB", p[:12])
            self.img.paste((r, g, b, a), (x, y, x + w, y + h))
        elif op == 0x13:
            sx, sy, w, h, dx, dy = struct.unpack(">HHHHHH", p[:12])
            self.img.paste(self.img.crop((sx, sy, sx + w, sy + h)), (dx, dy))
        elif op == 0x14:
            hx, hy, w, h = struct.unpack(">HHHH", p[:8])
            self.cursor = (hx, hy, w, h)
        elif op == 0x15:
            (n,) = struct.unpack(">I", p[:4])
            self.frames += 1
            engine.send(0x23, struct.pack(">I", n))
        elif op == 0x16:
            self.bells += 1
        elif op == 0x24:
            self.clipboard.append(p[1:].decode("utf-8", "replace"))

    def pump(self, engine, seconds):
        for op, p in engine.messages(seconds):
            self.apply(op, p, engine)
            if self.error or self.bye:
                return


def keysym(ch):
    c = ord(ch)
    if ch == "\n":
        return 0xFF0D
    if 0x20 <= c <= 0xFF:
        return c
    return 0x01000000 + c


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--engine", required=True)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, required=True)
    ap.add_argument("--username")
    ap.add_argument("--password")
    ap.add_argument("--option", action="append", default=[])
    ap.add_argument("--xdisplay")
    ap.add_argument("--type")
    ap.add_argument("--click")
    ap.add_argument("--clip")
    ap.add_argument("--resize")
    ap.add_argument("--settle", type=float, default=2.0)
    ap.add_argument("--expect-error")
    ap.add_argument("--save")
    ap.add_argument("--max-diff", type=float, default=0.0)
    a = ap.parse_args()

    options = {}
    for kv in a.option:
        k, v = kv.split("=", 1)
        try:
            options[k] = json.loads(v)
        except ValueError:
            options[k] = v
    start = {
        "v": 1, "protocol": "vnc", "host": a.host, "port": a.port, "width": 1024, "height": 768,
        "dpi": 96, "cols": 80, "rows": 24, "connectTimeoutMs": 8000, "options": options,
    }
    if a.username:
        start["username"] = a.username
    if a.password:
        start["password"] = a.password
    e = Engine(a.engine, start)
    s = Screen()
    s.pump(e, a.settle)
    result = {"ok": False}
    try:
        if a.expect_error:
            ok = s.error is not None and s.error.get("code") == a.expect_error
            result.update(ok=ok, error=s.error, ready=s.ready)
            return
        if s.error or not s.ready:
            result.update(error=s.error, ready=s.ready, logs=s.logs)
            return
        if a.click:
            x, y = map(int, a.click.split(","))
            e.send(0x21, struct.pack(">HHBbb", x, y, 1, 0, 0))
            e.send(0x21, struct.pack(">HHBbb", x, y, 0, 0, 0))
            e.send(0x21, struct.pack(">HHBbb", x, y, 0, -1, 0))
        if a.type:
            for ch in a.type:
                ks = keysym(ch)
                e.send(0x20, struct.pack(">BI", 1, ks))
                e.send(0x20, struct.pack(">BI", 0, ks))
        if a.clip:
            e.send(0x24, b"\x00" + a.clip.encode())
        if a.resize:
            w, h = map(int, a.resize.split("x"))
            e.send(0x22, struct.pack(">HHH", w, h, 96))
        if a.click or a.type or a.clip or a.resize:
            s.pump(e, a.settle)
        result.update(ready=s.ready, frames=s.frames, counts=s.counts, size=s.img.size,
                      cursor=s.cursor, clipboard=s.clipboard, bells=s.bells,
                      logs=[l["message"] for l in s.logs])
        ok = s.frames > 0
        if a.xdisplay:
            truth = ImageGrab.grab(xdisplay=a.xdisplay).convert("RGB")
            mine = s.img.convert("RGB")
            if truth.size != mine.size:
                result["diff"] = f"size {mine.size} vs X {truth.size}"
                ok = False
            else:
                diff = ImageChops.difference(truth, mine)
                mean = sum(ImageStat.Stat(diff).mean) / 3
                result["meanDiff"] = round(mean, 3)
                result["identical"] = diff.getbbox() is None
                ok = ok and mean <= a.max_diff
        if a.save:
            s.img.save(a.save)
        result["ok"] = ok
    finally:
        try:
            e.send(0x06)
            e.p.stdin.close()
        except OSError:
            pass
        s.pump(e, 1.0)
        try:
            e.p.wait(timeout=5)
        except subprocess.TimeoutExpired:
            e.p.kill()
            e.p.wait()
            result["ok"] = False
            result["stuck"] = "engine did not stop within 5 s"
        result["exit"] = e.p.returncode
        print(json.dumps(result))
        sys.exit(0 if result["ok"] else 1)


if __name__ == "__main__":
    main()
