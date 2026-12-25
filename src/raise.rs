//! Brings the window of a program to the front: the one a notification came from, when it
//! is tapped on a phone (push.rs).

use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    AtomEnum, ClientMessageEvent, ConnectionExt as _, EventMask, Window,
};
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

/// What is known of the program.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Program {
    /// Its process, then that one's parent and so on: a command's window is its terminal.
    pub pids: Vec<u32>,
    /// Names it goes by, in lower case.
    pub names: Vec<String>,
}

/// A process and those it was started from.
pub fn with_parents(pid: u32) -> Vec<u32> {
    let mut pids = Vec::new();
    let mut next = Some(pid);
    while let Some(pid) = next.filter(|&p| p > 1 && pids.len() < 20) {
        pids.push(pid);
        // "pid (name) state parent ...", where the name can contain anything.
        next = std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .ok()
            .and_then(|s| {
                let (_, rest) = s.rsplit_once(')')?;
                rest.split_whitespace().nth(1)?.parse().ok()
            });
    }
    pids
}

/// The best match among windows, which come topmost first: the closest process, or else
/// the name.
fn pick(windows: &[(Window, Option<u32>, String)], program: &Program) -> Option<Window> {
    let by_pid = program
        .pids
        .iter()
        .find_map(|&pid| windows.iter().find(|w| w.1 == Some(pid)));
    let by_name = || {
        windows.iter().find(|w| {
            let mut classes = w.2.split('\0').filter(|c| !c.is_empty());
            classes.any(|c| program.names.iter().any(|n| n == c))
        })
    };
    by_pid.or_else(by_name).map(|w| w.0)
}

/// Says whether there was a window.
pub fn raise(display: Option<&str>, program: &Program) -> Result<bool, String> {
    let (conn, screen) = RustConnection::connect(display).map_err(|e| e.to_string())?;
    let root = conn.setup().roots[screen].root;
    let atom = |name: &str| -> Result<u32, String> {
        let cookie = conn
            .intern_atom(false, name.as_bytes())
            .map_err(|e| e.to_string())?;
        Ok(cookie.reply().map_err(|e| e.to_string())?.atom)
    };
    let get = |w: Window, property: u32| {
        let cookie = conn.get_property(false, w, property, AtomEnum::ANY, 0, 4096);
        cookie.ok().and_then(|c| c.reply().ok())
    };
    let (list, pid) = (atom("_NET_CLIENT_LIST_STACKING")?, atom("_NET_WM_PID")?);
    let mut windows: Vec<_> = get(root, list)
        .and_then(|r| r.value32().map(|v| v.collect::<Vec<Window>>()))
        .unwrap_or_default()
        .into_iter()
        .map(|w| {
            let pid = get(w, pid).and_then(|r| r.value32().and_then(|mut v| v.next()));
            let class = get(w, AtomEnum::WM_CLASS.into()).map_or(Vec::new(), |r| r.value);
            (w, pid, String::from_utf8_lossy(&class).to_lowercase())
        })
        .collect();
    windows.reverse();
    let Some(window) = pick(&windows, program) else {
        return Ok(false);
    };
    // 2: on behalf of the user, so the window manager does it without asking.
    let data = [2, x11rb::CURRENT_TIME, 0, 0, 0];
    let event = ClientMessageEvent::new(32, window, atom("_NET_ACTIVE_WINDOW")?, data);
    let mask = EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY;
    conn.send_event(false, root, mask, event)
        .map_err(|e| e.to_string())?;
    conn.sync().map_err(|e| e.to_string())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_closest() {
        let window = |id, pid, class: &str| (id, pid, class.to_string());
        let windows = [
            window(1, Some(10), "xterm\0xterm\0"),
            window(2, Some(20), "chromium\0chromium\0"),
            window(3, Some(20), "chromium\0chromium\0"),
            window(4, None, "mousepad\0mousepad\0"),
        ];
        let program = |pids: &[u32], names: &[&str]| Program {
            pids: pids.to_vec(),
            names: names.iter().map(|n| n.to_string()).collect(),
        };
        assert_eq!(pick(&windows, &program(&[20, 10], &[])), Some(2));
        assert_eq!(pick(&windows, &program(&[30, 10], &["mousepad"])), Some(1));
        assert_eq!(pick(&windows, &program(&[30], &["mousepad"])), Some(4));
        assert_eq!(pick(&windows, &program(&[30], &["pad"])), None);
        assert_eq!(with_parents(std::process::id())[0], std::process::id());
        assert!(with_parents(std::process::id()).len() > 1);
    }
}
