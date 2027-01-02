//! OpenSubsonic, Jellyfin, and Plex in phone mode: server connection, source rows, cover relay
//! (shared with downloads), and playlist import into private phone collections.

use super::{err, source_err, vault, NetworkIdentity, Phone};
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_sources::media_server::{
    async_client, local_async_client_with_gate, local_blocking_client_with_gate, NetworkGate,
};
use pm_sources::{jellyfin, opensubsonic, plex, SessionStore, SourceError};
use serde_json::{json, Value};
use std::sync::Arc;

const COVER_MAX_BYTES: usize = 5 * 1024 * 1024;
const MAX_TRUSTED_NETS: usize = 16;

pub(crate) fn is_media_server(svc: &str) -> bool {
    matches!(svc, "subsonic" | "jellyfin" | "plex")
}

fn trusted_nets_key(svc: &str) -> String {
    format!("media_server.trusted_nets.{svc}")
}

fn lineage_key(svc: &str) -> String {
    format!("media_server.lineage.{svc}")
}

fn trusted_nets_of(p: &Phone, svc: &str) -> Vec<String> {
    p.store
        .get(&trusted_nets_key(svc))
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub(crate) fn account_lineage(p: &Phone, svc: &str) -> String {
    if let Some(existing) = p.store.get(&lineage_key(svc)).filter(|s| !s.is_empty()) {
        return existing;
    }
    let fresh = pm_sources::media_server::random_token(16);
    let mut stored = None;
    p.store.update(&lineage_key(svc), &mut |cur| {
        if let Some(c) = cur.as_deref().filter(|s| !s.is_empty()) {
            stored = Some(c.to_string());
            Some(c.to_string())
        } else {
            stored = Some(fresh.clone());
            Some(fresh.clone())
        }
    });
    stored.unwrap_or(fresh)
}

fn cancel_and_clear_runtime(p: &Phone, svc: &str) {
    if svc == plex::SOURCE_ID {
        p.plex_pins.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
    p.ephemeral_net_trust
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(svc);
    p.evict_media_http_pools();
    p.streams.cancel_source(svc);
    p.downloads.cancel_source(svc);
    super::item::invalidate_service_cache(svc);
}

fn clear_trusted_nets(p: &Phone, svc: &str) {
    let _ = p.store.put(&trusted_nets_key(svc), None);
    p.ephemeral_net_trust
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(svc);
}

fn record_network_trust(p: &Phone, svc: &str) -> Result<bool, SourceError> {
    let net = p.current_network_identity();
    if let Some(fp) = net.fingerprint {
        let key = trusted_nets_key(svc);
        let list_json = {
            let mut cur = trusted_nets_of(p, svc);
            cur.retain(|x| x != &fp);
            cur.push(fp);
            if cur.len() > MAX_TRUSTED_NETS {
                let drop = cur.len() - MAX_TRUSTED_NETS;
                cur.drain(0..drop);
            }
            serde_json::to_string(&cur).unwrap_or_else(|_| "[]".into())
        };
        let _ = p.store.put(&key, Some(&list_json));
        Ok(true)
    } else if p.has_network_probe() && net.handle.is_none() {
        Err(SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "Connect to Wi-Fi or a local network before confirming this server",
        ))
    } else {
        p.ephemeral_net_trust
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(svc.to_string(), net.handle);
        Ok(false)
    }
}

#[cfg(test)]
pub(crate) fn is_plain_http_for_phone(p: &Phone, url: &str) -> bool {
    if p.gate_all_plain_http.load(std::sync::atomic::Ordering::Acquire) && url.starts_with("http://") {
        return true;
    }
    pm_sources::media_server::is_plain_network_http(url)
}

#[cfg(not(test))]
pub(crate) fn is_plain_http_for_phone(_p: &Phone, url: &str) -> bool {
    pm_sources::media_server::is_plain_network_http(url)
}

pub(crate) fn is_http_network_trusted_for(p: &Phone, svc: &str, url: &str, net: &NetworkIdentity) -> bool {
    if !is_plain_http_for_phone(p, url) {
        return true;
    }
    if let Some(ref fp) = net.fingerprint {
        return trusted_nets_of(p, svc).iter().any(|x| x == fp);
    }
    if p.has_network_probe() && net.handle.is_none() {
        return false;
    }
    let mut eph = p.ephemeral_net_trust.lock().unwrap_or_else(|e| e.into_inner());
    match eph.get(svc) {
        Some(expected_handle) if *expected_handle == net.handle => true,
        Some(_) => {
            eph.remove(svc);
            false
        }
        None => false,
    }
}

pub(crate) fn is_http_network_trusted(p: &Phone, svc: &str, url: &str) -> bool {
    if !is_plain_http_for_phone(p, url) {
        return true;
    }
    let net = p.current_network_identity();
    is_http_network_trusted_for(p, svc, url, &net)
}

pub(crate) fn on_network_change_with_identity(p: &Phone, net: &NetworkIdentity) {
    let mut cleared_any = false;
    {
        let mut eph = p.ephemeral_net_trust.lock().unwrap_or_else(|e| e.into_inner());
        eph.retain(|_svc, expected| {
            let keep = net.fingerprint.is_none()
                && (!p.has_network_probe() || net.handle.is_some())
                && *expected == net.handle;
            if !keep {
                cleared_any = true;
            }
            keep
        });
    }
    for svc in ["subsonic", "jellyfin", "plex"] {
        if let Some(url) = server_url_of(p, svc) {
            if !is_http_network_trusted_for(p, svc, &url, net) {
                p.streams.cancel_source(svc);
                p.downloads.cancel_source(svc);
                super::item::invalidate_service_cache(svc);
                cleared_any = true;
            }
        }
    }
    if cleared_any {
        super::home::clear_cache_for(p);
    }
}

fn server_url_of(p: &Phone, svc: &str) -> Option<String> {
    match svc {
        "subsonic" => subsonic_server(p).map(|s| s.url),
        "jellyfin" => jellyfin_server(p).map(|s| s.url),
        "plex" => plex_server(p).map(|s| s.url),
        _ => None,
    }
}

fn untrusted_network_msg(svc: &str) -> String {
    format!(
        "This {} server uses plain http:// and this network isn’t trusted for it yet. Confirm it in Settings › Music services.",
        super::item::label(svc)
    )
}

#[derive(Clone)]
pub(crate) struct AuthBaseline {
    net: NetworkIdentity,
    generation: u64,
    lineage: String,
}

fn auth_baseline_now(p: &Phone, svc: &str) -> AuthBaseline {
    let (net, generation) = p.current_network_identity_and_gen();
    AuthBaseline {
        net,
        generation,
        lineage: account_lineage(p, svc),
    }
}

#[derive(Clone)]
pub(crate) struct PendingPlexPin {
    baseline: AuthBaseline,
    local_http: reqwest::Client,
    tripped: TrippedGate,
}

type TrippedGate = Arc<std::sync::Mutex<Option<(StatusCode, String)>>>;

fn trip_gate(slot: &Option<TrippedGate>, code: StatusCode, msg: String) -> String {
    if let Some(s) = slot {
        let mut g = s.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_none() {
            *g = Some((code, msg.clone()));
        }
    }
    msg
}

enum GateMode<'a> {
    Saved {
        url: &'a str,
        expected_lineage: Option<&'a str>,
    },
    SignIn {
        url: Option<&'a str>,
        baseline: &'a AuthBaseline,
        tripped: Option<TrippedGate>,
    },
}

