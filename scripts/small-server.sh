#!/bin/bash
# Turns a small server into a browser you open from anywhere: voxl and Chrome, no desktop.
#
#   curl -fsSL https://raw.githubusercontent.com/c11433638/voxl/main/scripts/small-server.sh -o voxl-small.sh
#   sudo bash voxl-small.sh
#
# For Ubuntu 22.04 and later and Debian 12 and later with systemd, on x86_64 and aarch64.
# On a server that runs an older voxl it asks first: only update that one and leave its desktop
# alone, or put this in its place (the old one is switched off, not removed).
# Afterwards the command `voxl-small` does the rest: status, password, update, uninstall.
# See docs/small-servers.md.
set -euo pipefail

REPO=c11433638/voxl
SCRIPT_URL=https://raw.githubusercontent.com/$REPO/main/scripts/small-server.sh
BINARY_URL=https://github.com/$REPO/releases/download/linux
ETC=/etc/voxl-small         # settings, the password, what was here before
LIB=/usr/local/lib/voxl-small # voxl and the helpers
STATE=/var/lib/voxl-small   # the user's home: Chrome's profile, Downloads
RUN=/run/voxl-small
UNITS=/etc/systemd/system
ACCOUNT=voxl-small
OLD_VOXL=()

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
die() { printf '\n出错了: %s\n' "$*" >&2; exit 1; }

usage() {
	cat <<'E'
用法: sudo bash voxl-small.sh [选项]          安装(或更新)
      sudo voxl-small status|password|update|uninstall

选项:
  --domain 域名       用这个域名提供 HTTPS,自动申请证书。先把域名解析到这台服务器
  --port 端口         voxl 的端口,默认 6991
  --url 网址          第一次打开的网页,默认 https://chatgpt.com/
  --timezone 时区     Chrome 的时区,例如 Asia/Singapore。默认按服务器的 IP 查
  --only-update       已经有旧版 voxl 时,只更新它,桌面照旧
  --replace           已经有旧版 voxl 时,停用它和它的桌面,换成只开 Chrome
  --yes               不提问,全部用默认值。密码从环境变量 VOXL_PASSWORD 读取
E
}

# --- questions -----------------------------------------------------------------------------

YES='' TTY=''
if [ -t 0 ]; then TTY=/dev/stdin; elif { : </dev/tty; } 2>/dev/null; then TTY=/dev/tty; fi

# ask QUESTION DEFAULT -> the answer
ask() {
	local answer=''
	if [ -z "$YES" ] && [ -n "$TTY" ]; then
		printf '%s' "$1" >&2
		read -r answer <"$TTY" || true
	fi
	printf '%s' "${answer:-$2}"
}

agreed() { case $(ask "$1 [y/N] " n) in y | Y | yes | 是) return 0 ;; *) return 1 ;; esac; }

# --- what is here --------------------------------------------------------------------------

check_system() {
	[ "$(id -u)" = 0 ] || die '请用 sudo 运行'
	[ -d /run/systemd/system ] || die '这台机器没有用 systemd,装不了'
	command -v apt-get >/dev/null || die '只支持 Ubuntu 和 Debian'
	ARCH=$(uname -m)
	case $ARCH in x86_64 | aarch64) ;; *) die "不支持这种处理器: $ARCH" ;; esac
	local ID='' VERSION_ID='' PRETTY_NAME=''
	. /etc/os-release
	case $ID in
	ubuntu) dpkg --compare-versions "${VERSION_ID:-0}" ge 22.04 || die "系统太旧: $PRETTY_NAME,至少要 Ubuntu 22.04" ;;
	debian) dpkg --compare-versions "${VERSION_ID:-99}" ge 12 || die "系统太旧: $PRETTY_NAME,至少要 Debian 12" ;;
	*) die "只支持 Ubuntu 和 Debian,这里是 ${PRETTY_NAME:-未知系统}" ;;
	esac
}

