#!/usr/bin/env python3
"""Measure what the glasses actually drew: for each 576x288 RGBA framebuffer PNG from the simulator
(GET /api/screenshot/glasses), find the lit text rows (alpha > 0) and report each text band's y-range and x-extent.

A wrapped line shows up as more bands than lines; a line near the right edge (x_max close to 568) is at the width limit.
Usage: python3 -I scripts/fb-lines.py build/evidence/sim/p1b-*.png  >  report.json
"""
import json
import sys

from PIL import Image


def bands(path):
    im = Image.open(path).convert("RGBA")
    w, h = im.size
    a = im.getchannel("A").load()
    rows = []
    for y in range(h):
        xs = [x for x in range(w) if a[x, y] > 0]
        rows.append((min(xs), max(xs), len(xs)) if xs else None)
    out, cur = [], None
    for y, r in enumerate(rows):
        if r:
            if cur and y - cur["y1"] <= 3:  # glyph rows of one text line (allow descender gaps)
                cur["y1"] = y
                cur["x0"] = min(cur["x0"], r[0])
                cur["x1"] = max(cur["x1"], r[1])
                cur["lit"] += r[2]
            else:
                cur = {"y0": y, "y1": y, "x0": r[0], "x1": r[1], "lit": r[2]}
                out.append(cur)
    return {"file": path.split("/")[-1], "size": [w, h], "litPixels": sum(b["lit"] for b in out), "bands": out}


if __name__ == "__main__":
    print(json.dumps([bands(p) for p in sys.argv[1:]], indent=1))