/// Single plain-`http://` decision gate for saved requests and in-flight sign-ins alike:
/// captures `(NetworkIdentity, generation, account_lineage)` at flow start (`plex_start_pin` for
/// multi-poll PINs, or current state for direct sign-in) and re-verifies inside
/// DNS/connector/redirect callbacks before any connection is handed out.
fn http_gate(
    p: &Arc<Phone>,
    svc: &str,
    mode: GateMode<'_>,
) -> Result<(NetworkGate, (NetworkIdentity, u64)), SourceError> {
    let (live_start_net, live_start_gen) = p.current_network_identity_and_gen();
    let is_sign_in = matches!(mode, GateMode::SignIn { .. });
    let enforce_lineage = is_sign_in
        || matches!(
            mode,
            GateMode::Saved {
                expected_lineage: Some(_),
                ..
            }
        );
    let started_on = p.source_enabled(svc);
    let (expected_url, expected_net, start_gen, start_lin, tripped) = match mode {
        GateMode::Saved {
            url,
            expected_lineage,
        } => {
            p.ensure_source_on(svc)?;
            if !is_http_network_trusted_for(p, svc, url, &live_start_net) {
                return Err(SourceError::new(
                    StatusCode::PRECONDITION_REQUIRED,
                    untrusted_network_msg(svc),
                ));
            }
            let lin = expected_lineage
                .map(str::to_string)
                .unwrap_or_else(|| account_lineage(p, svc));
            (Some(url.to_string()), live_start_net, live_start_gen, lin, None)
        }
        GateMode::SignIn {
            url,
            baseline,
            tripped,
        } => {
            if url.is_some_and(|u| u.trim().starts_with("http://"))
                && p.has_network_probe()
                && baseline.net.fingerprint.is_none()
                && baseline.net.handle.is_none()
            {
                return Err(SourceError::new(
                    StatusCode::PRECONDITION_REQUIRED,
                    untrusted_network_msg(svc),
                ));
            }
            (
                None,
                baseline.net.clone(),
                baseline.generation,
                baseline.lineage.clone(),
                tripped,
            )
        }
    };
    let weak = Arc::downgrade(p);
    let svc_name = svc.to_string();
    let gate_expected_net = expected_net.clone();
    let gate: NetworkGate = Arc::new(move || {
        let Some(phone) = weak.upgrade() else {
            return Err("phone backend stopped".into());
        };
        if is_sign_in {
            if started_on && !phone.source_enabled(&svc_name) {
                return Err(trip_gate(
                    &tripped,
                    StatusCode::NOT_FOUND,
                    format!("{} is turned off", super::item::label(&svc_name)),
                ));
            }
        } else if let Err(e) = phone.ensure_source_on(&svc_name) {
            return Err(e.message);
        }
        if enforce_lineage && account_lineage(&phone, &svc_name) != start_lin {
            return Err(trip_gate(
                &tripped,
                StatusCode::PRECONDITION_FAILED,
                format!("{} account changed", super::item::label(&svc_name)),
            ));
        }
        if let Some(ref want_url) = expected_url {
            if server_url_of(&phone, &svc_name).as_deref() != Some(want_url.as_str()) {
                return Err(format!("{} connection changed", super::item::label(&svc_name)));
            }
        }
        let check_plain = expected_url
            .as_deref()
            .is_none_or(|u| is_plain_http_for_phone(&phone, u));
        if check_plain {
            let (live_net, live_gen) = phone.current_network_identity_and_gen();
            if live_net != gate_expected_net || live_gen != start_gen {
                return Err(trip_gate(
                    &tripped,
                    StatusCode::PRECONDITION_REQUIRED,
                    untrusted_network_msg(&svc_name),
                ));
            }
            if is_sign_in {
                if phone.has_network_probe() && live_net.fingerprint.is_none() && live_net.handle.is_none() {
                    return Err(trip_gate(
                        &tripped,
                        StatusCode::PRECONDITION_REQUIRED,
                        untrusted_network_msg(&svc_name),
                    ));
                }
            } else if let Some(ref want_url) = expected_url {
                if !is_http_network_trusted_for(&phone, &svc_name, want_url, &live_net) {
                    return Err(untrusted_network_msg(&svc_name));
                }
            }
        }
        Ok(())
    });
    Ok((gate, (expected_net, start_gen)))
}

