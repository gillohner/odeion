//! Android-only setup.
//!
//! The pkarr relay client behind the Pubky Ring sign-in verifies TLS with
//! `rustls-platform-verifier`, which on Android needs the JVM and an app
//! context before the first handshake; without them the first handshake
//! panics ("Expect rustls-platform-verifier to be initialized"). Its Kotlin
//! classes come from the verifier's Maven archive, added to the generated
//! Gradle project by `tools/release/android-patch.py`.
//!
//! Tauri hands over `jni` 0.21 objects and the verifier uses `jni` 0.22, so
//! the two meet through raw pointers.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};

static TLS_READY: AtomicBool = AtomicBool::new(false);
/// Whether [`init_tls`] succeeded: without the verifier, a TLS handshake panics.
static TLS_OK: AtomicBool = AtomicBool::new(false);

struct NetworkIdHook {
    vm: jni021::JavaVM,
    app_ctx: jni021::objects::GlobalRef,
    class: jni021::objects::GlobalRef,
}

static NETWORK_ID: std::sync::OnceLock<NetworkIdHook> = std::sync::OnceLock::new();
static NETWORK_PHONE: std::sync::RwLock<Option<std::sync::Weak<pm_offline::phone::Phone>>> =
    std::sync::RwLock::new(None);

/// Registers the live phone backend to notify immediately when Android reports a network change.
pub fn set_network_change_phone(phone: std::sync::Weak<pm_offline::phone::Phone>) {
    if let Ok(mut slot) = NETWORK_PHONE.write() {
        *slot = Some(phone);
    }
}

extern "system" fn on_network_changed_native(_env: jni021::JNIEnv, _cls: jni021::objects::JClass) {
    let phone = NETWORK_PHONE
        .read()
        .ok()
        .and_then(|slot| slot.as_ref().and_then(std::sync::Weak::upgrade));
    if let Some(p) = phone {
        p.on_network_change();
    }
}

fn init_network_id(env: &mut jni021::JNIEnv, activity: &jni021::objects::JObject) {
    if NETWORK_ID.get().is_some() {
        return;
    }
    let init = (|| -> jni021::errors::Result<NetworkIdHook> {
        let vm = env.get_java_vm()?;
        let app_ctx = env
            .call_method(
                activity,
                "getApplicationContext",
                "()Landroid/content/Context;",
                &[],
            )?
            .l()?;
        let app_ctx = env.new_global_ref(app_ctx)?;
        let cls = app_class(env, activity, "NetworkId")?;
        let methods = [jni021::NativeMethod {
            name: "onNetworkChangedNative".into(),
            sig: "()V".into(),
            fn_ptr: on_network_changed_native as *mut c_void,
        }];
        env.register_native_methods(&cls, &methods)?;
        let _ = env.call_static_method(
            &cls,
            "watch",
            "(Landroid/content/Context;)V",
            &[jni021::objects::JValue::Object(app_ctx.as_obj())],
        );
        let class = env.new_global_ref(cls)?;
        Ok(NetworkIdHook { vm, app_ctx, class })
    })();
    match init {
        Ok(hook) => {
            let _ = NETWORK_ID.set(hook);
        }
        Err(e) => {
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            tracing::warn!("cannot initialize Android NetworkId hook: {e}");
        }
    }
}

/// Coarse OS network identity (`(fingerprint, handle)`) from Android `NetworkId.current(ctx)`.
/// Returns `(None, None)` when unavailable or off-network; never requests location permissions.
pub fn network_identity() -> (Option<String>, Option<String>) {
    use jni021::objects::{JClass, JValue};
    let Some(hook) = NETWORK_ID.get() else {
        return (None, None);
    };
    let Ok(mut env) = hook.vm.attach_current_thread() else {
        return (None, None);
    };
    let res = (|| -> jni021::errors::Result<(Option<String>, Option<String>)> {
        let cls: &JClass = hook.class.as_obj().into();
        let raw = env
            .call_static_method(
                cls,
                "current",
                "(Landroid/content/Context;)Ljava/lang/String;",
                &[JValue::Object(hook.app_ctx.as_obj())],
            )?
            .l()?;
        let text: String = env.get_string(&raw.into())?.into();
        if text.is_empty() {
            return Ok((None, None));
        }
        let (fp, handle) = match text.split_once(':') {
            Some((a, b)) => (a, b),
            None => (text.as_str(), ""),
        };
        Ok((
            (!fp.is_empty()).then(|| fp.to_string()),
            (!handle.is_empty()).then(|| handle.to_string()),
        ))
    })();
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_describe();
        let _ = env.exception_clear();
    }
    res.unwrap_or((None, None))
}

/// True once the TLS verifier is set up (after [`tls_ready`]); false if it failed or is late.
pub fn tls_ok() -> bool {
    TLS_OK.load(Ordering::Acquire)
}

#[cfg(feature = "ring-transport-probe")]
#[path = "ring_probe.rs"]
mod ring_probe;

/// Waits (at most 5 s) for [`init_tls`] to have run on the UI thread, so the first handshake
/// never finds the verifier missing (it panics then).
pub async fn tls_ready() {
    for _ in 0..100 {
        if TLS_READY.load(Ordering::Acquire) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    tracing::warn!("the TLS verifier is still not ready after 5 s");
}

/// Initialise the platform verifier from the webview's activity. Runs on
/// the activity's thread, long before anyone can press "Sign in".
pub fn init_tls(window: &tauri::WebviewWindow) {
    let scheduled = window.with_webview(|wv| {
        wv.jni_handle().exec(|env, activity, _webview| {
            let raw_env = env.get_raw() as *mut c_void;
            let raw_ctx = activity.as_raw() as *mut c_void;
            // SAFETY: both pointers belong to the live JNI frame of this
            // callback, on this thread.
            let ok = crate::crash::guarded("the TLS verifier", || unsafe { init_verifier(raw_env, raw_ctx) });
            if ok == Some(true) {
                TLS_OK.store(true, Ordering::Release);
                tracing::info!("TLS platform verifier ready");
            } else {
                tracing::error!("TLS platform verifier failed to initialise; Pubky Ring sign-in will fail");
            }
            init_network_id(env, activity);
            TLS_READY.store(true, Ordering::Release);
            #[cfg(feature = "ring-transport-probe")]
            tauri::async_runtime::spawn(ring_probe::run());
        });
    });
    if let Err(e) = scheduled {
        tracing::error!("cannot reach the webview to set up TLS: {e}");
    }
}

/// # Safety
/// `raw_env` must be the current thread's `JNIEnv` and `raw_ctx` a live
/// local or global reference to an Android `Context`.
unsafe fn init_verifier(raw_env: *mut c_void, raw_ctx: *mut c_void) -> bool {
    // SAFETY: the caller guarantees a valid JNIEnv for this thread.
    let mut env = unsafe { jni::EnvUnowned::from_raw(raw_env as *mut jni::sys::JNIEnv) };
    let outcome = env.with_env(|env| -> Result<(), jni::errors::Error> {
        // SAFETY: the caller guarantees a live reference to a Context.
        let ctx = unsafe { jni::objects::JObject::from_raw(env, raw_ctx as jni::sys::jobject) };
        rustls_platform_verifier::android::init_with_env(env, ctx)
    });
    matches!(outcome.into_outcome(), jni::Outcome::Ok(()))
}

/// Android drops multicast packets unless an app holds a Wi-Fi multicast lock (it costs battery, so
/// only while looking for nodes). Needs `CHANGE_WIFI_MULTICAST_STATE` (tools/release/android-patch.py).
/// SSDP answers are unicast and arrive without it; mDNS answers need it.
pub struct MulticastLock {
    window: Option<tauri::WebviewWindow>,
}

/// The lock while held (one at a time).
static LOCK: std::sync::Mutex<Option<jni021::objects::GlobalRef>> = std::sync::Mutex::new(None);

impl MulticastLock {
    pub async fn acquire(app: &tauri::AppHandle) -> Self {
        use tauri::Manager;
        let Some(window) = app.get_webview_window(crate::MAIN) else {
            return Self { window: None };
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        let scheduled = window.with_webview(move |wv| {
            wv.jni_handle().exec(move |env, activity, _webview| {
                let taken = crate::crash::guarded("the Wi-Fi multicast lock", || take_lock(env, activity));
                let taken = taken.unwrap_or(Err(jni021::errors::Error::NullPtr("panicked")));
                if env.exception_check().unwrap_or(false) {
                    let _ = env.exception_clear();
                }
                match taken {
                    Ok(lock) => {
                        if let Ok(mut held) = LOCK.lock() {
                            *held = Some(lock);
                        }
                    }
                    Err(e) => tracing::warn!("no Wi-Fi multicast lock ({e}); mDNS may find nothing"),
                }
                let _ = tx.send(());
            });
        });
        if scheduled.is_ok() {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), rx).await;
        }
        Self { window: Some(window) }
    }
}

