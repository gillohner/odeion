//! Phone-mode YouTube Option B runtime (Android APKs only, `phone-youtube` feature).
//!
//! Lazily extracts stripped PEP 738 Python 3.14 stdlib + pure-Python `yt-dlp` on first use,
//! loads `libpython3.14.so` via `dlopen`, registers the built-in `_odeion` extension module
//! (guarded HTTP via `pm_sources::guarded` + JS challenge evaluation via MIT `rquickjs`), and
//! runs all YouTube searches / resolutions on one dedicated worker thread. Never runs at startup
//! while YouTube is off.

use base64::Engine;
use jni021::objects::JValue;
use rquickjs::{CatchResultExt, Context, Function, Object, Runtime};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

const PYTHON_TIMEOUT: Duration = Duration::from_secs(45);
const JS_TIMEOUT: Duration = Duration::from_secs(15);
const WORKER_STACK_BYTES: usize = 8 * 1024 * 1024;
const JS_MEMORY_LIMIT: usize = 96 * 1024 * 1024;
const JS_STACK_LIMIT: usize = 512 * 1024;
const MAX_JS_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_HTTP_REQ_BODY_BYTES: usize = 1024 * 1024;
const MAX_HTTP_BODY_BYTES: usize = 8 * 1024 * 1024;
const PY_FILE_INPUT: c_int = 257;
const METH_O: c_int = 0x0008;

struct AssetsHandle {
    vm: jni021::JavaVM,
    activity: jni021::objects::GlobalRef,
    class: jni021::objects::GlobalRef,
}

static GLOBAL_HTTP_CTX: OnceLock<RwLock<HttpBridge>> = OnceLock::new();
static ASSETS_HANDLE: Mutex<Option<Arc<AssetsHandle>>> = Mutex::new(None);
static PREPARED_ASSETS: Mutex<Option<(String, String, String)>> = Mutex::new(None);
static CPYTHON_ONCE: OnceLock<Result<mpsc::Sender<Cmd>, String>> = OnceLock::new();
static PY_SWITCH_LOCK: Mutex<u64> = Mutex::new(0);
static NEXT_BACKEND_ID: AtomicU64 = AtomicU64::new(1);
static ACTIVE_OP_CANCEL: OnceLock<Mutex<Option<pm_sources::youtube::Cancel>>> = OnceLock::new();
static ACTIVE_HTTP_THREADS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
const MAX_INFLIGHT_HTTP_THREADS: usize = 16;

fn active_cancel_slot() -> &'static Mutex<Option<pm_sources::youtube::Cancel>> {
    ACTIVE_OP_CANCEL.get_or_init(|| Mutex::new(None))
}

