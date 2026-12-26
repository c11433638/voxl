//! A video as the desktop's browser gets it from the website (browser.rs), for a phone's
//! player (watch.rs).
//!
//! A playlist (HLS) is passed on, with names of ours for the addresses in it. Of a file,
//! ffmpeg makes the pieces that the player asks for: phones play files only once they have
//! enough of them to be sure, which takes long over a slow connection. The same goes for a
//! video that a page puts together from pieces of its own.

use crate::browser::{asked, Browser, Video};
use axum::body::Bytes;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use parking_lot::Mutex;
use std::collections::VecDeque;
use std::sync::Arc;
use tokio::sync::OnceCell;

pub const HLS: &str = "application/vnd.apple.mpegurl";
/// Of the quality that a phone begins with; it goes on to what its connection allows.
const BEGIN_BITS: u32 = 1_500_000;
/// Phones begin with the least that there is, which should be fit to look at.
const LEAST_BITS: u32 = 700_000;
/// How much of what was read is kept.
const READ: usize = 40;
/// The most that a file's pieces take (kbit/s), that small ones take, and their longest side.
const MOST: u32 = 2200;
const SMALL: u32 = 600;
const LONG: u32 = 1280;

pub struct Original {
    pub browser: Arc<Browser>,
    pub video: Video,
    url: String,
    /// What the player may ask for: the addresses in the playlists it got.
    links: Mutex<Vec<String>>,
    /// What was read lately, or is being read, by its address and place there.
    read: Mutex<VecDeque<(String, Arc<OnceCell<Got>>)>>,
}

/// Part of a file, or all of it.
#[derive(Clone)]
struct Got {
    kind: Option<String>,
    size: u64,
    data: Bytes,
}

impl Original {
    pub async fn find(browser: &Arc<Browser>) -> Option<Self> {
        let video = browser.video().await?;
        if video.kind == "none" {
            let why = video.why.unwrap_or_default();
            log::info!("the browser has a video that can't be passed on: {why}");
            return None;
        }
        Some(Self {
            browser: browser.clone(),
            links: Mutex::default(),
            read: Mutex::default(),
            url: video.url.clone().unwrap_or_default(),
            video,
        })
    }

    pub fn is_list(&self) -> bool {
        self.video.kind == "list"
    }

    pub fn is_file(&self) -> bool {
        self.video.kind == "file"
    }

    /// An address of the file for ffmpeg, which works until something else is lent; and its
    /// size.
    pub async fn file(&self) -> Result<(String, u64), String> {
        let first = self.browser.part(&self.url, 0, 1).await?;
        Ok((self.browser.lend_file(&self.url, first.size), first.size))
    }

    async fn read(&self, url: &str, part: Option<(u64, u64)>) -> Result<Got, String> {
        let name = format!("{url} {part:?}");
        let cell = {
            let mut read = self.read.lock();
            match read.iter().find(|(n, _)| *n == name) {
                Some((_, cell)) => cell.clone(),
                None => {
                    let cell = Arc::new(OnceCell::new());
                    read.push_back((name, cell.clone()));
                    if read.len() > READ {
                        read.pop_front();
                    }
                    cell
                }
            }
        };
        let got = cell.get_or_try_init(|| async {
            let part = match part {
                Some((from, to)) => self.browser.part(url, from, to).await?,
                None => self.browser.read(url, None).await?,
            };
            Ok::<_, String>(Got {
                kind: part.kind,
                size: part.size,
                data: part.data.into(),
            })
        });
        got.await.cloned()
    }

    /// Reads what the player will ask for first, while it still asks for the lists: a round
    /// trip for each, to the phone and to the website, takes long.
    pub async fn prepare(self: Arc<Self>) {
        let Ok(list) = self.text(&self.url).await else {
            return;
        };
        let list = begin_well(&fit(&list));
        let mut all: Vec<String> = links(&list)
            .into_iter()
            .filter(|(tag, _)| tag.starts_with("#EXT-X-MEDIA:"))
            .map(|(_, link)| join(&self.url, link))
            .collect();
        let first = links(&list)
            .into_iter()
            .find(|(tag, _)| tag.starts_with("#EXT-X-STREAM-INF"));
        all.extend(first.map(|(_, link)| join(&self.url, link)));
        if all.is_empty() {
            all.push(self.url.clone());
        }
        let me = &*self;
        let each = all.iter().map(|url| async move {
            let Ok(list) = me.text(url).await else {
                return;
            };
            let first = beginning(&list);
            let read = first
                .into_iter()
                .map(|link| async move { me.read(&join(url, link), None).await });
            futures_util::future::join_all(read).await;
        });
        futures_util::future::join_all(each).await;
    }

