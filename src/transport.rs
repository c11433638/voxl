//! Optional WebTransport side channel. An already authenticated WebSocket
//! issues a short-lived, single-use capability bound to that socket and Origin.
use bytes::{BufMut, Bytes, BytesMut};
use parking_lot::Mutex;
use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    sync::{mpsc, Semaphore},
    time::timeout,
};
use wtransport::{
    config::QuicTransportConfig, quinn::congestion::BbrConfig, Connection, Endpoint, Identity,
    SendStream, ServerConfig,
};

struct Offer {
    origin: String,
    expires: Instant,
    deliver: mpsc::Sender<Link>,
}
pub struct Broker {
    pin: Mutex<Option<[u8; 32]>>,
    pending: Mutex<HashMap<String, Offer>>,
    origins: Vec<String>,
}

impl Broker {
    pub async fn start(
        a: &HashMap<String, String>,
        routes: Arc<crate::routes::Routes>,
    ) -> Option<Arc<Self>> {
        let addr = a.get("wt-bind")?;
        let start = async {
            let arg = |name: &str| a.get(name).ok_or_else(|| format!("missing --{name}"));
            let origins: Vec<_> = arg("wt-origins")?
                .split(',')
                .map(|s| s.trim().trim_end_matches('/').to_owned())
                .collect();
            let auto = !a.contains_key("wt-cert") && !a.contains_key("wt-key");
            let identity = if auto {
                Identity::self_signed(["localhost"])?
            } else {
                Identity::load_pemfiles(arg("wt-cert")?, arg("wt-key")?).await?
            };
            let pin = auto.then(|| *identity.certificate_chain().as_slice()[0].hash().as_ref());
            let addr = addr.parse()?;
            let config = move |identity| {
                let mut transport = QuicTransportConfig::default();
                // The default takes every loss for congestion: with 4% loss at 240 ms it
                // lets out less than 200 kbps, and picture and sound pile up behind it.
                transport
                    .congestion_controller_factory(Arc::new(BbrConfig::default()))
                    .keep_alive_interval(Some(Duration::from_secs(5)));
                ServerConfig::builder()
                    .with_bind_address(addr)
                    .with_custom_transport(identity, transport)
                    .build()
            };
            let endpoint = Arc::new(Endpoint::server(config(identity))?);
            let broker = Arc::new(Self {
                pin: Mutex::new(pin),
                pending: Mutex::default(),
                origins,
            });
            if auto {
                let e = endpoint.clone();
                let b = broker.clone();
                tokio::spawn(async move {
                    loop {
                        tokio::time::sleep(Duration::from_secs(7 * 86400)).await;
                        if let Ok(next) = Identity::self_signed(["localhost"]) {
                            let pin = *next.certificate_chain().as_slice()[0].hash().as_ref();
                            let mut current = b.pin.lock();
                            if e.reload_config(config(next), false).is_ok() {
                                *current = Some(pin);
                            }
                        }
                    }
                });
            }
            let server = broker.clone();
            tokio::spawn(async move {
                let limit = Arc::new(Semaphore::new(64));
                loop {
                    let incoming = endpoint.accept().await;
                    let Ok(permit) = limit.clone().try_acquire_owned() else {
                        continue;
                    };
                    let server = server.clone();
                    let routes = routes.clone();
                    tokio::spawn(async move {
                        let _permit = permit;
                        let _ = timeout(Duration::from_secs(8), async {
                            let req = incoming.await.ok()?;
                            let probe = req.path() == "/voxl-probe";
                            if (!probe && req.path() != "/voxl-wt")
                                || !server
                                    .origins
                                    .contains(&format!("https://{}", req.authority()))
                            {
                                req.not_found().await;
                                return None;
                            }
                            let origin = req.origin()?.to_owned();
                            let conn = req.accept().await.ok()?;
                            if conn.max_datagram_size()? < CHUNK + HEADER {
                                return None;
                            }
                            if probe {
                                let pass = conn.receive_datagram().await.ok()?;
                                let proof = routes
                                    .proof(std::str::from_utf8(&pass).ok()?, crate::login::now())?;
                                conn.send_datagram(&proof).ok()?;
                                for _ in 0..32 {
                                    let ping = conn.receive_datagram().await.ok()?;
                                    // The page asks again until an answer gets through.
                                    if ping[..] == pass[..] {
                                        conn.send_datagram(&proof).ok()?;
                                        continue;
                                    }
                                    if ping.len() != 8 {
                                        return None;
                                    }
                                    conn.send_datagram(&ping[..]).ok()?;
                                }
                                return Some(());
                            }
                            let (stream, mut recv) = conn.accept_bi().await.ok()?;
                            let mut token = [0; 32];
                            recv.read_exact(&mut token).await.ok()?;
                            if recv.read(&mut [0; 1]).await.ok()?.is_some() {
                                return None;
                            }
                            let offer = server.claim(std::str::from_utf8(&token).ok()?, &origin)?;
                            // Verify datagram support before switching away from TCP.
                            let ping = conn.receive_datagram().await.ok()?;
                            if ping.len() != 5 || ping[0] != 5 {
                                return None;
                            }
                            conn.send_datagram(&ping[..]).ok()?;
                            offer.deliver.try_send(Link::new(conn, stream)).ok()
                        })
                        .await;
                    });
                }
            });
            Ok::<_, Box<dyn std::error::Error>>(broker)
        }
        .await;
        match start {
            Ok(b) => {
                log::info!("WebTransport listening on UDP {addr}");
                Some(b)
            }
            Err(e) => {
                log::warn!("WebTransport disabled: {e}");
                None
            }
        }
    }
    pub fn offer(&self, origin: &str, deliver: mpsc::Sender<Link>) -> String {
        let token = crate::login::random_password();
        let mut pending = self.pending.lock();
        pending.retain(|_, v| v.expires > Instant::now() && !v.deliver.is_closed());
        pending.insert(
            token.clone(),
            Offer {
                origin: origin.into(),
                expires: Instant::now() + Duration::from_secs(15),
                deliver,
            },
        );
        serde_json::json!({"t":"wtOffer","recovery":true,"tcpRepair":true,"token":token,"origins":self.origins,"pin":*self.pin.lock()}).to_string()
    }
    fn claim(&self, key: &str, origin: &str) -> Option<Offer> {
        let mut p = self.pending.lock();
        let offer = p.get(key)?;
        if offer.expires <= Instant::now() || offer.origin != origin {
            return None;
        }
        p.remove(key)
    }
}