impl Drop for MulticastLock {
    fn drop(&mut self) {
        let Some(window) = self.window.take() else { return };
        let _ = window.with_webview(|wv| {
            wv.jni_handle().exec(|env, _activity, _webview| {
                let held = LOCK.lock().ok().and_then(|mut l| l.take());
                if let Some(lock) = held {
                    let _ = env.call_method(lock.as_obj(), "release", "()V", &[]);
                }
            });
        });
    }
}

fn take_lock(
    env: &mut jni021::JNIEnv,
    activity: &jni021::objects::JObject,
) -> jni021::errors::Result<jni021::objects::GlobalRef> {
    use jni021::objects::JValue;
    let ctx = env
        .call_method(
            activity,
            "getApplicationContext",
            "()Landroid/content/Context;",
            &[],
        )?
        .l()?;
    let service = env.new_string("wifi")?;
    let wifi = env
        .call_method(
            &ctx,
            "getSystemService",
            "(Ljava/lang/String;)Ljava/lang/Object;",
            &[JValue::Object(&service)],
        )?
        .l()?;
    if wifi.is_null() {
        return Err(jni021::errors::Error::NullPtr("no Wi-Fi service"));
    }
    let tag = env.new_string("pubky-music-discovery")?;
    let lock = env
        .call_method(
            &wifi,
            "createMulticastLock",
            "(Ljava/lang/String;)Landroid/net/wifi/WifiManager$MulticastLock;",
            &[JValue::Object(&tag)],
        )?
        .l()?;
    env.call_method(&lock, "setReferenceCounted", "(Z)V", &[JValue::Bool(0)])?;
    env.call_method(&lock, "acquire", "()V", &[])?;
    env.new_global_ref(lock)
}

/// What the player service should be: started with its text and whether the phone is a zone of
/// the node, or stopped (`None`). Kept so the service can be started again when the app comes
/// back (a start from the background is refused from Android 12, and the app's own-player mode
/// ends itself when nothing plays), and read when each scheduled call runs on the activity's
/// thread: calls run in order there and each applies the newest wish, so an older start or a
/// resume never undoes a later change (a forget, a reconnect in the other mode).
static WANTED: std::sync::Mutex<Option<(String, bool)>> = std::sync::Mutex::new(None);

fn wanted() -> std::sync::MutexGuard<'static, Option<(String, bool)>> {
    WANTED.lock().unwrap_or_else(|e| e.into_inner())
}

/// Start the player's foreground service (`PlayerService.kt`, added to the generated project by
/// tools/release/android-patch.py), which keeps the app playing while it is in the background.
/// `zone`: the node reaches this phone's player, and the service runs as long as the app is
/// connected; otherwise the app plays the music itself (through the tunnel, the offline app) and
/// the service ends after a while with nothing playing out of sight. Both keep the CPU and Wi-Fi
/// awake. Must run while the app is on screen; starting it again only updates its notification.
pub fn start_player_service(app: &tauri::AppHandle, text: String, zone: bool) {
    *wanted() = Some((text, zone));
    run_service(app);
}

/// The app is back on screen: start the service again as wanted (a no-op when it still runs),
/// and end any sign-in keepalive window.
pub fn resume_player_service(app: &tauri::AppHandle) {
    set_sign_in_hold(app, 0);
    if wanted().is_some() {
        run_service(app);
    }
}

/// Keep the foreground player service alive while the user signs in in their external browser
/// (so Android 15+ does not pause the app's local server before the browser returns).
pub fn hold_player_for_sign_in(app: &tauri::AppHandle) {
    set_sign_in_hold(app, 10 * 60 * 1000);
    if wanted().is_some() {
        run_service(app);
    }
}

fn set_sign_in_hold(app: &tauri::AppHandle, ms: i64) {
    use tauri::Manager;
    let Some(window) = app.get_webview_window(crate::MAIN) else {
        return;
    };
    let _ = window.with_webview(move |wv| {
        wv.jni_handle().exec(move |env, activity, _webview| {
            if let Some(Err(e)) =
                crate::crash::guarded("sign-in keepalive", || -> jni021::errors::Result<()> {
                    use jni021::objects::{JClass, JValue};
                    let class = app_class(env, activity, "PlayerService")?;
                    let cls: &JClass = class.as_obj().into();
                    env.call_static_method(cls, "holdSignIn", "(J)V", &[JValue::Long(ms)])?;
                    Ok(())
                })
            {
                tracing::warn!("sign-in keepalive: {e}");
            }
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_describe();
                let _ = env.exception_clear();
            }
        });
    });
}

/// No node any more (forgotten): the service ends, and is not started again on resume.
pub fn stop_player_service(app: &tauri::AppHandle) {
    *wanted() = None;
    run_service(app);
}

/// Bring the service to what is wanted when this runs, on the activity's thread.
fn run_service(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Some(window) = app.get_webview_window(crate::MAIN) else {
        return;
    };
    let scheduled = window.with_webview(move |wv| {
        wv.jni_handle().exec(move |env, activity, _webview| {
            let how = wanted().clone();
            let starting = how.is_some();
            let done = crate::crash::guarded("the player service", || match &how {
                Some((text, zone)) => start_service(env, activity, text, *zone),
                None => stop_service(env, activity).map(|()| true),
            })
            .unwrap_or(Err(jni021::errors::Error::NullPtr("panicked")));
            let mode = how
                .as_ref()
                .map(|(_, z)| if *z { "zone" } else { "app" })
                .unwrap_or("stop");
            match done {
                Ok(true) if starting => {
                    crate::diag::record("service", &format!("started ({mode})"));
                    tracing::info!("player service started");
                }
                Ok(false) => {
                    crate::diag::record("service", &format!("start refused in background ({mode})"));
                    tracing::info!("player service: start refused; again when the app is back");
                }
                Ok(_) => {
                    crate::diag::record("service", "stopped");
                    tracing::info!("player service stopped");
                }
                Err(e) => {
                    // A Java exception stays pending until cleared.
                    if env.exception_check().unwrap_or(false) {
                        let _ = env.exception_describe();
                        let _ = env.exception_clear();
                    }
                    crate::diag::record("service", &format!("failed ({mode}): {e}"));
                    tracing::warn!(
                        "no player service ({e}); the app's music stops when it is in the background"
                    )
                }
            }
        });
    });
    if let Err(e) = scheduled {
        tracing::warn!("cannot reach the activity for the player service: {e}");
    }
}

/// Whether the last page that finished loading was not the node's (the connect page, the offline
/// page, a sign-in elsewhere).
static AFTER_OTHER_PAGE: AtomicBool = AtomicBool::new(true);

/// A page finished loading. The node's page, coming from another one: the WebView forgets the
/// pages before it (the connect page), so Back on the node's page goes through the page's own
/// history only, then leaves the app as Android's Back does. Back onto the connect page connected
/// again: the player service started and the player registered once more
/// (TASK-android-back-reregister-1111). Only then: the WebView also says "finished" for the
/// page's own entries (`history.pushState`) and its reloads, and those keep their history.
pub fn page_finished(window: &tauri::WebviewWindow, node_page: bool) {
    if !node_page {
        AFTER_OTHER_PAGE.store(true, Ordering::SeqCst);
    } else if AFTER_OTHER_PAGE.swap(false, Ordering::SeqCst) {
        forget_back_history(window);
    }
}

