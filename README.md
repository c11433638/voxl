# voxl

[![crates.io](https://img.shields.io/crates/v/voxl-server.svg)](https://crates.io/crates/voxl-server)

<p>
 <a href="https://www.star-history.com/tembo/voxl">
  <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/badge?repo=tembo/voxl&type=trending&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/badge?repo=tembo/voxl&type=trending" />
   <img alt="GitHub Trending Repository of the Day" src="https://api.star-history.com/badge?repo=tembo/voxl&type=trending" />
  </picture>
 </a>
</p>

Low-latency desktop streaming for the browser, written in Rust. voxl streams an X11
display, a Mac's screen or a Windows desktop as H.264 over a WebSocket to a small web
client that decodes with WebCodecs, with input, clipboard, audio, microphone, file and
folder transfer and dynamic resolution.

## Quick start

```sh
cargo install voxl-server   # needs x264, libyuv, Opus, PulseAudio and esbuild (see Usage)
DISPLAY=:1 voxl             # streams display :1 and prints a link that signs you in
```

With Nix on x86_64 Linux, `DISPLAY=:1 nix run github:tembo/voxl` builds and runs it in
one step (see [Usage](#usage)).

Open the link it prints. On a Mac or a Windows PC, `voxl` streams that machine's own
screen instead; see [macOS](#macos) and [Windows](#windows).

## Benchmarks

https://github.com/user-attachments/assets/acdf3f31-64fc-4acf-b5c5-ff173d7100a8

In every test below voxl averages 60 FPS with a median latency of 13–98 ms; noVNC
averages under 8 FPS.

A 16 vCPU AMD EPYC 9334 VM (no GPU), 2560x1600 Xvfb desktop, same workloads, each
stream decoded by a native client that reads a pixel marker drawn into the content.
Cells are FPS (worst second), then latency p50/p99 from the content being drawn to the
frame being decoded. voxl's column is its best of three runs of each test, and its
numbers (the column and the CPU row) come from a later session than the other
servers', on the same kind of VM, with x264 built with [`patches/x264`](patches/x264).
To reproduce, see [`bench/`](bench/README.md).

| Test                           | voxl                       | [selkies](https://github.com/selkies-project/selkies) | [KasmVNC](https://github.com/kasmtech/KasmVNC) | [Neko](https://github.com/m1k1o/neko) | [Neko, tuned](https://github.com/m1k1o/neko) | [Sunshine](https://github.com/LizardByte/Sunshine) | [Sunshine, tuned](https://github.com/LizardByte/Sunshine) | [noVNC](https://github.com/novnc/noVNC) | [Daytona](https://www.daytona.io) |
| ------------------------------ | -------------------------- | ----------------------------------------------------- | ---------------------------------------------- | ------------------------------------- | -------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------- | --------------------------------------- | --------------------------------- |
| Chromium scroll, LAN           | **60.0 (58.1), 37/50 ms**  | 56.8 (54.0), 85/106 ms                                | 51.7 (39.5), 99/135 ms                         | 25.0 (23.7), 156/217 ms               | 53.9 (49.9), 128/155 ms                      | 28.3 (23.5), 88/115 ms                             | 48.5 (44.0), 94/117 ms                                    | 6.7 (6.3), 198/301 ms                   | 5.2 (2.5), 306/713 ms             |
| Scroll, 10 Mbps / 40 ms RTT    | **60.1 (59.6), 80/90 ms**  | 55.6 (47.7), 152/261 ms                               | 8.3 (7.4), 229/249 ms                          | 24.6 (14.9), 221/737 ms               | 46.3 (40.3), 606/831 ms                      | 27.9 (25.3), 160/179 ms                            | 51.3 (47.5), 147/162 ms                                   | 2.6 (2.4), 426/678 ms                   | 1.9 (1.6), 617/798 ms             |
| Scroll, 5 Mbps / 60 ms RTT     | **60.0 (59.2), 98/115 ms** | 27.9 (19.6), 2.7/3.7 s                                | 4.9 (3.6), 306/415 ms                          | 21.7 (3.8), 1.2/3.6 s                 | stalls                                       | 29.6 (21.9), 178/207 ms                            | 44.5 (35.2), 164/191 ms                                   | 1.6 (1.4), 637/937 ms                   | 1.1 (0.9), 1.1/1.2 s              |
| 1080p animation, LAN           | **60.0 (59.8), 13/18 ms**  | 58.7 (55.9), 31/48 ms                                 | 56.7 (51.6), 51/82 ms                          | 24.8 (23.6), 122/202 ms               | 55.6 (50.0), 54/82 ms                        | 27.1 (22.7), 69/91 ms                              | 45.6 (40.3), 42/57 ms                                     | 7.7 (7.2), 149/210 ms                   | 10.5 (8.8), 138/209 ms            |
| Animation, 10 Mbps / 40 ms RTT | **60.0 (58.1), 45/72 ms**  | 39.3 (31.8), 2.3/3.1 s                                | 52.9 (49.2), 76/115 ms                         | 25.1 (9.1), 295/962 ms                | 33.3 (25.4), 4.0/7.1 s                       | 29.7 (26.0), 108/125 ms                            | 51.1 (44.6), 86/107 ms                                    | 5.8 (5.2), 160/226 ms                   | 7.4 (7.0), 154/213 ms             |
| Animation, 5 Mbps / 60 ms RTT  | **60.0 (59.4), 60/84 ms**  | 18.4 (15.3), 2.2/4.3 s                                | 34.1 (26.4), 104/156 ms                        | 15.2 (8.6), 5.0/9.4 s                 | stalls                                       | 34.7 (25.4), 123/143 ms                            | 45.5 (40.9), 114/131 ms                                   | 5.1 (4.7), 174/240 ms                   | 5.8 (4.4), 189/252 ms             |
| Full-screen animation, LAN     | **60.0 (59.4), 16/23 ms**  | 54.8 (49.8), 54/79 ms                                 | 34.2 (32.5), 83/102 ms                         | 22.7 (18.0), 2.9/3.3 s                | 54.6 (49.7), 54/79 ms                        | 24.9 (21.7), 73/98 ms                              | 47.4 (43.4), 46/65 ms                                     | 5.9 (5.2), 184/279 ms                   | 9.1 (7.2), 154/247 ms             |

| Server CPU, X server + streamer (cores)                   | idle | 1080p animation  | scroll           | full screen      |
| --------------------------------------------------------- | ---- | ---------------- | ---------------- | ---------------- |
| voxl                                                      | 0.00 | 1.54             | 1.44             | 2.00             |
| [selkies](https://github.com/selkies-project/selkies)     | 1.29 | not measured     | 1.54             | 1.80             |
| [KasmVNC](https://github.com/kasmtech/KasmVNC)            | 0.00 | 1.97             | 2.07             | 1.82 (at 34 FPS) |
| [Neko](https://github.com/m1k1o/neko)                     | 1.63 | 2.50 (at 25 FPS) | 2.20 (at 25 FPS) | 2.46 (at 23 FPS) |
| [Neko](https://github.com/m1k1o/neko), tuned              | 1.90 | 2.28             | 2.30             | 2.52             |
| [Sunshine](https://github.com/LizardByte/Sunshine)        | 2.10 | 2.34 (at 27 FPS) | 2.24 (at 28 FPS) | 2.35 (at 25 FPS) |
| [Sunshine](https://github.com/LizardByte/Sunshine), tuned | 2.84 | 3.07 (at 46 FPS) | 3.14 (at 49 FPS) | 3.22 (at 47 FPS) |
| [noVNC](https://github.com/novnc/noVNC)                   | 0.01 | 0.55 (at 8 FPS)  | 0.58 (at 7 FPS)  | 0.64 (at 6 FPS)  |
| [Daytona](https://www.daytona.io) (1 CPU limit)           | 0.02 | 0.82 (at 10 FPS) | 0.53 (at 5 FPS)  | 0.81 (at 9 FPS)  |

- **selkies:** [selkies](https://github.com/selkies-project/selkies) with picom running.
- **KasmVNC:** 1.4.0 with a 60 FPS cap, JPEG/WebP quality 8–9 and video mode, no
  compositor.
- **Neko:** [m1k1o/neko](https://github.com/m1k1o/neko) 3.2 with its defaults (VP8, 25
  FPS). **Neko, tuned** captures at 60 FPS and encodes with x264 `ultrafast`/
  `zerolatency` at up to 30 Mbps, like voxl. Neither adapts its bitrate (Neko's
  estimator is off by default), so on slow links frames queue up; "stalls" means no
  frame arrived in 20 s.
- **Sunshine:** [Sunshine](https://github.com/LizardByte/Sunshine) 2025.628 streaming to
  Moonlight ([moonlight-embedded](https://github.com/moonlight-stream/moonlight-embedded)
  2.7, patched to hand frames to the benchmark client). Sunshine is built around GPU
  capture and encoding; without a GPU it falls back to copying the X11 screen and x264,
  so these numbers show it on a GPU-less VM like the other tests, not on the gaming PC
  it's made for. **Sunshine** runs its defaults (`superfast` on 2 threads) at Moonlight's
  default 40 Mbps; **Sunshine, tuned** uses `ultrafast` on 4 threads at 30 Mbps, like
  voxl (8 or 16 threads did no better). Neither reaches 60 FPS on this VM, and it keeps
  working while the screen is still (its idle CPU). Moonlight doesn't adapt its bitrate,
  so on slow links it's set to 80% of the link. Its CPU was measured in a later session,
  where voxl used 1.74, 1.65 and 1.99 cores on the same workloads.
- **noVNC:** x11vnc and noVNC as [E2B Desktop](https://github.com/e2b-dev/desktop)
  and Daytona ship them (`-forever -wait 50 -shared`, Tight encoding). x11vnc polls the
  screen, which caps it at 6–8 FPS.
- **Daytona:** a default sandbox (1 CPU, x11vnc and noVNC at 2560x1600) streamed
  through Daytona's signed preview proxy, about 12 ms away, which its latency includes.
  The workloads run inside the sandbox, sharing its CPU, and slow links are added on top
  of that internet path.
- **Links:** a bottleneck with a deep queue: a TCP proxy for the WebSocket servers, and
  `tc netem` for Neko's WebRTC media and Sunshine's video (UDP). None of them drop
  packets, where UDP with error correction would have the edge.

## Usage

On a small server that should show a browser and nothing else, one command sets everything up,
without compiling: see [small servers](docs/small-servers.md#one-command) ([中文](docs/small-servers.md#一条命令装好)).

Build (needs Rust, pkg-config, clang, x264, libyuv, libopus, libpulse and esbuild;
`nix-shell` provides them all):

```sh
nix-shell
cargo build --release
```

On Linux, `--no-default-features` leaves out PulseAudio, and with it desktop audio: a
voxl that can be linked statically (musl) and runs without PulseAudio's libraries.

`nix-shell` and `default.nix` build x264 with the patches in
[`patches/x264`](patches/x264) ([`x264.nix`](x264.nix)), which skip the work x264 does
on macroblocks voxl's damage map marks unchanged: a frame where a small window changed
encodes in about 40% less time, and the stream comes out bit for bit the same. voxl
builds against a stock x264 too, without the savings.

Or install it from [crates.io](https://crates.io/crates/voxl-server) with the same
libraries on your system (the crate is `voxl-server`, the binary is `voxl`):

```sh
cargo install voxl-server
```

Or with Nix (flakes, x86_64 Linux), which builds `default.nix`, patched x264 included:

```sh
nix run github:tembo/voxl -- --port=6901   # build and run
nix profile install github:tembo/voxl      # or install it
nix build github:tembo/voxl#xvfb           # the patched Xvfb (see below)
```

On NixOS, the flake's `overlays.default` adds `voxl` and `voxl-xvfb` to your nixpkgs, and
`nix develop` in a checkout gives the same build shell as `nix-shell`, with Rust.

Run it against an X display, then open the link it prints (`?stats` adds an FPS
overlay):

```sh
DISPLAY=:1 ./target/release/voxl --port=6901
# prints: open http://localhost:6901/?token=4f1c… to sign in
```

Start Xvfb with `-shmem` for zero-copy capture, and use the patched Xvfb
(`nix build .#xvfb`, or `nix-build -E 'with import <nixpkgs> {}; callPackage ./xvfb.nix {}'`)
for smooth scrolling. voxl accepts selkies' command-line flags; other selkies flags are ignored.
`voxl --help` lists every flag with its default, and `voxl --version` prints the version.

| Flag                                                           | Default                            |                                                                                                                   |
| -------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `--addr`, `--port`                                             | `0.0.0.0`, `6901`                  | listen address                                                                                                    |
| `--title`                                                      | `Voxl Computer Stream`             | the page's title: the browser tab, and the app's name if a viewer installs it                                     |
| `--favicon`                                                    | voxl's icon                        | the tab's icon, unless one was chosen in the settings: an `.ico`, `.png`, `.gif`, `.webp` or `.svg` file          |
| `--enable-basic-auth`                                          | `true`                             | ask for a password (see [Login](#login)); `false` serves without one                                              |
| `--basic-auth-password`                                        | `VOXL_PASSWORD`, else made up      | the password                                                                                                      |
| `--basic-auth-user`                                            | any                                | the user name a browser's sign-in has to give                                                                     |
| `--framerate`                                                  | `60`                               | max frames per second on average; the first ones after a pause or a key press may come sooner                     |
| `--small`                                                      | on with up to 2 cores or 2 GB      | for servers with little CPU: quicker encoding, fewer frames while busy ([more](docs/small-servers.md))            |
| `--preset`                                                     | `superfast`; `ultrafast` if large  | x264 preset                                                                                                       |
| `--encoder-threads`                                            | `min(4, ncpu/4)`                   | x264 sliced threads                                                                                               |
| `--crf`                                                        | `24`                               | base quality                                                                                                      |
| `--max-kbps` / `--video-bitrate`                               | `30000`                            | adaptive bitrate ceiling                                                                                          |
| `--min-kbps`                                                   | `2000`                             | adaptive bitrate floor                                                                                            |
| `--paintover-crf`, `--paintover-burst`, `--paintover-delay-ms` | `16`, `3`, `150`                   | sharpening when the screen goes still                                                                             |
| `--enable-clipboard`                                           | `true`                             | `true`, `in`, `out` or `false`                                                                                    |
| `--audio-enabled`, `--audio-device-name`, `--audio-bitrate`    | `true`, `output.monitor`, `128000` | desktop audio                                                                                                     |
| `--enable-resize`, `--resize-scale`                            | `false`, `1.5`                     | desktop follows the viewer's window; desktop pixels per CSS pixel                                                 |
| `--microphone-enabled`, `--microphone-fifo`                    | `false`, `/tmp/voxl-mic.fifo`      | browser microphone into the FIFO a PulseAudio pipe source reads                                                   |
| `--round-corners`                                              | `0` (off)                          | corner radius in pixels for top-level windows                                                                     |
| `--round-windows`                                              | none                               | `title:radius,...` rounds windows with that title, docks included                                                 |
| `--adaptive-threads`                                           | `false`                            | encode on one thread, fanning out only under sustained heavy motion                                               |
| `--stripes`                                                    | `1`                                | encode the screen as N independent horizontal streams (experimental)                                              |
| `--scroll-px-per-notch`                                        | `180`                              | desktop pixels one wheel notch scrolls (calibrates smooth scrolling)                                              |
| `--file-transfers`                                             | `upload,download`                  | `upload`, `download`, both, or `none`                                                                             |
| `--read-only`                                                  | `false`                            | viewers only watch: input, clipboard writes, the microphone, uploads and resizing (`--enable-resize`) are refused |
| `--allowed-hosts`                                              | none                               | host names to answer for besides IP addresses and `localhost` (`.example.com` covers subdomains, `*` any)         |
| `--allowed-origins`                                            | none                               | other sites whose pages may connect, such as a page that embeds voxl's client (`*` any site)                      |
| `--tls`                                                        | `false`                            | serve HTTPS with a self-signed certificate, made on first start and reused (see [HTTPS](#https))                  |
| `--tls-cert`, `--tls-key`                                      | none                               | serve HTTPS with this PEM certificate chain and key                                                               |
| `--advertise`                                                  | `false`                            | announce voxl on the local network over mDNS/Bonjour as `_voxl._tcp` (see [Local network discovery](#local-network-discovery)) |
| `--files-root`                                                 | `$HOME`                            | folder the Files panel can see; nothing outside it is reachable                                                   |
| `--upload-dir`                                                 | `Downloads`                        | folder (under the root) the panel opens and uploads into; created on first upload                                 |
| `--max-upload-mb`                                              | `0` (no limit)                     | largest accepted upload                                                                                           |
| `--max-record-seconds`                                         | `300`                              | longest recording (`/record`)                                                                                     |
| `--convert-threads`, `--coalesce-us`                           | `4`, `0`                           | tuning                                                                                                            |

### Chrome file transfers on Linux

Click a file input in the streamed Chrome or Chromium window on a phone or
computer. **从本机选择** transfers one file from the current device and opens
it in the original dialog. The website can start uploading immediately.
**从服务器选择** opens the server's configured `--upload-dir` in the picker.

Enable **Ask where to save each file before downloading** in desktop Chrome
or set the browser policy `PromptForDownloadLocation` to `true`. When Chrome
opens its GTK save dialog, Voxl offers two destinations.

- **下载到本机** sends the file to the current device. Keep the session open
  while Chrome finishes. An installed iPhone app may need a tap on Save
  to open the share sheet.
- **下载到服务器** saves the file in `--upload-dir`, adding a number to avoid
  replacing an existing file.

Local transfers use private temporary directories under `/dev/shm` or
`VOXL_TRANSFER_TMP`. Transfers need enough free space there. Uploads remain
available for ten minutes after handoff so the page can read them on submit.
Downloads are unlinked when Voxl opens the stream, or expire after 30 minutes
if unclaimed. Restart the download from Chrome if the local stream breaks.
For cleanup on service stop or restart, use a systemd user service override
with a dedicated runtime directory.

```ini
[Service]
RuntimeDirectory=voxl-transfer
RuntimeDirectoryMode=0700
Environment=VOXL_TRANSFER_TMP=%t/voxl-transfer
```

Automatic GTK confirmation requires the desktop accessibility bus,
`/usr/bin/python3` and `python3-dbus`. Voxl checks the active window and the
exact path before confirming. If GTK cannot be automated, use Chrome's
original dialog. Downloads that bypass it follow Chrome's normal behavior.

### Dropping files into the desktop

On Linux/X11 with uploads enabled, drop local files onto the streamed desktop
with the Files panel closed. Voxl saves them in `--upload-dir` and offers them
to the X11 app under the drop point. If the window changes during the upload
or doesn't accept the drop, the saved files are still available in Files.
Voxl reports any files that failed to upload. Ghostty gets
quoted path arguments as text; Voxl never presses Enter.

Drops into the open Files panel, folder uploads, and drops on other platforms
keep the existing upload-only behavior.

### Login

voxl asks for a password before it shows the desktop or takes input, files or API
calls. Give it one with `--basic-auth-password` or `VOXL_PASSWORD`; otherwise it makes
one up when it starts and prints a link that signs you in. There are three ways in:

- **The link**: `http://host:6901/?token=<password>`. The page passes the password on to
  its own connections, so the link also works as an iframe's `src`.
- **The browser's sign-in prompt**, which voxl's page brings up: any user name (unless
  `--basic-auth-user` names one) and the password. Password managers offer to save it.
- **For programs**: `Authorization: Bearer <password>`, or `curl -u :<password>`.

The page's scripts and `/healthz` load without it. If voxl sits behind a proxy that signs
people in itself, `--enable-basic-auth=false` turns voxl's login off.

### Hosts and origins

voxl only answers requests for an IP address or `localhost`, and only from its own page.
That keeps out other web pages, which browsers let connect to any address, including
pages whose domain is pointed at voxl's address (DNS rebinding). To reach voxl under a
host name, such as through a proxy or as `my-pc.local`, name it with `--allowed-hosts`.
To let a page on another site connect, name that site with `--allowed-origins`.
Programs that aren't browsers (curl, scripts, agents) send no `Origin` and connect as
usual. A refused request gets a 403 that names the flag to add.

### Routes

If voxl has several addresses (a direct one, a relay, a tunnel), list them in the page's
settings under 线路 (routes). The page then measures them all, connects over the fastest one
and moves to another when that is clearly faster or the current one gets stuck, whichever
address it was opened at. Measuring takes a few tiny messages. A device can also stick to one. Every address needs HTTPS with a
certificate the browser trusts and has to pass WebSockets on; the listed host names need no
`--allowed-hosts`. File uploads and downloads stay on the address the page came from.

### Optional WebTransport media

WebSockets work on their own. On a direct HTTPS route, voxl can also use
WebTransport over QUIC. For example, with a reverse proxy already serving HTTPS
on TCP 26991, add these options to the existing voxl command and allow UDP
26991 to reach voxl through both the host and cloud firewalls.

```sh
--wt-bind=0.0.0.0:26991 --wt-origins=https://desktop.example.com:26991
```

`0.0.0.0` is IPv4 only. If the name has an IPv6 address as well, bind to
`[::]:26991`: browsers would try that address and stay on TCP otherwise.

The equivalent environment variables are `VOXL_WT_BIND` and `VOXL_WT_ORIGINS`.
Use a comma-separated list of public HTTPS origins with no path. Only include
routes that forward UDP to this listener. TCP-only tunnels and other routes
continue to work. The server leaves UDP disabled if the bind option is absent.
Remove the options and restart voxl to turn it off.

The HTTPS proxy can keep its private key. By default voxl rotates a short-lived
certificate in memory every week and sends its SHA-256 fingerprint over the
authenticated WebSocket. Alternatively, supply a trusted PEM chain and private
key with `--wt-cert` and `--wt-key` and restart after renewal. Each WebTransport
session must present a single-use, 15-second ticket from the matching socket
and browser origin. The ticket travels in a stream, outside URLs and logs.

The first picture uses TCP. After the QUIC handshake and datagram check,
keyframes, large stripes and geometry changes use a reliable QUIC stream.
Delta stripes of up to 1100 bytes and stripes with an unprotected single
fragment at the end also use the stream. Other deltas up to 35,200 bytes
use 1100-byte fragments and one XOR parity packet per
group of up to eight fragments. The receiver can recover one missing fragment
per protected group. After a 12–45 ms reordering window it requests a missing
stripe once and holds dependent pictures in order. When both endpoints
support TCP repair, the server sends that stripe over the existing WebSocket.
Older clients use the reliable QUIC stream for repairs. The browser matches
the sequence and size against a pending request and ignores late duplicates.
It waits 250–1500 ms depending on round-trip time and jitter. After a repair
the sender uses reliable video
for two seconds, then groups of four for twenty seconds. If the repair expires
or times out, the sender refreshes geometry and sends a new keyframe over QUIC,
keeping video on the reliable stream for eight seconds. The browser falls back
to TCP if QUIC goes silent or the reset stalls for 2.4–6 seconds. Server logs
include recovery and fallback reasons, with browser diagnostics when available.

Audio and microphone packets that fit, along with absolute
pointer previews use datagrams. TCP still carries button events, final pointer
positions, keyboard input, clipboard, file transfers and session control.

Open the route settings to measure TCP and QUIC where available. Successful
QUIC measurements count twice as much as TCP in the automatic route score.
A lost QUIC connection falls back to the existing socket. A visible, active
page retries after 30 seconds, including after a construction failure.
TCP video latency samples expire after 30 seconds without an update.
If video acknowledgments are persistently slow
on QUIC, the browser tries TCP. When at least 12 frames confirm that TCP is
over 60 ms faster, the browser extends that retry interval to two minutes.
Browsers without WebTransport use TCP throughout. The worker uses
`datagrams.createWritable()` where available (including Safari), falling back
to `datagrams.writable` for older implementations. Both media and route probes
use the same interface. To test only the address you opened, use
`?stats&route=direct` on that address. This bypasses automatic route selection
for the page without changing saved preferences. TCP fallback remains enabled.
Use `?transport=tcp` to compare, or `?stats` to see the current transport,
round-trip time, recovered fragments and retransmission requests. The network
queue (net) counts pending QUIC records. A transport switch starts a new
statistics interval. ACK averages video send to browser
acknowledgment, including the return trip. Input→frame samples a click, key
or scroll to the first changed frame submitted for display after an ordered
server marker. Unrelated animation can affect this estimate. These figures are also in `window.voxlStats`. Run `node --test tests/transport.mjs`
with Node 22+ and esbuild to test packet loss and reordering locally.

### Several devices

Everybody who has the page open gets the picture; the sound goes to the device used last. To
save traffic, tick 只传给正在用的设备 (only the device in use) in the settings: then the
picture, too, goes only to the device that was opened, brought to the front, clicked or typed
in last. The others keep their last picture and go on with a tap or a key, or by themselves
once the one in use is gone. The setting is shared by all devices and off at first.

#### Independent Linux workspaces

In the window switcher (the floating menu on a phone), choose **独立工作区**.
Workspace 1 keeps your original display. Open `?workspace=1` and `w/2/`
relative to the server URL to pin two tabs to different displays. Choose the
same number to share control. The **虚拟桌面** buttons switch the virtual
desktop for everyone on that display.

The standalone server needs authentication, write access, a systemd user
session, Xvfb, Xauth, X11 utilities, D-Bus and Xfce. Install PulseAudio for
separate sound and microphone routing. Extra desktops start on first use.
Disconnecting stops video delivery. Each
desktop has its own X clipboard, graphical terminal windows, Chrome profile
and default transfer folder (`Workspace-2`, etc. under the common file root).
Use the Google Chrome shortcut on the new desktop. Applications that force
a single instance for the whole account may reopen on another display.
All displays run as the same Linux user and share file permissions. Give
access only to people you trust with the entire account.

Open **管理休眠与关闭** to choose a policy per extra workspace. The server
saves each choice across restarts. Workspace 1 stays awake. Sleep uses
the systemd user manager and cgroup v2 freezer. It retains RAM and pauses
the desktop, its encoder and their applications. Network sessions may
time out. Reconnecting thaws the workspace.

- **智能休眠** (default) waits ten minutes after the last connection or
  transfer ends. It checks terminal jobs, common command-line tools and
  partial downloads in the default transfer folder before freezing.
  It retries every 15 seconds while a task is detected.
- **保持运行** keeps the workspace awake. Choose this for important jobs,
  especially detached programs and in-browser tasks that may be missed.
- **立即休眠** freezes even busy applications after a short reconnect grace
  period. Open connections and transfers still prevent sleep.

Manual sleep and shutdown require everyone to disconnect. Closing a
workspace ends its programs and can discard unsaved work. Automatic
sleep never closes the workspace. Applications that run in unrelated
system services are outside the workspace freezer.

Automatic sizing starts at four CPUs and 7,500 MiB. The default is two
workspaces, four at 15,000 MiB, or eight at 16 CPUs and 30,000 MiB.
Small-server mode defaults to one. Override with `--workspaces=1` to
disable or choose up to eight. `--active-workspaces=2` gives two visible
desktops priority for frame rate (default half the CPU count). Additional
visible desktops run at up to 10 fps. CPU pressure reduces these limits.

### For agents and scripts

Screenshots and recordings (start voxl with `VOXL_PASSWORD` set, and send it along):

```sh
# the screen as a PNG
curl -u ":$VOXL_PASSWORD" -o shot.png localhost:6901/screenshot
# an MP4 of the next 10 s
curl -u ":$VOXL_PASSWORD" -o clip.mp4 "localhost:6901/record?seconds=10"
# or start...
id=$(curl -u ":$VOXL_PASSWORD" -s -X POST localhost:6901/record/start | jq .id)
# ...and stop when done
curl -u ":$VOXL_PASSWORD" -o clip.mp4 -X POST "localhost:6901/record/stop?id=$id"
```

A recording is the H.264 voxl already sends to viewers, saved as MP4 without encoding
it again, so it costs no extra CPU. It doesn't include the cursor (viewers draw it), and
a resize ends it.

`/wait` returns when the screen settles or changes, so an agent doesn't have to sleep
after every action and hope it was long enough:

```sh
# once nothing changed for 300 ms
curl -u ":$VOXL_PASSWORD" localhost:6901/wait
# still for 1 s, giving up after 30 s
curl -u ":$VOXL_PASSWORD" "localhost:6901/wait?idle=1000&timeout=30000"
# the first change in that rectangle
curl -u ":$VOXL_PASSWORD" "localhost:6901/wait?change&region=0,0,800,600"
# {"changed":true,"timed_out":false,"seq":812,"waited_ms":340}
```

`idle` (ms, default 300) is how long the screen has to stay still, counted from the
request at the earliest so an action just taken has time to show; `change` returns at
the first change instead. `region=x,y,w,h` only watches that rectangle (to the 16-pixel
block) and `timeout` (ms, default 10000) gives up. `changed` says whether anything
changed while waiting. A change can land before the request does, so to wait for what an
action caused, pass `since` the `seq` of an earlier `/wait` or the `X-Voxl-Seq` header of
a screenshot: `/wait?change&since=812` returns at once if anything changed after it. A
blinking text caret redraws about twice a second, so keep `idle` under 500 ms or leave
the caret out of `region`. voxl already knows which parts of the screen change (XDamage,
ScreenCaptureKit and DXGI report them), so waiting needs no screenshots or polling.

### macOS

voxl also streams a Mac's own screen, with every feature of the Linux version
(ScreenCaptureKit capture, CGEvent input, NSPasteboard clipboard, system audio).

With multiple displays, the toolbar's Display picker changes the captured monitor.
All viewers follow the selection and reconnect automatically; read-only viewers
cannot change it. `--display` still selects the initial monitor. The list refreshes
when capture rebuilds; restart voxl to discover newly attached displays.

```sh
brew install x264 opus pkgconf esbuild
cargo build --release
./target/release/voxl --port=6901
```

Open the link it prints. On a Mac voxl listens on `127.0.0.1` unless `--addr` says
otherwise, since the stream is your whole screen. macOS asks voxl (or the terminal that
starts it) for Screen Recording and Accessibility permissions. For the microphone,
install a loopback device (`brew install blackhole-2ch`) and pick it as the input in the
apps that should hear you.

A sleeping display can't be captured, so voxl wakes it when it starts, when a viewer
connects and on viewer input, as a local user would (it stays locked if it locked). When
the display falls asleep under a running voxl, voxl exits; run it under launchd with
`KeepAlive` and the next start wakes the display and streams again.

| macOS flag             | Default                             |                                                                                        |
| ---------------------- | ----------------------------------- | -------------------------------------------------------------------------------------- |
| `--display`            | main display                        | display to stream: an index (0 is the main display) or a display ID; logged at startup |
| `--capture-scale`      | native, within the budget           | streamed pixels per point                                                              |
| `--max-capture-pixels` | `4096000` (2560x1600)               | pixel budget for the automatic scale: x264's cost grows with area                      |
| `--microphone-device`  | first loopback device found         | output device (name or prefix) to play the browser microphone into                     |
| `--resize-scale`       | the capture scale                   | so a viewer's window maps to the same number of points on the Mac                      |
| `--show-cursor`        | `false` (`true` with `--read-only`) | include the host cursor in the video stream (for viewers/observers)                    |

The other flags work as on Linux; `--audio-device-name`, `--microphone-fifo` and the
rounded-corner flags don't apply.

### Windows

voxl also streams a Windows desktop (Windows 10 or later), with every feature of the
Linux version (DXGI Desktop Duplication capture, SendInput, clipboard text and images,
WASAPI system audio). Build it with Rust, [vcpkg](https://vcpkg.io), LLVM (for bindgen)
and esbuild:

```powershell
vcpkg install x264 libyuv opus --triplet x64-windows-static-md
$env:VCPKGRS_TRIPLET = 'x64-windows-static-md'
npm install -g esbuild
cargo build --release
.\target\release\voxl.exe --port=6901
```

Open the link it prints. As on a Mac, voxl listens on `127.0.0.1` unless `--addr` says
otherwise. It streams the desktop of the session it runs in, so start it in the user's
session (not as a service); Windows hides the lock screen and UAC prompts from it unless
it runs as SYSTEM. For the microphone, install a virtual audio cable
([VB-CABLE](https://vb-audio.com/Cable/)): voxl plays into "CABLE Input" and apps record
from "CABLE Output".

| Windows flag          | Default                   |                                                                    |
| --------------------- | ------------------------- | ------------------------------------------------------------------ |
| `--display`           | primary display           | display to stream, by index (0 is the primary); logged at startup  |
| `--audio-device-name` | default output device     | output device (name or prefix) whose sound to stream               |
| `--microphone-device` | first virtual cable found | output device (name or prefix) to play the browser microphone into |
| `--resize-scale`      | the display's scaling     | so a viewer's window maps to the same size on the desktop          |

The other flags work as on Linux; `--microphone-fifo` and the rounded-corner flags don't
apply. Dynamic resolution picks the largest display mode that fits the viewer's window,
and Windows restores the original mode when voxl exits.

### HTTPS

`--tls-cert` and `--tls-key` serve HTTPS with a PEM certificate chain and key you
provide. `--tls` on its own makes a self-signed certificate on first start and reuses it
after that, so each browser asks to trust it only once. It's kept in `VOXL_TLS_DIR` if
set, otherwise `%LOCALAPPDATA%\voxl` on Windows or `~/.config/voxl` elsewhere, and names
`localhost`, the machine's host name, the `--addr` address and the `--allowed-hosts`
names; delete it to make a new one. Over HTTPS, open `https://`: a browser that asks for
`http://` on the same port gets an invalid response.

```sh
voxl --addr=0.0.0.0 --tls
```

### Local network discovery

`--advertise` publishes voxl on the local network over mDNS/Bonjour as `_voxl._tcp`, so
clients on the same LAN can list running servers without asking for an IP address. On
macOS and Windows, pair it with `--addr=0.0.0.0` (or a specific LAN address), since
voxl refuses to advertise a loopback-only listener:

```sh
voxl --addr=0.0.0.0 --tls --advertise
```

Each instance is advertised under the machine's host name on voxl's listening port, with
only the addresses voxl is reachable on and minimal TXT records: `os`, `v` (version),
`tls` (`0` or `1`), and when TLS is on, `fp` (the first 16 hex digits of the leaf
certificate's SHA-256). Passwords, tokens, sign-in links and user names are never
published.

After discovering a service, clients should connect to its resolved IP address rather
than its `.local` host name: voxl only accepts a `Host` header that is an IP address or
`localhost` (see [Hosts and origins](#hosts-and-origins)), so requests for a `.local`
name are refused with 403 unless that name is listed in `--allowed-hosts`. With `--tls`,
the self-signed certificate is not issued by a trusted CA (and with `--addr=0.0.0.0` or
`::` it does not list LAN IPs in its SANs), so the client has to inspect, accept and pin
the certificate presented during the TLS handshake; the `fp` TXT record is only an
unauthenticated hint, never proof of identity.

Advertising is off by default because on Linux voxl listens on `0.0.0.0` out of the box
and often runs in cloud VMs or sandboxes that shouldn't announce themselves. Some
networks — guest Wi-Fi with client isolation, segmented VLANs, and most VPNs — block
mDNS multicast; connect by IP or host name there.

## FAQ

**Why keep WebSockets?** They can pass through
reverse proxies, tunnels and sandbox preview URLs, with no TURN servers or UDP ports to
open. The browser decodes each frame the moment it arrives with WebCodecs, without
WebRTC's jitter buffer, and voxl runs its own rate control, which keeps latency low on a
clean link. The trade-off is TCP: on a link that drops packets (bad Wi-Fi, a weak mobile
signal) a lost packet holds up the frames behind it. Direct HTTPS deployments can
use [WebTransport](#optional-webtransport-media) to recover some losses locally.

**How is it different from Moonlight and Sunshine?** They're for playing games on your
own GPU machine through the Moonlight app, and for that they're the better fit. voxl was
built for things like software factories that use headless VMs and sandboxes (CI,
computer-use agents), usually on Xvfb with no GPU. It streams them to a plain browser tab
over WebSockets with optional QUIC media and has APIs for agents.

**How is it different from RustDesk?** RustDesk is an open-source alternative to
TeamViewer and AnyDesk, for reaching your own computers or helping someone with theirs:
you install its app on both ends, desktop or phone, and the two find each other through
an ID server, then connect directly or through a relay. For that it's the better fit,
and it also shares Wayland desktops (experimentally) and Android phones, which voxl
doesn't. voxl is for desktops on servers, VMs and sandboxes: it's one process that
serves its own page, so there's nothing to install on the viewing side and no ID or
relay server to run. The stream goes wherever a URL does, can be embedded in another
page and comes with the APIs agents use. RustDesk has a web client too, but it still
goes through the ID and relay servers, and the self-hosted one comes with RustDesk
Server Pro.

**Why doesn't the stream load at `http://<ip>:6901`?** Browsers only allow WebCodecs on
HTTPS pages and on localhost. To watch from another machine, start voxl with `--tls`
(see [HTTPS](#https)), put it behind a TLS proxy (Caddy, Cloudflare Tunnel,
`tailscale serve`) and name its host with `--allowed-hosts`, or forward the port over
SSH and open `localhost`.

**Why does an icon on the desktop do nothing when clicked?** If it belongs to a snap, such
as Ubuntu's Chromium, or to a web app installed from one, the program probably isn't
allowed to open a window. See
[Desktop icons of snap programs and web apps do nothing](docs/desktop-icons-do-nothing.md).

**Is it safe to expose?** voxl asks for a password by default but serves plain HTTP
unless `--tls` or `--tls-cert` is given, so serve it over HTTPS away from localhost. See
[SECURITY.md](SECURITY.md).

**Which browsers and devices work?** Any browser with WebCodecs, on an HTTPS page or
localhost:

| Browser                                                                | Works |
| ---------------------------------------------------------------------- | ----- |
| Chrome, Edge and other Chromium browsers 94+, desktop and Android      | Yes   |
| Firefox 130+, desktop                                                  | Yes   |
| Safari 16.4+ and any browser on iPhone or iPad (sound needs Safari 26) | Yes   |
| Firefox for Android                                                    | No    |

Phones and tablets get touch input as in their own apps (tap to click, swipe to scroll,
pinch to zoom, long press to right click, or to drag when the finger then moves) and an
on-screen keyboard. On an iPhone's home screen, a swipe from the left edge goes back
on the desktop.
A tap in a text field brings the keyboard up (on Linux desktops), and holding its space bar
moves the desktop's text cursor on iPhones.
The toolbar's buttons are in the sheet of the round button that floats at the side.
On computers the toolbar shows up under the mouse near the top right; drag it anywhere else if
it covers something, and double-click its handle to put it back.
The settings begin with where the delay comes from, in milliseconds: the network's round trip,
the server and the decoding.

On Linux desktops with `ffmpeg`, start a video and select **图 / 视频** on the toolbar to
play it in your local browser. Computers open the player in the page. Use **全屏播放**
for full screen, **画中画** for picture-in-picture where supported, and **回到桌面**
to resume the desktop. Pressing Escape in the inline player also returns to the desktop.
iPhones still open their full-screen player. Browsers that need Media Source Extensions
load the bundled hls.js module from voxl on demand. No local installation is required.

The screen stream runs a few seconds behind and works with any website or program.
Full-screen video on the remote desktop gives the best results. When the remote player
reports a duration through MPRIS, you can seek through the video. Seeking takes a few seconds.
All that is a recording of the screen. With voxl's extension in the desktop's Chromium
(`python3 extension/install.py`), the local player gets the video itself, from its beginning, and the
desktop's stays where it is. A playlist, as on X, is passed on in its own quality; a file, as
in Telegram, and what a page puts together by itself, as YouTube does, are made up to 720p on
the way. YouTube gives the desktop's browser MP4 only then, which it has up to 1080p.
Opened from the home screen, the page comes from the device itself and connects at once;
a newer one on the server replaces it. The first picture is a coarse one, made sharp as
soon as the screen is still.
With the desktop open on several devices, the sound comes from the one used last; of
several windows in one browser, only the one in front stays connected.
Its trackpad button switches to trackpad mode, which works like a laptop's
trackpad: one finger moves a cursor from where it is (farther the faster it moves), a
tap clicks and a two-finger tap right clicks where the cursor is, and press and hold,
then move, drags. The whole screen is the trackpad, and the browser remembers the mode.

**Wayland?** Not yet; on Linux voxl streams X11 displays, Xvfb included. The virtual
desktops voxl is built for run on Xvfb (E2B's and Daytona's do too), and X11 lets voxl
capture them without a permission prompt, with damage events that keep a still screen at
no CPU and power `/wait`. Wayland support is being worked on.

**Does it use the GPU?** Not yet. voxl encodes H.264 on the CPU with x264: 1.3–1.7 cores
for a busy 2560x1600 desktop, X server included (see the CPU table above). Hardware
encoding on macOS is in progress.

**What's the license?** voxl's code is MIT. It links x264, which is GPL-2.0, so a voxl
binary, and anything that bundles one, is distributed under the GPL.

### Browser integration on a Linux desktop

**切换窗口** opens the existing window cards on a desktop browser. Filter by
title and press Enter to activate a match or Escape to dismiss. Phones have
these cards in the floating menu.

**跨设备中转站** is a temporary inbox for devices signed in to the same
Linux Voxl server. It is shared across workspaces. It requires a writable
login and bidirectional clipboard access. Send text directly, paste a screenshot
or select and drop files with uploads and downloads enabled. Copy text and
images locally, or download files. Entries are visible to every device with
this account. Avoid sending passwords and other secrets.

**本页自动同步文字** is off by default. Enable it separately on each receiving
or sending page and allow clipboard access. While focused, the page checks
for changes and may replace the local clipboard with incoming text. The
initial clipboard and existing history are skipped. Reloading turns it off.
When browsers require a gesture, use **发送剪贴板**, manual paste and **复制**.

The server keeps up to 24 entries and 512 MiB in total. Text is limited to
256 KiB per entry and files to 96 MiB or the configured upload limit, whichever
is lower. Old unpinned entries are evicted first. Up to six entries can be
pinned. All entries expire after 24 hours or when the service restarts.
Deleting a transfer does not remove copies already taken by another device.

**浏览器终端** shares up to six numbered Bash sessions across all workspaces.
Choose the same number to share input and output or different numbers to work
independently. Each tab remembers its selection across navigation. Use **＋**
to create a session. Long-press or right-click a number to rename or end it.
Names are shared. New shells use workspace 1's display and remain available
when an extra desktop sleeps or closes. Sessions inherited from earlier
versions keep their original environment. Desktop terminal windows still
belong to their respective desktops.

The browser terminal uses a dedicated tmux server. It requires Linux, /usr/bin/tmux, a signed-in same-origin browser and
a writable account. The desktop overlay requires an active desktop connection.
Open `/cli` on the same server for a terminal-only session without desktop
video, audio or resize. This requires a valid same-origin login and is
unavailable in exclusive control mode. **终端任务 → 项目** saves a directory
and a program in this browser. It reuses the existing terminal for that shortcut
until the session ends. Programs have to be installed on the server.
The last active terminal client controls the shared tmux window dimensions.
Disable it with --enable-terminal=false.
Anyone with control of this desktop can access the same shells with the
permissions of the voxl service account. **收起** detaches the view.
**结束 2** asks for confirmation and ends session 2 for all attached
viewers, including tasks in that terminal. Other sessions stay open.
You can also type `exit` to end a shell. Reloading can reattach while
tmux is running.

Open **终端任务** from the toolbar for a list of sessions across workspaces.
The default label follows the foreground program and current folder. Clear a
custom name to restore automatic naming. For common interactive CLIs the server
looks for status cues in the last seven nonempty lines of the visible pane.
The task list receives a status label, never the captured text. Thinking,
execution, completion and approval indicators are estimates. Open the session
to verify what the tool is asking.

**编写** saves a separate draft in tab session storage per terminal. It
survives a reload. The draft clears after the input is written to the terminal.
This does not indicate command success. If acknowledgment fails, check the
output before sending again. Removing an image removes its path from the draft
and leaves the uploaded file on disk.
Enter adds a line. **填入** pastes the draft. **发送** also sends Enter, as does
Ctrl/Command + Enter. Some programs execute pasted lines immediately. With
uploads enabled, **图片** or pasting a screenshot uploads it to `Voxl-Images`
in the current workspace's upload directory. Quoted absolute paths are added
to the draft for review. The CLI needs file access and image support to read
the pictures. Uploads stay on disk until removed.

The full browser terminal pauses desktop video for this viewer. On computers,
**小窗** restores desktop video and leaves the desktop interactive. Drag the
top-left handle to move the window or its bottom-right corner to resize it.
**铺满** switches back to the full browser terminal.

On a phone, tap the row containing the cursor or **键盘** to bring up
the system keyboard. Chinese IME candidates are sent on commit. Tapping
earlier output or scrolling leaves the keyboard closed. Swipe sideways on the shortcut bar. Drag down in the pane or
use the mouse wheel to read earlier shell output and tap
**回到底部** to return. The browser shows up to 1,500 lines (256 KiB) of
plain-text tmux history above the live terminal. Shell scrolling stays
local to the viewer. On computers, Codex in its alternate screen and
programs with SGR mouse tracking receive native wheel reports. In
`less`, a typical notch moves three lines. For other alternate-screen
programs, one viewport of wheel travel triggers one page movement.
Phone swipes in alternate-screen applications and the **PgUp** and
**PgDn** buttons still page the shared view.

**自动提醒** in the terminal watches Bash prompt status for failures and commands
lasting at least ten seconds. It also checks the displayed text near the cursor
for common confirmation prompts. This is a heuristic. It needs the page to stay
connected and a shell that preserves PROMPT_COMMAND. Only the session number and
status appear in notifications. For reminders after closing the page, use
**任务结束提醒** instead.

In **设置 → 分辨率**, choose **跟随窗口** and a percentage to resize the remote
desktop with this browser window. At 75%, a desktop that would normally be
2560 × 1440 becomes 1920 × 1080. The browser remembers the percentage.
On phones, **跟随屏幕** offers 25%, 33%, 40%, 50%, 60%, 67% and 75% of the
visible window in device pixels (or the URL scale override). At 40%, a
1200 × 2400 viewport requests 480 × 960 and switches to 960 × 480 in landscape.
The phone remembers its own selection. Previous choices above 75% use 75%.
Linux phone mode allows either side down to 240 pixels. If a resizable app
requires more space, Voxl expands both dimensions together to fit its minimum
size. The selected percentage stays saved and the menu shows the actual size.
Closing the larger app lets the desktop shrink again. Regular resize mode
keeps the 640 × 480 minimum. Video alignment may adjust the final size.
Phone mode also offers fixed portrait and landscape sizes. Previously saved
phone multipliers migrate to the closest available percentage.

**网络画质** remembers a preference per browser. Auto mode uses round-trip time,
decoder time, queue depth and frame drops to adjust motion quality while the
server adapts bitrate. The most recently active viewer sets the shared encoder's
motion profile. The stored encoder settings and still quality stay unchanged.

The **图 / 视频** button checks for an enlarged foreground image before
selecting a playing video. This needs extension version 1.8 or later. Shift-click it to go straight to images. Use **播放视频** or
**查看原图** to switch manually. Choose a visible image in the focused remote
Chromium tab. The server needs downloads enabled and the remote browser needs the
voxl extension version 1.7 or later. The viewer needs only a browser. Saving keeps
the bytes from the page's selected image resource (up to 16 MiB). Copying puts a
decoded PNG on the clipboard. Canvas drawings, CSS backgrounds, SVGs, inaccessible
sources and images inside frames are excluded.

**静止文字无损增强** optionally overlays lossless RGB pixels from the captured
desktop in blocks with sharp edges and flat backgrounds. It uses extra bandwidth
and is disabled in grayscale data-saving mode. Motion clears the overlay.

The settings panel shows the percentage of the desktop covered by the overlay
and the ratio of local physical pixels to desktop pixels. Hold **按住对比原画面**
to temporarily hide the layer without changing the streaming quality.

Under **多窗口位置与大小**, **保存本机窗口布局** remembers positions, sizes and maximization for this browser
and orientation. Reconnecting, taking control or returning to this orientation
restores windows that still have the same IDs, process and class. The X11 window
manager must support EWMH move and resize requests. **取消自动恢复布局** removes
the current snapshot.

In **任务结束提醒**, choose **终端命令 / CLI**. The list shows foreground jobs
owned by the server user, grouped by terminal job. Pick the program by its name,
working directory and terminal number. One-shot commands can notify on exit.
For interactive tools such as Codex, a reminder can fire after 15, 30 or 60
seconds without an increase in the selected process's Linux write counter.
No terminal text or command arguments are read. Network stalls can trigger quiet
reminders and background writes can delay them. Each reminder fires once.

The same panel also tracks a process by PID and start time, a Chrome download in the
default transfer folder, or a webpage with a recognized stop-generation button.
The last option uses the remote extension and reports when the button disappears.
A stopped process or generation can also mean cancellation or failure. Reminders
expire after 24 hours or a server restart. Enable **把桌面通知发到本机** before
creating a reminder for delivery through Web Push while the viewer is closed.
