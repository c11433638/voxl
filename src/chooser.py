"""Activate only the verified GTK location entry, via the desktop accessibility bus."""
import json
import time
import signal
import sys

signal.alarm(4)
import dbus

ACCESS = "org.a11y.atspi."
ROOT = "/org/a11y/atspi/accessible/root"
ACTIVE, FOCUSED, SHOWING = 1, 12, 25


def call(node, interface, method, *args):
    return node.get_dbus_method(method, ACCESS + interface)(*args, timeout=1)


def state(node, bit):
    return call(node, "Accessible", "GetState")[0] & (1 << bit)


def children(node):
    for name, path in call(node, "Accessible", "GetChildren"):
        yield bus.get_object(name, path, introspect=False)


def role(node):
    return call(node, "Accessible", "GetRoleName")


def find(node, wanted, depth):
    if depth <= 0:
        return
    for child in children(node):
        kind = role(child)
        if kind == wanted:
            yield child
        # Avoid enumerating files or walking the sidebar.
        elif kind in ("panel", "filler", "split pane", "scroll pane", "viewport"):
            yield from find(child, wanted, depth - 1)


def save_entry(dialog, widget, path):
    # The save-name entry is above the file list. Never target a search,
    # rename or location entry deeper inside the chooser.
    entry, = (n for n in find(widget, "text", 3) if state(n, SHOWING))
    name = call(entry, "Text", "GetText", 0, -1)
    if not path:
        print(json.dumps(str(name)), flush=True)
        return True
    if name != sys.argv[5] or not state(entry, FOCUSED):
        return False
    return activate(dialog, entry, path)


def activate(dialog, entry, path):
    if not call(entry, "EditableText", "SetTextContents", path):
        return False
    print("ready", flush=True)
    if sys.stdin.readline() != "open\n":
        return False
    return (state(dialog, ACTIVE) and state(entry, FOCUSED)
            and call(entry, "Text", "GetText", 0, -1) == path
            and call(entry, "Action", "DoAction", 0))


def main(pid, title, path):
    registry = bus.get_object("org.a11y.atspi.Registry", ROOT, introspect=False)
    daemon = bus.get_object("org.freedesktop.DBus", "/org/freedesktop/DBus", introspect=False)
    for name, root in call(registry, "Accessible", "GetChildren"):
        if daemon.GetConnectionUnixProcessID(name, dbus_interface="org.freedesktop.DBus") != pid:
            continue
        app = bus.get_object(name, root, introspect=False)
        for dialog in children(app):
            if role(dialog) != "file chooser" or not state(dialog, ACTIVE):
                continue
            if dialog.Get(ACCESS + "Accessible", "Name", dbus_interface="org.freedesktop.DBus.Properties") != title:
                continue
            widget, = find(dialog, "file chooser", 4)
            if len(sys.argv) > 4:
                return save_entry(dialog, widget, path)
            # GTK's Show Location action exposes a single focused path entry.
            if not call(widget, "Action", "DoAction", 0):
                return False
            time.sleep(0.15)
            entry, = (n for n in find(widget, "text", 12)
                      if state(n, SHOWING) and state(n, FOCUSED))
            return activate(dialog, entry, path)
    return False


address = dbus.SessionBus().get_object("org.a11y.Bus", "/org/a11y/bus").GetAddress(
    dbus_interface="org.a11y.Bus")
bus = dbus.bus.BusConnection(address)
sys.exit(0 if main(int(sys.argv[1]), sys.argv[2], sys.argv[3]) else 1)