// Every video stripe has an ordered record on the bidirectional stream.
// A delta record may instead describe fragments sent as datagrams. One
// XOR parity packet per group repairs a single loss without a round trip.
const CHUNK: usize = 1100;
const HEADER: usize = 7;
const GROUP: usize = 8;
const MAX_DELTA: usize = 32 * CHUNK;
// A single trailing fragment has no parity. Change the group size
// where possible, otherwise put the stripe in its ordered record.
fn parity_width(size: usize, protected: bool) -> Option<usize> {
    if size <= CHUNK || size > MAX_DELTA {
        return None;
    }
    let count = size.div_ceil(CHUNK);
    if !protected && count % GROUP != 1 {
        Some(GROUP)
    } else if count % (GROUP / 2) != 1 {
        Some(GROUP / 2)
    } else {
        None
    }
}
fn fragments(id: u32, data: &[u8], width: usize, mut send: impl FnMut(&[u8])) {
    for (g, group) in data.chunks(width * CHUNK).enumerate() {
        let mut packet = [0; HEADER + CHUNK];
        packet[0] = 1;
        packet[1..5].copy_from_slice(&id.to_be_bytes());
        let mut parity = packet;
        for (i, chunk) in group.chunks(CHUNK).enumerate() {
            packet[5..7].copy_from_slice(&((g * width + i) as u16).to_be_bytes());
            packet[HEADER..HEADER + chunk.len()].copy_from_slice(chunk);
            for (a, b) in parity[HEADER..].iter_mut().zip(chunk) {
                *a ^= *b;
            }
            send(&packet[..HEADER + chunk.len()]);
        }
        if group.len() > CHUNK {
            parity[5..7].copy_from_slice(&(0x8000 | g as u16).to_be_bytes());
            send(&parity);
        }
    }
}