fn forget_back_history(window: &tauri::WebviewWindow) {
    let scheduled = window.with_webview(|wv| {
        wv.jni_handle().exec(|env, _activity, webview| {
            if let Err(e) = env.call_method(webview, "clearHistory", "()V", &[]) {
                if env.exception_check().unwrap_or(false) {
                    let _ = env.exception_clear();
                }
                tracing::debug!("the WebView's back history stays ({e})");
            }
        });
    });
    if let Err(e) = scheduled {
        tracing::debug!("cannot reach the WebView for its back history: {e}");
    }
}

/// `PlayerService.start(activity, text, zone)`: whether Android took the start.
fn start_service(
    env: &mut jni021::JNIEnv,
    activity: &jni021::objects::JObject,
    text: &str,
    zone: bool,
) -> jni021::errors::Result<bool> {
    use jni021::objects::{JClass, JValue};
    // The service sits next to MainActivity, in its package. Loaded through
    // the app's class loader: JNI's FindClass may only see system classes.
    let class = env
        .call_method(activity, "getClass", "()Ljava/lang/Class;", &[])?
        .l()?;
    let name = env
        .call_method(&class, "getName", "()Ljava/lang/String;", &[])?
        .l()?;
    let name: String = env.get_string(&name.into())?.into();
    let service = match name.rsplit_once('.') {
        Some((pkg, _)) => format!("{pkg}.PlayerService"),
        None => "PlayerService".into(),
    };
    let loader = env
        .call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
        .l()?;
    let jname = env.new_string(&service)?;
    let cls = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&jname)],
        )?
        .l()?;
    let cls = JClass::from(cls);
    let jtext = env.new_string(text)?;
    env.call_static_method(
        &cls,
        "start",
        "(Landroid/app/Activity;Ljava/lang/String;Z)Z",
        &[
            JValue::Object(activity),
            JValue::Object(&jtext),
            JValue::Bool(u8::from(zone)),
        ],
    )?
    .z()
}

/// `PlayerService.stop(context)`, loaded like `start`.
fn stop_service(env: &mut jni021::JNIEnv, activity: &jni021::objects::JObject) -> jni021::errors::Result<()> {
    use jni021::objects::{JClass, JValue};
    let class = env
        .call_method(activity, "getClass", "()Ljava/lang/Class;", &[])?
        .l()?;
    let name = env
        .call_method(&class, "getName", "()Ljava/lang/String;", &[])?
        .l()?;
    let name: String = env.get_string(&name.into())?.into();
    let service = match name.rsplit_once('.') {
        Some((pkg, _)) => format!("{pkg}.PlayerService"),
        None => "PlayerService".into(),
    };
    let loader = env
        .call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
        .l()?;
    let jname = env.new_string(&service)?;
    let cls = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&jname)],
        )?
        .l()?;
    let cls = JClass::from(cls);
    env.call_static_method(
        &cls,
        "stop",
        "(Landroid/content/Context;)V",
        &[JValue::Object(activity)],
    )?;
    Ok(())
}

/// The app's own player plays (or stopped): `PlayerService.appPlaying(on)`, which keeps the
/// service while it plays out of sight (Exclusive USB is no AudioTrack, so Android's "music
/// active" says nothing of it); playing, the service is started again if it had ended.
pub fn app_playing(app: &tauri::AppHandle, on: bool) {
    use tauri::Manager;
    crate::diag::record(
        "service",
        if on {
            "app_playing=true"
        } else {
            "app_playing=false"
        },
    );
    if on {
        resume_player_service(app);
    }
    let Some(window) = app.get_webview_window(crate::MAIN) else {
        return;
    };
    let scheduled = window.with_webview(move |wv| {
        wv.jni_handle().exec(move |env, activity, _webview| {
            let told = crate::crash::guarded("the player service", || tell_app_playing(env, activity, on))
                .unwrap_or(Err(jni021::errors::Error::NullPtr("panicked")));
            if let Err(e) = told {
                if env.exception_check().unwrap_or(false) {
                    let _ = env.exception_describe();
                    let _ = env.exception_clear();
                }
                tracing::warn!("player service: can't say the app plays ({e})");
            }
        });
    });
    if let Err(e) = scheduled {
        tracing::warn!("cannot reach the activity for the player service: {e}");
    }
}

fn tell_app_playing(
    env: &mut jni021::JNIEnv,
    activity: &jni021::objects::JObject,
    on: bool,
) -> jni021::errors::Result<()> {
    use jni021::objects::{JClass, JValue};
    let class = env
        .call_method(activity, "getClass", "()Ljava/lang/Class;", &[])?
        .l()?;
    let name = env
        .call_method(&class, "getName", "()Ljava/lang/String;", &[])?
        .l()?;
    let name: String = env.get_string(&name.into())?.into();
    let service = match name.rsplit_once('.') {
        Some((pkg, _)) => format!("{pkg}.PlayerService"),
        None => "PlayerService".into(),
    };
    let loader = env
        .call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
        .l()?;
    let jname = env.new_string(&service)?;
    let cls = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&jname)],
        )?
        .l()?;
    let cls = JClass::from(cls);
    env.call_static_method(&cls, "appPlaying", "(Z)V", &[JValue::Bool(u8::from(on))])?;
    Ok(())
}

/// The system share sheet (`CrashReport.share`, tools/release/android/CrashReport.kt).
pub fn share_text(
    app: &tauri::AppHandle,
    text: String,
    subject: &'static str,
    title: &'static str,
) -> Result<(), String> {
    use jni021::objects::JValue;
    use tauri::Manager;
    let window = app.get_webview_window(crate::MAIN).ok_or("no window")?;
    window
        .with_webview(move |wv| {
            wv.jni_handle().exec(move |env, activity, _webview| {
                let r = crate::crash::guarded("opening the share sheet", || -> jni021::errors::Result<()> {
                    let target = load_class(env, activity, "CrashReport")?;
                    let jtext = env.new_string(&text)?;
                    let jsubject = env.new_string(subject)?;
                    let jtitle = env.new_string(title)?;
                    env.call_static_method(
                        &target,
                        "share",
                        "(Landroid/app/Activity;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V",
                        &[
                            JValue::Object(activity),
                            JValue::Object(&jtext),
                            JValue::Object(&jsubject),
                            JValue::Object(&jtitle),
                        ],
                    )?;
                    Ok(())
                });
                if !matches!(r, Some(Ok(()))) {
                    if env.exception_check().unwrap_or(false) {
                        let _ = env.exception_describe();
                        let _ = env.exception_clear();
                    }
                    tracing::warn!("could not open the share sheet");
                }
            });
        })
        .map_err(|e| e.to_string())
}

/// Read and clear any pending Pubky Ring return (`""`, or `done`, `cancel` or `error`, with `/` and
/// the sign-in's key after it when the link had one; `ring_wait::returned`) recorded by `RingReturn.handle` in `MainActivity.onNewIntent`. Never reads or logs query
/// parameters or `errorMessage`.
pub fn take_ring_return(app: &tauri::AppHandle, on_outcome: impl FnOnce(String) + Send + 'static) {
    use tauri::Manager;
    let Some(window) = app.get_webview_window(crate::MAIN) else {
        return;
    };
    let scheduled = window.with_webview(move |wv| {
        wv.jni_handle().exec(move |env, activity, _webview| {
            let outcome = crate::crash::guarded("Pubky Ring return", || {
                use jni021::objects::JClass;
                let class = app_class(env, activity, "RingReturn")?;
                let cls: &JClass = class.as_obj().into();
                let s = env
                    .call_static_method(cls, "take", "()Ljava/lang/String;", &[])?
                    .l()?;
                Ok(String::from(env.get_string(&s.into())?))
            })
            .unwrap_or(Err(jni021::errors::Error::NullPtr("panicked")));
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            if let Ok(kind) = outcome {
                if !kind.is_empty() {
                    on_outcome(kind);
                }
            }
        });
    });
    if let Err(e) = scheduled {
        tracing::debug!("cannot check Pubky Ring return: {e}");
    }
}