# The systemd unit a process belongs to, as "owner unit": the owner is - for a system unit.
unit_of() {
	local path unit owner=-
	path=$(grep -E '^0::|name=systemd' "/proc/$1/cgroup" 2>/dev/null | tail -1 | cut -d: -f3-)
	unit=${path##*/}
	case $unit in *.service) ;; *) return 1 ;; esac
	case $path in */user@*.service/*) owner=$(stat -c %U "/proc/$1") ;; esac
	printf '%s %s' "$owner" "$unit"
}

# ctl OWNER ARGS...: systemctl for the system or for that user's own units
ctl() {
	local owner=$1
	shift
	if [ "$owner" = - ]; then
		systemctl "$@"
	else
		runuser -u "$owner" -- env XDG_RUNTIME_DIR="/run/user/$(id -u "$owner")" systemctl --user "$@"
	fi
}

# Other voxls that run here: "pid executable owner unit" (owner ? = started by hand)
find_old() {
	local pid exe unit
	for pid in $(pgrep -x voxl || true); do
		exe=$(readlink "/proc/$pid/exe") || continue
		exe=${exe% (deleted)}
		[ "$exe" != "$LIB/voxl" ] && [ -f "$exe" ] || continue
		unit=$(unit_of "$pid") || unit='? ?'
		OLD_VOXL+=("$pid $exe $unit")
	done
}

busy() { [ -n "$(ss -Hltn "sport = :$1")" ]; }

# --- voxl itself ---------------------------------------------------------------------------

# fetch_voxl FILE: the newest build, checked and tried, at FILE
fetch_voxl() {
	local tmp name=voxl-linux-$ARCH.gz
	tmp=$(mktemp -d)
	if [ -n "${VOXL_BINARY:-}" ]; then
		cp "$VOXL_BINARY" "$tmp/$name"
	else
		curl -fL --retry 3 -sS -o "$tmp/$name" "$BINARY_URL/$name" || die '下载 voxl 失败,请检查网络'
		curl -fL --retry 3 -sS -o "$tmp/SHA256SUMS" "$BINARY_URL/SHA256SUMS" || die '下载校验文件失败'
		(cd "$tmp" && sha256sum --quiet --ignore-missing -c SHA256SUMS) || die '下载的 voxl 不完整,请重试'
	fi
	gunzip -c "$tmp/$name" >"$tmp/voxl"
	chmod 755 "$tmp/voxl"
	"$tmp/voxl" --help >/dev/null || die '下载的 voxl 在这台机器上运行不了'
	mv "$tmp/voxl" "$1"
	rm -rf "$tmp"
}

# Only a newer voxl for one that was set up another way. Goes back by itself if it doesn't start.
update_old() {
	local pid exe owner unit backup
	read -r pid exe owner unit <<<"$1"
	step "更新 $exe"
	apt_install libpulse0 curl ca-certificates
	backup=$exe.before-$(date +%Y%m%d-%H%M%S)
	fetch_voxl "$exe.new"
	chown --reference="$exe" "$exe.new"
	chmod --reference="$exe" "$exe.new"
	cp -p "$exe" "$backup"
	mv "$exe.new" "$exe"
	if [ "$owner" = '?' ]; then
		say "程序已经换好。这个 voxl 不是系统服务,请自己把它重启一次。旧程序: $backup"
		return
	fi
	ctl "$owner" restart "$unit" || true
	sleep 5
	if ctl "$owner" is-active --quiet "$unit" && [ "$(ctl "$owner" show -p NRestarts --value "$unit")" = 0 ]; then
		say "更新好了,桌面、密码和设置都没有变。旧程序: $backup"
	else
		mv "$backup" "$exe"
		ctl "$owner" reset-failed "$unit" || true
		ctl "$owner" restart "$unit" || true
		die '新版本启动不了,已经换回旧程序'
	fi
}

# Switches off an older voxl and the screen it shows, and remembers them for uninstall.
replace_old() {
	local pid exe owner unit display x line list=()
	read -r pid exe owner unit <<<"$1"
	[ "$owner" != '?' ] || die '旧的 voxl 不是系统服务,请先自己关掉它,再运行一次'
	list=("$owner $unit")
	display=$(tr '\0' '\n' <"/proc/$pid/environ" | sed -n 's/^DISPLAY=\(:[0-9]*\).*/\1/p' | head -1)
	if [ -n "$display" ]; then
		for x in $(pgrep -x 'Xtigervnc|Xvnc|Xvfb|Xtightvnc' || true); do
			tr '\0' ' ' <"/proc/$x/cmdline" | grep -q " $display " || continue
			if line=$(unit_of "$x"); then list+=("$line"); else
				say "屏幕 $display 不是系统服务,不会自动停。不用的话请自己关: vncserver -kill $display"
			fi
		done
	fi
	say '下面这些会停用,里面开着的程序都会关闭,请先保存好:'
	for line in "${list[@]}"; do say "  ${line#* }"; done
	say '只是停用,不会删除。卸载 voxl-small 时可以恢复。'
	[ -n "$YES" ] || agreed '现在停用吗?' || die '没有停用,什么都没改'
	mkdir -p "$ETC"
	for line in "${list[@]}"; do
		ctl "${line% *}" disable --now "${line#* }" 2>/dev/null || die "停不了 ${line#* }"
		say "$line" >>"$ETC/replaced"
	done
}

# --- the system ----------------------------------------------------------------------------