pub struct Link {
    pub conn: Connection,
    stream: SendStream,
    picture: u32,
    reset_at: u32,
    since: Instant,
    sound: u32,
    history: VecDeque<(u32, Bytes)>,
    reliable_until: Option<Instant>,
}
impl Drop for Link {
    fn drop(&mut self) {
        self.conn.close(0u32.into(), b"end");
    }
}
impl Link {
    fn new(conn: Connection, stream: SendStream) -> Self {
        Self {
            conn,
            stream,
            picture: 0,
            reset_at: 0,
            since: Instant::now(),
            sound: 0,
            history: VecDeque::new(),
            reliable_until: None,
        }
    }
    async fn record(&mut self, kind: u8, id: u32, data: &[u8]) -> Result<(), &'static str> {
        let mut msg = BytesMut::with_capacity(9 + data.len());
        msg.put_u8(kind);
        msg.put_u32(id);
        msg.put_u32(data.len() as u32);
        msg.extend_from_slice(data);
        timeout(
            (self.conn.rtt() * 6).clamp(Duration::from_secs(3), Duration::from_secs(6)),
            self.stream.write_all(&msg),
        )
        .await
        .map_err(|_| "stream-write-timeout")?
        .map_err(|_| "stream-write-error")
    }
    pub async fn input_mark(&mut self, id: u32) -> Result<(), &'static str> {
        self.record(5, id, &[]).await
    }
    pub async fn hello(&mut self, text: &str) -> Result<(), &'static str> {
        self.reset_at = self.picture;
        self.history.clear();
        self.record(3, self.picture, text.as_bytes()).await
    }
    pub fn elapsed_ms(&self) -> u128 {
        self.since.elapsed().as_millis()
    }
    pub fn can_reset(&self, id: u32) -> bool {
        id > self.reset_at && id <= self.picture
    }
    pub async fn reset(&mut self, text: &str) -> Result<(), &'static str> {
        self.reliable_until = Some(Instant::now() + Duration::from_secs(8));
        self.hello(text).await
    }
    pub async fn repair(&mut self, id: u32, tcp: bool) -> Result<Option<Bytes>, &'static str> {
        if !self.can_reset(id) {
            return Ok(None);
        }
        let b = self
            .history
            .iter()
            .find(|(n, _)| *n == id)
            .map(|(_, b)| b.clone())
            .ok_or("repair-expired")?;
        self.reliable_until = Some(Instant::now() + Duration::from_secs(2));
        if tcp {
            // The missing stripe must not wait for earlier, unrelated QUIC
            // stream bytes. The receiver still decodes in descriptor order.
            let mut packet = BytesMut::with_capacity(5 + b.len());
            packet.put_u8(0x05);
            packet.put_u32(id);
            packet.extend_from_slice(&b);
            Ok(Some(packet.freeze()))
        } else {
            self.record(4, id, &b).await?;
            Ok(None)
        }
    }
    pub async fn media(&mut self, b: Bytes) -> Result<(), &'static str> {
        if b[0] == 2 {
            self.sound = self.sound.wrapping_add(1);
            if b.len() == 1 || b.len() + 4 > CHUNK {
                return self.record(2, self.sound, &b).await;
            }
            let mut d = BytesMut::with_capacity(b.len() + 4);
            d.put_u8(2);
            d.put_u32(self.sound);
            d.extend_from_slice(&b[1..]);
            if self.conn.send_datagram(d).is_ok() {
                return Ok(());
            }
            return self.record(2, self.sound, &b).await;
        }
        self.picture = self.picture.wrapping_add(1);
        let id = self.picture;
        if b[1] & 1 != 0
            || b.len() > MAX_DELTA
            || self.reliable_until.is_some_and(|t| t > Instant::now())
        {
            return self.record(1, id, &b).await;
        }
        let mut failed = false;
        // After a loss that parity couldn't repair, use the reliable
        // stream briefly, then halve the parity group for 20 seconds.
        let protected = self
            .reliable_until
            .is_some_and(|t| t.elapsed() < Duration::from_secs(20));
        let Some(width) = parity_width(b.len(), protected) else {
            return self.record(1, id, &b).await;
        };
        fragments(id, &b, width, |d| {
            failed |= self.conn.send_datagram(d).is_err()
        });
        if failed {
            return self.record(1, id, &b).await;
        }
        if self.history.len() == 128 {
            self.history.pop_front();
        }
        let size = b.len() as u32;
        self.history.push_back((id, b));
        let mut description = [0; 5];
        description[..4].copy_from_slice(&size.to_be_bytes());
        description[4] = width as u8;
        self.record(0, id, &description).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn datagrams_never_have_a_lone_tail() {
        assert_eq!(parity_width(CHUNK, false), None);
        assert_eq!(parity_width(CHUNK + 1, false), Some(8));
        assert_eq!(parity_width(8 * CHUNK, true), Some(4));
        for n in 1..=65 {
            for protected in [false, true] {
                if let Some(width) = parity_width(n * CHUNK, protected) {
                    assert_ne!(n % width, 1);
                }
            }
        }
    }
    #[test]
    fn offer_bound_to_origin_and_used_once() {
        let b = Broker {
            pin: Mutex::default(),
            pending: Mutex::default(),
            origins: vec![],
        };
        let offer = b.offer("https://one", mpsc::channel(1).0);
        let json: serde_json::Value = serde_json::from_str(&offer).unwrap();
        let key = json["token"].as_str().unwrap();
        assert!(b.claim(key, "https://two").is_none());
        assert!(b.claim(key, "https://one").is_some());
        assert!(b.claim(key, "https://one").is_none());
    }
    #[test]
    fn parity_repairs_short_last_fragment() {
        let data: Vec<_> = (0..CHUNK + 43).map(|i| i as u8).collect();
        let mut p = vec![];
        fragments(7, &data, GROUP, |d| p.push(d.to_vec()));
        assert_eq!(p.len(), 3);
        assert_eq!(p[2][5], 128);
        let recovered: Vec<_> = p[0][HEADER..]
            .iter()
            .zip(&p[2][HEADER..])
            .map(|(a, b)| a ^ b)
            .collect();
        assert_eq!(&recovered[..43], &data[CHUNK..]);
    }
}