/// A Passport link in a Custom Tab (`CustomTab.open`, tools/release/android/CustomTab.kt), from
/// the app's main thread; `Err` when the window is gone (the caller opens it as any link then).
/// A Custom Tab that can't open (the class missing, a JNI failure) opens it as any link, through
/// the opener on a blocking worker (never on the main thread, see `open_external`).
pub fn open_custom_tab(app: &tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri::Manager;
    use tauri_plugin_opener::OpenerExt;
    let window = app.get_webview_window(crate::MAIN).ok_or("no window")?;
    let app = app.clone();
    window
        .with_webview(move |wv| {
            wv.jni_handle().exec(move |env, activity, _webview| {
                let r = crate::crash::guarded("opening Pubky Passport", || {
                    call_static(env, activity, "CustomTab", "open", &url)
                });
                if !matches!(r, Some(Ok(()))) {
                    if env.exception_check().unwrap_or(false) {
                        let _ = env.exception_describe();
                        let _ = env.exception_clear();
                    }
                    tracing::warn!("no Custom Tab for Pubky Passport: opening it in the browser");
                    tauri::async_runtime::spawn_blocking(move || {
                        if let Err(e) = app.opener().open_url(&url, None::<&str>) {
                            tracing::warn!("cannot open Pubky Passport: {e}");
                        }
                    });
                }
            });
        })
        .map_err(|e| e.to_string())
}

fn load_class<'a>(
    env: &mut jni021::JNIEnv<'a>,
    activity: &jni021::objects::JObject<'_>,
    class: &str,
) -> jni021::errors::Result<jni021::objects::JClass<'a>> {
    use jni021::objects::{JClass, JValue};
    let cls = env
        .call_method(activity, "getClass", "()Ljava/lang/Class;", &[])?
        .l()?;
    let name = env
        .call_method(&cls, "getName", "()Ljava/lang/String;", &[])?
        .l()?;
    let name: String = env.get_string(&name.into())?.into();
    let full = match name.rsplit_once('.') {
        Some((pkg, _)) => format!("{pkg}.{class}"),
        None => class.to_string(),
    };
    let loader = env
        .call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
        .l()?;
    let jname = env.new_string(&full)?;
    let target = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&jname)],
        )?
        .l()?;
    Ok(JClass::from(target))
}

/// `<package>.<class>.<method>(Activity, String)`, loaded through the app's class loader.
fn call_static(
    env: &mut jni021::JNIEnv,
    activity: &jni021::objects::JObject,
    class: &str,
    method: &str,
    text: &str,
) -> jni021::errors::Result<()> {
    use jni021::objects::JValue;
    let target = load_class(env, activity, class)?;
    let jtext = env.new_string(text)?;
    env.call_static_method(
        &target,
        method,
        "(Landroid/app/Activity;Ljava/lang/String;)V",
        &[JValue::Object(activity), JValue::Object(&jtext)],
    )?;
    Ok(())
}

/// The phone's part of app updates (`AppUpdate`, tools/release/android/AppUpdate.kt): its
/// methods block, so they are called from a blocking thread attached to the JVM, never from the
/// UI thread. Builds without that class (the .aab) have no updater.
pub struct Updater {
    vm: jni021::JavaVM,
    activity: jni021::objects::GlobalRef,
    class: jni021::objects::GlobalRef,
}

impl Updater {
    /// How long `Updater::get` waits for the Android UI thread to hand over the activity.
    const GET_LIMIT: std::time::Duration = std::time::Duration::from_secs(3);

    /// The updater, or `None` when this build has none.
    pub async fn get(app: &tauri::AppHandle) -> Option<std::sync::Arc<Self>> {
        use tauri::Manager;
        let window = app.get_webview_window(crate::MAIN)?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        window
            .with_webview(move |wv| {
                wv.jni_handle().exec(move |env, activity, _webview| {
                    let found = crate::crash::guarded("the updater", || updater(env, activity))
                        .unwrap_or(Err(jni021::errors::Error::NullPtr("panicked")));
                    if env.exception_check().unwrap_or(false) {
                        let _ = env.exception_clear();
                    }
                    let _ = tx.send(found.ok());
                });
            })
            .ok()?;
        tokio::time::timeout(Self::GET_LIMIT, rx)
            .await
            .ok()?
            .ok()
            .flatten()
            .map(std::sync::Arc::new)
    }

    fn call<T: Send + 'static>(
        self: &std::sync::Arc<Self>,
        f: impl FnOnce(
                &mut jni021::JNIEnv,
                &jni021::objects::JClass,
                &jni021::objects::JObject,
            ) -> jni021::errors::Result<T>
            + Send
            + 'static,
    ) -> impl std::future::Future<Output = anyhow::Result<T>> {
        let this = self.clone();
        async move {
            tauri::async_runtime::spawn_blocking(move || {
                let mut env = this.vm.attach_current_thread()?;
                let class: &jni021::objects::JClass = this.class.as_obj().into();
                let r = f(&mut *env, class, this.activity.as_obj());
                if env.exception_check().unwrap_or(false) {
                    let _ = env.exception_describe();
                    let _ = env.exception_clear();
                }
                r
            })
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?
            .map_err(|e| anyhow::anyhow!("{e}"))
        }
    }

    /// The installed app's versionCode.
    pub async fn installed_version_code(self: &std::sync::Arc<Self>) -> anyhow::Result<u64> {
        use jni021::objects::JValue;
        let code = self
            .call(|env, class, activity| {
                env.call_static_method(
                    class,
                    "installedVersionCode",
                    "(Landroid/app/Activity;)J",
                    &[JValue::Object(activity)],
                )?
                .j()
            })
            .await?;
        u64::try_from(code).map_err(|_| anyhow::anyhow!("a negative versionCode"))
    }

    /// Asks: `yes` is Install, `no` is Later.
    pub async fn ask(
        self: &std::sync::Arc<Self>,
        title: &str,
        message: &str,
        yes: &str,
        no: &str,
    ) -> anyhow::Result<crate::update_flow::Answer> {
        use jni021::objects::JValue;
        let texts = [title, message, yes, no].map(str::to_owned);
        self.call(move |env, class, activity| {
            let [t, m, y, n] = texts;
            let (t, m, y, n) = (env.new_string(t)?, env.new_string(m)?, env.new_string(y)?, env.new_string(n)?);
            env.call_static_method(
                class,
                "ask",
                "(Landroid/app/Activity;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)I",
                &[
                    JValue::Object(activity),
                    JValue::Object(&t),
                    JValue::Object(&m),
                    JValue::Object(&y),
                    JValue::Object(&n),
                ],
            )?
            .i()
        })
        .await
        .map(crate::update_flow::Answer::from_code)
    }

    /// One of `AppUpdate`'s yes-or-no methods about the activity; no when it can't say.
    async fn says(self: &std::sync::Arc<Self>, method: &'static str) -> bool {
        let r = self
            .call(move |env, class, activity| {
                env.call_static_method(
                    class,
                    method,
                    "(Landroid/app/Activity;)Z",
                    &[jni021::objects::JValue::Object(activity)],
                )?
                .z()
            })
            .await;
        r.unwrap_or_else(|e| {
            tracing::warn!("updates: {method}: {e}");
            false
        })
    }

    /// Whether the person pressed something in the app's own window just now. Each press counts once.
    pub async fn take_press(self: &std::sync::Arc<Self>) -> bool {
        self.says("takePress").await
    }

    /// Whether Android lets Odeion install apps.
    pub async fn may_install(self: &std::sync::Arc<Self>) -> bool {
        self.says("mayInstall").await
    }

    /// Asks the person to allow that, if it is not; whether it is allowed then.
    pub async fn allow(self: &std::sync::Arc<Self>) -> bool {
        self.says("allow").await
    }

    /// A short message at the bottom of the screen.
    pub async fn tell(self: &std::sync::Arc<Self>, message: &str) {
        use jni021::objects::JValue;
        let message = message.to_owned();
        let r = self
            .call(move |env, class, activity| {
                let m = env.new_string(message)?;
                env.call_static_method(
                    class,
                    "tell",
                    "(Landroid/app/Activity;Ljava/lang/String;)V",
                    &[JValue::Object(activity), JValue::Object(&m)],
                )?;
                Ok(())
            })
            .await;
        if let Err(e) = r {
            tracing::warn!("updates: no message ({e})");
        }
    }

    /// Hands the APK to Android's installer, which checks its SHA-256 once more. `Ok(None)` once
    /// Android has it (it asks the user to confirm), `Ok(Some(why))` when it was not installed.
    pub async fn install(
        self: &std::sync::Arc<Self>,
        path: &std::path::Path,
        sha256: &str,
    ) -> anyhow::Result<Option<String>> {
        use jni021::objects::JValue;
        let path = path.to_string_lossy().into_owned();
        let sha256 = sha256.to_owned();
        let why = self
            .call(move |env, class, activity| {
                let (p, h) = (env.new_string(path)?, env.new_string(sha256)?);
                let why = env
                    .call_static_method(
                        class,
                        "install",
                        "(Landroid/app/Activity;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                        &[JValue::Object(activity), JValue::Object(&p), JValue::Object(&h)],
                    )?
                    .l()?;
                let why: String = env.get_string(&why.into())?.into();
                Ok(why)
            })
            .await?;
        Ok((!why.is_empty()).then_some(why))
    }
}

