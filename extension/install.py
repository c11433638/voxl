#!/usr/bin/env python3
"""Sets up voxl's extension for the desktop's browser: lets a phone's own player have the
videos that play in it. Run it as the user that voxl runs as, and restart voxl when it says
so. Run it again to install another version.

    python3 extension/install.py [folder with the browser's policies]

That folder is /etc/chromium-browser/policies for Chromium's snap (the default),
/etc/chromium/policies for others, and /etc/opt/chrome/policies for Chrome. The browser
installs the extension from voxl by itself, as told there, and says that it is managed by an
organization from then on. To remove it, delete managed/voxl.json there and
~/.local/state/voxl/browser.json. Needs openssl, and sudo for the policy.
"""

import hashlib
import io
import json
import os
import pathlib
import secrets
import struct
import subprocess
import sys
import time
import urllib.request
import zipfile

PORT = 6992
here = pathlib.Path(__file__).resolve().parent
state = os.environ.get("XDG_STATE_HOME") or pathlib.Path.home() / ".local/state"
state = pathlib.Path(state) / "voxl"
policies = pathlib.Path(sys.argv[1] if sys.argv[1:] else "/etc/chromium-browser/policies")


def openssl(*args, data=None):
    return subprocess.run(["openssl", *args], input=data, check=True, capture_output=True).stdout


def number(n):
    out = b""
    while n > 127:
        out += bytes([n & 127 | 128])
        n >>= 7
    return out + bytes([n])


def field(n, data):
    """Bytes in a protocol buffer."""
    return number(n << 3 | 2) + number(len(data)) + data


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.touch(mode=0o600)
    path.write_bytes(data)


# What stays the same when this runs again: the key that names the extension, and the one
# that it shows voxl.
pem = state / "extension/key.pem"
if not pem.exists():
    write(pem, openssl("genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"))
setup = state / "browser.json"
try:
    key = json.loads(setup.read_text())["key"]
except (OSError, ValueError, KeyError):
    key = secrets.token_hex(16)
    write(setup, json.dumps({"port": PORT, "key": key}).encode())
port = json.loads(setup.read_text())["port"]

manifest = json.loads((here / "manifest.json").read_text())
packed = io.BytesIO()
with zipfile.ZipFile(packed, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("manifest.json", json.dumps(manifest))
    z.writestr("voxl.json", json.dumps({"address": f"ws://127.0.0.1:{port}/{key}"}))
    for f in sorted(here.glob("*.js")):
        z.writestr(f.name, f.read_text())
packed = packed.getvalue()

# https://chromium.googlesource.com/chromium/src/+/main/components/crx_file/crx3.proto
public = openssl("pkey", "-in", pem, "-pubout", "-outform", "DER")
crx = hashlib.sha256(public).digest()[:16]
signed = field(1, crx)
what = b"CRX3 SignedData\0" + struct.pack("<I", len(signed)) + signed + packed
signature = openssl("dgst", "-sha256", "-sign", pem, data=what)
header = field(2, field(1, public) + field(2, signature)) + field(10000, signed)
write(state / "extension/voxl.crx", b"Cr24" + struct.pack("<II", 3, len(header)) + header + packed)

name = "".join(chr(97 + int(c, 16)) for c in crx.hex())
url = f"http://127.0.0.1:{port}/{key}"
write(
    state / "extension/update.xml",
    f"""<?xml version="1.0" encoding="UTF-8"?>
<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">
<app appid="{name}"><updatecheck codebase="{url}/voxl.crx" version="{manifest["version"]}"/></app>
</gupdate>
""".encode(),
)

# The browser looks as soon as there is a policy, and not again for hours.
told = False
while True:
    try:
        urllib.request.urlopen(f"{url}/update.xml", timeout=3).close()
        break
    except OSError:
        if not told:
            print("Restart voxl now; the rest follows by itself.", flush=True)
        told = True
        time.sleep(1)
policy = json.dumps({"ExtensionInstallForcelist": [f"{name};{url}/update.xml"]}) + "\n"
place = policies / "managed/voxl.json"
sudo = [] if os.geteuid() == 0 else ["sudo"]
subprocess.run([*sudo, "mkdir", "-p", place.parent], check=True)
if place.exists():
    # It installs another version sooner than it looks for one.
    subprocess.run([*sudo, "rm", place], check=True)
    time.sleep(5)
subprocess.run([*sudo, "tee", place], input=policy.encode(), check=True, stdout=subprocess.DEVNULL)
print(f"extension {name}, version {manifest['version']}; policy in {place}")