fn current_op_cancel() -> Option<pm_sources::youtube::Cancel> {
    active_cancel_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

fn active_op_cancelled() -> bool {
    current_op_cancel().is_some_and(|c| c.is_cancelled())
}

struct ResetActiveCancel;

impl Drop for ResetActiveCancel {
    fn drop(&mut self) {
        *active_cancel_slot().lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

struct DecrHttpThreads;

impl Drop for DecrHttpThreads {
    fn drop(&mut self) {
        ACTIVE_HTTP_THREADS.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Clone)]
struct HttpBridge {
    backend_id: u64,
    allow: pm_sources::guarded::TestAllow,
    client: reqwest::blocking::Client,
}

#[derive(Deserialize)]
struct PyHttpReq {
    method: String,
    url: String,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    body_b64: String,
    #[serde(default)]
    timeout_ms: u64,
}

#[derive(Serialize)]
struct PyHttpResp {
    status: u16,
    url: String,
    headers: Vec<(String, String)>,
    body_b64: String,
}

enum Cmd {
    Call {
        req_json: String,
        cancel: pm_sources::youtube::Cancel,
        reply: Arc<Mutex<Option<Result<String, String>>>>,
    },
}

pub struct YoutubePyBackend {
    id: u64,
    app: AppHandle,
    allow: pm_sources::guarded::TestAllow,
    override_zip: Arc<Mutex<Option<PathBuf>>>,
}

impl YoutubePyBackend {
    pub fn new(app: AppHandle, allow: pm_sources::guarded::TestAllow, override_zip: Option<PathBuf>) -> Self {
        Self {
            id: NEXT_BACKEND_ID.fetch_add(1, Ordering::Relaxed),
            app,
            allow,
            override_zip: Arc::new(Mutex::new(override_zip)),
        }
    }

    fn refresh_http_bridge(&self) {
        if let Some(lock) = GLOBAL_HTTP_CTX.get() {
            if let Ok(mut guard) = lock.write() {
                if guard.backend_id == self.id {
                    return;
                }
                let next_client =
                    pm_sources::guarded::blocking_client(Duration::from_secs(30), self.allow.clone());
                let old_client = std::mem::replace(&mut guard.client, next_client);
                guard.allow = self.allow.clone();
                guard.backend_id = self.id;
                // Drop any blocking reqwest runtime outside any async worker thread.
                let _ = std::thread::Builder::new()
                    .name("odeion-py-drop".into())
                    .spawn(move || drop(old_client));
            }
        } else {
            let _ = GLOBAL_HTTP_CTX.set(RwLock::new(HttpBridge {
                backend_id: self.id,
                allow: self.allow.clone(),
                client: pm_sources::guarded::blocking_client(Duration::from_secs(30), self.allow.clone()),
            }));
        }
    }

    fn send_cmd(
        &self,
        payload: serde_json::Value,
        cancel: &pm_sources::youtube::Cancel,
    ) -> Result<String, String> {
        if cancel.is_cancelled() {
            return Err("YouTube lookup cancelled".into());
        }
        let tx = self.ensure_worker()?;
        call_via_tx(&tx, payload, cancel)
    }

    fn ensure_worker(&self) -> Result<mpsc::Sender<Cmd>, String> {
        let mut active = PY_SWITCH_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tx = if let Some(res) = CPYTHON_ONCE.get() {
            res.as_ref().map_err(|e| e.clone())?.clone()
        } else {
            let handle = get_assets_handle(&self.app)?;
            let (py_home, native_lib_dir, dynload_libs) = ensure_prepared_assets(&handle)?;
            CPYTHON_ONCE
                .get_or_init(|| spawn_cpython(py_home, native_lib_dir, dynload_libs))
                .as_ref()
                .map_err(|e| e.clone())?
                .clone()
        };
        self.refresh_http_bridge();
        if *active != self.id {
            let ov = self
                .override_zip
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            let cancel = pm_sources::youtube::Cancel::new();
            call_via_tx(
                &tx,
                serde_json::json!({
                    "op": "set_override",
                    "zip_path": ov.as_deref().and_then(|p| p.to_str()),
                }),
                &cancel,
            )?;
            *active = self.id;
        }
        Ok(tx)
    }

    fn call_op(
        &self,
        payload: serde_json::Value,
        cancel: &pm_sources::youtube::Cancel,
    ) -> Result<String, String> {
        self.send_cmd(payload, cancel)
    }
}

impl pm_sources::youtube::Backend for YoutubePyBackend {
    fn search(
        &self,
        query: &str,
        limit: u32,
        bases: &pm_sources::youtube::SearchBases,
        cancel: &pm_sources::youtube::Cancel,
    ) -> Result<Vec<pm_sources::youtube::SearchEntry>, String> {
        #[derive(Deserialize)]
        struct Resp {
            entries: Vec<pm_sources::youtube::SearchEntry>,
        }
        let raw = self.call_op(
            serde_json::json!({
                "op": "search",
                "query": query,
                "limit": limit,
                "music_base": bases.music_base,
                "web_base": bases.web_base,
                "watch_base": bases.watch_base,
            }),
            cancel,
        )?;
        let r: Resp = serde_json::from_str(&raw).map_err(|e| format!("YouTube search parse: {e}"))?;
        Ok(r.entries)
    }

    fn resolve(
        &self,
        video_id: &str,
        bases: &pm_sources::youtube::SearchBases,
        cancel: &pm_sources::youtube::Cancel,
    ) -> Result<pm_sources::youtube::ResolvedTrack, String> {
        let vid = pm_sources::youtube::valid_video(video_id).map_err(|e| e.message)?;
        let raw = self.call_op(
            serde_json::json!({
                "op": "resolve",
                "id": vid,
                "watch_base": bases.watch_base,
                "format": pm_sources::youtube::AUDIO_FORMAT,
            }),
            cancel,
        )?;
        serde_json::from_str(&raw).map_err(|e| format!("YouTube track parse: {e}"))
    }

    fn version(&self) -> Option<String> {
        #[derive(Deserialize)]
        struct Resp {
            version: String,
        }
        let cancel = pm_sources::youtube::Cancel::new();
        let raw = self
            .call_op(serde_json::json!({ "op": "version" }), &cancel)
            .ok()?;
        let r: Resp = serde_json::from_str(&raw).ok()?;
        Some(r.version)
    }

    fn set_ytdlp_override(&self, path: Option<PathBuf>) -> Result<(), String> {
        let mut active = PY_SWITCH_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(Ok(tx)) = CPYTHON_ONCE.get() {
            self.refresh_http_bridge();
            let cancel = pm_sources::youtube::Cancel::new();
            call_via_tx(
                tx,
                serde_json::json!({
                    "op": "set_override",
                    "zip_path": path.as_deref().and_then(|p| p.to_str()),
                }),
                &cancel,
            )?;
            *active = self.id;
        }
        *self.override_zip.lock().unwrap_or_else(|e| e.into_inner()) = path;
        Ok(())
    }
}

fn ensure_prepared_assets(handle: &AssetsHandle) -> Result<(String, String, String), String> {
    if let Some(cached) = PREPARED_ASSETS.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return Ok(cached);
    }
    let prepared = prepare_assets_blocking(handle)?;
    let mut g = PREPARED_ASSETS.lock().unwrap_or_else(|e| e.into_inner());
    *g = Some(prepared.clone());
    Ok(prepared)
}

fn spawn_cpython(
    py_home: String,
    native_lib_dir: String,
    dynload_libs: String,
) -> Result<mpsc::Sender<Cmd>, String> {
    let (tx, rx) = mpsc::channel::<Cmd>();
    let (init_tx, init_rx) = mpsc::channel::<Result<(), String>>();
    std::thread::Builder::new()
        .name("odeion-python".into())
        .stack_size(WORKER_STACK_BYTES)
        .spawn(move || worker_loop(py_home, native_lib_dir, dynload_libs, rx, init_tx))
        .map_err(|e| format!("YouTube worker failed to start: {e}"))?;
    let init_res = init_rx
        .recv_timeout(Duration::from_secs(60))
        .map_err(|_| "YouTube runtime startup timed out".to_string())?;
    init_res?;
    Ok(tx)
}

fn call_via_tx(
    tx: &mpsc::Sender<Cmd>,
    payload: serde_json::Value,
    cancel: &pm_sources::youtube::Cancel,
) -> Result<String, String> {
    if cancel.is_cancelled() {
        return Err("YouTube lookup cancelled".to_string());
    }
    let reply = Arc::new(Mutex::new(None));
    tx.send(Cmd::Call {
        req_json: payload.to_string(),
        cancel: cancel.clone(),
        reply: reply.clone(),
    })
    .map_err(|_| "YouTube runtime stopped".to_string())?;
    match cancel.wait_until(PYTHON_TIMEOUT, || {
        reply.lock().unwrap_or_else(|e| e.into_inner()).take()
    }) {
        Ok(res) => res,
        Err(pm_sources::youtube::CancelWait::Cancelled) => Err("YouTube lookup cancelled".to_string()),
        Err(pm_sources::youtube::CancelWait::TimedOut) => Err("YouTube lookup timed out".to_string()),
    }
}

fn get_assets_handle(app: &AppHandle) -> Result<Arc<AssetsHandle>, String> {
    if let Some(h) = ASSETS_HANDLE.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return Ok(h);
    }
    let window = app
        .get_webview_window(crate::MAIN)
        .ok_or_else(|| "App window unavailable".to_string())?;
    let (tx, rx) = mpsc::channel();
    window
        .with_webview(move |wv| {
            wv.jni_handle().exec(move |env, activity, _webview| {
                let res = grab_assets_handle(env, activity);
                if env.exception_check().unwrap_or(false) {
                    let _ = env.exception_clear();
                }
                let _ = tx.send(res);
            });
        })
        .map_err(|e| format!("YouTube runtime setup failed: {e}"))?;
    let handle = rx
        .recv_timeout(Duration::from_secs(10))
        .map_err(|_| "YouTube runtime setup timed out".to_string())??;
    let arc = Arc::new(handle);
    let mut g = ASSETS_HANDLE.lock().unwrap_or_else(|e| e.into_inner());
    *g = Some(arc.clone());
    Ok(arc)
}

fn grab_assets_handle(
    env: &mut jni021::JNIEnv,
    activity: &jni021::objects::JObject,
) -> Result<AssetsHandle, String> {
    let vm = env.get_java_vm().map_err(|e| e.to_string())?;
    let cls = env
        .call_method(activity, "getClass", "()Ljava/lang/Class;", &[])
        .map_err(|e| e.to_string())?
        .l()
        .map_err(|e| e.to_string())?;
    let name_obj = env
        .call_method(&cls, "getName", "()Ljava/lang/String;", &[])
        .map_err(|e| e.to_string())?
        .l()
        .map_err(|e| e.to_string())?;
    let name: String = env
        .get_string(&name_obj.into())
        .map_err(|e| e.to_string())?
        .into();
    let full = match name.rsplit_once('.') {
        Some((pkg, _)) => format!("{pkg}.YoutubeAssets"),
        None => "YoutubeAssets".to_string(),
    };
    let loader = env
        .call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .map_err(|e| e.to_string())?
        .l()
        .map_err(|e| e.to_string())?;
    let jname = env.new_string(&full).map_err(|e| e.to_string())?;
    let target = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&jname)],
        )
        .map_err(|e| format!("YouTube helper missing: {e}"))?
        .l()
        .map_err(|e| e.to_string())?;
    let activity_ref = env.new_global_ref(activity).map_err(|e| e.to_string())?;
    let class_ref = env.new_global_ref(&target).map_err(|e| e.to_string())?;
    Ok(AssetsHandle {
        vm,
        activity: activity_ref,
        class: class_ref,
    })
}