/// The JVM, the activity and the `AppUpdate` class, loaded through the app's class loader.
fn updater(env: &mut jni021::JNIEnv, activity: &jni021::objects::JObject) -> jni021::errors::Result<Updater> {
    use jni021::objects::JValue;
    let cls = env
        .call_method(activity, "getClass", "()Ljava/lang/Class;", &[])?
        .l()?;
    let name = env
        .call_method(&cls, "getName", "()Ljava/lang/String;", &[])?
        .l()?;
    let name: String = env.get_string(&name.into())?.into();
    let full = match name.rsplit_once('.') {
        Some((pkg, _)) => format!("{pkg}.AppUpdate"),
        None => "AppUpdate".into(),
    };
    let loader = env
        .call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
        .l()?;
    let jname = env.new_string(&full)?;
    let class = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&jname)],
        )?
        .l()?;
    Ok(Updater {
        vm: env.get_java_vm()?,
        activity: env.new_global_ref(activity)?,
        class: env.new_global_ref(class)?,
    })
}

/// Watch the USB DACs attached to the phone (`UsbAudio`, tools/release/android/UsbAudio.kt): its
/// callback starts on the UI thread, then a thread of ours, attached to the JVM, waits for each new
/// report, describes the DAC (`pm_out_local::usb_dac`) for the phone's output and calls `changed`
/// when that is different. Builds without the class watch nothing.
pub fn watch_usb_audio(app: &tauri::AppHandle, changed: impl Fn() + Send + 'static) {
    use tauri::Manager;
    let Some(window) = app.get_webview_window(crate::MAIN) else {
        return;
    };
    let scheduled = window.with_webview(move |wv| {
        wv.jni_handle().exec(move |env, activity, _webview| {
            let started = crate::crash::guarded("the USB audio watcher", || start_usb_audio(env, activity))
                .unwrap_or(Err(jni021::errors::Error::NullPtr("panicked")));
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_describe();
                let _ = env.exception_clear();
            }
            let (vm, class) = match started {
                Ok(v) => v,
                Err(e) => {
                    tracing::warn!("no USB DAC detection ({e})");
                    return;
                }
            };
            // The bit-perfect player (BitPerfect.kt), for the phone's output
            match crate::crash::guarded("the bit-perfect player", || {
                app_class(env, activity, "BitPerfect")
            })
            .unwrap_or(Err(jni021::errors::Error::NullPtr("panicked")))
            {
                Ok(bp) => match env.get_java_vm() {
                    Ok(vm2) => pm_out_local::bit_perfect::set_backend(std::sync::Arc::new(JniBitPerfect {
                        vm: std::sync::Arc::new(vm2),
                        class: bp,
                    })),
                    Err(e) => tracing::warn!("no bit-perfect player: {e}"),
                },
                Err(e) => {
                    if env.exception_check().unwrap_or(false) {
                        let _ = env.exception_clear();
                    }
                    tracing::warn!("no bit-perfect player ({e})");
                }
            }
            // Exclusive USB (UsbExclusive.kt): the app's own driver for the phone's DAC
            match crate::crash::guarded("the exclusive USB driver", || {
                app_class(env, activity, "UsbExclusive")
            })
            .unwrap_or(Err(jni021::errors::Error::NullPtr("panicked")))
            {
                Ok(c) => match env.get_java_vm() {
                    Ok(vm3) => {
                        pm_out_local::exclusive::set_backend(std::sync::Arc::new(JniUsbExclusive {
                            vm: std::sync::Arc::new(vm3),
                            class: c,
                        }));
                        // A DAC a killed app left without Android's driver goes back to it
                        let _ = std::thread::Builder::new()
                            .name("usb-recover".into())
                            .spawn(pm_out_local::exclusive::recover);
                    }
                    Err(e) => tracing::warn!("no exclusive USB driver: {e}"),
                },
                Err(e) => {
                    if env.exception_check().unwrap_or(false) {
                        let _ = env.exception_clear();
                    }
                    tracing::warn!("no exclusive USB driver ({e})");
                }
            }
            let spawned = std::thread::Builder::new()
                .name("usb-audio".into())
                .spawn(move || usb_audio_loop(vm, class, changed));
            if let Err(e) = spawned {
                tracing::warn!("no USB DAC detection: {e}");
            }
        });
    });
    if let Err(e) = scheduled {
        tracing::warn!("cannot reach the activity to watch USB DACs: {e}");
    }
}

/// `UsbAudio.start(activity)`, and what the waiting thread needs: the JVM and the class.
fn start_usb_audio(
    env: &mut jni021::JNIEnv,
    activity: &jni021::objects::JObject,
) -> jni021::errors::Result<(jni021::JavaVM, jni021::objects::GlobalRef)> {
    use jni021::objects::{JClass, JValue};
    let cls = env
        .call_method(activity, "getClass", "()Ljava/lang/Class;", &[])?
        .l()?;
    let name = env
        .call_method(&cls, "getName", "()Ljava/lang/String;", &[])?
        .l()?;
    let name: String = env.get_string(&name.into())?.into();
    let full = match name.rsplit_once('.') {
        Some((pkg, _)) => format!("{pkg}.UsbAudio"),
        None => "UsbAudio".into(),
    };
    let loader = env
        .call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
        .l()?;
    let jname = env.new_string(&full)?;
    let class = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&jname)],
        )?
        .l()?;
    let class = JClass::from(class);
    env.call_static_method(
        &class,
        "start",
        "(Landroid/app/Activity;)V",
        &[JValue::Object(activity)],
    )?;
    Ok((env.get_java_vm()?, env.new_global_ref(&class)?))
}

/// `<package>.<name>` through the activity's class loader, as a global reference.
fn app_class(
    env: &mut jni021::JNIEnv,
    activity: &jni021::objects::JObject,
    name: &str,
) -> jni021::errors::Result<jni021::objects::GlobalRef> {
    use jni021::objects::JValue;
    let cls = env
        .call_method(activity, "getClass", "()Ljava/lang/Class;", &[])?
        .l()?;
    let full = env
        .call_method(&cls, "getName", "()Ljava/lang/String;", &[])?
        .l()?;
    let full: String = env.get_string(&full.into())?.into();
    let full = match full.rsplit_once('.') {
        Some((pkg, _)) => format!("{pkg}.{name}"),
        None => name.to_string(),
    };
    let loader = env
        .call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
        .l()?;
    let jname = env.new_string(&full)?;
    let class = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&jname)],
        )?
        .l()?;
    env.new_global_ref(class)
}

/// The bit-perfect player (`BitPerfect.kt`) for pm-out-local's `bit_perfect`: its calls run on the
/// zone's audio thread, attached to the JVM for good (it plays for as long as the app runs).
struct JniBitPerfect {
    vm: std::sync::Arc<jni021::JavaVM>,
    class: jni021::objects::GlobalRef,
}