/// Async client bound to the live plain-`http://` network gate for initial sign-in.
fn pending_auth_http_client(
    p: &Arc<Phone>,
    svc: &str,
    url: &str,
) -> Result<(reqwest::Client, AuthBaseline), SourceError> {
    let baseline = auth_baseline_now(p, svc);
    let (gate, _) = http_gate(
        p,
        svc,
        GateMode::SignIn {
            url: Some(url),
            baseline: &baseline,
            tripped: None,
        },
    )?;
    Ok((local_async_client_with_gate(gate), baseline))
}

/// Async client bound to live network verification for personal media servers.
pub(crate) fn async_http_client(
    p: &Arc<Phone>,
    svc: &str,
    url: &str,
) -> Result<reqwest::Client, SourceError> {
    if !is_plain_http_for_phone(p, url) {
        return Ok(async_client());
    }
    let (gate, (_, gen)) = http_gate(
        p,
        svc,
        GateMode::Saved {
            url,
            expected_lineage: None,
        },
    )?;
    Ok(p.cached_async_media_client((svc.to_string(), gen), || local_async_client_with_gate(gate)))
}

/// Async client for Plex: enforces public-HTTPS guard on `!owned` servers and the live
/// roaming gate on plain-`http://` owned servers.
pub(crate) fn plex_async_client(p: &Arc<Phone>, srv: &plex::Server) -> Result<reqwest::Client, SourceError> {
    if !srv.owned {
        return plex::async_client_for(srv, &p.test_origins);
    }
    async_http_client(p, plex::SOURCE_ID, &srv.url)
}

/// Blocking client bound to live network/account verification for personal media server streams
/// and downloads (`GateConnectorLayer` enforces the live gate on every connect and retry).
pub(crate) fn blocking_http_client(
    p: &Arc<Phone>,
    svc: &str,
    url: &str,
    expected_lineage: Option<&str>,
) -> Result<reqwest::blocking::Client, SourceError> {
    if let Some(want_lin) = expected_lineage {
        if account_lineage(p, svc) != want_lin {
            return Err(SourceError::new(
                StatusCode::PRECONDITION_FAILED,
                format!("{} account changed", super::item::label(svc)),
            ));
        }
    }
    if !is_plain_http_for_phone(p, url) {
        p.ensure_source_on(svc)?;
        return Ok(super::stream::server_blocking_client().clone());
    }
    let (gate, (_, gen)) = http_gate(
        p,
        svc,
        GateMode::Saved {
            url,
            expected_lineage,
        },
    )?;
    Ok(p.cached_blocking_media_client((svc.to_string(), gen), || {
        local_blocking_client_with_gate(gate, std::time::Duration::from_secs(120))
    }))
}

pub(crate) fn is_untrusted_server(p: &Phone, svc: &str) -> bool {
    server_url_of(p, svc).is_some_and(|u| !is_http_network_trusted(p, svc, &u))
}

fn ensure_http_network_trusted(p: &Phone, svc: &str, url: &str) -> Result<(), SourceError> {
    if is_http_network_trusted(p, svc, url) {
        return Ok(());
    }
    Err(SourceError::new(
        StatusCode::PRECONDITION_REQUIRED,
        untrusted_network_msg(svc),
    ))
}

pub(crate) fn on_vault_account_change(p: &Phone, svc: &str, kept: bool) {
    if !is_media_server(svc) {
        return;
    }
    clear_trusted_nets(p, svc);
    cancel_and_clear_runtime(p, svc);
    if kept {
        let fresh = pm_sources::media_server::random_token(16);
        let _ = p.store.put(&lineage_key(svc), Some(&fresh));
    } else {
        let _ = p.store.put(&lineage_key(svc), None);
    }
    super::home::clear_cache_for(p);
}

fn upstream_err(label: &str, msg: impl std::fmt::Display) -> SourceError {
    SourceError::new(StatusCode::BAD_GATEWAY, format!("{label}: {msg}"))
}

// ---- persisted server state ----

pub(crate) fn subsonic_server(p: &Phone) -> Option<opensubsonic::Server> {
    p.store
        .get(opensubsonic::SETTING)
        .and_then(|raw| serde_json::from_str(&raw).ok())
}

pub(crate) fn jellyfin_server(p: &Phone) -> Option<jellyfin::Server> {
    p.store
        .get(jellyfin::SETTING)
        .and_then(|raw| serde_json::from_str(&raw).ok())
}

pub(crate) fn plex_server(p: &Phone) -> Option<plex::Server> {
    p.store
        .get(plex::SETTING)
        .and_then(|raw| serde_json::from_str(&raw).ok())
}

pub(crate) fn plex_client_id(p: &Phone) -> String {
    if let Some(id) = p.store.get(plex::CLIENT_ID_SETTING).filter(|s| !s.is_empty()) {
        return id;
    }
    let id = format!("pubky-music-{}", pm_sources::media_server::random_token(12));
    let _ = p.store.put(plex::CLIENT_ID_SETTING, Some(&id));
    id
}

pub(crate) fn require_subsonic(p: &Phone) -> Result<opensubsonic::Server, SourceError> {
    p.ensure_source_on("subsonic")?;
    let srv = subsonic_server(p).ok_or_else(|| {
        SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "connect your Subsonic server first (Settings › Music services)",
        )
    })?;
    ensure_http_network_trusted(p, opensubsonic::SOURCE_ID, &srv.url)?;
    Ok(srv)
}

pub(crate) fn require_jellyfin(p: &Phone) -> Result<jellyfin::Server, SourceError> {
    p.ensure_source_on("jellyfin")?;
    let srv = jellyfin_server(p).ok_or_else(|| {
        SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "sign in to your Jellyfin first (Settings › Music services)",
        )
    })?;
    ensure_http_network_trusted(p, jellyfin::SOURCE_ID, &srv.url)?;
    Ok(srv)
}

pub(crate) fn require_plex(p: &Phone) -> Result<plex::Server, SourceError> {
    p.ensure_source_on("plex")?;
    let srv = plex_server(p).ok_or_else(|| {
        SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "connect your Plex first (Settings › Music services)",
        )
    })?;
    ensure_http_network_trusted(p, plex::SOURCE_ID, &srv.url)?;
    Ok(srv)
}