fn prepare_assets_blocking(handle: &AssetsHandle) -> Result<(String, String, String), String> {
    let mut env = handle
        .vm
        .attach_current_thread()
        .map_err(|e| format!("JNI attach failed: {e}"))?;
    let class: &jni021::objects::JClass = handle.class.as_obj().into();
    let res = env.call_static_method(
        class,
        "prepare",
        "(Landroid/app/Activity;)Ljava/lang/String;",
        &[JValue::Object(handle.activity.as_obj())],
    );
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_describe();
        let _ = env.exception_clear();
    }
    let ret = res
        .map_err(|e| format!("Preparing Python runtime: {e}"))?
        .l()
        .map_err(|e| e.to_string())?;
    let text: String = env.get_string(&ret.into()).map_err(|e| e.to_string())?.into();
    let mut parts = text.split('\n');
    let py_home = parts.next().map(str::trim).filter(|s| !s.is_empty());
    let native_lib_dir = parts.next().map(str::trim).filter(|s| !s.is_empty());
    let dynload_libs = parts.next().map(str::trim).unwrap_or("");
    match (py_home, native_lib_dir) {
        (Some(h), Some(l)) => Ok((h.to_string(), l.to_string(), dynload_libs.to_string())),
        _ => Err("Bad YoutubeAssets response".to_string()),
    }
}

fn eval_js_rquickjs(code: &str) -> Result<String, String> {
    let rt = Runtime::new().map_err(|e| format!("QuickJS init: {e}"))?;
    rt.set_memory_limit(JS_MEMORY_LIMIT);
    rt.set_max_stack_size(JS_STACK_LIMIT);
    let started = Instant::now();
    let overflow = Arc::new(AtomicBool::new(false));
    let overflow_irq = overflow.clone();
    let op_cancel = current_op_cancel();
    if op_cancel.as_ref().is_some_and(|c| c.is_cancelled()) {
        return Err("YouTube lookup cancelled".to_string());
    }
    let cancel_irq = op_cancel.clone();
    rt.set_interrupt_handler(Some(Box::new(move || {
        started.elapsed() > JS_TIMEOUT
            || overflow_irq.load(Ordering::Relaxed)
            || cancel_irq.as_ref().is_some_and(|c| c.is_cancelled())
    })));
    let ctx = Context::full(&rt).map_err(|e| format!("QuickJS context: {e}"))?;
    let out = Arc::new(Mutex::new(String::new()));
    let out_c = out.clone();
    let overflow_log = overflow.clone();
    ctx.with(|ctx| -> Result<(), String> {
        let globals = ctx.globals();
        let console = Object::new(ctx.clone()).map_err(|e| format!("QuickJS console: {e}"))?;
        let log = Function::new(
            ctx.clone(),
            move |args: rquickjs::function::Rest<rquickjs::Coerced<String>>| {
                let mut buf = out_c.lock().unwrap_or_else(|e| e.into_inner());
                let line = args.0.iter().map(|s| s.0.as_str()).collect::<Vec<_>>().join(" ");
                let add = line.len() + usize::from(!buf.is_empty());
                if buf.len().saturating_add(add) > MAX_JS_OUTPUT_BYTES {
                    overflow_log.store(true, Ordering::Relaxed);
                    return;
                }
                if !buf.is_empty() {
                    buf.push('\n');
                }
                buf.push_str(&line);
            },
        )
        .map_err(|e| format!("QuickJS log fn: {e}"))?;
        console
            .set("log", log)
            .map_err(|e| format!("QuickJS console.log: {e}"))?;
        globals
            .set("console", console)
            .map_err(|e| format!("QuickJS global console: {e}"))?;
        ctx.eval::<(), _>(code)
            .catch(&ctx)
            .map_err(|e| format!("QuickJS eval: {e:?}"))?;
        Ok(())
    })?;
    if overflow.load(Ordering::Relaxed) {
        return Err("QuickJS output exceeded size cap".to_string());
    }
    let result = out.lock().unwrap_or_else(|e| e.into_inner()).clone();
    Ok(result)
}

