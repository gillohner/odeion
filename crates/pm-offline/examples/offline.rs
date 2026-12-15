//! Try the offline store by hand:
//!
//! ```sh
//! PM_TOKEN=… cargo run -p pm-offline --example offline -- <dir> sync http://node:7788 [album ids…]
//! cargo run -p pm-offline --example offline -- <dir> serve
//! ```
//! `sync` keeps the given albums (if any) and syncs; `serve` runs the offline web UI and prints
//! its address (its key goes to `<dir>/serve-key`).

use pm_offline::{Keep, Node, Store, SyncOptions};
use std::sync::Arc;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (Some(dir), Some(cmd)) = (args.first(), args.get(1)) else {
        eprintln!("usage: offline <dir> sync <node url> [album ids…] | offline <dir> serve");
        std::process::exit(2);
    };
    let store = Arc::new(Store::open(dir)?);
    match cmd.as_str() {
        "sync" => {
            let url = args.get(2).ok_or("the node's address")?;
            let albums: Vec<i64> = args[3..].iter().filter_map(|a| a.parse().ok()).collect();
            if !albums.is_empty() {
                let keep = store.index().keep;
                store.set_keep(Keep { albums, ..keep })?;
            }
            let token = std::env::var("PM_TOKEN").unwrap_or_default();
            let node = Node::new(url, &token)?;
            let opts = SyncOptions {
                name: "Example device".into(),
                kind: "desktop".into(),
                ..Default::default()
            };
            let r = pm_offline::sync(&store, &node, &opts).await?;
            println!("{}", serde_json::to_string_pretty(&r)?);
        }
        "serve" => {
            let served = pm_offline::server::serve(store).await?;
            // (The page asks `/v1` with the key it keeps as `pm.token`, as the app hands it over)
            println!(
                "http://{}/ (set localStorage pm.token to the key in this file: {})",
                served.addr,
                key_file(dir, &served.key)?
            );
            served.task.await?;
        }
        other => {
            eprintln!("unknown command {other}");
            std::process::exit(2);
        }
    }
    Ok(())
}

/// Writes the server's key to `<dir>/serve-key` (0600 on Unix), never to the terminal.
fn key_file(dir: &str, key: &str) -> std::io::Result<String> {
    let path = std::path::Path::new(dir).join("serve-key");
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    std::io::Write::write_all(&mut o.open(&path)?, key.as_bytes())?;
    Ok(path.display().to_string())
}