pub(crate) fn subsonic_streams(p: &Phone) -> bool {
    p.source_enabled("subsonic")
        && subsonic_server(p).is_some_and(|s| is_http_network_trusted(p, opensubsonic::SOURCE_ID, &s.url))
}

pub(crate) fn jellyfin_streams(p: &Phone) -> bool {
    p.source_enabled("jellyfin")
        && jellyfin_server(p).is_some_and(|s| is_http_network_trusted(p, jellyfin::SOURCE_ID, &s.url))
}

pub(crate) fn plex_streams(p: &Phone) -> bool {
    p.source_enabled("plex")
        && plex_server(p).is_some_and(|s| is_http_network_trusted(p, plex::SOURCE_ID, &s.url))
}

pub(crate) fn subsonic_source_row(p: &Phone) -> Value {
    let srv = subsonic_server(p);
    let enabled = p.source_enabled("subsonic");
    let untrusted = srv
        .as_ref()
        .is_some_and(|v| !is_http_network_trusted(p, opensubsonic::SOURCE_ID, &v.url));
    json!({
        "id": opensubsonic::SOURCE_ID,
        "name": srv
            .as_ref()
            .map(opensubsonic::server_name)
            .unwrap_or_else(|| "Your server".into()),
        "description": match &srv {
            Some(v) => format!("Your Subsonic server at {}", v.url),
            None => "Navidrome, Airsonic, Gonic, Ampache or any OpenSubsonic server you run".into(),
        },
        "status": if srv.is_none() { "needs_config" } else if untrusted { "network_untrusted" } else { "ready" },
        "network_untrusted": untrusted,
        "enabled": enabled,
        "features": ["search", "play", "playlists", "downloads"],
        "downloadable": true,
        "healthy": enabled && srv.is_some() && !untrusted,
    })
}

pub(crate) fn jellyfin_source_row(p: &Phone) -> Value {
    let srv = jellyfin_server(p);
    let enabled = p.source_enabled("jellyfin");
    let untrusted = srv
        .as_ref()
        .is_some_and(|v| !is_http_network_trusted(p, jellyfin::SOURCE_ID, &v.url));
    json!({
        "id": jellyfin::SOURCE_ID,
        "name": "Jellyfin",
        "description": match &srv {
            Some(v) => format!(
                "Your Jellyfin{} at {}",
                v.server_name
                    .as_ref()
                    .map(|n| format!(" “{n}”"))
                    .unwrap_or_default(),
                v.url
            ),
            None => "Your Jellyfin or Emby server's music".into(),
        },
        "status": if srv.is_none() { "needs_config" } else if untrusted { "network_untrusted" } else { "ready" },
        "network_untrusted": untrusted,
        "enabled": enabled,
        "features": ["search", "play", "playlists", "downloads"],
        "downloadable": true,
        "healthy": enabled && srv.is_some() && !untrusted,
    })
}

pub(crate) fn plex_source_row(p: &Phone) -> Value {
    let srv = plex_server(p);
    let enabled = p.source_enabled("plex");
    let untrusted = srv
        .as_ref()
        .is_some_and(|v| !is_http_network_trusted(p, plex::SOURCE_ID, &v.url));
    json!({
        "id": plex::SOURCE_ID,
        "name": "Plex",
        "description": match &srv {
            Some(v) => format!(
                "Your Plex{} at {}",
                v.server_name
                    .as_ref()
                    .map(|n| format!(" “{n}”"))
                    .unwrap_or_default(),
                v.url
            ),
            None => "Your Plex Media Server's music".into(),
        },
        "status": if srv.is_none() { "needs_config" } else if untrusted { "network_untrusted" } else { "ready" },
        "network_untrusted": untrusted,
        "enabled": enabled,
        "stage": "beta",
        "features": ["search", "play", "downloads"],
        "downloadable": true,
        "healthy": enabled && srv.is_some() && !untrusted,
    })
}

fn save_json(
    p: &Phone,
    service: &str,
    key: &str,
    json_val: String,
    url: &str,
    expected_auth: &AuthBaseline,
) -> Result<(), Box<Response>> {
    if account_lineage(p, service) != expected_auth.lineage {
        return Err(Box::new(err(
            StatusCode::PRECONDITION_FAILED,
            &format!("{} account changed", super::item::label(service)),
        )));
    }
    if url.starts_with("http://") {
        let (live_net, live_gen) = p.current_network_identity_and_gen();
        let offline = p.has_network_probe() && live_net.fingerprint.is_none() && live_net.handle.is_none();
        if offline || live_net != expected_auth.net || live_gen != expected_auth.generation {
            return Err(Box::new(err(
                StatusCode::PRECONDITION_REQUIRED,
                &untrusted_network_msg(service),
            )));
        }
    }
    let fresh_lineage = pm_sources::media_server::random_token(16);
    let kept = vault::sign_in_here(p, service, |store| {
        store.update(key, &mut |_| Some(json_val.clone()));
        store.update(&lineage_key(service), &mut |_| Some(fresh_lineage.clone()));
        true
    })
    .map_err(|e| Box::new(err(StatusCode::INTERNAL_SERVER_ERROR, &e)))?;
    if !kept {
        return Err(Box::new(err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "the sign-in couldn't be kept on this phone",
        )));
    }
    clear_trusted_nets(p, service);
    cancel_and_clear_runtime(p, service);
    if is_plain_http_for_phone(p, url) {
        let _ = record_network_trust(p, service);
    }
    super::home::clear_cache_for(p);
    Ok(())
}

fn server_view_with_trust<T: serde::Serialize>(p: &Phone, svc: &str, url: Option<&str>, view: T) -> Response {
    let mut v = serde_json::to_value(view).expect("serializes");
    v["network_untrusted"] = json!(url.is_some_and(|u| !is_http_network_trusted(p, svc, u)));
    Json(v).into_response()
}