fn http_fetch_bridge(req_json: &str) -> Result<String, String> {
    let op_cancel = current_op_cancel().unwrap_or_default();
    if op_cancel.is_cancelled() {
        return Err("YouTube lookup cancelled".to_string());
    }
    let bridge = GLOBAL_HTTP_CTX
        .get()
        .ok_or_else(|| "HTTP bridge not initialized".to_string())?
        .read()
        .map_err(|_| "HTTP bridge poisoned".to_string())?
        .clone();
    let req: PyHttpReq = serde_json::from_str(req_json).map_err(|e| format!("bad HTTP request JSON: {e}"))?;
    pm_sources::guarded::parse_public_http_url(&req.url, &bridge.allow).map_err(|e| e.message)?;
    let method = match req.method.trim().to_ascii_uppercase().as_str() {
        "GET" => reqwest::Method::GET,
        "HEAD" => reqwest::Method::HEAD,
        "POST" => reqwest::Method::POST,
        _ => return Err("disallowed HTTP method".to_string()),
    };
    let timeout = Duration::from_millis(req.timeout_ms.clamp(2_000, 30_000));
    let mut builder = bridge.client.request(method, &req.url).timeout(timeout);
    for (k, v) in &req.headers {
        let lower = k.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host" | "cookie" | "authorization" | "proxy-authorization"
        ) {
            continue;
        }
        builder = builder.header(k.as_str(), v.as_str());
    }
    if !req.body_b64.is_empty() {
        if req.body_b64.len() > MAX_HTTP_REQ_BODY_BYTES * 2 {
            return Err("YouTube request body exceeded size cap".to_string());
        }
        let body = base64::engine::general_purpose::STANDARD
            .decode(req.body_b64.as_bytes())
            .map_err(|_| "bad request body base64".to_string())?;
        if body.len() > MAX_HTTP_REQ_BODY_BYTES {
            return Err("YouTube request body exceeded size cap".to_string());
        }
        builder = builder.body(body);
    }
    let prev = ACTIVE_HTTP_THREADS.fetch_add(1, Ordering::Relaxed);
    if prev >= MAX_INFLIGHT_HTTP_THREADS {
        ACTIVE_HTTP_THREADS.fetch_sub(1, Ordering::Relaxed);
        return Err("too many in-flight YouTube requests".to_string());
    }
    let slot: Arc<Mutex<Option<Result<String, String>>>> = Arc::new(Mutex::new(None));
    let slot_w = slot.clone();
    let cancel_w = op_cancel.clone();
    let spawned = std::thread::Builder::new()
        .name("odeion-py-http".into())
        .spawn(move || {
            let _decr = DecrHttpThreads;
            let res = (|| -> Result<String, String> {
                let resp = builder
                    .send()
                    .map_err(|e| format!("YouTube HTTP: {}", e.without_url()))?;
                let status = resp.status().as_u16();
                let final_url = resp.url().to_string();
                let headers: Vec<(String, String)> = resp
                    .headers()
                    .iter()
                    .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string())))
                    .collect();
                let mut buf = Vec::new();
                let mut limited = resp.take((MAX_HTTP_BODY_BYTES + 1) as u64);
                limited
                    .read_to_end(&mut buf)
                    .map_err(|e| format!("YouTube response read: {e}"))?;
                if buf.len() > MAX_HTTP_BODY_BYTES {
                    return Err("YouTube response exceeded size cap".to_string());
                }
                let out = PyHttpResp {
                    status,
                    url: final_url,
                    headers,
                    body_b64: base64::engine::general_purpose::STANDARD.encode(&buf),
                };
                serde_json::to_string(&out).map_err(|e| e.to_string())
            })();
            *slot_w.lock().unwrap_or_else(|e| e.into_inner()) = Some(res);
            cancel_w.wake_waiters();
        });
    if let Err(e) = spawned {
        ACTIVE_HTTP_THREADS.fetch_sub(1, Ordering::Relaxed);
        return Err(format!("YouTube HTTP thread: {e}"));
    }
    match op_cancel.wait_until(timeout + Duration::from_secs(2), || {
        slot.lock().unwrap_or_else(|e| e.into_inner()).take()
    }) {
        Ok(res) => {
            if op_cancel.is_cancelled() {
                Err("YouTube lookup cancelled".to_string())
            } else {
                res
            }
        }
        Err(pm_sources::youtube::CancelWait::Cancelled) => Err("YouTube lookup cancelled".to_string()),
        Err(pm_sources::youtube::CancelWait::TimedOut) => Err("YouTube HTTP timed out".to_string()),
    }
}

// ---- PEP 741 minimal opaque C-API FFI -------------------------------------------------------------

