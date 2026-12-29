#!/bin/bash
# Builds a voxl that runs on Ubuntu 22.04 and later and Debian 12 and later, whatever versions
# of x264, libyuv and Opus they have: `scripts/portable.sh [folder]`, as root in an ubuntu:22.04
# container with voxl's source as the current folder. Leaves voxl-linux-x86_64.gz (or -aarch64) there.
set -euo pipefail
out=${1:-dist}
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl binutils gcc g++ libc6-dev pkg-config \
	libclang-dev libx264-dev libyuv-dev libopus-dev libpulse-dev >/dev/null
command -v cargo >/dev/null || {
	curl -sSf https://static.rust-lang.org/rustup/rustup-init.sh | sh -s -- -y -q --profile minimal
	. "${CARGO_HOME:-$HOME/.cargo}/env"
}
# esbuild bundles the page; the version is package-lock.json's.
case $(uname -m) in x86_64) cpu=x64 ;; aarch64) cpu=arm64 ;; *) echo "no build for $(uname -m)" >&2; exit 1 ;; esac
if [ -z "${ESBUILD:-}" ]; then
	version=$(sed -n '/"node_modules\/esbuild": {/,/}/s/.*"version": "\(.*\)".*/\1/p' package-lock.json)
	: "${version:=0.25.0}"
	mkdir -p /tmp/esbuild
	curl -sSf "https://registry.npmjs.org/@esbuild/linux-$cpu/-/linux-$cpu-$version.tgz" | tar xz -C /tmp/esbuild
	export ESBUILD=/tmp/esbuild/package/bin/esbuild
fi
VOXL_STATIC=1 cargo build --release --locked --target-dir "${TARGET_DIR:-/tmp/target}"
bin=${TARGET_DIR:-/tmp/target}/release/voxl
# Nothing but the C and C++ libraries and libpulse may be needed from the system.
needs=$(readelf -d "$bin" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p')
if grep -vE '^(libc|libm|libdl|libpthread|librt|libgcc_s|libstdc\+\+|libpulse(-simple)?|ld-linux[^.]*)\.so' <<<"$needs" >&2; then
	echo "these libraries would tie voxl to one distribution" >&2
	exit 1
fi
mkdir -p "$out"
strip -o "$out/voxl" "$bin"
gzip -9 -c "$out/voxl" >"$out/voxl-linux-$(uname -m).gz"
rm "$out/voxl"
ls -l "$out"
