//! Uploads over several connections at once. One connection gets little through on a long
//! path that loses packets, and requests to the same server share one, so each lane is a
//! WebSocket of its own. A lane carries chunks of the file, in any order; whichever brings
//! the last one gets the reply with the file's name.
//!
//! What is here is noted in a file next to the pieces, so an upload can go on after an
//! interruption or a restart.

use crate::files::{self, Files, Piece};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use bytes::Bytes;
use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// The same as CHUNK in lanes.ts.
const CHUNK: u64 = 64 << 10;

pub struct Have {
    /// One byte per chunk: `b'1'` if it is here, else `b'0'`.
    map: Vec<u8>,
    missing: usize,
}

/// Where an upload notes which chunks are here. Named so that `clean_parts` finds it.
pub(crate) fn map_path(dir: &Path, id: &str) -> PathBuf {
    files::part_path(dir, &format!("{id}.map"))
}

#[cfg(unix)]
fn write_at(f: &std::fs::File, data: &[u8], at: u64) -> io::Result<()> {
    std::os::unix::fs::FileExt::write_all_at(f, data, at)
}

#[cfg(windows)]
fn write_at(f: &std::fs::File, mut data: &[u8], mut at: u64) -> io::Result<()> {
    while !data.is_empty() {
        let n = std::os::windows::fs::FileExt::seek_write(f, data, at)?;
        data = &data[n..];
        at += n as u64;
    }
    Ok(())
}

/// One lane's view of an upload.
struct Lane {
    piece: Arc<Piece>,
    data: std::fs::File,
    map: std::fs::File,
    total: u64,
}