    async fn text(&self, url: &str) -> Result<String, String> {
        let got = self.read(url, None).await?;
        let list = String::from_utf8(got.data.to_vec()).map_err(|e| e.to_string())?;
        if !list.starts_with("#EXTM3U") {
            return Err("not a playlist".into());
        }
        Ok(list)
    }

    pub async fn list(&self) -> Result<Vec<u8>, String> {
        let start = "#EXT-X-START:TIME-OFFSET=0\n";
        let list = begin_well(&fit(&self.playlist(&self.url).await?));
        let (first, rest) = list.split_once('\n').ok_or("an empty playlist")?;
        Ok(format!("{first}\n{start}{rest}").into_bytes())
    }

    /// A playlist with the player's names for what is in it.
    async fn playlist(&self, url: &str) -> Result<String, String> {
        let list = self.text(url).await?;
        Ok(rename(&list, |link| self.name(join(url, link))))
    }

    /// What the player calls an address: a number, and the ending, which some go by.
    fn name(&self, url: String) -> String {
        let path = url.split(['?', '#']).next().unwrap_or_default();
        let end = path.rsplit_once('.').map_or("", |(_, e)| e);
        let plain = end.len() <= 5 && end.bytes().all(|b| b.is_ascii_alphanumeric());
        let end = if plain { end } else { "" }.to_string();
        let mut links = self.links.lock();
        let n = links.iter().position(|l| *l == url).unwrap_or_else(|| {
            links.push(url);
            links.len() - 1
        });
        format!("{n}.{end}")
    }

    /// What a playlist names, for the player.
    pub async fn answer(&self, name: &str, headers: &HeaderMap) -> Result<Response, String> {
        let n = name.split('.').next().and_then(|n| n.parse::<usize>().ok());
        let link = n.and_then(|n| self.links.lock().get(n).cloned());
        let Some(url) = link else {
            return Ok(StatusCode::NOT_FOUND.into_response());
        };
        if name.ends_with(".m3u8") {
            let list = self.playlist(&url).await?.into_bytes();
            return Ok(crate::page::fresh(HLS, headers, list));
        }
        // Some playlists name parts of one file.
        let range = asked(headers);
        let part = match range {
            Some((from, Some(to))) => self.read(&url, Some((from, to))).await?,
            _ => self.read(&url, None).await?,
        };
        let kind = part.kind.unwrap_or("video/mp4".into());
        let head = [
            (header::CONTENT_TYPE, kind),
            (header::CACHE_CONTROL, "no-store".into()),
        ];
        if let Some((from, Some(_))) = range {
            let last = from + (part.data.len() as u64).max(1) - 1;
            let of = format!("bytes {from}-{last}/{}", part.size);
            let of = [(header::CONTENT_RANGE, of)];
            return Ok((StatusCode::PARTIAL_CONTENT, head, of, part.data).into_response());
        }
        Ok((head, part.data).into_response())
    }
}

