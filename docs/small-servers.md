# Small servers: one or two cores, 1 or 2 GB

[中文](#中文)

voxl itself needs little: nothing measurable while the screen is still, and 20 to 40 MB of
its own memory. The desktop and above all the browser need the rest, so on a small server
voxl stays out of their way.

**The small mode** starts by itself with up to 2 cores or 2 GB of memory. It can be changed
in the settings (画面和声音 → 小机器模式) or with `--small=true` and `--small=false`. It

- encodes with quicker settings, on one thread,
- sends at most 24 frames per second (the settings still allow more),
- and sends fewer while a picture takes long to make, as when a browser wants the CPU too.
  What follows a key or a click still comes at once.

Measured at 1280x720 with voxl, the desktop and the program shown all on one core of a
2.1 GHz Xeon, at up to 30 frames per second without the mode: with a film voxl took 20% of
the core instead of 30%, with scrolling text 16% instead of 21%. A picture takes about a
fifth more data, but there are fewer of them.

## One command

For a server that should show a browser and nothing else, on Ubuntu 22.04 and later or Debian 12
and later (Debian hasn't been tried yet), x86_64 or aarch64:

```sh
curl -fsSL https://raw.githubusercontent.com/c11433638/voxl/main/scripts/small-server.sh -o voxl-small.sh
sudo bash voxl-small.sh
```

It asks for a domain (then HTTPS gets a real certificate; ports 80 and 443 have to be open) and a
password, and sets up voxl, Chrome, sound and a screen that nobody sees, without a desktop. Nothing
is compiled: the program is [built by GitHub](../.github/workflows/linux.yml) for both kinds of
processors. With 1 GB of memory:

- Chrome opens when somebody signs in and closes after half an hour without anybody; the tabs come
  back.
- The tab on the screen and the last two before it stay awake, the others sleep after a minute. A
  click loads them again; text that wasn't sent may be gone. Pinned tabs and tabs with sound stay
  awake.
- With up to 2 GB, swap is compressed in memory (zswap) and added if there is none.

`sudo voxl-small status`, `password`, `update` and `uninstall` do the rest. Uninstalling takes back
what was changed and asks about Chrome, its sign-ins and the files.

**On a server that runs an older voxl**, on TigerVNC for example, it asks first:

1. Only update voxl. The desktop, the password and the settings stay; the old program is kept
   beside the new one and comes back by itself if the new one doesn't start.
2. Show only Chrome. The old voxl and its screen are switched off, not removed. Save what is open
   there first. Uninstalling can switch them on again.

## By hand

What helps with a setup of your own:

- A desktop of 1280x720. Twice the pixels cost about twice the CPU.
- A light desktop (a window manager such as Openbox, or Xfce without its compositor).
- Swap, if there is none, so that a browser tab too many doesn't end programs:

  ```sh
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
  sudo mkswap /swapfile && sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
  ```

- If voxl runs as a systemd service, a larger share of a busy CPU: `CPUWeight=400` under
  `[Service]` (the default is 100), then `systemctl --user daemon-reload` and a restart.
- Don't compile voxl there: that takes over 1 GB of memory. The
  [release "linux"](https://github.com/c11433638/voxl/releases/tag/linux) has the programs of the
  one command above; they need libpulse0 and nothing else. `scripts/portable.sh` builds them.

## 中文

voxl 自己占得很少：画面不动时几乎不用 CPU，自身内存 20～40 MB。真正吃资源的是桌面，尤其是浏览器。
所以在小机器上，voxl 会尽量让着它们。

**小机器模式**：不超过 2 核或 2 GB 内存时自动打开。也可以在设置里改（画面和声音 → 小机器模式），
或者用 `--small=true`、`--small=false`。打开以后：

- 用更快的编码设置，只用一个线程；
- 最多每秒 24 帧（设置里仍可以调高）；
- 一帧要花很久时（比如浏览器也在抢 CPU），自动再降帧数。按键和点击之后的画面还是马上发出。

实测：1280x720，voxl、桌面和播放的程序全挤在一个 2.1 GHz 的核上，不开时最多 30 帧。放视频时，voxl 占这个核
从 30% 降到 20%；滚动文字从 21% 降到 16%。每一帧的数据多两成左右，但帧数也少了。

## 一条命令装好

适合只想开一个浏览器的小鸡。支持 Ubuntu 22.04 以上、Debian 12 以上（Debian 还没实测），x86 和 ARM 都行：

```sh
curl -fsSL https://raw.githubusercontent.com/c11433638/voxl/main/scripts/small-server.sh -o voxl-small.sh
sudo bash voxl-small.sh
```

它会问域名和密码，然后装好 voxl、Chrome、声音和一个看不见的屏幕，不装桌面。填了域名就自动申请正式的 HTTPS
证书，要先放行 80 和 443 端口。不用在小鸡上编译，程序是 GitHub 编译好的。为了适应 1 GB 内存：

- 有人登录时才打开 Chrome，半小时没人看就关掉，下次标签会恢复。
- 正在看的标签和之前看过的 2 个保持打开，其他的 1 分钟后休眠。点一下会重新加载，没发出去的文字可能会丢。
  固定的标签和正在放声音的标签不休眠。
- 内存不超过 2 GB 时，打开内存压缩（zswap）；没有 swap 就加上。

以后用 `sudo voxl-small status`、`password`、`update`、`uninstall` 查看状态、换密码、更新、卸载。
卸载会把改过的设置还原，Chrome、登录和文件删不删会先问。

**已经有旧版 voxl（比如用 TigerVNC）的服务器**，它会先问：

1. 只更新 voxl。桌面、密码和设置都不变，旧程序留着备份；新的启动不了就自动换回旧的。
2. 换成只开 Chrome。旧的 voxl 和它的屏幕会停用，但不删除。里面开着的东西要先保存。卸载时可以恢复。

## 自己动手

自己装的话，还可以这样省：

- 桌面用 1280x720。像素多一倍，CPU 大约也多一倍。
- 用轻量桌面（比如 Openbox，或者关掉合成器的 Xfce）。
- 没有 swap 就加上，免得多开一个网页就有程序被系统关掉，命令见上面。
- voxl 是 systemd 服务的话，在 `[Service]` 下加一行 `CPUWeight=400`（默认 100），CPU 紧张时它分得更多。
  然后运行 `systemctl --user daemon-reload` 并重启 voxl。
- 不要在小机器上编译，编译要 1 GB 以上的内存。直接下载
  [编译好的程序](https://github.com/c11433638/voxl/releases/tag/linux)，只需要另外装 libpulse0。