/// Run `f` with the JVM on this thread and a local frame, a pending Java exception cleared.
fn with_jvm<T>(
    vm: &jni021::JavaVM,
    f: impl FnOnce(&mut jni021::JNIEnv) -> jni021::errors::Result<T>,
) -> Result<T, String> {
    let mut env = vm
        .attach_current_thread_permanently()
        .map_err(|e| e.to_string())?;
    let r = env.with_local_frame(16, |env| f(env));
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_describe();
        let _ = env.exception_clear();
    }
    r.map_err(|e| e.to_string())
}

impl pm_out_local::bit_perfect::TrackBackend for JniBitPerfect {
    fn open(
        &self,
        dac_id: i32,
        entry: &pm_out_local::usb_dac::MixerEntry,
    ) -> Result<
        (
            Box<dyn pm_out_local::bit_perfect::Track>,
            pm_out_local::bit_perfect::OpenReport,
        ),
        pm_out_local::bit_perfect::OpenError,
    > {
        use jni021::objects::{JClass, JValue};
        let answer = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            let s = env
                .call_static_method(
                    class,
                    "open",
                    "(IIII)Ljava/lang/String;",
                    &[
                        JValue::Int(dac_id),
                        JValue::Int(entry.encoding),
                        JValue::Int(entry.rate as i32),
                        JValue::Int(entry.channel_mask),
                    ],
                )?
                .l()?;
            Ok(String::from(env.get_string(&s.into())?))
        })
        .map_err(pm_out_local::bit_perfect::OpenError::Refused)?;
        let (handle, buffer_frames, report) = pm_out_local::bit_perfect::parse_open_answer(&answer)?;
        let track = JniTrack {
            vm: self.vm.clone(),
            class: self.class.clone(),
            handle,
            buffer_frames,
        };
        Ok((Box::new(track), report))
    }

    fn set_media_volume_on(
        &self,
        dac_id: i32,
        percent: u8,
    ) -> Result<u8, pm_out_local::bit_perfect::MediaRefused> {
        use jni021::objects::{JClass, JValue};
        use pm_out_local::bit_perfect::MediaRefused;
        let now = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            env.call_static_method(
                class,
                "setMediaVolumeOn",
                "(II)I",
                &[JValue::Int(dac_id), JValue::Int(i32::from(percent))],
            )?
            .i()
        })
        .map_err(|_| MediaRefused::Route)?;
        // -1: media doesn't go to that DAC alone (nothing set); -2: the volume is fixed, or the
        // set didn't take
        match now {
            0..=100 => Ok(now as u8),
            -2 => Err(MediaRefused::Level),
            _ => Err(MediaRefused::Route),
        }
    }
}

/// Exclusive USB's app side (`UsbExclusive.kt`) for pm-out-local's `exclusive`: Android's
/// permission for the DAC (asked once per DAC by Auto, and by Settings' "Allow Exclusive USB"), and
/// the open device's file descriptor, on which the app's driver speaks usbfs.
struct JniUsbExclusive {
    vm: std::sync::Arc<jni021::JavaVM>,
    class: jni021::objects::GlobalRef,
}

impl JniUsbExclusive {
    /// `UsbExclusive.open`'s (or `openDetached`'s) answer as the open device, or why not (with the
    /// device when a descriptor was handed over: it goes back and is closed).
    fn opened(answer: &str) -> Result<pm_out_local::exclusive::Opened, pm_out_local::exclusive::OpenRefused> {
        use pm_out_local::exclusive::{parse_open_answer, usbfs, OpenRefused};
        match parse_open_answer(answer) {
            Ok((fd, raw)) => Ok((usbfs(fd), raw)),
            Err((why, opened)) => Err(OpenRefused {
                why,
                partial: opened.map(|(fd, raw)| (usbfs(fd), raw)),
            }),
        }
    }

    fn ids(usb: pm_out_local::exclusive::UsbIds) -> [jni021::objects::JValue<'static, 'static>; 2] {
        [
            jni021::objects::JValue::Int(i32::from(usb.vendor_id)),
            jni021::objects::JValue::Int(i32::from(usb.product_id)),
        ]
    }
}

impl pm_out_local::exclusive::UsbBackend for JniUsbExclusive {
    fn has_permission(&self, usb: pm_out_local::exclusive::UsbIds) -> bool {
        use jni021::objects::JClass;
        with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            env.call_static_method(class, "hasPermission", "(II)Z", &Self::ids(usb))?
                .z()
        })
        .unwrap_or(false)
    }

    fn request_permission(&self, usb: pm_out_local::exclusive::UsbIds) {
        use jni021::objects::JClass;
        let r = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            env.call_static_method(class, "requestPermission", "(II)V", &Self::ids(usb))?;
            Ok(())
        });
        if let Err(e) = r {
            tracing::warn!("Exclusive USB: cannot ask Android's permission: {e}");
        }
    }

    /// Auto's one ask for the DAC (`UsbExclusive.requestPermissionOnce`: on screen only, once).
    fn ask_once(&self, usb: pm_out_local::exclusive::UsbIds) {
        use jni021::objects::JClass;
        let r = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            env.call_static_method(class, "requestPermissionOnce", "(II)V", &Self::ids(usb))?;
            Ok(())
        });
        if let Err(e) = r {
            tracing::warn!("Exclusive USB: cannot ask Android's permission: {e}");
        }
    }

    /// Auto's ask again on a re-attach (`UsbExclusive.requestPermissionAgain`: on screen only):
    /// whether Android was asked.
    fn ask_again(&self, usb: pm_out_local::exclusive::UsbIds) -> bool {
        use jni021::objects::JClass;
        with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            env.call_static_method(class, "requestPermissionAgain", "(II)Z", &Self::ids(usb))?
                .z()
        })
        .unwrap_or_else(|e| {
            tracing::warn!("Exclusive USB: cannot ask Android's permission again: {e}");
            false
        })
    }

    fn open(
        &self,
        usb: pm_out_local::exclusive::UsbIds,
    ) -> Result<pm_out_local::exclusive::Opened, pm_out_local::exclusive::OpenRefused> {
        use jni021::objects::JClass;
        use pm_out_local::exclusive::OpenRefused;
        let answer = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            let s = env
                .call_static_method(class, "open", "(II)Ljava/lang/String;", &Self::ids(usb))?
                .l()?;
            Ok(String::from(env.get_string(&s.into())?))
        })
        .map_err(|why| OpenRefused { why, partial: None })?;
        Self::opened(&answer)
    }

    fn open_detached(
        &self,
        device_name: &str,
    ) -> Result<pm_out_local::exclusive::Opened, pm_out_local::exclusive::OpenRefused> {
        use jni021::objects::{JClass, JValue};
        use pm_out_local::exclusive::OpenRefused;
        let answer = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            let name = env.new_string(device_name)?;
            let s = env
                .call_static_method(
                    class,
                    "openDetached",
                    "(Ljava/lang/String;)Ljava/lang/String;",
                    &[JValue::Object(&name)],
                )?
                .l()?;
            Ok(String::from(env.get_string(&s.into())?))
        })
        .map_err(|why| OpenRefused { why, partial: None })?;
        Self::opened(&answer)
    }

    fn forget_claim(&self) {
        use jni021::objects::JClass;
        let r = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            env.call_static_method(class, "forgetClaim", "()V", &[])?;
            Ok(())
        });
        if let Err(e) = r {
            tracing::warn!("Exclusive USB: forget the claim: {e}");
        }
    }

    fn held_identity(&self) -> Option<pm_out_local::exclusive::DacIdentity> {
        use jni021::objects::JClass;
        let answer = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            let s = env
                .call_static_method(class, "heldIdentity", "()Ljava/lang/String;", &[])?
                .l()?;
            Ok(String::from(env.get_string(&s.into())?))
        });
        answer
            .ok()
            .and_then(|a| pm_out_local::exclusive::parse_identity(&a))
    }

    fn identity_of(
        &self,
        usb: pm_out_local::exclusive::UsbIds,
    ) -> Option<pm_out_local::exclusive::DacIdentity> {
        use jni021::objects::JClass;
        let answer = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            let s = env
                .call_static_method(class, "identityOf", "(II)Ljava/lang/String;", &Self::ids(usb))?
                .l()?;
            Ok(String::from(env.get_string(&s.into())?))
        });
        answer
            .ok()
            .and_then(|a| pm_out_local::exclusive::parse_identity(&a))
    }

    fn take_detached(&self) -> Vec<pm_out_local::exclusive::DacIdentity> {
        use jni021::objects::JClass;
        let answer = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            let s = env
                .call_static_method(class, "takeDetached", "()Ljava/lang/String;", &[])?
                .l()?;
            Ok(String::from(env.get_string(&s.into())?))
        });
        answer
            .ok()
            .map(|a| pm_out_local::exclusive::parse_detached_devices(&a))
            .unwrap_or_default()
    }

    fn claims(&self) -> pm_out_local::exclusive::Claims {
        use jni021::objects::JClass;
        let answer = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            let s = env
                .call_static_method(class, "detached", "()Ljava/lang/String;", &[])?
                .l()?;
            Ok(String::from(env.get_string(&s.into())?))
        });
        answer
            .ok()
            .map(|a| pm_out_local::exclusive::parse_claims(&a))
            .unwrap_or_default()
    }

    fn release(&self) {
        use jni021::objects::JClass;
        let r = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            env.call_static_method(class, "release", "()V", &[])?;
            Ok(())
        });
        if let Err(e) = r {
            tracing::warn!("Exclusive USB: release: {e}");
        }
    }
}

