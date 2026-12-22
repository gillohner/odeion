//! Clients that go without closing their connection: a phone out of the network's reach, a laptop
//! put to sleep.
//!
//! TCP keepalive asks a client the node has nothing to send to whether it is still there. One that
//! is gone is noticed within three minutes (the system's own setting is over two hours), and what
//! it was waiting for ends: a song asked for gives its place back (`growing`). A phone with its
//! screen off or a tab in the background answers, because its system does, not the page.
//!
//! `TCP_USER_TIMEOUT` would also notice one that goes in the middle of an answer, but it is left
//! out: Linux ends a client by it that reads nothing for that long, even one that answers every
//! probe, which is what a paused song is. Such an answer ends by the system's own limit (about 15
//! minutes).

use std::time::Duration;

/// How long nothing comes from a client before it is asked.
const AFTER: Duration = Duration::from_secs(60);
/// How often it is asked again, and how many times without an answer.
const EVERY: Duration = Duration::from_secs(10);
const TIMES: u32 = 12;

/// Look after a connection the node took.
pub(crate) fn look_after(c: &mut tokio::net::TcpStream) {
    keepalive(c, AFTER, EVERY, TIMES);
}

fn keepalive(c: &tokio::net::TcpStream, after: Duration, every: Duration, times: u32) {
    let asks = socket2::TcpKeepalive::new()
        .with_time(after)
        .with_interval(every)
        .with_retries(times);
    if let Err(e) = socket2::SockRef::from(c).set_tcp_keepalive(&asks) {
        tracing::debug!("no keepalive on a connection: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::serve::ListenerExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    /// The node's end of `client`'s connection, among this process's own sockets.
    #[cfg(target_os = "linux")]
    fn node_end<T>(client: &TcpStream, read: impl Fn(&socket2::SockRef<'_>) -> T) -> Option<T> {
        use std::os::fd::BorrowedFd;
        let at = client.local_addr().unwrap();
        let fds = std::fs::read_dir("/proc/self/fd").unwrap();
        fds.filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok())
            .find_map(|fd| {
                // SAFETY: only asked for its peer and options; one closed meanwhile answers an error
                let fd = unsafe { BorrowedFd::borrow_raw(fd) };
                let s = socket2::SockRef::from(&fd);
                (s.peer_addr().ok()?.as_socket()? == at).then(|| read(&s))
            })
    }

    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    async fn the_node_asks_its_clients_whether_they_are_still_there() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = l.local_addr().unwrap();
        tokio::spawn(crate::serve_listener(s, l));
        let mut c = TcpStream::connect(at).await.unwrap();
        c.write_all(b"GET /v1/ping HTTP/1.1\r\nhost: t\r\n\r\n")
            .await
            .unwrap();
        c.read_exact(&mut [0; 9]).await.unwrap();
        let set = node_end(&c, |s| {
            (
                s.keepalive().unwrap(),
                s.tcp_keepalive_time().unwrap(),
                s.tcp_keepalive_interval().unwrap(),
                s.tcp_keepalive_retries().unwrap(),
                s.tcp_user_timeout().unwrap(),
            )
        });
        assert_eq!(set, Some((true, AFTER, EVERY, TIMES, None)));
    }

    /// Asked every second and given two to answer: a client that reads nothing of its answer for
    /// eight (a paused tab), and one that waits as long for its answer to begin (a phone with its
    /// screen off), both get all of it.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_client_that_is_there_but_quiet_is_not_cut_off() {
        const QUIET: Duration = Duration::from_secs(8);
        // (far more than the sockets hold)
        const LEN: usize = 32 << 20;
        let app = axum::Router::new()
            .route("/song", axum::routing::get(|| async { vec![7u8; LEN] }))
            .route(
                "/wait",
                axum::routing::get(|| async {
                    tokio::time::sleep(QUIET).await;
                    vec![7u8; LEN]
                }),
            );
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = l.local_addr().unwrap();
        let second = Duration::from_secs(1);
        let l = l.tap_io(move |c| keepalive(c, second, second, 2));
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let client = |path: &'static str| async move {
            let mut c = TcpStream::connect(at).await.unwrap();
            let ask = format!("GET {path} HTTP/1.1\r\nhost: t\r\nconnection: close\r\n\r\n");
            c.write_all(ask.as_bytes()).await.unwrap();
            tokio::time::sleep(QUIET).await;
            let mut all = Vec::new();
            c.read_to_end(&mut all).await.expect(path);
            assert!(all.len() > LEN, "{path}: {}", all.len());
        };
        tokio::join!(client("/song"), client("/wait"));
    }
}
