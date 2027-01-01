//! The node's `/v1/events` as the media controls follow it (`media_live.rs`, Android's): one
//! connection until it ends, with what it says handed on. Without the app's parts, so it is tested
//! on every host.
//!
//! A connection can die without a word (another network, a tunnel that went, a node cut off): TCP
//! alone notices that after many minutes, and the controls would show an old song all that time.
//! So the node has to say something within [`Limits::answer`] of each ping, or the connection ends
//! here and is made again.

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use std::time::Duration;
use tokio::sync::Notify;
use tokio::time::{timeout, Instant};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

/// How long the node may be silent.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// How often it is pinged (it drops a controller that pinged once and then not for 45 s).
    pub ping: Duration,
    /// How long it has to say anything after a ping.
    pub answer: Duration,
    /// The same when someone looks or pressed a button: the zones are asked for again.
    pub check: Duration,
}

/// Silent for 35 s at most; a new connection takes at most 13 s more.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub const LIMITS: Limits = Limits {
    ping: Duration::from_secs(20),
    answer: Duration::from_secs(15),
    check: Duration::from_secs(5),
};

/// What the node says that the controls need.
#[derive(Debug, Clone, PartialEq)]
pub enum Heard {
    /// Every zone as it is now, in place of all before: first on each connection, and when asked.
    Snapshot(Vec<Value>),
    Zone(Value),
    Removed(String),
    Outputs,
}