/// One `AudioTrack` of `BitPerfect.kt`, by its handle.
struct JniTrack {
    vm: std::sync::Arc<jni021::JavaVM>,
    class: jni021::objects::GlobalRef,
    handle: i64,
    buffer_frames: u64,
}

impl JniTrack {
    fn call(&self, method: &str) {
        use jni021::objects::{JClass, JValue};
        let r = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            env.call_static_method(class, method, "(J)V", &[JValue::Long(self.handle)])?;
            Ok(())
        });
        if let Err(e) = r {
            tracing::warn!("bit-perfect player {method}: {e}");
        }
    }
}

/// `BitPerfect.GONE`.
const TRACK_GONE: i32 = -1000;

impl pm_out_local::bit_perfect::Track for JniTrack {
    fn write(&mut self, bytes: &[u8]) -> Result<(), pm_out_local::bit_perfect::TrackError> {
        use jni021::objects::{JClass, JValue};
        use pm_out_local::bit_perfect::TrackError;
        let mut at = 0;
        while at < bytes.len() {
            let rest = &bytes[at..];
            let n = with_jvm(&self.vm, |env| {
                // SAFETY: `rest` outlives the call, and Java only reads from the buffer.
                let buf = unsafe { env.new_direct_byte_buffer(rest.as_ptr() as *mut u8, rest.len())? };
                let class: &JClass = self.class.as_obj().into();
                env.call_static_method(
                    class,
                    "write",
                    "(JLjava/nio/ByteBuffer;I)I",
                    &[
                        JValue::Long(self.handle),
                        JValue::Object(&buf),
                        JValue::Int(rest.len() as i32),
                    ],
                )?
                .i()
            })
            .map_err(TrackError::Other)?;
            match n {
                TRACK_GONE => return Err(TrackError::Gone),
                n if n < 0 => return Err(TrackError::Other(format!("AudioTrack error {n}"))),
                0 => std::thread::sleep(std::time::Duration::from_millis(5)),
                n => at += n as usize,
            }
        }
        Ok(())
    }

    fn played_frames(&self) -> u64 {
        use jni021::objects::{JClass, JValue};
        with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            env.call_static_method(class, "played", "(J)J", &[JValue::Long(self.handle)])?
                .j()
        })
        .map(|n| n.max(0) as u64)
        .unwrap_or(0)
    }

    fn buffer_frames(&self) -> u64 {
        self.buffer_frames
    }

    fn pause(&mut self) {
        self.call("pause");
    }

    fn play(&mut self) {
        self.call("play");
    }

    fn flush(&mut self) {
        self.call("flush");
    }

    fn stop(&mut self) {
        self.call("stop");
    }

    fn still_confirmed(&self) -> Result<(), String> {
        use jni021::objects::{JClass, JValue};
        let why = with_jvm(&self.vm, |env| {
            let class: &JClass = self.class.as_obj().into();
            let s = env
                .call_static_method(
                    class,
                    "status",
                    "(J)Ljava/lang/String;",
                    &[JValue::Long(self.handle)],
                )?
                .l()?;
            Ok(String::from(env.get_string(&s.into())?))
        })?;
        if why.is_empty() {
            Ok(())
        } else {
            Err(why)
        }
    }
}

/// The system's media controls (`MediaControl.kt`, tools/release/android/): one framework
/// `MediaSession` with its notification, the page's message port (`OdeionAndroid`), audio focus,
/// and Android's media volume for pm-out-local (`media_volume`). Attached on the UI thread before
/// the node's page loads (the port reaches pages loaded afterwards); a thread of ours, attached to
/// the JVM, then waits for what the session's buttons, the page and Android send. Builds without
/// the class have no media controls.
pub fn start_media(app: &tauri::AppHandle, offline_origin: std::sync::Arc<std::sync::Mutex<Option<String>>>) {
    use tauri::Manager;
    let Some(window) = app.get_webview_window(crate::MAIN) else {
        return;
    };
    let app2 = app.clone();
    let scheduled = window.with_webview(move |wv| {
        wv.jni_handle().exec(move |env, activity, webview| {
            let found = crate::crash::guarded("the media controls", || attach_media(env, activity, webview))
                .unwrap_or(Err(jni021::errors::Error::NullPtr("panicked")));
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_describe();
                let _ = env.exception_clear();
            }
            let (vm, class) = match found {
                Ok(v) => v,
                Err(e) => {
                    tracing::warn!("no media controls ({e})");
                    return;
                }
            };
            let jni = std::sync::Arc::new(JniMedia {
                vm: std::sync::Arc::new(vm),
                class,
            });
            pm_out_local::media_volume::set_backend(jni.clone());
            let media = crate::media_live::init(&app2, jni.clone(), offline_origin);
            let spawned = std::thread::Builder::new()
                .name("media-events".into())
                .spawn(move || media_loop(jni, media));
            if let Err(e) = spawned {
                tracing::warn!("no media controls: {e}");
            }
        });
    });
    if let Err(e) = scheduled {
        tracing::warn!("cannot reach the activity for the media controls: {e}");
    }
}

/// `MediaControl.attach(activity, webview)`, and what the waiting thread needs.
fn attach_media(
    env: &mut jni021::JNIEnv,
    activity: &jni021::objects::JObject,
    webview: &jni021::objects::JObject,
) -> jni021::errors::Result<(jni021::JavaVM, jni021::objects::GlobalRef)> {
    use jni021::objects::{JClass, JValue};
    let class = app_class(env, activity, "MediaControl")?;
    let cls: &JClass = class.as_obj().into();
    env.call_static_method(
        cls,
        "attach",
        "(Landroid/app/Activity;Landroid/webkit/WebView;)V",
        &[JValue::Object(activity), JValue::Object(webview)],
    )?;
    Ok((env.get_java_vm()?, class))
}

/// `MediaControl.kt`'s static methods, from any thread of ours.
struct JniMedia {
    vm: std::sync::Arc<jni021::JavaVM>,
    class: jni021::objects::GlobalRef,
}

impl JniMedia {
    fn call(
        &self,
        what: &str,
        f: impl FnOnce(&mut jni021::JNIEnv, &jni021::objects::JClass) -> jni021::errors::Result<()>,
    ) {
        let r = with_jvm(&self.vm, |env| {
            let class: &jni021::objects::JClass = self.class.as_obj().into();
            f(env, class)
        });
        if let Err(e) = r {
            tracing::warn!("media controls: {what}: {e}");
        }
    }
}