type PyObject = c_void;
type PyInitConfig = c_void;
type PyCFunction = unsafe extern "C" fn(*mut PyObject, *mut PyObject) -> *mut PyObject;
type PyInitFn = unsafe extern "C" fn() -> *mut PyObject;

#[repr(C)]
struct PyMethodDef {
    ml_name: *const c_char,
    ml_meth: PyCFunction,
    ml_flags: c_int,
    ml_doc: *const c_char,
}

unsafe impl Sync for PyMethodDef {}

struct PyApi {
    _lib: *mut c_void,
    init_config_create: unsafe extern "C" fn() -> *mut PyInitConfig,
    init_config_free: unsafe extern "C" fn(*mut PyInitConfig),
    init_config_get_error: unsafe extern "C" fn(*mut PyInitConfig, *mut *const c_char) -> c_int,
    init_config_set_int: unsafe extern "C" fn(*mut PyInitConfig, *const c_char, i64) -> c_int,
    init_config_set_str: unsafe extern "C" fn(*mut PyInitConfig, *const c_char, *const c_char) -> c_int,
    init_config_set_str_list:
        unsafe extern "C" fn(*mut PyInitConfig, *const c_char, usize, *const *mut c_char) -> c_int,
    initialize_from_init_config: unsafe extern "C" fn(*mut PyInitConfig) -> c_int,
    import_append_inittab: unsafe extern "C" fn(*const c_char, PyInitFn) -> c_int,
    import_add_module: unsafe extern "C" fn(*const c_char) -> *mut PyObject,
    module_get_dict: unsafe extern "C" fn(*mut PyObject) -> *mut PyObject,
    cfunction_new_ex: unsafe extern "C" fn(*const PyMethodDef, *mut PyObject, *mut PyObject) -> *mut PyObject,
    object_set_attr_string: unsafe extern "C" fn(*mut PyObject, *const c_char, *mut PyObject) -> c_int,
    object_get_attr_string: unsafe extern "C" fn(*mut PyObject, *const c_char) -> *mut PyObject,
    object_call_one_arg: unsafe extern "C" fn(*mut PyObject, *mut PyObject) -> *mut PyObject,
    object_str: unsafe extern "C" fn(*mut PyObject) -> *mut PyObject,
    run_string_flags: unsafe extern "C" fn(
        *const c_char,
        c_int,
        *mut PyObject,
        *mut PyObject,
        *mut c_void,
    ) -> *mut PyObject,
    unicode_from_str: unsafe extern "C" fn(*const c_char, isize) -> *mut PyObject,
    unicode_as_utf8: unsafe extern "C" fn(*mut PyObject, *mut isize) -> *const c_char,
    err_set_string: unsafe extern "C" fn(*mut PyObject, *const c_char),
    err_occurred: unsafe extern "C" fn() -> *mut PyObject,
    err_fetch: unsafe extern "C" fn(*mut *mut PyObject, *mut *mut PyObject, *mut *mut PyObject),
    err_clear: unsafe extern "C" fn(),
    dec_ref: unsafe extern "C" fn(*mut PyObject),
    exc_runtime_error: *mut *mut PyObject,
}

static PY_API: OnceLock<Result<PyApi, String>> = OnceLock::new();
unsafe impl Send for PyApi {}
unsafe impl Sync for PyApi {}

unsafe fn dlsym<T>(lib: *mut c_void, name: &CStr) -> Result<T, String> {
    let p = unsafe { libc::dlsym(lib, name.as_ptr()) };
    if p.is_null() {
        return Err(format!("missing symbol {}", name.to_string_lossy()));
    }
    Ok(unsafe { std::mem::transmute_copy::<*mut c_void, T>(&p) })
}

fn load_py_api(native_lib_dir: &str) -> Result<&'static PyApi, String> {
    let res = PY_API.get_or_init(|| {
        let so_path = format!("{native_lib_dir}/libpython3.14.so");
        let cpath = CString::new(so_path.as_str()).map_err(|_| "bad libpython path".to_string())?;
        // SAFETY: dlopen loads libpython3.14.so packaged inside nativeLibraryDir with RTLD_GLOBAL so
        // extension modules in the same directory resolve its symbols.
        let lib = unsafe { libc::dlopen(cpath.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL) };
        if lib.is_null() {
            let err = unsafe {
                let p = libc::dlerror();
                if p.is_null() {
                    "unknown dlopen error".to_string()
                } else {
                    CStr::from_ptr(p).to_string_lossy().into_owned()
                }
            };
            return Err(format!("dlopen {so_path}: {err}"));
        }
        unsafe {
            Ok(PyApi {
                _lib: lib,
                init_config_create: dlsym(lib, c"PyInitConfig_Create")?,
                init_config_free: dlsym(lib, c"PyInitConfig_Free")?,
                init_config_get_error: dlsym(lib, c"PyInitConfig_GetError")?,
                init_config_set_int: dlsym(lib, c"PyInitConfig_SetInt")?,
                init_config_set_str: dlsym(lib, c"PyInitConfig_SetStr")?,
                init_config_set_str_list: dlsym(lib, c"PyInitConfig_SetStrList")?,
                initialize_from_init_config: dlsym(lib, c"Py_InitializeFromInitConfig")?,
                import_append_inittab: dlsym(lib, c"PyImport_AppendInittab")?,
                import_add_module: dlsym(lib, c"PyImport_AddModule")?,
                module_get_dict: dlsym(lib, c"PyModule_GetDict")?,
                cfunction_new_ex: dlsym(lib, c"PyCFunction_NewEx")?,
                object_set_attr_string: dlsym(lib, c"PyObject_SetAttrString")?,
                object_get_attr_string: dlsym(lib, c"PyObject_GetAttrString")?,
                object_call_one_arg: dlsym(lib, c"PyObject_CallOneArg")?,
                object_str: dlsym(lib, c"PyObject_Str")?,
                run_string_flags: dlsym(lib, c"PyRun_StringFlags")?,
                unicode_from_str: dlsym(lib, c"PyUnicode_FromStringAndSize")?,
                unicode_as_utf8: dlsym(lib, c"PyUnicode_AsUTF8AndSize")?,
                err_set_string: dlsym(lib, c"PyErr_SetString")?,
                err_occurred: dlsym(lib, c"PyErr_Occurred")?,
                err_fetch: dlsym(lib, c"PyErr_Fetch")?,
                err_clear: dlsym(lib, c"PyErr_Clear")?,
                dec_ref: dlsym(lib, c"Py_DecRef")?,
                exc_runtime_error: dlsym(lib, c"PyExc_RuntimeError")?,
            })
        }
    });
    res.as_ref().map_err(|e| e.clone())
}

