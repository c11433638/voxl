//! The desktop's media player as browsers and others offer it on the session's bus (MPRIS):
//! how long a video is, where it is, and moving in it. Talks to it through busctl.

use serde_json::Value;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::process::Command;

const PLAYER: &str = "org.mpris.MediaPlayer2.Player";
const OBJECT: &str = "/org/mpris/MediaPlayer2";
/// How long a video may take to go on somewhere else.
const MOVED: Duration = Duration::from_secs(8);

#[derive(Clone)]
pub struct Media {
    /// Its name on the bus.
    name: String,
}

/// Seconds, as all times here.
#[derive(Clone, Debug, PartialEq)]
pub struct Now {
    pub playing: bool,
    pub movable: bool,
    /// 0 when it isn't known, as for live streams.
    pub length: f64,
    pub position: f64,
    track: String,
}

/// The one that plays, if one can move in it.
pub async fn playing() -> Option<(Media, Now)> {
    let bus = "org.freedesktop.DBus";
    let names = call(&[bus, "/org/freedesktop/DBus", bus, "ListNames"]).await?;
    for name in names[0].as_array()? {
        let Some(name) = name.as_str().filter(|n| n.starts_with("org.mpris.")) else {
            continue;
        };
        let media = Media { name: name.into() };
        if let Some(now) = media.now().await {
            if now.playing && now.movable && now.length > 0.0 {
                return Some((media, now));
            }
        }
    }
    None
}

impl Media {
    pub async fn now(&self) -> Option<Now> {
        let all = "org.freedesktop.DBus.Properties";
        parse(&call(&[&self.name, OBJECT, all, "GetAll", "s", PLAYER]).await?)
    }

    /// Plays on from `to`. Returns once it does.
    pub async fn play_from(&self, to: f64) {
        let Some(now) = self.now().await else {
            return;
        };
        let place = format!("{:.0}", to * 1e6);
        self.tell(&["SetPosition", "ox", &now.track, &place]).await;
        if !now.playing {
            self.tell(&["Play"]).await;
        }
        let since = Instant::now();
        while since.elapsed() < MOVED {
            // It is there at once, but stands still until there is something to show.
            if let Some(now) = self.now().await {
                if now.playing && (to + 0.05..to + 5.0).contains(&now.position) {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    }

    pub async fn pause(&self) {
        self.tell(&["Pause"]).await;
    }

    async fn tell(&self, what: &[&str]) {
        let _ = call(&[&[self.name.as_str(), OBJECT, PLAYER], what].concat()).await;
    }
}

/// Calls a method on the bus; its answers.
async fn call(what: &[&str]) -> Option<Value> {
    let out = Command::new("busctl")
        .args(["--user", "--json=short", "--timeout=2", "call"])
        .args(what)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    if out.stdout.is_empty() {
        return None;
    }
    let mut answer: Value = serde_json::from_slice(&out.stdout).ok()?;
    Some(answer["data"].take())
}

fn parse(answer: &Value) -> Option<Now> {
    let of = |v: &Value, name: &str| v[name]["data"].clone();
    let all = &answer[0];
    let about = of(all, "Metadata");
    let seconds = |v: Value| v.as_f64().unwrap_or(0.0) / 1e6;
    Some(Now {
        playing: of(all, "PlaybackStatus").as_str()? == "Playing",
        movable: of(all, "CanSeek").as_bool().unwrap_or(false),
        length: seconds(of(&about, "mpris:length")),
        position: seconds(of(all, "Position")),
        track: of(&about, "mpris:trackid")
            .as_str()
            .unwrap_or("/")
            .to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_a_browser_answers() {
        let now = |text: &str| parse(&serde_json::from_str::<Value>(text).unwrap()["data"]);
        let playing = r#"{"type":"a{sv}","data":[{"CanSeek":{"type":"b","data":true},"Metadata":{"type":"a{sv}","data":{"mpris:length":{"type":"x","data":600000000},"mpris:trackid":{"type":"o","data":"/a/b"}}},"PlaybackStatus":{"type":"s","data":"Playing"},"Position":{"type":"x","data":1500000}}]}"#;
        assert_eq!(
            now(playing),
            Some(Now {
                playing: true,
                movable: true,
                length: 600.0,
                position: 1.5,
                track: "/a/b".into(),
            })
        );
        let nothing = r#"{"data":[{"PlaybackStatus":{"type":"s","data":"Stopped"}}]}"#;
        assert_eq!(
            now(nothing).map(|n| (n.playing, n.length)),
            Some((false, 0.0))
        );
        assert_eq!(now(r#"{"data":[{}]}"#), None);
    }
}