pub(crate) async fn trust_network(State(p): State<Arc<Phone>>, Path(source): Path<String>) -> Response {
    if !is_media_server(&source) {
        return err(StatusCode::NOT_FOUND, "no plain-HTTP server source matched");
    }
    if let Err(e) = p.ensure_source_on(&source) {
        return source_err(e);
    }
    if server_url_of(&p, &source).is_none() {
        return err(
            StatusCode::PRECONDITION_FAILED,
            "connect this server first (Settings › Music services)",
        );
    }
    let persistent = match record_network_trust(&p, &source) {
        Ok(b) => b,
        Err(e) => return source_err(e),
    };
    super::home::clear_cache_for(&p);
    let row = match source.as_str() {
        "subsonic" => subsonic_source_row(&p),
        "jellyfin" => jellyfin_source_row(&p),
        "plex" => plex_source_row(&p),
        _ => Value::Null,
    };
    Json(json!({
        "trusted": true,
        "persistent": persistent,
        "source": row,
    }))
    .into_response()
}

// ---- covers (route relay + downloads cover bytes) ----

async fn relay_image_response(
    resp: reqwest::Response,
    label: &str,
) -> Result<(&'static str, Vec<u8>), SourceError> {
    if !resp.status().is_success() {
        return Err(if resp.status() == StatusCode::NOT_FOUND {
            SourceError::not_found(format!("{label} has no cover for this item"))
        } else {
            upstream_err(label, format!("answered {}", resp.status()))
        });
    }
    let said = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if said == "application/json" || said == "text/xml" || said == "application/xml" || said.ends_with("+xml")
    {
        return Err(SourceError::not_found(format!(
            "{label} has no cover for this item"
        )));
    }
    let bytes = pm_sources::capped::bytes(resp, COVER_MAX_BYTES)
        .await
        .map_err(|e| upstream_err(label, e))?;
    let mime = pm_library::image_type(&bytes)
        .ok_or_else(|| SourceError::not_found(format!("{label} returned no valid picture")))?;
    Ok((mime, bytes))
}

fn picture_response(mime: &'static str, bytes: Vec<u8>) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, crate::server::PASSIVE_CSP)
        .header(header::CACHE_CONTROL, "private, max-age=3600")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub(crate) async fn fetch_subsonic_cover(
    p: &Arc<Phone>,
    id: &str,
) -> Result<(&'static str, Vec<u8>), SourceError> {
    let id = opensubsonic::valid_id(id)?;
    let srv = require_subsonic(p)?;
    let http = async_http_client(p, opensubsonic::SOURCE_ID, &srv.url)?;
    let url = opensubsonic::signed_url(&srv, "getCoverArt", &[("id", id), ("size", "600")])
        .map_err(|e| upstream_err("your Subsonic server", e))?;
    let resp = http
        .get(url)
        .send()
        .await
        .map_err(|e| upstream_err("your Subsonic server", e.without_url()))?;
    relay_image_response(resp, "your Subsonic server").await
}

pub(crate) async fn fetch_jellyfin_cover(
    p: &Arc<Phone>,
    id: &str,
) -> Result<(&'static str, Vec<u8>), SourceError> {
    let id = jellyfin::valid_id(id)?;
    let srv = require_jellyfin(p)?;
    let http = async_http_client(p, jellyfin::SOURCE_ID, &srv.url)?;
    let url = jellyfin::upstream_cover_url(&srv, id);
    let resp = http
        .get(url)
        .header(
            reqwest::header::AUTHORIZATION,
            jellyfin::auth_header(&srv.device_id, Some(&srv.token)),
        )
        .send()
        .await
        .map_err(|e| upstream_err("Jellyfin", e.without_url()))?;
    relay_image_response(resp, "Jellyfin").await
}

pub(crate) async fn fetch_plex_cover(
    p: &Arc<Phone>,
    id: &str,
    ver: &str,
) -> Result<(&'static str, Vec<u8>), SourceError> {
    let id = plex::valid_id(id)?;
    let ver = plex::valid_id(ver)?;
    let srv = require_plex(p)?;
    let cid = plex_client_id(p);
    let http = plex_async_client(p, &srv)?;
    let url = plex::upstream_cover_url(&srv, id, ver);
    let resp = plex::with_headers(http.get(url), &cid, Some(&srv.token))
        .header(reqwest::header::ACCEPT, "*/*")
        .send()
        .await
        .map_err(|e| upstream_err("Plex", e.without_url()))?;
    relay_image_response(resp, "Plex").await
}

/// Fetches a relative `/v1/sources/{source}/cover/...` path only for the matching download `source`.
pub(crate) async fn fetch_cover_for_download(
    p: &Arc<Phone>,
    source: &str,
    path: &str,
) -> Option<(String, Vec<u8>)> {
    let res = match source {
        "subsonic" => {
            let id = path.strip_prefix("/v1/sources/subsonic/cover/")?;
            fetch_subsonic_cover(p, id).await
        }
        "jellyfin" => {
            let id = path.strip_prefix("/v1/sources/jellyfin/cover/")?;
            fetch_jellyfin_cover(p, id).await
        }
        "plex" => {
            let rest = path.strip_prefix("/v1/sources/plex/cover/")?;
            let (id, ver) = rest.split_once('/')?;
            fetch_plex_cover(p, id, ver).await
        }
        _ => return None,
    };
    res.ok().map(|(mime, bytes)| (mime.to_string(), bytes))
}

pub(crate) async fn subsonic_cover(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    match fetch_subsonic_cover(&p, &id).await {
        Ok((mime, bytes)) => picture_response(mime, bytes),
        Err(e) => source_err(e),
    }
}

pub(crate) async fn jellyfin_cover(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    match fetch_jellyfin_cover(&p, &id).await {
        Ok((mime, bytes)) => picture_response(mime, bytes),
        Err(e) => source_err(e),
    }
}

pub(crate) async fn plex_cover(
    State(p): State<Arc<Phone>>,
    Path((id, ver)): Path<(String, String)>,
) -> Response {
    match fetch_plex_cover(&p, &id, &ver).await {
        Ok((mime, bytes)) => picture_response(mime, bytes),
        Err(e) => source_err(e),
    }
}

// ---- OpenSubsonic routes ----

pub(crate) async fn subsonic_get(State(p): State<Arc<Phone>>) -> Response {
    let srv = subsonic_server(&p);
    server_view_with_trust(
        &p,
        opensubsonic::SOURCE_ID,
        srv.as_ref().map(|s| s.url.as_str()),
        opensubsonic::view(srv.as_ref()),
    )
}

pub(crate) async fn subsonic_set(
    State(p): State<Arc<Phone>>,
    Json(body): Json<opensubsonic::SubsonicServerForm>,
) -> Response {
    let (local_http, auth_base) = match pending_auth_http_client(&p, opensubsonic::SOURCE_ID, &body.url) {
        Ok(pair) => pair,
        Err(e) => return source_err(e),
    };
    let srv = match opensubsonic::connect_with_local_client(&async_client(), body, local_http).await {
        Ok(s) => s,
        Err(e) => return source_err(e),
    };
    let json_str = serde_json::to_string(&srv).expect("serializes");
    if let Err(r) = save_json(
        &p,
        opensubsonic::SOURCE_ID,
        opensubsonic::SETTING,
        json_str,
        &srv.url,
        &auth_base,
    ) {
        return *r;
    }
    tracing::info!(url = %srv.url, kind = ?srv.kind, "phone mode: Subsonic server connected");
    server_view_with_trust(
        &p,
        opensubsonic::SOURCE_ID,
        Some(&srv.url),
        opensubsonic::view(Some(&srv)),
    )
}

pub(crate) async fn subsonic_forget(State(p): State<Arc<Phone>>) -> Response {
    if let Err(e) = p.store.put(opensubsonic::SETTING, None) {
        return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string());
    }
    on_vault_account_change(&p, opensubsonic::SOURCE_ID, false);
    server_view_with_trust(&p, opensubsonic::SOURCE_ID, None, opensubsonic::view(None))
}