impl Lane {
    fn open(piece: Arc<Piece>, dir: &Path, id: &str, total: u64) -> io::Result<Self> {
        let mut have = piece.have.lock();
        let open = |p: PathBuf| {
            std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(p)
        };
        let (data, map) = (open(files::part_path(dir, id))?, open(map_path(dir, id))?);
        let chunks = total.div_ceil(CHUNK) as usize;
        if have.is_none() {
            files::clean_parts(dir);
            let mut noted = Vec::new();
            io::Read::read_to_end(&mut &map, &mut noted)?;
            let whole = data.metadata()?.len() == total && noted.len() == chunks;
            if !whole {
                noted = vec![b'0'; chunks];
                map.set_len(0)?;
                write_at(&map, &noted, 0)?;
                data.set_len(total)?;
            }
            *have = Some(Have {
                missing: noted.iter().filter(|&&c| c != b'1').count(),
                map: noted,
            });
        }
        let fits = have.as_ref().is_some_and(|h| h.map.len() == chunks);
        drop(have);
        if !fits {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(Lane {
            piece,
            data,
            map,
            total,
        })
    }

    /// Takes in a chunk; true if the file is complete with it.
    fn write(&self, index: usize, chunk: &[u8]) -> io::Result<bool> {
        let at = index as u64 * CHUNK;
        if at >= self.total || chunk.len() as u64 != CHUNK.min(self.total - at) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let here = |have: &Option<Have>| have.as_ref().is_some_and(|h| h.map[index] == b'1');
        // A chunk can come twice, when another lane was slow with it.
        if !here(&self.piece.have.lock()) {
            write_at(&self.data, chunk, at)?;
            write_at(&self.map, b"1", index as u64)?;
        }
        let mut have = self.piece.have.lock();
        let Some(h) = have.as_mut() else {
            return Ok(false);
        };
        if h.map[index] != b'1' {
            h.map[index] = b'1';
            h.missing -= 1;
        }
        Ok(h.missing == 0)
    }

    fn state(&self) -> (String, bool) {
        let have = self.piece.have.lock();
        have.as_ref().map_or((String::new(), false), |h| {
            (String::from_utf8_lossy(&h.map).into_owned(), h.missing == 0)
        })
    }
}

/// `GET /files/lane`: the query of an upload in pieces, plus the `batch` of a drop.
pub async fn lane(
    State(f): State<Arc<Files>>,
    Query(q): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    if !f.upload {
        return files::err(StatusCode::FORBIDDEN, "uploads are disabled");
    }
    let id = q.get("id").filter(|id| files::upload_id(id)).cloned();
    let total = q.get("total").and_then(|t| t.parse::<u64>().ok());
    let (Some(id), Some(total)) = (id, total.filter(|&t| t > 0)) else {
        return files::err(StatusCode::BAD_REQUEST, "invalid upload");
    };
    if total > files::limit(f.max_upload_bytes) {
        return files::err(StatusCode::PAYLOAD_TOO_LARGE, "file is too large");
    }
    let (dir, name) = match files::destination(&f, &q).await {
        Ok(d) => d,
        Err(e) => return e,
    };
    let mut headers = HeaderMap::new();
    #[cfg(target_os = "linux")]
    if let Some(batch) = q.get("batch").and_then(|b| b.parse().ok()) {
        headers.insert(crate::file_drop::BATCH_HEADER, batch);
    }
    ws.max_message_size(CHUNK as usize + 4)
        .on_upgrade(move |mut socket| async move {
            if let Err(e) = run(&f, &headers, &mut socket, &dir, &name, &id, total).await {
                let msg = serde_json::json!({ "error": e }).to_string();
                let _ = socket.send(Message::Text(msg.into())).await;
            }
            // Waits for the page to have read everything.
            let _ = socket.send(Message::Close(None)).await;
        })
}

/// Tells the page what is here, then takes in chunks (the index as 4 bytes, little endian,
/// and the data), naming each once it is written. An error is one to show.
async fn run(
    f: &Files,
    headers: &HeaderMap,
    socket: &mut WebSocket,
    dir: &Path,
    name: &str,
    id: &str,
    total: u64,
) -> Result<(), String> {
    let piece = f.chunked.get(id);
    let finished = piece.done.lock().await.clone();
    if let Some(reply) = finished {
        let _ = socket.send(Message::Text(reply.into())).await;
        return Ok(());
    }
    let cannot_write = |e: io::Error| format!("cannot write: {e}");
    let lane = Lane::open(piece.clone(), dir, id, total).map_err(cannot_write)?;
    let lane = Arc::new(lane);
    let (map, mut complete) = lane.state();
    let msg = serde_json::json!({ "have": map }).to_string();
    if socket.send(Message::Text(msg.into())).await.is_err() {
        return Ok(());
    }
    while !complete {
        let b: Bytes = match socket.recv().await {
            Some(Ok(Message::Binary(b))) if b.len() > 4 => b,
            Some(Ok(Message::Close(_)) | Err(_)) | None => return Ok(()),
            Some(Ok(_)) => continue,
        };
        let index = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
        let writer = lane.clone();
        complete = tokio::task::spawn_blocking(move || writer.write(index as usize, &b[4..]))
            .await
            .map_err(|e| format!("cannot write: {e}"))?
            .map_err(cannot_write)?;
        let msg = serde_json::json!({ "got": index }).to_string();
        if socket.send(Message::Text(msg.into())).await.is_err() && !complete {
            return Ok(());
        }
    }
    let mut done = piece.done.lock().await;
    let reply = match &*done {
        Some(reply) => reply.clone(),
        None => {
            let part = files::part_path(dir, id);
            let out = tokio::fs::File::open(&part).await.map_err(cannot_write)?;
            let reply = files::finish(f, headers, out, &part, dir, name)
                .await
                .map_err(|_| "cannot save".to_string())?;
            let _ = tokio::fs::remove_file(map_path(dir, id)).await;
            *done = Some(reply.clone());
            reply
        }
    };
    drop(done);
    let _ = socket.send(Message::Text(reply.into())).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks_in_any_order_and_after_a_restart() {
        let dir = std::env::temp_dir().join(format!("voxl-lanes-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let total = 2 * CHUNK + 100;
        let file: Vec<u8> = (0..total).map(|i| (i / 7) as u8).collect();
        let chunk = |i: usize| {
            let at = i * CHUNK as usize;
            &file[at..file.len().min(at + CHUNK as usize)]
        };
        let open = |p: &Arc<Piece>| Lane::open(p.clone(), &dir, "x", total).unwrap();
        let piece = Arc::<Piece>::default();
        let (a, b) = (open(&piece), open(&piece));
        assert!(!a.write(2, chunk(2)).unwrap());
        assert!(!b.write(0, chunk(0)).unwrap());
        assert!(!a.write(0, chunk(0)).unwrap());
        assert!(a.write(1, chunk(0)).is_ok_and(|done| done));
        assert!(a.write(3, chunk(0)).is_err());
        assert!(a.write(2, chunk(0)).is_err());
        // Another process finds the same, and starts over for a file of another size.
        assert_eq!(open(&Arc::default()).state(), ("111".into(), true));
        let other = Lane::open(Arc::default(), &dir, "x", CHUNK).unwrap();
        assert_eq!(other.state(), ("0".into(), false));
        let _ = std::fs::remove_dir_all(dir);
    }
}