/// Follow `base` (`http://…`) until the connection ends (`Ok`), fails or falls silent (`Err`), or
/// `wanted` says it is another's turn. `check`: read the zones again now.
pub async fn follow(
    base: &str,
    origin: Option<String>,
    token: &str,
    limits: Limits,
    check: &Notify,
    wanted: impl Fn() -> bool,
    mut heard: impl FnMut(Heard),
) -> Result<(), String> {
    let u = url::Url::parse(base).map_err(|e| e.to_string())?;
    let host = u.host_str().ok_or("no host")?.to_string();
    let port = u.port_or_known_default().unwrap_or(80);
    let tcp = timeout(
        Duration::from_secs(5),
        tokio::net::TcpStream::connect(format!("{host}:{port}")),
    )
    .await
    .map_err(|_| "connect timed out".to_string())?
    .map_err(|e| e.to_string())?;
    let mut req = format!("ws://{host}:{port}/v1/events")
        .into_client_request()
        .map_err(|e| e.to_string())?;
    if !token.is_empty() {
        req.headers_mut().insert(
            "authorization",
            format!("Bearer {token}")
                .parse()
                .map_err(|_| "token".to_string())?,
        );
    }
    if let Some(v) = origin.and_then(|o| o.parse().ok()) {
        req.headers_mut().insert("origin", v);
    }
    let (mut ws, _) = timeout(Duration::from_secs(8), tokio_tungstenite::client_async(req, tcp))
        .await
        .map_err(|_| "handshake timed out".to_string())?
        .map_err(|e| e.to_string())?;
    tracing::info!("media controls: following the node's zones");
    let mut ping = tokio::time::interval(limits.ping);
    // By when the node must have said something: its zones first (the first ping is now), since
    // until then those of the connection before are still shown
    let mut due: Option<Instant> = None;
    let mut zones_said = false;
    loop {
        let silent = tokio::time::sleep_until(due.unwrap_or_else(Instant::now));
        let (say, within) = tokio::select! {
            m = ws.next() => {
                let Some(msg) = m else { return Ok(()) };
                if zones_said {
                    due = None;
                }
                let text = match msg.map_err(|e| e.to_string())? {
                    Message::Text(t) => t.to_string(),
                    Message::Close(_) => return Ok(()),
                    _ => continue,
                };
                if !wanted() {
                    return Ok(());
                }
                if let Some(h) = serde_json::from_str(&text).ok().and_then(parse) {
                    if matches!(h, Heard::Snapshot(_)) {
                        zones_said = true;
                        due = None;
                    }
                    heard(h);
                }
                continue;
            }
            _ = silent, if due.is_some() => return Err("the node stopped answering".into()),
            _ = ping.tick() => (r#"{"type":"ping","id":1}"#, limits.answer),
            _ = check.notified() => (r#"{"type":"resync"}"#, limits.check),
        };
        if !wanted() {
            let _ = timeout(limits.check, ws.close(None)).await;
            return Ok(());
        }
        let by = Instant::now() + within;
        due = Some(due.map_or(by, |d| d.min(by)));
        // (a dead connection takes no more once its buffer is full)
        timeout(within, ws.send(Message::Text(say.into())))
            .await
            .map_err(|_| "the node takes nothing any more".to_string())?
            .map_err(|e| e.to_string())?;
    }
}

fn parse(mut v: Value) -> Option<Heard> {
    let kind = v.get("type")?.as_str()?.to_string();
    Some(match kind.as_str() {
        "snapshot" => Heard::Snapshot(match v.get_mut("zones").map(Value::take) {
            Some(Value::Array(zones)) => zones,
            _ => Vec::new(),
        }),
        "zone" => Heard::Zone(v.get_mut("state")?.take()),
        "zone_removed" => Heard::Removed(v.get("zone")?.as_str()?.to_string()),
        "outputs_changed" => Heard::Outputs,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::{Arc, Mutex};
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::WebSocketStream;

    const FAST: Limits = Limits {
        ping: Duration::from_millis(100),
        answer: Duration::from_millis(1_500),
        check: Duration::from_millis(1_000),
    };
    /// Far over every limit above: only a feed that never notices gets here.
    const STUCK: Duration = Duration::from_secs(20);

    async fn node() -> (TcpListener, String) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        (l, base)
    }

    async fn accept(l: &TcpListener) -> WebSocketStream<TcpStream> {
        let (tcp, _) = l.accept().await.unwrap();
        tokio_tungstenite::accept_async(tcp).await.unwrap()
    }

    fn snapshot(title: &str) -> Message {
        let zone = json!({"id": "linn", "now_playing": {"item": {"title": title}}});
        let said = json!({"type": "snapshot", "zones": [zone]}).to_string();
        Message::Text(said.into())
    }

    fn titles(heard: &Mutex<Vec<Heard>>) -> Vec<String> {
        let title = |z: &Value| z["now_playing"]["item"]["title"].as_str().unwrap().to_string();
        let snapshots = |h: &Heard| match h {
            Heard::Snapshot(z) => Some(title(&z[0])),
            _ => None,
        };
        heard.lock().unwrap().iter().filter_map(snapshots).collect()
    }

    /// The connection stays open and the node says nothing any more, as after a change of network:
    /// it is given up soon, not when TCP gives up.
    #[tokio::test]
    async fn a_node_that_stops_answering_is_given_up() {
        let (l, base) = node().await;
        let held = tokio::spawn(async move {
            let mut ws = accept(&l).await;
            ws.send(snapshot("Old")).await.unwrap();
            // (held open, never read and never closed)
            std::future::pending::<()>().await;
            drop(ws);
        });
        let heard = Mutex::new(Vec::new());
        let check = Notify::new();
        let on = |h| heard.lock().unwrap().push(h);
        let feed = follow(&base, None, "", FAST, &check, || true, on);
        let end = timeout(STUCK, feed).await.expect("the feed never noticed");
        assert_eq!(end, Err("the node stopped answering".to_string()));
        assert_eq!(titles(&heard), ["Old"]);
        held.abort();
    }

    /// A node, or something between, that answers each ping and never says the zones: those of the
    /// connection before would be shown, and keep the app awake, for ever.
    #[tokio::test]
    async fn a_node_that_answers_and_never_says_its_zones_is_given_up() {
        let (l, base) = node().await;
        let held = tokio::spawn(async move {
            let mut ws = accept(&l).await;
            while let Some(Ok(_)) = ws.next().await {
                let pong = Message::Text(r#"{"type":"pong","id":1}"#.into());
                let _ = ws.send(pong).await;
            }
        });
        let check = Notify::new();
        let feed = follow(&base, None, "", FAST, &check, || true, |_| {});
        let end = timeout(STUCK, feed).await.expect("kept without its zones");
        assert_eq!(end, Err("the node stopped answering".to_string()));
        held.abort();
    }

    /// Answers alone keep it, with no news for longer than the limit.
    #[tokio::test]
    async fn a_node_that_answers_is_kept_and_a_check_reads_the_zones_again() {
        let (l, base) = node().await;
        let served = tokio::spawn(async move {
            let mut ws = accept(&l).await;
            ws.send(snapshot("Old")).await.unwrap();
            let mut pings = 0;
            while let Some(Ok(m)) = ws.next().await {
                let Ok(text) = m.to_text() else { continue };
                if text.contains("resync") {
                    ws.send(snapshot("New")).await.unwrap();
                } else if text.contains("ping") {
                    pings += 1;
                    let pong = Message::Text(r#"{"type":"pong","id":1}"#.into());
                    let _ = ws.send(pong).await;
                }
            }
            pings
        });
        let heard = Arc::new(Mutex::new(Vec::new()));
        let check = Arc::new(Notify::new());
        let (h, c) = (heard.clone(), check.clone());
        let feed = tokio::spawn(async move {
            let on = |x| h.lock().unwrap().push(x);
            follow(&base, None, "", FAST, &c, || true, on).await
        });
        tokio::time::sleep(FAST.answer * 2).await;
        assert!(!feed.is_finished(), "a quiet node that answers is not a dead one");
        assert_eq!(titles(&heard), ["Old"]);
        check.notify_one();
        let read = async {
            while titles(&heard).len() < 2 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        timeout(STUCK, read).await.expect("the zones were not read again");
        assert_eq!(titles(&heard), ["Old", "New"]);
        feed.abort();
        let _ = feed.await;
        let pings = timeout(STUCK, served).await.unwrap().unwrap();
        assert!(pings >= 2, "pinged {pings} times");
    }

    #[test]
    fn only_the_zones_and_outputs_are_handed_on() {
        let zone = json!({"id": "linn"});
        let zone_said = json!({"type": "zone", "state": zone});
        assert_eq!(parse(zone_said), Some(Heard::Zone(zone)));
        let removed = json!({"type": "zone_removed", "zone": "linn"});
        assert_eq!(parse(removed), Some(Heard::Removed("linn".into())));
        assert_eq!(parse(json!({"type": "outputs_changed"})), Some(Heard::Outputs));
        assert_eq!(parse(json!({"type": "snapshot"})), Some(Heard::Snapshot(vec![])));
        for other in [
            json!({"type": "pong", "id": 1}),
            json!({"type": "hidden", "seq": 4}),
            json!({"type": "zone"}),
        ] {
            assert_eq!(parse(other.clone()), None, "{other}");
        }
    }
}