pub(crate) async fn subsonic_playlists(State(p): State<Arc<Phone>>) -> Response {
    let srv = match require_subsonic(&p) {
        Ok(s) => s,
        Err(e) => return source_err(e),
    };
    let http = match async_http_client(&p, opensubsonic::SOURCE_ID, &srv.url) {
        Ok(c) => c,
        Err(e) => return source_err(e),
    };
    match opensubsonic::playlists(&http, &srv).await {
        Ok(list) => Json(list).into_response(),
        Err(e) => source_err(e),
    }
}

pub(crate) async fn subsonic_import_playlist(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
) -> Response {
    let srv = match require_subsonic(&p) {
        Ok(s) => s,
        Err(e) => return source_err(e),
    };
    let http = match async_http_client(&p, opensubsonic::SOURCE_ID, &srv.url) {
        Ok(c) => c,
        Err(e) => return source_err(e),
    };
    let pl = match opensubsonic::playlist_for_import(&http, &srv, &id).await {
        Ok(pl) => pl,
        Err(e) => return source_err(e),
    };
    let imported = pl.uris.len();
    let detail = match super::collections::create_imported(&p, pl.name, pl.description, &pl.uris, &pl.sources)
    {
        Ok(d) => d,
        Err(r) => return *r,
    };
    Json(json!({
        "imported": imported,
        "skipped": pl.skipped,
        "omitted": pl.omitted,
        "truncated": pl.omitted > 0,
        "playlist": detail,
    }))
    .into_response()
}

// ---- Jellyfin routes ----

pub(crate) async fn jellyfin_get(State(p): State<Arc<Phone>>) -> Response {
    let srv = jellyfin_server(&p);
    server_view_with_trust(
        &p,
        jellyfin::SOURCE_ID,
        srv.as_ref().map(|s| s.url.as_str()),
        jellyfin::view(srv.as_ref()),
    )
}

pub(crate) async fn jellyfin_sign_in(
    State(p): State<Arc<Phone>>,
    Json(body): Json<jellyfin::JellyfinSignIn>,
) -> Response {
    let (local_http, auth_base) = match pending_auth_http_client(&p, jellyfin::SOURCE_ID, &body.url) {
        Ok(pair) => pair,
        Err(e) => return source_err(e),
    };
    let existing = jellyfin_server(&p).map(|s| s.device_id);
    let srv =
        match jellyfin::sign_in_with_local_client(&async_client(), body, existing.as_deref(), local_http)
            .await
        {
            Ok(s) => s,
            Err(e) => return source_err(e),
        };
    let json_str = serde_json::to_string(&srv).expect("serializes");
    if let Err(r) = save_json(
        &p,
        jellyfin::SOURCE_ID,
        jellyfin::SETTING,
        json_str,
        &srv.url,
        &auth_base,
    ) {
        return *r;
    }
    tracing::info!(url = %srv.url, user = %srv.user_name, "phone mode: Jellyfin signed in");
    server_view_with_trust(
        &p,
        jellyfin::SOURCE_ID,
        Some(&srv.url),
        jellyfin::view(Some(&srv)),
    )
}

pub(crate) async fn jellyfin_sign_out(State(p): State<Arc<Phone>>) -> Response {
    if let Some(srv) = jellyfin_server(&p) {
        if let Ok(http) = async_http_client(&p, jellyfin::SOURCE_ID, &srv.url) {
            jellyfin::sign_out_upstream(&http, &srv).await;
        }
    }
    if let Err(e) = p.store.put(jellyfin::SETTING, None) {
        return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string());
    }
    on_vault_account_change(&p, jellyfin::SOURCE_ID, false);
    server_view_with_trust(&p, jellyfin::SOURCE_ID, None, jellyfin::view(None))
}

