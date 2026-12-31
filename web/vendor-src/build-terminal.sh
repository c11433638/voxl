#!/bin/sh
# Regenerate the lazy-loaded terminal bundle without changing the server build.
set -eu
web=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
npm install --ignore-scripts --no-fund --no-audit @xterm/xterm@6.0.0 @xterm/addon-fit@0.11.0 @xterm/addon-search@0.16.0
cp "$web/vendor-src/terminal.js" bundle.js
esbuild bundle.js --bundle --loader:.css=text --minify --outfile="$web/vendor/terminal.js"
for f in node_modules/@xterm/*/LICENSE; do
    echo "$f"
    cat "$f"
done > "$web/vendor/terminal.LICENSE"