unsafe fn py_str_to_rust(api: &PyApi, obj: *mut PyObject) -> Option<String> {
    if obj.is_null() {
        return None;
    }
    let mut len: isize = 0;
    let ptr = unsafe { (api.unicode_as_utf8)(obj, &mut len) };
    if ptr.is_null() || len < 0 {
        unsafe { (api.err_clear)() };
        return None;
    }
    let slice = unsafe { std::slice::from_raw_parts(ptr.cast::<u8>(), len as usize) };
    Some(String::from_utf8_lossy(slice).into_owned())
}

unsafe fn rust_to_py_str(api: &PyApi, s: &str) -> *mut PyObject {
    unsafe { (api.unicode_from_str)(s.as_ptr().cast::<c_char>(), s.len() as isize) }
}

unsafe fn set_py_err(api: &PyApi, msg: &str) {
    let clean = msg.replace('\0', " ");
    if let Ok(c) = CString::new(clean) {
        unsafe {
            let exc = *api.exc_runtime_error;
            (api.err_set_string)(exc, c.as_ptr());
        }
    }
}

unsafe fn take_py_err(api: &PyApi) -> String {
    unsafe {
        if (api.err_occurred)().is_null() {
            return "Python error".into();
        }
        let mut ptype: *mut PyObject = std::ptr::null_mut();
        let mut pvalue: *mut PyObject = std::ptr::null_mut();
        let mut ptb: *mut PyObject = std::ptr::null_mut();
        (api.err_fetch)(&mut ptype, &mut pvalue, &mut ptb);
        let msg = if !pvalue.is_null() {
            let s = (api.object_str)(pvalue);
            let txt = py_str_to_rust(api, s);
            if !s.is_null() {
                (api.dec_ref)(s);
            }
            txt
        } else {
            None
        };
        if !ptype.is_null() {
            (api.dec_ref)(ptype);
        }
        if !pvalue.is_null() {
            (api.dec_ref)(pvalue);
        }
        if !ptb.is_null() {
            (api.dec_ref)(ptb);
        }
        msg.unwrap_or_else(|| "Python call failed".into())
    }
}

unsafe extern "C" fn py_eval_js(_self: *mut PyObject, arg: *mut PyObject) -> *mut PyObject {
    let Ok(api) = PY_API.get().expect("py api").as_ref() else {
        return std::ptr::null_mut();
    };
    let Some(code) = (unsafe { py_str_to_rust(api, arg) }) else {
        unsafe { set_py_err(api, "eval_js expects str") };
        return std::ptr::null_mut();
    };
    match eval_js_rquickjs(&code) {
        Ok(out) => unsafe { rust_to_py_str(api, &out) },
        Err(e) => {
            unsafe { set_py_err(api, &e) };
            std::ptr::null_mut()
        }
    }
}

unsafe extern "C" fn py_http_fetch(_self: *mut PyObject, arg: *mut PyObject) -> *mut PyObject {
    let Ok(api) = PY_API.get().expect("py api").as_ref() else {
        return std::ptr::null_mut();
    };
    let Some(req_json) = (unsafe { py_str_to_rust(api, arg) }) else {
        unsafe { set_py_err(api, "http_fetch expects str") };
        return std::ptr::null_mut();
    };
    match http_fetch_bridge(&req_json) {
        Ok(out) => unsafe { rust_to_py_str(api, &out) },
        Err(e) => {
            unsafe { set_py_err(api, &e) };
            std::ptr::null_mut()
        }
    }
}

unsafe extern "C" fn py_is_cancelled(_self: *mut PyObject, _arg: *mut PyObject) -> *mut PyObject {
    let Ok(api) = PY_API.get().expect("py api").as_ref() else {
        return std::ptr::null_mut();
    };
    let s = if active_op_cancelled() { "1" } else { "" };
    unsafe { rust_to_py_str(api, s) }
}

static IS_CANCELLED_DEF: PyMethodDef = PyMethodDef {
    ml_name: c"is_cancelled".as_ptr(),
    ml_meth: py_is_cancelled,
    ml_flags: METH_O,
    ml_doc: std::ptr::null(),
};

static EVAL_JS_DEF: PyMethodDef = PyMethodDef {
    ml_name: c"eval_js".as_ptr(),
    ml_meth: py_eval_js,
    ml_flags: METH_O,
    ml_doc: std::ptr::null(),
};

static HTTP_FETCH_DEF: PyMethodDef = PyMethodDef {
    ml_name: c"http_fetch".as_ptr(),
    ml_meth: py_http_fetch,
    ml_flags: METH_O,
    ml_doc: std::ptr::null(),
};