pub(crate) async fn jellyfin_playlists(State(p): State<Arc<Phone>>) -> Response {
    let srv = match require_jellyfin(&p) {
        Ok(s) => s,
        Err(e) => return source_err(e),
    };
    let http = match async_http_client(&p, jellyfin::SOURCE_ID, &srv.url) {
        Ok(c) => c,
        Err(e) => return source_err(e),
    };
    match jellyfin::playlists(&http, &srv).await {
        Ok(list) => Json(list).into_response(),
        Err(e) => source_err(e),
    }
}

pub(crate) async fn jellyfin_import_playlist(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
) -> Response {
    let srv = match require_jellyfin(&p) {
        Ok(s) => s,
        Err(e) => return source_err(e),
    };
    let http = match async_http_client(&p, jellyfin::SOURCE_ID, &srv.url) {
        Ok(c) => c,
        Err(e) => return source_err(e),
    };
    let pl = match jellyfin::playlist_for_import(&http, &srv, &id).await {
        Ok(pl) => pl,
        Err(e) => return source_err(e),
    };
    let imported = pl.uris.len();
    let detail = match super::collections::create_imported(&p, pl.name, pl.description, &pl.uris, &pl.sources)
    {
        Ok(d) => d,
        Err(r) => return *r,
    };
    Json(json!({
        "imported": imported,
        "skipped": pl.skipped,
        "omitted": pl.omitted,
        "truncated": pl.omitted > 0,
        "playlist": detail,
    }))
    .into_response()
}

// ---- Plex routes ----

pub(crate) async fn plex_get(State(p): State<Arc<Phone>>) -> Response {
    let srv = plex_server(&p);
    server_view_with_trust(
        &p,
        plex::SOURCE_ID,
        srv.as_ref().map(|s| s.url.as_str()),
        plex::view(srv.as_ref()),
    )
}

pub(crate) async fn plex_connect(
    State(p): State<Arc<Phone>>,
    Json(body): Json<plex::PlexConnect>,
) -> Response {
    if let Err(e) = p.ensure_source_on("plex") {
        return source_err(e);
    }
    let (local_http, auth_base) = match pending_auth_http_client(&p, plex::SOURCE_ID, &body.url) {
        Ok(pair) => pair,
        Err(e) => return source_err(e),
    };
    let cid = plex_client_id(&p);
    let srv = match plex::connect_direct_with_local_client(&async_client(), &cid, body, local_http).await {
        Ok(s) => s,
        Err(e) => return source_err(e),
    };
    let json_str = serde_json::to_string(&srv).expect("serializes");
    if let Err(r) = save_json(&p, plex::SOURCE_ID, plex::SETTING, json_str, &srv.url, &auth_base) {
        return *r;
    }
    tracing::info!(url = %srv.url, server = ?srv.server_name, "phone mode: Plex connected");
    server_view_with_trust(&p, plex::SOURCE_ID, Some(&srv.url), plex::view(Some(&srv)))
}

pub(crate) async fn plex_disconnect(State(p): State<Arc<Phone>>) -> Response {
    if let Err(e) = p.store.put(plex::SETTING, None) {
        return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string());
    }
    on_vault_account_change(&p, plex::SOURCE_ID, false);
    server_view_with_trust(&p, plex::SOURCE_ID, None, plex::view(None))
}

fn plex_pin_restart_msg() -> &'static str {
    "Your network or session changed. Start Sign in with Plex again."
}

pub(crate) async fn plex_start_pin(State(p): State<Arc<Phone>>) -> Response {
    if let Err(e) = p.ensure_source_on("plex") {
        return source_err(e);
    }
    let baseline = auth_baseline_now(&p, plex::SOURCE_ID);
    let tripped: TrippedGate = Arc::new(std::sync::Mutex::new(None));
    let (gate, _) = match http_gate(
        &p,
        plex::SOURCE_ID,
        GateMode::SignIn {
            url: None,
            baseline: &baseline,
            tripped: Some(tripped.clone()),
        },
    ) {
        Ok(pair) => pair,
        Err(e) => return source_err(e),
    };
    let local_http = local_async_client_with_gate(gate);
    let cid = plex_client_id(&p);
    let tv = p.plex_tv_base.read().unwrap().clone();
    match plex::start_pin(&async_client(), &cid, &tv).await {
        Ok(pin) => {
            if p.closed()
                || p.ensure_source_on(plex::SOURCE_ID).is_err()
                || account_lineage(&p, plex::SOURCE_ID) != baseline.lineage
            {
                return err(StatusCode::PRECONDITION_FAILED, "Plex sign-in stopped");
            }
            let pending = PendingPlexPin {
                baseline,
                local_http,
                tripped,
            };
            let mut pins = p.plex_pins.lock().unwrap_or_else(|e| e.into_inner());
            pins.retain(|(id, _)| *id != pin.id);
            if pins.len() >= 32 {
                let drop = pins.len() - 31;
                pins.drain(0..drop);
            }
            pins.push((pin.id, pending));
            Json(pin).into_response()
        }
        Err(e) => source_err(e),
    }
}