impl crate::media_live::Native for JniMedia {
    fn update(&self, session: &str) {
        self.call("update", |env, class| {
            let s = env.new_string(session)?;
            env.call_static_method(
                class,
                "update",
                "(Ljava/lang/String;)V",
                &[jni021::objects::JValue::Object(&s)],
            )?;
            Ok(())
        });
    }

    fn art(&self, url: &str, bytes: &[u8]) {
        self.call("art", |env, class| {
            let u = env.new_string(url)?;
            let b = env.byte_array_from_slice(bytes)?;
            env.call_static_method(
                class,
                "art",
                "(Ljava/lang/String;[B)V",
                &[
                    jni021::objects::JValue::Object(&u),
                    jni021::objects::JValue::Object(&b),
                ],
            )?;
            Ok(())
        });
    }

    fn focus(&self, want: bool, ducks: bool) {
        self.call("focus", |env, class| {
            env.call_static_method(
                class,
                "focus",
                "(ZZ)V",
                &[
                    jni021::objects::JValue::Bool(u8::from(want)),
                    jni021::objects::JValue::Bool(u8::from(ducks)),
                ],
            )?;
            Ok(())
        });
    }

    fn haptic(&self, kind: crate::media::HapticKind) {
        self.call("haptic", |env, class| {
            let k = env.new_string(kind.as_str())?;
            env.call_static_method(
                class,
                "haptic",
                "(Ljava/lang/String;)V",
                &[jni021::objects::JValue::Object(&k)],
            )?;
            Ok(())
        });
    }
}

impl pm_out_local::media_volume::MediaVolumeBackend for JniMedia {
    fn stream(&self) -> Option<pm_out_local::media_volume::Stream> {
        let s = with_jvm(&self.vm, |env| {
            let class: &jni021::objects::JClass = self.class.as_obj().into();
            let s = env
                .call_static_method(class, "streamVolume", "()Ljava/lang/String;", &[])?
                .l()?;
            Ok(String::from(env.get_string(&s.into())?))
        })
        .ok()?;
        parse_stream(&s)
    }

    fn set_index(&self, index: u32) -> Result<(), String> {
        let ok = with_jvm(&self.vm, |env| {
            let class: &jni021::objects::JClass = self.class.as_obj().into();
            env.call_static_method(
                class,
                "setStreamVolume",
                "(I)Z",
                &[jni021::objects::JValue::Int(
                    i32::try_from(index).unwrap_or(i32::MAX),
                )],
            )?
            .z()
        })?;
        ok.then_some(())
            .ok_or_else(|| "Android did not take the media volume".into())
    }

    fn set_muted(&self, muted: bool) -> Result<(), String> {
        let ok = with_jvm(&self.vm, |env| {
            let class: &jni021::objects::JClass = self.class.as_obj().into();
            env.call_static_method(
                class,
                "setStreamMute",
                "(Z)Z",
                &[jni021::objects::JValue::Bool(u8::from(muted))],
            )?
            .z()
        })?;
        ok.then_some(())
            .ok_or_else(|| "Android did not take the mute".into())
    }
}

/// `MediaControl.streamVolume()`'s answer: `"<index> <max> <muted 0|1>"`, empty when unknown.
fn parse_stream(s: &str) -> Option<pm_out_local::media_volume::Stream> {
    let mut it = s.split_whitespace().map(str::parse::<u32>);
    let (index, max, muted) = (it.next()?.ok()?, it.next()?.ok()?, it.next()?.ok()?);
    (max > 0).then_some(pm_out_local::media_volume::Stream {
        index: index.min(max),
        max,
        muted: muted != 0,
    })
}

/// Waits for `MediaControl.next` for as long as the app runs.
fn media_loop(jni: std::sync::Arc<JniMedia>, media: std::sync::Arc<crate::media_live::Media>) {
    use jni021::objects::{JClass, JValue};
    let mut env = match jni.vm.attach_current_thread_as_daemon() {
        Ok(e) => e,
        Err(e) => {
            tracing::warn!("no media controls: {e}");
            return;
        }
    };
    loop {
        let answer = env.with_local_frame(8, |env| -> jni021::errors::Result<String> {
            let class: &JClass = jni.class.as_obj().into();
            let s = env
                .call_static_method(class, "next", "(J)Ljava/lang/String;", &[JValue::Long(30_000)])?
                .l()?;
            Ok(env.get_string(&s.into())?.into())
        });
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
            let _ = env.exception_clear();
        }
        let answer = match answer {
            Ok(a) => a,
            Err(e) => {
                tracing::warn!("media controls: {e}");
                std::thread::sleep(std::time::Duration::from_secs(5));
                continue;
            }
        };
        if answer.is_empty() {
            continue;
        }
        match crate::media::parse_event(&answer) {
            // In order, one after another (media_live's queue)
            Some(ev) => media.send(ev),
            None => tracing::debug!("media controls: an event that isn't one of ours"),
        }
    }
}

/// Waits for `UsbAudio.next` reports for as long as the app runs.
fn usb_audio_loop(vm: jni021::JavaVM, class: jni021::objects::GlobalRef, changed: impl Fn()) {
    use jni021::objects::{JClass, JValue};
    let mut env = match vm.attach_current_thread_as_daemon() {
        Ok(e) => e,
        Err(e) => {
            tracing::warn!("no USB DAC detection: {e}");
            return;
        }
    };
    let mut seen: i64 = 0;
    loop {
        let answer = env.with_local_frame(8, |env| -> jni021::errors::Result<String> {
            let class: &JClass = class.as_obj().into();
            let s = env
                .call_static_method(
                    class,
                    "next",
                    "(JJ)Ljava/lang/String;",
                    &[JValue::Long(seen), JValue::Long(30_000)],
                )?
                .l()?;
            Ok(env.get_string(&s.into())?.into())
        });
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
            let _ = env.exception_clear();
        }
        let answer = match answer {
            Ok(a) => a,
            Err(e) => {
                tracing::warn!("USB DAC detection: {e}");
                std::thread::sleep(std::time::Duration::from_secs(5));
                continue;
            }
        };
        let Some((version, report)) = pm_out_local::usb_dac::parse_poll(&answer) else {
            continue;
        };
        let version = i64::try_from(version).unwrap_or(i64::MAX);
        if version == seen {
            continue;
        }
        seen = version;
        // A report that can't be read clears the DAC rather than keeping the last one
        if pm_out_local::usb_dac::apply_report(report) {
            changed();
        }
    }
}

/// Tracing output for `adb logcat -s pubky-music` (Android drops stdout).
pub struct Logcat;

pub struct LogLine {
    prio: std::ffi::c_int,
    buf: Vec<u8>,
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Logcat {
    type Writer = LogLine;

    fn make_writer(&'a self) -> LogLine {
        LogLine {
            prio: 4,
            buf: Vec::new(),
        }
    }

    fn make_writer_for(&'a self, meta: &tracing::Metadata<'_>) -> LogLine {
        // android/log.h: VERBOSE 2, DEBUG 3, INFO 4, WARN 5, ERROR 6.
        let prio = match *meta.level() {
            tracing::Level::TRACE => 2,
            tracing::Level::DEBUG => 3,
            tracing::Level::INFO => 4,
            tracing::Level::WARN => 5,
            tracing::Level::ERROR => 6,
        };
        LogLine {
            prio,
            buf: Vec::new(),
        }
    }
}

impl std::io::Write for LogLine {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.buf.extend_from_slice(b);
        Ok(b.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[link(name = "log")]
extern "C" {
    fn __android_log_write(
        prio: std::ffi::c_int,
        tag: *const std::ffi::c_char,
        text: *const std::ffi::c_char,
    ) -> std::ffi::c_int;
}

impl Drop for LogLine {
    fn drop(&mut self) {
        while self.buf.last() == Some(&b'\n') {
            self.buf.pop();
        }
        if self.buf.is_empty() {
            return;
        }
        self.buf.retain(|&c| c != 0);
        if let Ok(text) = std::ffi::CString::new(std::mem::take(&mut self.buf)) {
            // SAFETY: both are NUL-terminated strings that outlive the call.
            unsafe { __android_log_write(self.prio, c"pubky-music".as_ptr(), text.as_ptr()) };
        }
    }
}