fn init_python_bridge(
    py_home: &str,
    native_lib_dir: &str,
    dynload_libs: &str,
) -> Result<(&'static PyApi, *mut PyObject), String> {
    let api = load_py_api(native_lib_dir)?;
    let home_c = CString::new(py_home).map_err(|_| "bad home path".to_string())?;
    let stdlib_zip = format!("{py_home}/python314.zip");
    let ytdlp_zip = format!("{py_home}/yt-dlp");
    let search_cstrs = [
        CString::new(ytdlp_zip).map_err(|_| "bad yt-dlp path".to_string())?,
        CString::new(stdlib_zip).map_err(|_| "bad stdlib path".to_string())?,
    ];
    let mut ptrs: Vec<*mut c_char> = search_cstrs.iter().map(|c| c.as_ptr().cast_mut()).collect();

    unsafe {
        // zipimport needs `zlib` built-in from boot before our Python MetaPathFinder loads `.so`
        // extensions from `base.apk!/lib/<abi>`, because `python314.zip` is deflated.
        let zlib_cstr = CString::new(format!("{native_lib_dir}/libpy_zlib.so"))
            .map_err(|_| "bad zlib path".to_string())?;
        let mut zlib_lib = libc::dlopen(zlib_cstr.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL);
        if zlib_lib.is_null() {
            zlib_lib = libc::dlopen(c"libpy_zlib.so".as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL);
        }
        if zlib_lib.is_null() {
            return Err("Failed to load libpy_zlib.so for zipimport".into());
        }
        let init_zlib: PyInitFn = dlsym(zlib_lib, c"PyInit_zlib")?;
        if (api.import_append_inittab)(c"zlib".as_ptr(), init_zlib) < 0 {
            return Err("PyImport_AppendInittab(zlib) failed".into());
        }

        let cfg = (api.init_config_create)();
        if cfg.is_null() {
            return Err("PyInitConfig_Create failed".into());
        }
        (api.init_config_set_int)(cfg, c"isolated".as_ptr(), 1);
        (api.init_config_set_int)(cfg, c"use_environment".as_ptr(), 0);
        (api.init_config_set_int)(cfg, c"write_bytecode".as_ptr(), 0);
        (api.init_config_set_int)(cfg, c"site_import".as_ptr(), 0);
        (api.init_config_set_int)(cfg, c"install_signal_handlers".as_ptr(), 0);
        (api.init_config_set_str)(cfg, c"home".as_ptr(), home_c.as_ptr());
        (api.init_config_set_str_list)(
            cfg,
            c"module_search_paths".as_ptr(),
            ptrs.len(),
            ptrs.as_mut_ptr(),
        );
        let rc = (api.initialize_from_init_config)(cfg);
        if rc < 0 {
            let mut err_p: *const c_char = std::ptr::null();
            let msg = if (api.init_config_get_error)(cfg, &mut err_p) > 0 && !err_p.is_null() {
                CStr::from_ptr(err_p).to_string_lossy().into_owned()
            } else {
                "Python initialization failed".into()
            };
            (api.init_config_free)(cfg);
            return Err(msg);
        }
        (api.init_config_free)(cfg);

        // Register built-in `_odeion` functions without needing PyModuleDef headers.
        let m = (api.import_add_module)(c"_odeion".as_ptr());
        if m.is_null() {
            return Err(take_py_err(api));
        }
        let f_eval = (api.cfunction_new_ex)(&EVAL_JS_DEF, std::ptr::null_mut(), m);
        let f_http = (api.cfunction_new_ex)(&HTTP_FETCH_DEF, std::ptr::null_mut(), m);
        let f_cancel = (api.cfunction_new_ex)(&IS_CANCELLED_DEF, std::ptr::null_mut(), m);
        let py_lib_dir = rust_to_py_str(api, native_lib_dir);
        let py_dyn_libs = rust_to_py_str(api, dynload_libs);
        if f_eval.is_null()
            || f_http.is_null()
            || f_cancel.is_null()
            || py_lib_dir.is_null()
            || py_dyn_libs.is_null()
        {
            return Err("PyCFunction_NewEx failed".into());
        }
        let rc1 = (api.object_set_attr_string)(m, c"eval_js".as_ptr(), f_eval);
        let rc2 = (api.object_set_attr_string)(m, c"http_fetch".as_ptr(), f_http);
        let rc3 = (api.object_set_attr_string)(m, c"native_lib_dir".as_ptr(), py_lib_dir);
        let rc4 = (api.object_set_attr_string)(m, c"dynload_libs".as_ptr(), py_dyn_libs);
        let rc5 = (api.object_set_attr_string)(m, c"is_cancelled".as_ptr(), f_cancel);
        (api.dec_ref)(f_eval);
        (api.dec_ref)(f_http);
        (api.dec_ref)(f_cancel);
        (api.dec_ref)(py_lib_dir);
        (api.dec_ref)(py_dyn_libs);
        if rc1 < 0 || rc2 < 0 || rc3 < 0 || rc4 < 0 || rc5 < 0 {
            return Err(take_py_err(api));
        }

        let odeion_mod = (api.import_add_module)(c"odeion_ytdlp".as_ptr());
        if odeion_mod.is_null() {
            return Err(take_py_err(api));
        }
        let dict = (api.module_get_dict)(odeion_mod);
        let code = CString::new(include_str!("odeion_ytdlp.py"))
            .map_err(|_| "embedded odeion_ytdlp.py contains NUL".to_string())?;
        let res = (api.run_string_flags)(code.as_ptr(), PY_FILE_INPUT, dict, dict, std::ptr::null_mut());
        if res.is_null() {
            return Err(take_py_err(api));
        }
        (api.dec_ref)(res);
        let handle_fn = (api.object_get_attr_string)(odeion_mod, c"handle".as_ptr());
        if handle_fn.is_null() {
            return Err(take_py_err(api));
        }
        Ok((api, handle_fn))
    }
}