pub(crate) async fn plex_poll_pin(State(p): State<Arc<Phone>>, Path(id): Path<u64>) -> Response {
    if let Err(e) = p.ensure_source_on("plex") {
        return source_err(e);
    }
    let Some(pending) = p
        .plex_pins
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .rfind(|(pid, _)| *pid == id)
        .map(|(_, entry)| entry.clone())
    else {
        return err(StatusCode::PRECONDITION_REQUIRED, plex_pin_restart_msg());
    };
    if account_lineage(&p, plex::SOURCE_ID) != pending.baseline.lineage {
        return err(
            StatusCode::PRECONDITION_FAILED,
            "Plex account changed. Start Sign in with Plex again.",
        );
    }
    let (live_net, live_gen) = p.current_network_identity_and_gen();
    let offline = p.has_network_probe() && live_net.fingerprint.is_none() && live_net.handle.is_none();
    if offline || live_net != pending.baseline.net || live_gen != pending.baseline.generation {
        return err(StatusCode::PRECONDITION_REQUIRED, plex_pin_restart_msg());
    }
    let cid = plex_client_id(&p);
    let tv = p.plex_tv_base.read().unwrap().clone();
    let out = match plex::poll_pin_with_local_client(
        &async_client(),
        &cid,
        &tv,
        id,
        "signed in to Plex, but none of your servers answered from this phone: connect by address and token instead",
        &p.test_origins,
        pending.local_http,
    )
    .await
    {
        Ok(o) => o,
        Err(e) => {
            if let Some((code, msg)) = pending.tripped.lock().unwrap_or_else(|e| e.into_inner()).take() {
                return err(code, &msg);
            }
            return source_err(e);
        }
    };
    match out {
        plex::PinOutcome::Waiting => Json(plex::PlexPinStatus {
            status: "waiting".into(),
            server: plex::view(None),
        })
        .into_response(),
        plex::PinOutcome::Expired => {
            p.plex_pins
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .retain(|(pid, _)| *pid != id);
            Json(plex::PlexPinStatus {
                status: "expired".into(),
                server: plex::view(None),
            })
            .into_response()
        }
        plex::PinOutcome::Connected(srv) => {
            let json_str = serde_json::to_string(&srv).expect("serializes");
            if let Err(r) = save_json(
                &p,
                plex::SOURCE_ID,
                plex::SETTING,
                json_str,
                &srv.url,
                &pending.baseline,
            ) {
                return *r;
            }
            p.plex_pins
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .retain(|(pid, _)| *pid != id);
            tracing::info!(url = %srv.url, server = ?srv.server_name, "phone mode: Plex PIN connected");
            Json(plex::PlexPinStatus {
                status: "connected".into(),
                server: plex::view(Some(&srv)),
            })
            .into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cross_source_download_cover_fetch_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::open(crate::phone::Config {
            dir: dir.path().join("phone"),
            cache: dir.path().join("cache"),
            version: "0.0-test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        assert!(
            fetch_cover_for_download(&phone, "podcasts", "/v1/sources/jellyfin/cover/abc")
                .await
                .is_none()
        );
        assert!(
            fetch_cover_for_download(&phone, "subsonic", "/v1/sources/plex/cover/500/12")
                .await
                .is_none()
        );
        phone.close();
    }

    #[tokio::test]
    async fn roaming_plain_http_gate_and_ephemeral_handle_invalidation() {
        use std::sync::Mutex;
        let dir = tempfile::tempdir().unwrap();
        let phone_dir = dir.path().join("phone");
        let cache_dir = dir.path().join("cache");
        let state = Arc::new(Mutex::new((Some("home-net".to_string()), Some("h1".to_string()))));

        let phone = Phone::open(crate::phone::Config {
            dir: phone_dir.clone(),
            cache: cache_dir.clone(),
            version: "0.0-test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        let probe_st = state.clone();
        phone.set_network_probe(move || {
            let g = probe_st.lock().unwrap().clone();
            crate::phone::NetworkIdentity::from(g)
        });

        let srv = opensubsonic::Server {
            url: "http://192.168.1.20:4533".into(),
            user: "alice".into(),
            password: "pw".into(),
            ..Default::default()
        };
        let auth_base = auth_baseline_now(&phone, opensubsonic::SOURCE_ID);
        save_json(
            &phone,
            opensubsonic::SOURCE_ID,
            opensubsonic::SETTING,
            serde_json::to_string(&srv).unwrap(),
            &srv.url,
            &auth_base,
        )
        .unwrap();

        // Trusted on home-net.
        assert!(require_subsonic(&phone).is_ok());
        assert!(subsonic_streams(&phone));

        // Roaming to another network blocks before dialing.
        *state.lock().unwrap() = (Some("cafe-net".into()), Some("h2".into()));
        let err = require_subsonic(&phone).unwrap_err();
        assert_eq!(err.status, StatusCode::PRECONDITION_REQUIRED);
        assert!(!subsonic_streams(&phone));
        assert_eq!(subsonic_source_row(&phone)["network_untrusted"], json!(true));

        // One-tap confirmation trusts cafe-net persistently.
        let resp = trust_network(State(phone.clone()), Path("subsonic".into())).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(require_subsonic(&phone).is_ok());

        // Switching to unidentifiable network (None, cell-1) blocks until confirmed, then resets on cell-2.
        *state.lock().unwrap() = (None, Some("cell-1".into()));
        assert_eq!(
            require_subsonic(&phone).unwrap_err().status,
            StatusCode::PRECONDITION_REQUIRED
        );
        let resp2 = trust_network(State(phone.clone()), Path("subsonic".into())).await;
        assert_eq!(resp2.status(), StatusCode::OK);
        assert!(require_subsonic(&phone).is_ok());
        *state.lock().unwrap() = (None, Some("cell-2".into()));
        assert_eq!(
            require_subsonic(&phone).unwrap_err().status,
            StatusCode::PRECONDITION_REQUIRED
        );

        // Switching to (None, None) when an OS probe is active MUST fail closed (off-network / probe error)
        // rather than matching `None == None` across roaming.
        *state.lock().unwrap() = (None, None);
        assert_eq!(
            require_subsonic(&phone).unwrap_err().status,
            StatusCode::PRECONDITION_REQUIRED
        );
        let deny = trust_network(State(phone.clone()), Path("subsonic".into())).await;
        assert_eq!(deny.status(), StatusCode::PRECONDITION_FAILED);
        assert_eq!(
            require_subsonic(&phone).unwrap_err().status,
            StatusCode::PRECONDITION_REQUIRED
        );

        // Switching back to a previously confirmed fingerprint still requires confirmation after vault change.
        on_vault_account_change(&phone, "subsonic", true);
        *state.lock().unwrap() = (Some("home-net".into()), Some("h1".into()));
        assert_eq!(
            require_subsonic(&phone).unwrap_err().status,
            StatusCode::PRECONDITION_REQUIRED
        );

        phone.close();
    }
}
