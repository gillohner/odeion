//! End-to-end checks that [`ListBounds::SHARED`] and [`ListBounds::OWNER`] cap each listing
//! page before buffering or parsing it, on both mainnet (`PublicReads`) and testnet paths.

use axum::body::Body;
use axum::routing::get;
use axum::Router;
use pm_pubky::homeserver::{HomeserverError, ListBounds, NodeHomeserver};
use pm_pubky::schemas::Visibility;
use pubky::pkarr::dns::rdata::SVCB;
use pubky::pkarr::{Cache, InMemoryCache, Keypair, SignedPacket};
use pubky::{Pubky, PubkyHttpClient};
use std::num::NonZeroUsize;
use std::sync::Arc;

async fn spawn_fake_homeserver(
    homeserver: &Keypair,
    user_z32: String,
) -> (u16, axum_server::Handle<std::net::SocketAddr>) {
    let mut server_cfg = homeserver.to_rpk_rustls_server_config();
    server_cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    let tls = axum_server::tls_rustls::RustlsConfig::from_config(Arc::new(server_cfg));

    let ok_body = format!("pubky://{user_z32}/pub/ok/a.json\npubky://{user_z32}/pub/ok/b.json\n");
    let padded = "a".repeat(3000);
    let oversized_lines: Vec<Vec<u8>> = (0..100)
        .map(|i| format!("pubky://{user_z32}/pub/posts/{i:04}/{padded}.json\n").into_bytes())
        .collect();

    let app = Router::new()
        .route("/pub/ok/", get(move || async move { ok_body }))
        .route(
            "/pub/posts/",
            get(move || async move {
                Body::from_stream(futures_util::stream::iter(
                    oversized_lines.into_iter().map(Ok::<_, std::io::Error>),
                ))
            }),
        );

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = axum_server::Handle::new();
    let h = handle.clone();
    tokio::spawn(async move {
        axum_server::from_tcp_rustls(listener, tls)
            .unwrap()
            .handle(h)
            .serve(app.into_make_service())
            .await
            .unwrap();
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), handle.listening())
        .await
        .unwrap()
        .unwrap();
    (port, handle)
}

fn homeserver_on(
    network: pm_pubky::Network,
    homeserver: &Keypair,
    user: &Keypair,
    port: u16,
) -> NodeHomeserver {
    let mut direct = SVCB::new(1, ".".try_into().unwrap());
    direct.set_port(port);
    let hs_packet = SignedPacket::builder()
        .https(".".try_into().unwrap(), direct, 3600)
        .address(".".try_into().unwrap(), "127.0.0.1".parse().unwrap(), 3600)
        .sign(homeserver)
        .unwrap();
    let user_packet = SignedPacket::builder()
        .https(
            "_pubky".try_into().unwrap(),
            SVCB::new(0, homeserver.public_key().to_z32().as_str().try_into().unwrap()),
            3600,
        )
        .sign(user)
        .unwrap();
    let cache = Arc::new(InMemoryCache::new(NonZeroUsize::new(4).unwrap()));
    cache.put(&hs_packet.public_key().into(), &hs_packet);
    cache.put(&user_packet.public_key().into(), &user_packet);

    let mut builder = PubkyHttpClient::builder();
    builder.pkarr(|b| {
        b.no_default_network()
            .bootstrap(&["127.0.0.1:1"])
            .cache(cache.clone() as Arc<dyn Cache>)
    });
    let http = builder.build().unwrap();
    let node = NodeHomeserver::from_pubky_on(Pubky::with_client(http), network);
    if network == pm_pubky::Network::Mainnet {
        node.allow_local_homeserver(&homeserver.public_key().to_z32());
    }
    node
}

#[tokio::test]
async fn shared_and_owner_bounds_reject_oversized_listing_pages() {
    let homeserver = Keypair::random();
    let user = Keypair::random();
    let user_z32 = user.public_key().to_z32();
    let (port, handle) = spawn_fake_homeserver(&homeserver, user_z32.clone()).await;

    for network in [pm_pubky::Network::Mainnet, pm_pubky::Network::Testnet] {
        let hs = homeserver_on(network, &homeserver, &user, port);
        let ok = hs
            .list_tree(
                &user_z32,
                "/pub/ok/",
                Visibility::Public,
                None,
                ListBounds::SHARED,
            )
            .await
            .unwrap();
        assert_eq!(ok.entries.len(), 2);

        for (name, bounds) in [("shared", ListBounds::SHARED), ("owner", ListBounds::OWNER)] {
            let err = hs
                .list_tree(&user_z32, "/pub/posts/", Visibility::Public, None, bounds)
                .await
                .unwrap_err();
            assert!(
                matches!(err, HomeserverError::TooLarge { max } if max == 100 * (2 * 1024 + 128)),
                "{network:?} {name}: {err}"
            );
        }
    }

    handle.shutdown();
}
