# Desktop icons of snap programs and web apps do nothing

[中文](#中文)

**What you see.** On a VNC desktop, clicking the icon of a snap program (Chromium on Ubuntu)
or of a web app installed from it (X, Gemini, …) does nothing. It works only while the
browser is already open. The VNC server's log (`~/.vnc/*.log`) says:

```
Authorization required, but no authorization protocol specified
Missing X server or $DISPLAY
The platform failed to initialize.  Exiting.
```

**Why.** The display asks every program for the key in `~/.Xauthority`. Snaps have a home
directory of their own and don't find that file unless `XAUTHORITY` names it. A normal login
takes care of this, but a start script given to the VNC server (`~/.vnc/xstartup` or
`-xstartup`) that runs the desktop directly, as with `exec startxfce4`, skips that part.

**Fix it now**, without a restart. Run this as the desktop's user, with its display:

```sh
DISPLAY=:1 XAUTHORITY=~/.Xauthority xhost "+si:localuser:$(id -un)"
```

**Fix it for good.** Put this into the start script, above the line that starts the desktop:

```sh
export XAUTHORITY="${XAUTHORITY:-$HOME/.Xauthority}"
xhost "+si:localuser:$(id -un)" >/dev/null 2>&1 || true
```

`xhost` is in the package `x11-xserver-utils`. With `DISPLAY` and `XAUTHORITY` set as above,
plain `xhost` should now list `SI:localuser:` and your user name. Web apps installed later
work, too; their icons need no change.

This lets in only programs of the same user on the same machine, which could read the key
anyway. Don't use `xhost +`: it lets in everyone who can reach the display.

Programs started from voxl's own list on a phone don't need this: voxl gives them the key.

## 中文

**现象。** 在 VNC 桌面上，点 snap 程序（比如 Ubuntu 上的 Chromium）的图标，或者用它安装的网页版应用（X、Gemini 等）的图标，没有任何反应；只有浏览器已经开着时才能打开。VNC 的日志（`~/.vnc/*.log`）里有上面那三行报错。

**原因。** 程序要打开窗口，得先出示 `~/.Xauthority` 里的密钥。snap 程序有自己单独的主目录，如果环境变量 `XAUTHORITY` 没有指明位置，它就找不到这个文件。正常登录桌面时系统会处理好；但如果 VNC 用的是自己写的启动脚本（`~/.vnc/xstartup` 或 `-xstartup` 指定的），并且直接 `exec startxfce4`，就跳过了这一步。

**马上修好**，不用重启。用桌面所属的用户运行，`:1` 换成你的显示编号：

```sh
DISPLAY=:1 XAUTHORITY=~/.Xauthority xhost "+si:localuser:$(id -un)"
```

**以后都有效。** 把下面两行加进启动脚本，放在启动桌面的那一行之前：

```sh
export XAUTHORITY="${XAUTHORITY:-$HOME/.Xauthority}"
xhost "+si:localuser:$(id -un)" >/dev/null 2>&1 || true
```

`xhost` 在软件包 `x11-xserver-utils` 里。像上面那样带上 `DISPLAY` 和 `XAUTHORITY`，单独运行 `xhost`，能看到 `SI:localuser:` 加你的用户名，就说明生效了。以后新装的网页版应用也能直接打开，不用改图标。

这样只放行同一台机器上同一个用户的程序，它们本来就能读到密钥。不要用 `xhost +`，那会放行所有能连上这个显示的人。

在手机上从 voxl 的程序列表启动的程序不受影响，voxl 会把密钥交给它们。
