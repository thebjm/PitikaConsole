#!/usr/bin/env python3
"""A test desktop for PitikaEngine VNC checks: fills the X screen with a fixed pattern (solid
blocks, gradients, noise, text) and logs keys, clicks and wheel events to a file.

  DISPLAY=:11 vnc_pattern.py /tmp/vnc-input.log
"""
import random
import sys
import tkinter as tk

from PIL import Image, ImageDraw, ImageTk

log_path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/vnc-input.log"
root = tk.Tk()
w, h = root.winfo_screenwidth(), root.winfo_screenheight()
root.overrideredirect(True)
root.geometry(f"{w}x{h}+0+0")

img = Image.new("RGB", (w, h), (30, 60, 90))
d = ImageDraw.Draw(img)
for x in range(w):  # horizontal gradient band
    d.line([(x, 0), (x, 99)], fill=(x * 255 // w, 128, 255 - x * 255 // w))
rng = random.Random(42)
for y in range(100, 260):  # noise band (photo-like for Tight/JPEG, hard for RLE)
    for x in range(0, w):
        v = rng.randrange(256)
        img.putpixel((x, y), (v, (v * 7) % 256, (v * 13) % 256))
for i, colour in enumerate([(255, 0, 0), (0, 255, 0), (0, 0, 255), (255, 255, 0), (255, 255, 255)]):
    d.rectangle([20 + i * 120, 300, 120 + i * 120, 400], fill=colour)
for i in range(16):  # few-colour stripes (palette / Hextile subrects)
    d.rectangle([20 + i * 10, 420, 25 + i * 10, 520], fill=(0, 0, 0) if i % 2 else (200, 200, 200))
d.text((700, 320), "PitikaEngine VNC test", fill=(255, 255, 255))

canvas = tk.Canvas(root, width=w, height=h, highlightthickness=0, bd=0)
canvas.place(x=0, y=0)
photo = ImageTk.PhotoImage(img)
canvas.create_image(0, 0, anchor="nw", image=photo)


def log(line):
    with open(log_path, "a", encoding="utf-8") as f:
        f.write(line + "\n")


root.bind("<KeyPress>", lambda e: log(f"key {e.keysym} {e.char!r}"))
canvas.bind("<ButtonPress>", lambda e: log(f"button {e.num} {e.x},{e.y}"))
root.focus_force()
log("ready")
root.mainloop()