# apt_install PACKAGES...: only what is missing; remembers what came in; never removes anything
apt_install() {
	local missing=() p before
	for p in "$@"; do
		[ -f "$p" ] || dpkg-query -W -f '${Status}' "$p" 2>/dev/null | grep -q 'ok installed' || missing+=("$p")
	done
	for p in "$@"; do [ ! -f "$p" ] || missing+=("$p"); done
	[ ${#missing[@]} -gt 0 ] || return 0
	[ -n "${APT_UPDATED:-}" ] || { apt-get update -qq || die 'apt-get update 失败'; }
	APT_UPDATED=1
	if apt-get install -s --no-install-recommends "${missing[@]}" 2>/dev/null | grep '^Remv' >&2; then
		die '安装会删掉上面这些软件,已经停下,什么都没删'
	fi
	mkdir -p "$ETC"
	before=$(mktemp)
	dpkg-query -W -f '${Package}\n' | sort >"$before"
	DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install -y -qq --no-install-recommends \
		"${missing[@]}" >"$ETC/apt.log" 2>&1 || die "安装软件失败,原因在 $ETC/apt.log"
	dpkg-query -W -f '${Package}\n' | sort | comm -13 "$before" - >>"$ETC/packages"
	rm -f "$before"
}

install_chrome() {
	command -v google-chrome >/dev/null && return
	local deb arch=amd64
	[ "$ARCH" = x86_64 ] || arch=arm64
	deb=$(mktemp -d)/chrome.deb
	curl -fL --retry 3 -sS -o "$deb" "https://dl.google.com/linux/direct/google-chrome-stable_current_$arch.deb" ||
		die '下载 Chrome 失败,请检查网络'
	chmod 755 "${deb%/*}"
	apt_install "$deb"
	rm -r "${deb%/*}"
}

# Tabs that aren't looked at sleep, so that many of them fit into little memory.
sleeping_tabs() {
	local id home
	mkdir -p "$LIB/tabs" /opt/google/chrome/extensions /etc/opt/chrome/policies/recommended
	cat >"$LIB/tabs/manifest.json" <<'E'
{
	"manifest_version": 3,
	"name": "voxl tabs",
	"description": "On a small server: lets tabs sleep that haven't been looked at for a while. A click wakes them. Pinned tabs and tabs with sound stay awake.",
	"version": "1.0",
	"minimum_chrome_version": "121",
	"permissions": ["alarms"],
	"background": { "service_worker": "tabs.js" }
}
E
	cat >"$LIB/tabs/tabs.js" <<'E'
// Awake stay the tab on the screen and the two looked at before it. Others sleep after a minute.
const KEEP = 2, WAIT = 60000;
async function tidy() {
	const others = (await chrome.tabs.query({ discarded: false, active: false }))
		.sort((a, b) => b.lastAccessed - a.lastAccessed)
		.slice(KEEP)
		.filter((t) => !t.pinned && !t.audible && t.autoDiscardable);
	let later = false;
	for (const t of others) {
		if (t.status === "complete" && Date.now() - t.lastAccessed >= WAIT) await chrome.tabs.discard(t.id).catch(() => {});
		else later = true;
	}
	if (later) chrome.alarms.create("tidy", { delayInMinutes: 1 });
}
chrome.tabs.onActivated.addListener(tidy);
chrome.alarms.onAlarm.addListener(tidy);
chrome.runtime.onStartup.addListener(tidy);
E
	home=$(mktemp -d)
	rm -f "$LIB/tabs.crx"
	HOME=$home timeout 60 google-chrome --no-sandbox --headless --no-message-box --pack-extension="$LIB/tabs" \
		$([ ! -f "$ETC/tabs.pem" ] || echo "--pack-extension-key=$ETC/tabs.pem") >/dev/null 2>&1 || true
	rm -rf "$home"
	[ ! -f "$LIB/tabs.pem" ] || install -m 600 "$LIB/tabs.pem" "$ETC/tabs.pem"
	rm -f "$LIB/tabs.pem"
	[ -f "$LIB/tabs.crx" ] || { say '标签自动休眠没有装上,其他功能不受影响'; return 0; }
	chmod 644 "$LIB/tabs.crx"
	id=$(openssl pkey -in "$ETC/tabs.pem" -pubout -outform DER | sha256sum | head -c 32 | tr 0-9a-f a-p)
	echo "{\"external_crx\": \"$LIB/tabs.crx\", \"external_version\": \"1.0\"}" >"/opt/google/chrome/extensions/$id.json"
	echo "$id" >"$ETC/tabs"
	# Chrome's own way of the same, for tabs of hours ago; can be changed in its settings.
	echo '{"HighEfficiencyModeEnabled": true, "MemorySaverModeSavings": 2}' >/etc/opt/chrome/policies/recommended/voxl-small.json
}

install_caddy() {
	command -v caddy >/dev/null && return
	apt_install gnupg
	mkdir -p /etc/apt/keyrings
	curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/voxl-small-caddy.gpg ||
		die '下载 Caddy 的签名失败'
	chmod 644 /etc/apt/keyrings/voxl-small-caddy.gpg
	echo 'deb [signed-by=/etc/apt/keyrings/voxl-small-caddy.gpg] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main' \
		>/etc/apt/sources.list.d/voxl-small-caddy.list
	APT_UPDATED=''
	# Its own service isn't used: voxl-small-https runs it with settings of its own.
	systemctl mask caddy >/dev/null 2>&1
	apt_install caddy
	systemctl unmask caddy >/dev/null 2>&1
	systemctl disable caddy >/dev/null 2>&1 || true
}

# Memory settings for up to 2 GB: with compressed swap in memory it is cheaper to swap than to throw
# program files out and read them from the disk again.
tune() {
	systemd-detect-virt -cq && { say '这是容器,跳过内存和网络设置'; return; }
	if [ "$(awk '/^MemTotal/{print $2}' /proc/meminfo)" -le 2200000 ]; then
		if [ "$(awk '/^SwapTotal/{print $2}' /proc/meminfo)" = 0 ] &&
			[ "$(df --output=avail -k / | tail -1)" -gt 5000000 ] && [ ! -e /swapfile-voxl-small ]; then
			(umask 077 && { fallocate -l 2G /swapfile-voxl-small || dd if=/dev/zero of=/swapfile-voxl-small bs=1M count=2048 status=none; })
			if mkswap /swapfile-voxl-small >/dev/null && swapon /swapfile-voxl-small; then
				echo '/swapfile-voxl-small none swap sw 0 0' >>/etc/fstab
				say '加了 2 GB swap: /swapfile-voxl-small'
			else
				rm -f /swapfile-voxl-small
				say '这里加不了 swap,跳过'
			fi
		fi
		if [ -d /sys/module/zswap/parameters ]; then
			cat >"$UNITS/voxl-small-memory.service" <<'E'
[Unit]
Description=Compressed swap in memory (zswap), for voxl-small
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=-/bin/sh -c 'cd /sys/module/zswap/parameters && { echo zstd >compressor || true; } 2>/dev/null; echo 30 >max_pool_percent; echo Y >enabled'
[Install]
WantedBy=multi-user.target
E
			systemctl daemon-reload
			systemctl enable --now voxl-small-memory >/dev/null 2>&1 || true
			printf '# With compressed swap (voxl-small-memory.service) swapping is cheaper than reading programs again.\nvm.swappiness = 100\n' \
				>/etc/sysctl.d/99-voxl-small-memory.conf
			sysctl -q -p /etc/sysctl.d/99-voxl-small-memory.conf || true
			say '打开了内存压缩 (zswap),vm.swappiness 改成 100'
		fi
	fi
	if [ "$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null)" = cubic ] && modprobe tcp_bbr 2>/dev/null; then
		printf '# For voxl over long, lossy ways.\nnet.ipv4.tcp_congestion_control = bbr\n' >/etc/sysctl.d/90-voxl-small-bbr.conf
		if sysctl -q -p /etc/sysctl.d/90-voxl-small-bbr.conf; then say '网络拥塞算法换成了 BBR'; fi
	fi
}

# --- settings ------------------------------------------------------------------------------

# save_password PASSWORD: quoted as systemd's EnvironmentFile wants it
save_password() {
	local p=$1
	p=${p//\\/\\\\} p=${p//\"/\\\"} p=${p//\`/\\\`} p=${p//\$/\\\$}
	mkdir -p "$ETC"
	(umask 077 && printf 'VOXL_PASSWORD="%s"\n' "$p" >"$ETC/password.new")
	mv "$ETC/password.new" "$ETC/password"
}

choose_password() {
	local a='' b=''
	if [ -n "${VOXL_PASSWORD:-}" ]; then save_password "$VOXL_PASSWORD"; return; fi
	if [ -z "$YES" ] && [ -n "$TTY" ]; then
		while :; do
			read -rsp '给 voxl 设一个密码(屏幕上不显示,直接回车就自动生成): ' a <"$TTY"; echo
			[ -n "$a" ] || break
			[ ${#a} -ge 6 ] || { say '至少要 6 位'; continue; }
			read -rsp '再输一次: ' b <"$TTY"; echo
			[ "$a" = "$b" ] && break
			say '两次不一样,请重新输入'
		done
	fi
	if [ -z "$a" ]; then
		a=$(head -c 2000 /dev/urandom | LC_ALL=C tr -dc 'a-hjkmnp-z2-9' | cut -c1-16)
		SHOW_PASSWORD=$a
	fi
	save_password "$a"
}

find_timezone() {
	local tz=$TIMEZONE
	[ -e /usr/share/zoneinfo/Asia/Tokyo ] || apt_install tzdata
	[ -n "$tz" ] || tz=$(curl -fsS -m 8 https://ipinfo.io/timezone 2>/dev/null || true)
	if [ -n "$tz" ] && [ -f "/usr/share/zoneinfo/$tz" ]; then TIMEZONE=$tz; else
		[ -z "$TIMEZONE" ] || die "没有这个时区: $TIMEZONE"
		TIMEZONE=$(timedatectl show -p Timezone --value 2>/dev/null || echo UTC)
	fi
}

# Which way in: HTTPS with a real certificate for a domain, else voxl's own certificate.
choose_address() {
	HTTPS_PORT=443 HTTP_PORT=80
	DOMAIN=${DOMAIN#http*://} DOMAIN=${DOMAIN%%/*}
	[[ $DOMAIN =~ ^[A-Za-z0-9.-]*$ ]] || die "域名不对: $DOMAIN"
	if [ -n "$DOMAIN" ]; then
		if busy 443 && busy 80; then
			say "80 和 443 端口都被别的程序占用,申请不了证书,改用自签名证书。"
			DOMAIN=''
		elif busy 443; then
			HTTPS_PORT=6443
			busy 6443 && die '443 和 6443 端口都被占用了'
			say '443 端口被别的程序占用,HTTPS 改用 6443 端口'
		elif busy 80; then
			HTTP_PORT=''
		fi
	fi
	if [ -n "$DOMAIN" ]; then ADDR=127.0.0.1 TLS=''; else ADDR=:: TLS=--tls; fi
	# Without IPv6 there is no :: to listen on.
	if [ "$ADDR" = :: ] && [ ! -e /proc/net/if_inet6 ]; then ADDR=0.0.0.0; fi
	busy "$PORT" && die "端口 $PORT 被别的程序占用,请用 --port 换一个"
	return 0
}

free_display() {
	local n
	for n in 5 6 7 8 9 15 16 17 18 19; do
		[ -e "/tmp/.X11-unix/X$n" ] || [ -e "/tmp/.X$n-lock" ] ||
			grep -q "@/tmp/.X11-unix/X$n\$" /proc/net/unix || { DISPLAY_NUMBER=$n; return; }
	done
	die '没有空闲的屏幕编号'
}

save_settings() {
	mkdir -p "$ETC"
	cat >"$ETC/env" <<E
DISPLAY=:$DISPLAY_NUMBER
XAUTHORITY=$STATE/.Xauthority
XDG_RUNTIME_DIR=$RUN
PULSE_SERVER=unix:$RUN/sound.sock
DBUS_SESSION_BUS_ADDRESS=unix:path=$RUN/bus
HOME=$STATE
ADDR=$ADDR
PORT=$PORT
TLS=$TLS
DOMAIN=$DOMAIN
HTTPS_PORT=$HTTPS_PORT
HTTP_PORT=$HTTP_PORT
START_URL=$URL
CHROME_TZ=$TIMEZONE
IDLE_MINUTES=${IDLE:-30}
E
}

read_settings() { # by name, not by running the file
	get() { sed -n "s/^$1=//p" "$ETC/env" | tail -1; }
	DOMAIN=$(get DOMAIN) PORT=$(get PORT) HTTPS_PORT=$(get HTTPS_PORT) HTTP_PORT=$(get HTTP_PORT)
	ADDR=$(get ADDR) TLS=$(get TLS) URL=$(get START_URL) TIMEZONE=$(get CHROME_TZ) IDLE=$(get IDLE_MINUTES)
	DISPLAY_NUMBER=$(get DISPLAY) DISPLAY_NUMBER=${DISPLAY_NUMBER#:}
}

# --- the services --------------------------------------------------------------------------

write_unit() { # NAME, the rest from stdin
	cat >"$UNITS/$1"
}

write_files() {
	id "$ACCOUNT" >/dev/null 2>&1 ||
		useradd --system --create-home --home-dir "$STATE" --shell /usr/sbin/nologin "$ACCOUNT"
	mkdir -p "$LIB"
	install -d -o "$ACCOUNT" -g "$ACCOUNT" -m 700 "$STATE"
	install -d -o "$ACCOUNT" -g "$ACCOUNT" "$STATE/Downloads"

	cat >"$LIB/screen" <<'E'
#!/bin/bash
# The screen Chrome is shown on: 1280x720, for programs of this user only, no VNC port.
rm -f "$XAUTHORITY"
(umask 077 && xauth -q -f "$XAUTHORITY" add "$DISPLAY" . "$(mcookie)") 2>/dev/null
exec Xtigervnc "$DISPLAY" -auth "$XAUTHORITY" -geometry 1280x720 -depth 24 -FrameRate 24 -rfbport -1 \
	-rfbunixpath "$XDG_RUNTIME_DIR/screen.sock" -rfbunixmode 0600 -SecurityTypes None -nolisten tcp
E

	cat >"$LIB/browser" <<'E'
#!/bin/bash
# Opens Chrome while somebody looks at voxl and closes it after a while without anybody; the tabs
# come back the next time. The tabs of one site share a process, which saves some memory.
profile=$HOME/.config/google-chrome last=$SECONDS seen=0 pid=''
trap '[ -z "$pid" ] || { kill "$pid" 2>/dev/null; wait "$pid"; }; exit 0' TERM INT
while sleep 3 & wait $!; do
	if [ -n "$(ss -Htn state established "( sport = :$PORT )")" ]; then
		last=$SECONDS seen=$((seen + 1))
	else
		seen=0
	fi
	if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
		if ((SECONDS - last > IDLE_MINUTES * 60)); then
			echo "nobody for $IDLE_MINUTES minutes: closing the browser"
			kill "$pid"
			wait "$pid"
			pid=''
		fi
	elif ((seen >= 2)); then
		what=$START_URL
		[ ! -d "$profile/Default/Sessions" ] || what=--restore-last-session
		echo 'somebody is looking: opening the browser'
		TZ=$CHROME_TZ google-chrome --password-store=basic --no-first-run --no-default-browser-check \
			--start-maximized --process-per-site --disable-features=SpareRendererForSitePerProcess,BackForwardCache "$what" >/dev/null 2>&1 &
		pid=$! seen=0
	fi
done
E
	chmod 755 "$LIB/screen" "$LIB/browser"

	cat >"$ETC/sound.pa" <<'E'
# Where the browser plays to and voxl listens; there is no sound card.
load-module module-null-sink sink_name=output rate=48000 channels=2 sink_properties=device.description=voxl
load-module module-native-protocol-unix socket=/run/voxl-small/sound.sock
set-default-sink output
E

	# One desktop, and a click on the empty screen lists the windows: a minimized Chrome is found again.
	sed -e '/<desktops>/,/<\/desktops>/s/<number>[0-9]*</<number>1</' \
		-e 's|<context name="Root">|&<mousebind button="Left" action="Click"><action name="ShowMenu"><menu>client-list-combined-menu</menu></action></mousebind>|' \
		/etc/xdg/openbox/rc.xml >"$ETC/openbox.xml"

	local common="User=$ACCOUNT
Group=$ACCOUNT
EnvironmentFile=$ETC/env
WorkingDirectory=$STATE
Restart=always
RestartSec=3"
	local after_screen="BindsTo=voxl-small-screen.service
After=voxl-small-screen.service"

	write_unit voxl-small.target <<E
[Unit]
Description=Chrome in voxl, without a desktop
Wants=voxl-small-screen.service voxl-small-bus.service voxl-small-wm.service voxl-small-sound.service voxl-small-voxl.service voxl-small-browser.service
[Install]
WantedBy=multi-user.target
E
	write_unit voxl-small-screen.service <<E
[Unit]
Description=voxl-small: the screen
PartOf=voxl-small.target
[Service]
$common
RuntimeDirectory=voxl-small
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=yes
ExecStart=$LIB/screen
ExecStartPost=/bin/sh -c 'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -S "/tmp/.X11-unix/X\$\${DISPLAY#:}" ] && exit 0; sleep .3; done; exit 1'
CPUWeight=400
E
	write_unit voxl-small-bus.service <<E
[Unit]
Description=voxl-small: the session bus, for the browser's notifications
PartOf=voxl-small.target
$after_screen
[Service]
$common
ExecStart=/usr/bin/dbus-daemon --session --nofork --nopidfile --address=unix:path=$RUN/bus
E
	write_unit voxl-small-wm.service <<E
[Unit]
Description=voxl-small: Openbox
PartOf=voxl-small.target
$after_screen
[Service]
$common
ExecStart=/usr/bin/openbox --config-file $ETC/openbox.xml
E
	write_unit voxl-small-sound.service <<E
[Unit]
Description=voxl-small: sound
PartOf=voxl-small.target
$after_screen
[Service]
$common
ExecStart=/usr/bin/pulseaudio -n --daemonize=no --use-pid-file=no --exit-idle-time=-1 --log-target=stderr --log-level=error -F $ETC/sound.pa
CPUWeight=400
E
	write_unit voxl-small-voxl.service <<E
[Unit]
Description=voxl-small: voxl
PartOf=voxl-small.target
$after_screen voxl-small-sound.service voxl-small-bus.service
[Service]
$common
EnvironmentFile=$ETC/password
ExecStart=$LIB/voxl --addr=\${ADDR} --port=\${PORT} \$TLS --title=voxl --small=true --framerate=24 --max-kbps=2000 --min-kbps=300 --audio-device-name=output.monitor --audio-bitrate=64000 --enable-resize=phone --resize-scale=1.0 --file-transfers=upload,download --files-root=$STATE/Downloads --upload-dir=. --allowed-hosts=*
CPUWeight=400
E
	write_unit voxl-small-browser.service <<E
[Unit]
Description=voxl-small: Chrome while somebody looks
PartOf=voxl-small.target
$after_screen voxl-small-wm.service voxl-small-sound.service voxl-small-bus.service
[Service]
$common
ExecStart=$LIB/browser
OOMScoreAdjust=500
TimeoutStopSec=20
E

	if [ -n "$DOMAIN" ]; then
		local site=$DOMAIN redirects=''
		[ "$HTTPS_PORT" = 443 ] || site=$DOMAIN:$HTTPS_PORT
		[ -n "$HTTP_PORT" ] || redirects='auto_https disable_redirects'
		cat >"$ETC/Caddyfile" <<E
# HTTPS for voxl; Caddy gets the certificate from Let's Encrypt and renews it by itself.
{
	admin off
	$redirects
	servers {
		protocols h1 h2
	}
}
$site {
	# No connections kept in reserve: the browser is open while there are any.
	reverse_proxy 127.0.0.1:$PORT {
		transport http {
			keepalive off
		}
	}
}
E
		write_unit voxl-small-https.service <<E
[Unit]
Description=voxl-small: HTTPS
After=network-online.target
Wants=network-online.target
[Service]
DynamicUser=yes
StateDirectory=voxl-small-https
Environment=HOME=/var/lib/voxl-small-https XDG_DATA_HOME=/var/lib/voxl-small-https XDG_CONFIG_HOME=/var/lib/voxl-small-https GOMEMLIMIT=40MiB
AmbientCapabilities=CAP_NET_BIND_SERVICE
ExecStart=/usr/bin/caddy run --config $ETC/Caddyfile
Restart=always
RestartSec=5
CPUWeight=400
[Install]
WantedBy=multi-user.target
E
	fi
	systemctl daemon-reload
}

start_all() {
	systemctl enable voxl-small.target >/dev/null 2>&1
	systemctl restart voxl-small.target
	if [ -n "$DOMAIN" ]; then
		systemctl enable voxl-small-https >/dev/null 2>&1
		systemctl restart voxl-small-https
	fi
	local i scheme=https
	[ -z "$DOMAIN" ] || scheme=http
	for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
		[ "$(curl -ks --noproxy 127.0.0.1 -m 3 -o /dev/null -w '%{http_code}' "$scheme://127.0.0.1:$PORT/")" = 401 ] && return 0
		sleep 1
	done
	systemctl --no-pager -n 15 status voxl-small-voxl voxl-small-screen >&2 || true
	die 'voxl 没有启动成功,上面是原因'
}

show_address() {
	local ip port=$PORT i
	step '好了'
	if [ -n "$DOMAIN" ]; then
		port=$HTTPS_PORT
		say '正在等 HTTPS 证书,最多一分钟……'
		for i in $(seq 20); do
			if curl -fsS --noproxy "$DOMAIN" -m 3 -o /dev/null --resolve "$DOMAIN:$port:127.0.0.1" "https://$DOMAIN:$port/manifest.webmanifest" 2>/dev/null ||
				[ "$(curl -s --noproxy "$DOMAIN" -m 3 -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:$port:127.0.0.1" "https://$DOMAIN:$port/")" = 401 ]; then
				i=ok
				break
			fi
			sleep 3
		done
		if [ "$i" = ok ]; then say '证书已经拿到。'; else
			say "证书还没拿到。请检查: $DOMAIN 是否解析到这台服务器;服务商后台有没有放行 ${HTTP_PORT:+80 和 }$HTTPS_PORT 端口。"
			say '改好以后不用重装,它会自己重试。查看原因: journalctl -u voxl-small-https -n 20'
		fi
		say "地址: https://$DOMAIN$([ "$port" = 443 ] || echo ":$port")"
	else
		ip=$(curl -fsS -m 8 https://ipinfo.io/ip 2>/dev/null || hostname -I | awk '{print $1}')
		case $ip in *:*) ip="[$ip]" ;; esac
		say "地址: https://$ip:$PORT"
		say '用的是自签名证书,浏览器会警告一次,选“继续访问”就行。想要正式证书,就用 --domain 再装一次。'
	fi
	[ -z "${SHOW_PASSWORD:-}" ] || say "密码: $SHOW_PASSWORD   (只显示这一次)"
	say "别忘了在服务商后台放行 $port 端口。"
	if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
		say "这台机器开着 ufw,还要运行: sudo ufw allow $port/tcp${HTTP_PORT:+${DOMAIN:+ && sudo ufw allow 80/tcp}}"
	fi
	say ''
	say '打开后等 10 到 20 秒,Chrome 会自己出来;没人看 30 分钟后会自己关掉。'
	say '以后用这个命令: sudo voxl-small status | password | update | uninstall'
}

install_command() {
	if [ -f "$0" ] && grep -q '^# Turns a small server' "$0" 2>/dev/null; then
		[ "$(readlink -f "$0")" = /usr/local/bin/voxl-small ] || install -m 755 "$0" /usr/local/bin/voxl-small
	else
		curl -fsSL -o /usr/local/bin/voxl-small "$SCRIPT_URL" && chmod 755 /usr/local/bin/voxl-small
	fi
}

# --- commands ------------------------------------------------------------------------------

do_install() {
	check_system
	if [ -f "$ETC/env" ]; then
		say '这里已经装过,现在更新。'
		if [ -n "$DOMAIN" ]; then
			local new=$DOMAIN
			read_settings
			systemctl stop voxl-small-https voxl-small-voxl 2>/dev/null || true
			DOMAIN=$new
			choose_address
			[ -z "$DOMAIN" ] || install_caddy
			save_settings
		fi
		do_refresh
		show_address
		return
	fi
	for p in curl ss pgrep; do command -v $p >/dev/null || apt_install curl ca-certificates iproute2 procps; done
	find_old
	if [ ${#OLD_VOXL[@]} -gt 0 ]; then
		if [ -z "$MODE" ]; then
			say '这台机器上已经有 voxl 在运行:'
			for old in "${OLD_VOXL[@]}"; do say "  $(cut -d' ' -f2 <<<"$old")"; done
			say '  1) 只更新 voxl,桌面、密码和设置都不变'
			say '  2) 换成只开 Chrome:停用旧的 voxl 和它的桌面,更省内存'
			say '  3) 什么都不做'
			case $(ask '选哪个? [1/2/3] ' 3) in 1) MODE=update ;; 2) MODE=replace ;; *) say '什么都没改。'; exit 0 ;; esac
		fi
		if [ "$MODE" = update ]; then
			for old in "${OLD_VOXL[@]}"; do update_old "$old"; done
			return
		fi
		for old in "${OLD_VOXL[@]}"; do replace_old "$old"; done
	elif [ "$MODE" = update ]; then
		die '没有找到正在运行的旧版 voxl'
	fi

	if [ -z "$DOMAIN" ]; then
		DOMAIN=$(ask '有域名解析到这台服务器吗?有就输入域名,会自动申请证书;没有就直接回车: ' '')
	fi
	choose_address
	find_timezone
	choose_password

	step '安装 Chrome 和需要的软件,要几分钟'
	apt_install tigervnc-standalone-server openbox xauth pulseaudio libpulse0 fonts-noto-cjk \
		fonts-noto-color-emoji dbus ca-certificates curl openssl iproute2 procps util-linux
	install_chrome
	[ -z "$DOMAIN" ] || install_caddy
	step '安装 voxl'
	mkdir -p "$LIB"
	fetch_voxl "$LIB/voxl"
	step '调整系统设置'
	tune
	step '启动'
	free_display
	save_settings
	write_files
	sleeping_tabs
	install_command
	start_all
	show_address
}

# The newest voxl and services with the settings that are there.
do_refresh() {
	read_settings
	step '更新 voxl'
	fetch_voxl "$LIB/voxl.new"
	cp -p "$LIB/voxl" "$LIB/voxl.before"
	mv "$LIB/voxl.new" "$LIB/voxl"
	save_settings
	write_files
	sleeping_tabs
	install_command
	start_all
	say "更新好了。旧程序: $LIB/voxl.before"
}

do_update() {
	check_system
	[ -f "$ETC/env" ] || die '还没有安装'
	local new
	new=$(mktemp)
	if [ -n "${VOXL_BINARY:-}" ]; then cp "$0" "$new"; else curl -fsSL -o "$new" "$SCRIPT_URL" || die '下载失败'; fi
	bash "$new" _refresh
	rm -f "$new"
}

do_password() {
	check_system
	[ -f "$ETC/env" ] || die '还没有安装'
	choose_password
	[ -z "${SHOW_PASSWORD:-}" ] || say "新密码: $SHOW_PASSWORD   (只显示这一次)"
	systemctl restart voxl-small-voxl
	say '密码换好了,所有设备都要重新登录。'
}

do_status() {
	[ -f "$ETC/env" ] || die '还没有安装'
	read_settings
	local u
	for u in screen bus wm sound voxl browser ${DOMAIN:+https}; do
		printf '%-10s %s\n' "$u" "$(systemctl is-active "voxl-small-$u" || true)"
	done
	free -m | sed -n 1,3p
	journalctl -u voxl-small-voxl -n 5 --no-pager -o cat 2>/dev/null || true
}

do_uninstall() {
	check_system
	[ -f "$ETC/env" ] || die '还没有安装'
	agreed '卸载 voxl-small 吗?' || [ -n "$YES" ] || exit 0
	local line pkgs=()
	systemctl disable --now voxl-small.target voxl-small-https voxl-small-memory >/dev/null 2>&1 || true
	systemctl stop 'voxl-small-*.service' >/dev/null 2>&1 || true
	rm -f "$UNITS"/voxl-small.target "$UNITS"/voxl-small-*.service
	systemctl daemon-reload
	[ ! -f "$ETC/tabs" ] || rm -f "/opt/google/chrome/extensions/$(cat "$ETC/tabs").json"
	rm -f /etc/opt/chrome/policies/recommended/voxl-small.json
	rm -f /etc/sysctl.d/99-voxl-small-memory.conf /etc/sysctl.d/90-voxl-small-bbr.conf
	if [ -e /swapfile-voxl-small ]; then
		if swapoff /swapfile-voxl-small 2>/dev/null || ! grep -q '^/swapfile-voxl-small ' /proc/swaps; then
			sed -i '\#^/swapfile-voxl-small #d' /etc/fstab
			rm -f /swapfile-voxl-small
		else
			say '内存不够,swap 先留着: /swapfile-voxl-small'
		fi
	fi
	if [ -s "$ETC/packages" ] && agreed '安装时加的软件(包括 Chrome)也卸掉吗?'; then
		mapfile -t pkgs < <(sort -u "$ETC/packages" | while read -r p; do dpkg-query -W -f '${Package}\n' "$p" 2>/dev/null || true; done)
		# Only these: if something else came to need one of them, all of them stay.
		if [ ${#pkgs[@]} -gt 0 ]; then
			if [ "$(apt-get remove -s "${pkgs[@]}" 2>/dev/null | grep -c '^Remv')" -le ${#pkgs[@]} ]; then
				DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq "${pkgs[@]}" >/dev/null 2>&1 || say '有的软件没卸掉'
			else
				say '有别的软件也要用它们,没有卸。'
			fi
		fi
		rm -f /etc/apt/sources.list.d/voxl-small-caddy.list /etc/apt/keyrings/voxl-small-caddy.gpg
	fi
	if [ -s "$ETC/replaced" ]; then
		if agreed '恢复原来的 voxl 和桌面吗?'; then
			# The screen first: it was written down last.
			tac "$ETC/replaced" | while read -r line; do ctl "${line% *}" enable --now "${line#* }" || say "没能启动 ${line#* }"; done
		else
			say '原来的服务仍然停用着,要用时自己启用(用户 服务):'
			tac "$ETC/replaced"
		fi
	fi
	if agreed "Chrome 的登录和下载的文件也删掉吗?($STATE,删了找不回来)"; then
		userdel "$ACCOUNT" 2>/dev/null || true
		rm -rf "$STATE"
	fi
	rm -rf "$LIB" "$ETC" "$RUN" /var/lib/private/voxl-small-https /var/lib/voxl-small-https /usr/local/bin/voxl-small
	say '卸载好了。内存和网络设置重启后恢复原样。'
}

DOMAIN='' PORT=6991 URL=https://chatgpt.com/ TIMEZONE='' MODE='' COMMAND=install SHOW_PASSWORD=''
while [ $# -gt 0 ]; do
	case $1 in
	install | status | password | update | uninstall | _refresh) COMMAND=$1 ;;
	--domain) DOMAIN=${2:?} && shift ;;
	--port) PORT=${2:?} && shift ;;
	--url) URL=${2:?} && shift ;;
	--timezone) TIMEZONE=${2:?} && shift ;;
	--only-update) MODE=update ;;
	--replace) MODE=replace ;;
	--yes | -y) YES=1 ;;
	-h | --help | help) usage; exit 0 ;;
	*) usage >&2; exit 2 ;;
	esac
	shift
done
[[ $PORT =~ ^[0-9]+$ ]] || die "端口不对: $PORT"
case $COMMAND in
install) do_install ;;
_refresh) check_system; do_refresh ;;
*) "do_$COMMAND" ;;
esac
