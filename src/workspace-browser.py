#!/usr/bin/python3 -I
"""Tell the installed Voxl extension which local encoder owns this Chrome profile."""
import json
import pathlib
import struct
import sys

# Chrome's native messaging framing. No arguments, paths or commands from the page.
(size,) = struct.unpack("=I", sys.stdin.buffer.read(4))
if size > 128 or sys.stdin.buffer.read(size) != b"{}":
    sys.exit(1)
settings = pathlib.Path(__file__).parent / "state" / "voxl" / "browser.json"
try:
    cfg = json.loads(settings.read_text())
    reply = {"address": "ws://127.0.0.1:{port}/{key}".format(**cfg)}
except (OSError, ValueError, KeyError):
    reply = {"address": None}
data = json.dumps(reply).encode()
sys.stdout.buffer.write(struct.pack("=I", len(data)) + data)