/// Where ffmpeg gets a video from, by its address.
pub enum Input<'a> {
    File(&'a str),
    /// Pictures and maybe sound that come from about the right time on.
    Tracks(&'a str, bool),
}

/// What ffmpeg does to make a video's pieces of `piece` seconds each, from number `at` on.
/// If not 0, only `coarse` ones, and small: a phone's connection is slow at first. They go to
/// numbered files. If only one is wanted, it goes to ffmpeg's output and is even smaller.
pub fn arguments(input: &Input, at: u32, piece: u32, coarse: u32, one: bool) -> Vec<String> {
    let from = at * piece;
    let mut args = Vec::new();
    let mut add = |words: &str| args.extend(words.split(' ').map(str::to_string));
    add("-nostdin -hide_banner -loglevel warning");
    // Tracks keep their own times, as each begins at another one.
    // Never larger than it is, unless that may change.
    let (begin, wide, high) = match input {
        Input::File(address) => {
            add("-reconnect 1 -reconnect_delay_max 4 -rw_timeout 30000000");
            add(&format!("-ss {from} -i {address} -map 0:v:0 -map 0:a:0?"));
            let most = |side| format!("min({LONG}\\,{side})");
            (0, most("iw"), most("ih"))
        }
        Input::Tracks(address, sound) => {
            add("-copyts");
            add(&format!("-seekable 0 -f mp4 -i {address}/0"));
            if *sound {
                add(&format!("-seekable 0 -f mp4 -i {address}/1"));
                add("-map 0:v:0 -map 1:a:0");
            } else {
                add("-map 0:v:0 -map 0:a:0?");
            }
            (from, LONG.to_string(), LONG.to_string())
        }
    };
    // The sound ends a little earlier: its last bit is filled up.
    let (end, aend) = match coarse * piece {
        0 => (String::new(), String::new()),
        long => (
            format!(":end={}", begin + long),
            format!(":end={}.97", begin + long - 1),
        ),
    };
    add("-sn -dn -c:a aac -b:a 128k -ac 2 -ar 48000");
    add(&format!(
        "-af atrim=start={begin}{aend},aresample=async=1000"
    ));
    // The encoder begins with a little silence, from before the first picture: that would
    // overlap the end of the piece before, which some players give up on.
    add("-bsf:a noise=drop=lt(n\\,1)");
    // Commas part the filters, so they are escaped.
    add(&format!(
        "-vf trim=start={begin}{end},scale={wide}:{high}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear:out_color_matrix=bt709:out_range=tv"
    ));
    add("-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv");
    add("-c:v libx264 -preset superfast -profile:v high -pix_fmt yuv420p -fpsmax 30");
    add(if one { "-crf 38" } else { "-crf 22" });
    if coarse > 0 {
        add(&format!("-maxrate {SMALL}k -bufsize {SMALL}k"));
    } else {
        add(&format!("-maxrate {MOST}k -bufsize {}k", MOST * 2));
    }
    // Pieces begin at these pictures and at no others. The time here is since the first one.
    add(&format!(
        "-g 1000 -sc_threshold 0 -force_key_frames expr:gte(t,n_forced*{piece})"
    ));
    add(&format!(
        "-avoid_negative_ts disabled -output_ts_offset {}",
        from - begin
    ));
    if one {
        add(&format!("-t {piece} -f mpegts -"));
    } else {
        add(&format!(
            "-f hls -hls_time 1 -start_number {at} -hls_list_size 1"
        ));
        add("-hls_flags temp_file -hls_segment_options avoid_negative_ts=disabled");
        add("-hls_segment_filename %d.ts made.m3u8");
    }
    args
}

/// The bits per second of the quality that this line of a playlist tells of.
fn bits(line: &str) -> Option<u32> {
    let all = line.strip_prefix("#EXT-X-STREAM-INF:")?;
    let of = all.split(',').find_map(|a| a.strip_prefix("BANDWIDTH="))?;
    of.parse().ok()
}

/// A playlist of several qualities without those that are poor, if there is a better one that
/// a slow connection can do.
fn fit(list: &str) -> String {
    let good = |b: &u32| (LEAST_BITS..=BEGIN_BITS).contains(b);
    if !list.lines().filter_map(bits).any(|b| good(&b)) {
        return list.into();
    }
    let mut poor = false;
    let mut out = String::with_capacity(list.len());
    for line in list.lines() {
        if let Some(b) = bits(line) {
            poor = b < LEAST_BITS;
        }
        if !poor {
            out += line;
            out.push('\n');
        }
        // The address is what ends it.
        poor &= line.starts_with('#');
    }
    out
}

/// A playlist of several qualities with a good one at the top, as iPhones begin with that:
/// the best one within BEGIN_BITS.
fn begin_well(list: &str) -> String {
    let lines: Vec<&str> = list.lines().collect();
    let streams = || {
        lines
            .iter()
            .enumerate()
            .filter_map(|(i, l)| Some((i, bits(l)?)))
    };
    let best = streams()
        .filter(|(_, b)| *b <= BEGIN_BITS)
        .max_by_key(|(_, b)| *b);
    let (Some((first, _)), Some((best, _))) = (streams().next(), best) else {
        return list.into();
    };
    let mut sorted = lines;
    // The address is in the next line.
    let end = (best + 2).min(sorted.len());
    sorted[first..end].rotate_right(end - best);
    sorted.join("\n") + "\n"
}

/// The addresses in a playlist, each with the line that tells what it is.
fn links(list: &str) -> Vec<(&str, &str)> {
    let mut before = "";
    let mut all = Vec::new();
    for line in list.lines().map(str::trim_end) {
        if let Some((_, rest)) = line.split_once("URI=\"").filter(|_| line.starts_with('#')) {
            all.push((line, rest.split('"').next().unwrap_or(rest)));
        } else if !line.is_empty() && !line.starts_with('#') {
            all.push((before, line));
        }
        // What tells how long a piece takes may have others after it.
        if line.starts_with("#EXTINF") || line.starts_with("#EXT-X-STREAM-INF") {
            before = line;
        }
    }
    all
}

/// What a player needs of a playlist of pieces to begin. Pieces that are parts of one file
/// are left out.
fn beginning(list: &str) -> Vec<&str> {
    if list.contains("#EXT-X-BYTERANGE") || list.contains(",BYTERANGE=") {
        return Vec::new();
    }
    let needed = |tag: &str| tag.starts_with("#EXTINF") || tag.starts_with("#EXT-X-MAP");
    let all = links(list).into_iter().filter(|(tag, _)| needed(tag));
    all.map(|(_, link)| link).take(4).collect()
}

/// The address `link` in a playlist at `base`.
fn join(base: &str, link: &str) -> String {
    if link.contains("://") {
        return link.into();
    }
    let base = base.split(['?', '#']).next().unwrap_or_default();
    let host = base.find("://").map_or(0, |n| n + 3);
    let path = base[host..].find('/').map_or(base.len(), |n| host + n);
    if link.starts_with("//") {
        return format!("{}{link}", &base[..host - 2]);
    }
    if link.starts_with('/') {
        return format!("{}{link}", &base[..path]);
    }
    let folder = base.rfind('/').filter(|n| *n >= path).unwrap_or(path);
    format!("{}/{link}", &base[..folder])
}

/// A playlist with other names for the addresses in it.
fn rename(list: &str, name: impl Fn(&str) -> String) -> String {
    let mut out = String::with_capacity(list.len());
    for line in list.lines() {
        let line = line.trim_end();
        match line.split_once("URI=\"") {
            Some((before, rest)) if line.starts_with('#') => {
                let (link, after) = rest.split_once('"').unwrap_or((rest, ""));
                out += &format!("{before}URI=\"{}\"{after}", name(link));
            }
            _ if line.is_empty() || line.starts_with('#') => out += line,
            _ => out += &name(line),
        }
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn begins_with_a_good_quality() {
        let one =
            |b: u32| format!("#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=9,BANDWIDTH={b},X=1\n{b}\n");
        let list = |all: [u32; 3]| format!("#EXTM3U\n#A\n\n{}#E\n", all.map(one).concat());
        let sorted = begin_well(&list([200_000, 900_000, 5_000_000]));
        assert_eq!(sorted, list([900_000, 200_000, 5_000_000]));
        assert_eq!(
            fit(&list([200_000, 900_000, 5_000_000]))
                .matches("INF")
                .count(),
            2
        );
        assert_eq!(
            fit(&list([200_000, 1, 5_000_000])).matches("INF").count(),
            3
        );
        let high = list([5_000_000, 6_000_000, 7_000_000]);
        assert_eq!(begin_well(&high), high);
    }

    #[test]
    fn puts_the_playlists_addresses_together() {
        let base = "https://a.b/x/y.m3u8?tag=1/2";
        for (link, address) in [
            ("z.m4s", "https://a.b/x/z.m4s"),
            ("/q/z.m4s?v=1", "https://a.b/q/z.m4s?v=1"),
            ("//c.d/z", "https://c.d/z"),
            ("https://c.d/z", "https://c.d/z"),
        ] {
            assert_eq!(join(base, link), address);
        }
        assert_eq!(join("https://a.b", "z"), "https://a.b/z");
        let list =
            "#EXTM3U\n#EXT-X-MAP:URI=\"i\"\n#EXTINF:3.0,\na\n#EXTINF:3,\nb\n#EXTINF:3,\n#X\nc\n";
        assert_eq!(beginning(list), ["i", "a", "b", "c"]);
        let list = "#EXTM3U\n#EXT-X-MAP:URI=\"/i.mp4\",X=1\n#EXTINF:3,\n/1.m4s\n\n";
        assert_eq!(
            rename(list, |l| format!("<{l}>")),
            "#EXTM3U\n#EXT-X-MAP:URI=\"</i.mp4>\",X=1\n#EXTINF:3,\n</1.m4s>\n\n"
        );
    }
}