fn worker_loop(
    py_home: String,
    native_lib_dir: String,
    dynload_libs: String,
    rx: mpsc::Receiver<Cmd>,
    init_tx: mpsc::Sender<Result<(), String>>,
) {
    let t0 = Instant::now();
    let init = init_python_bridge(&py_home, &native_lib_dir, &dynload_libs);
    tracing::info!(
        elapsed_ms = t0.elapsed().as_millis() as u64,
        ok = init.is_ok(),
        "phone youtube: worker init"
    );
    let (api, handle_fn) = match init {
        Ok(ok) => {
            let _ = init_tx.send(Ok(()));
            ok
        }
        Err(e) => {
            let _ = init_tx.send(Err(e));
            return;
        }
    };
    while let Ok(cmd) = rx.recv() {
        match cmd {
            Cmd::Call {
                req_json,
                cancel,
                reply,
            } => {
                if cancel.is_cancelled() {
                    *reply.lock().unwrap_or_else(|e| e.into_inner()) =
                        Some(Err("YouTube lookup cancelled".to_string()));
                    cancel.wake_waiters();
                    continue;
                }
                *active_cancel_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some(cancel.clone());
                let _reset_active = ResetActiveCancel;
                let mut val: serde_json::Value = serde_json::from_str(&req_json).unwrap_or_default();
                if let Some(obj) = val.as_object_mut() {
                    obj.insert(
                        "native_lib_dir".into(),
                        serde_json::Value::String(native_lib_dir.clone()),
                    );
                }
                let payload = val.to_string();
                let t0 = Instant::now();
                let res = unsafe {
                    let py_arg = rust_to_py_str(api, &payload);
                    if py_arg.is_null() {
                        Err(take_py_err(api))
                    } else {
                        let out_obj = (api.object_call_one_arg)(handle_fn, py_arg);
                        (api.dec_ref)(py_arg);
                        if out_obj.is_null() {
                            Err(take_py_err(api))
                        } else {
                            let s = py_str_to_rust(api, out_obj)
                                .ok_or_else(|| "Python returned non-str".to_string());
                            (api.dec_ref)(out_obj);
                            s
                        }
                    }
                };
                tracing::info!(
                    op = val.get("op").and_then(|v| v.as_str()).unwrap_or("?"),
                    elapsed_ms = t0.elapsed().as_millis() as u64,
                    ok = res.is_ok(),
                    "phone youtube: worker op"
                );
                let final_res = if cancel.is_cancelled() {
                    Err("YouTube lookup cancelled".to_string())
                } else {
                    res
                };
                *reply.lock().unwrap_or_else(|e| e.into_inner()) = Some(final_res);
                cancel.wake_waiters();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::net::TcpListener;

    #[test]
    fn http_bridge_and_call_via_tx_cancel_promptly_without_blocking_next_song() {
        let allow = pm_sources::guarded::TestAllow::default();
        // Local listener that stalls on `/stall` (accepts and never writes) and responds fast on `/ok`.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let origin = format!("http://127.0.0.1:{port}");
        allow.allow_origin(&origin);
        let entered = Arc::new(AtomicBool::new(false));
        let entered_srv = entered.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let entered_c = entered_srv.clone();
                std::thread::spawn(move || {
                    let mut s = stream;
                    let mut buf = [0u8; 1024];
                    let n = s.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.contains("GET /stall") {
                        entered_c.store(true, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_secs(10));
                    } else {
                        let _ = s.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                        );
                    }
                });
            }
        });

        let _ = GLOBAL_HTTP_CTX.set(RwLock::new(HttpBridge {
            backend_id: 999,
            allow: allow.clone(),
            client: pm_sources::guarded::blocking_client(Duration::from_secs(10), allow),
        }));

        // 1. Stalled http_fetch_bridge cancels promptly via ACTIVE_OP_CANCEL instead of blocking 10s.
        let c1 = pm_sources::youtube::Cancel::new();
        *active_cancel_slot().lock().unwrap() = Some(c1.clone());
        let stall_url = format!("{origin}/stall");
        let bridge_h = std::thread::spawn(move || {
            http_fetch_bridge(
                &serde_json::json!({
                    "method": "GET",
                    "url": stall_url,
                    "timeout_ms": 10_000
                })
                .to_string(),
            )
        });
        let wait_start = Instant::now();
        while !entered.load(Ordering::SeqCst) {
            assert!(wait_start.elapsed() < Duration::from_secs(2));
            std::thread::sleep(Duration::from_millis(5));
        }
        let cancel_at = Instant::now();
        c1.cancel();
        let res1 = bridge_h.join().unwrap();
        assert!(res1.is_err());
        assert!(
            cancel_at.elapsed() < Duration::from_millis(500),
            "stalled HTTP bridge took {:?} to cancel",
            cancel_at.elapsed()
        );

        // 2. Subsequent non-stalled request runs immediately with a fresh Cancel token.
        let c2 = pm_sources::youtube::Cancel::new();
        *active_cancel_slot().lock().unwrap() = Some(c2);
        let ok_res = http_fetch_bridge(
            &serde_json::json!({
                "method": "GET",
                "url": format!("{origin}/ok"),
                "timeout_ms": 5_000
            })
            .to_string(),
        );
        assert!(ok_res.is_ok(), "next HTTP call failed: {ok_res:?}");
        *active_cancel_slot().lock().unwrap() = None;

        // 3. call_via_tx wakes immediately on cancel even if worker hasn't processed yet.
        let (tx, rx) = mpsc::channel::<Cmd>();
        let c3 = pm_sources::youtube::Cancel::new();
        let c3_t = c3.clone();
        let waiter = std::thread::spawn(move || call_via_tx(&tx, serde_json::json!({"op": "search"}), &c3_t));
        let _cmd = rx.recv_timeout(Duration::from_secs(1)).unwrap();
        let t_cancel = Instant::now();
        c3.cancel();
        let call_res = waiter.join().unwrap();
        assert!(call_res.unwrap_err().contains("cancelled"));
        assert!(t_cancel.elapsed() < Duration::from_millis(500));
    }
}
