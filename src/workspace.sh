#!/bin/bash
# A user service, separate from the encoder. Existing X sessions survive a
# streamer restart. No remote listener, shared clipboard manager or login secret.
set -eu
umask 077
export XDG_RUNTIME_DIR=$1 XDG_CONFIG_HOME=$2/config XDG_CACHE_HOME=$2/cache XDG_STATE_HOME=$2/state
export XDG_DATA_HOME=$2/data
export TMUX_TMPDIR=$1 CHROME_CONFIG_HOME=$2/config CHROME_USER_DATA_DIR=$2/config/google-chrome
export VOXL_WORKSPACE=${2##*/}
export DISPLAY=$3 XAUTHORITY=$1/Xauthority DBUS_SESSION_BUS_ADDRESS=unix:path=$1/bus
export PULSE_SERVER=unix:$1/pulse/native PULSE_RUNTIME_PATH=$1/pulse
export XDG_CURRENT_DESKTOP=XFCE DESKTOP_SESSION=xfce
unset SESSION_MANAGER WAYLAND_DISPLAY VOXL_PASSWORD SELKIES_BASIC_AUTH_PASSWORD VOXL_WT_BIND
mkdir -p "$XDG_CONFIG_HOME/xfce4" "$XDG_CACHE_HOME" "$XDG_STATE_HOME" "$PULSE_RUNTIME_PATH"
if [ ! -f "$XDG_CONFIG_HOME/xfce4/panel/default.xml" ]; then
 mkdir -p "$XDG_CONFIG_HOME/xfce4/panel"
 cp /etc/xdg/xfce4/panel/default.xml "$XDG_CONFIG_HOME/xfce4/panel/default.xml"
fi
# Main desktop shortcuts may pin XAUTHORITY or the primary Snap profile.
mkdir -p "$2/Desktop" "$XDG_DATA_HOME/applications"
if [ ! -f "$XDG_CONFIG_HOME/user-dirs.dirs" ];then
 printf 'XDG_DOWNLOAD_DIR="%s"\nXDG_DESKTOP_DIR="%s/Desktop"\n' "$4" "$2" >"$XDG_CONFIG_HOME/user-dirs.dirs"
fi
if [ -x /usr/bin/google-chrome-stable ] && [ ! -e "$2/Desktop/google-chrome.desktop" ]; then
 cat > "$2/Desktop/google-chrome.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Google Chrome
Icon=google-chrome
Exec=/usr/bin/google-chrome-stable --no-first-run %U
EOF
 chmod 700 "$2/Desktop/google-chrome.desktop"
fi
rm -f "$1/ready" "$1/bus" "$1/pulse/native" "$1/mic"
touch "$XAUTHORITY"
xauth -f "$XAUTHORITY" add "$DISPLAY" . "$(mcookie)"
Xvfb "$DISPLAY" -screen 0 1920x1920x24 -noreset -nolisten tcp -auth "$XAUTHORITY" &
xpid=$!
dbus-daemon --session --nofork --address="$DBUS_SESSION_BUS_ADDRESS" &
bus=$!
for i in {1..80}; do
 if xrandr >/dev/null 2>&1 && [ -S "$1/bus" ]; then break; fi
 sleep .1
done
kill -0 "$xpid" "$bus"
xrandr --newmode desk 150 1920 1952 1984 2100 958 962 966 1000
xrandr --addmode screen desk
xrandr --output screen --mode desk
xset s off
if command -v pulseaudio >/dev/null; then
 pulseaudio -n --daemonize=no --exit-idle-time=-1 --disable-shm --use-pid-file=no \
  -L "module-native-protocol-unix socket=$1/pulse/native" \
  -L "module-null-sink sink_name=output" \
  -L "module-pipe-source source_name=voxl_mic file=$1/mic format=s16le rate=48000 channels=1" &
fi
xfconf-query -c xfwm4 -p /general/workspace_count -n -t int -s 1
xfconf-query -c xfwm4 -p /general/use_compositing -n -t bool -s false
xfwm4 --compositor=off &
wm=$!
xfsettingsd --no-daemon &
xfdesktop &
xfce4-panel &
for i in {1..80}; do
 if xprop -root _NET_SUPPORTING_WM_CHECK |grep -q 'window id'; then break; fi
 sleep .1
done
kill -0 "$xpid" "$wm"
touch "$1/ready"
wait -n "$xpid" "$bus" "$wm"
