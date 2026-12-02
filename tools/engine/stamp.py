#!/usr/bin/env python3
"""A fingerprint of everything the panel's preview engine is built from."""
import hashlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
FILES = ["src/" + n for n in (
    "segmentation.cpp", "animator.cpp", "compositor.cpp", "diagnostics.cpp", "text_engine.cpp", "title.cpp",
    "segmentation.h", "animator.h", "compositor.h", "diagnostics.h", "text_engine.h", "title.h", "image_view.h",
    "transform_geom.h", "tiny_font.h")] + ["tools/engine/engine.cpp", "tools/engine/build.sh"]


def stamp():
    h = hashlib.sha256()
    for f in FILES:
        h.update(f.encode() + b"\0" + (ROOT / f).read_bytes().replace(b"\r\n", b"\n") + b"\0")
    return h.hexdigest()


if __name__ == "__main__":
    print(stamp())
