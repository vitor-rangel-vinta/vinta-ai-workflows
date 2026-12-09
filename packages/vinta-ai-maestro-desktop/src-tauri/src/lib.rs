//! Maestro Desktop's shell (desktop plan, phase 3a).
//!
//! The Rust side is deliberately thin: it supervises one `vinta-ai-maestro ui`
//! per open project, keeps the project list, reads each project's attention
//! stream, and owns the tray and the notifications. Everything a person does
//! inside a project happens in the page that project's `ui` serves, shown in the
//! app's one window beside the project list.
//!
//! **One window, several webviews.** The window's `main` webview is the app's
//! own page: the project sidebar, and the main area. A project's page, its
//! prototype viewer and its pull requests' review canvases are webviews of
//! their own (`project-<id>`, `prototype-<id>`, `review-<id>`) placed over the
//! main area, one shown at a time ([`Pages`]); the main webview's sidebar stays
//! beside whichever is in front.
//!
//! **Where the tokens are.** A `ui`'s operator token and attention token live in
//! this process's memory only (a remote project's too: it is pasted again after
//! a restart, never written). The operator token reaches the project's webview
//! through an initialization script that runs only on that `ui`'s origin; the
//! `main` webview never sees either. Only `main` is granted IPC
//! (capabilities/default.json names the webview, not the window).

mod attention;
#[cfg(feature = "e2e")]
mod e2e;
mod env;
mod notifier_record;
mod registry;
mod remote;
mod runtime;
mod supervisor;
mod ui_api;
#[cfg(feature = "updater")]
mod updater;
mod wsl;

use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::webview::WebviewBuilder;
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, RunEvent, Url, WebviewUrl, WindowEvent};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

use registry::{NotificationDetail, ProjectEntry, ProjectKind, Registry};
use supervisor::{Handshake, RunningUi, StartError};

const TITLE: &str = "Vinta AI Maestro";
const TRAY_ID: &str = "main";
/// The app's window, and its own webview in it: the only one granted IPC.
const MAIN: &str = "main";

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProjectState {
    Closed,
    Starting,
    Ready,
    Failed,
    ServedElsewhere,
}

struct UiHandle {
    /// None for a remote project: the app started nothing.
    child: Option<std::process::Child>,
    /// The distro of a WSL project, whose `ui` is stopped inside it.
    distro: Option<String>,
    handshake: Handshake,
    stop: Arc<AtomicBool>,
    stderr: Arc<Mutex<std::collections::VecDeque<String>>>,
}

struct Live {
    state: ProjectState,
    message: Option<String>,
    ui: Option<UiHandle>,
    items: Vec<attention::Item>,
}

impl Default for Live {
    fn default() -> Live {
        Live { state: ProjectState::Closed, message: None, ui: None, items: Vec::new() }
    }
}

pub struct Shared {
    registry: Mutex<Registry>,
    env: Mutex<Option<env::ResolvedEnv>>,
    live: Mutex<HashMap<String, Live>>,
    resource_dir: Option<PathBuf>,
    pages: Mutex<Pages>,
}

/// Where the page webviews go, and which one is in front.
struct Pages {
    /// The label of the page webview shown over the main area, if one is.
    front: Option<String>,
    /// The main area's margins from the window's edges, in logical pixels, as the `main`
    /// webview measured them. Kept as margins so a resize places the page without asking it.
    insets: Insets,
}

#[derive(serde::Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Insets {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

/// What the `main` webview measures: the main area's margins in its own viewport, and that
/// viewport's size.
#[derive(serde::Deserialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Measured {
    #[serde(flatten)]
    insets: Insets,
    viewport_width: f64,
    viewport_height: f64,
}

/// The margins in the window's own coordinates, where the webviews are placed. On macOS the
/// window's content runs under the title bar and the `main` webview's viewport starts below it,
/// so the strip the viewport lacks is added to the top (and left, though none is seen there).
/// Elsewhere it is 0. Capped, so a report made mid-resize cannot push the page far off.
fn window_insets(measured: Measured, window: (f64, f64)) -> Insets {
    let hidden = |window: f64, viewport: f64| (window - viewport).clamp(0.0, 64.0);
    let Measured { insets, viewport_width, viewport_height } = measured;
    Insets {
        left: insets.left + hidden(window.0, viewport_width),
        top: insets.top + hidden(window.1, viewport_height),
        right: insets.right,
        bottom: insets.bottom,
    }
}

impl Default for Pages {
    fn default() -> Pages {
        // The sidebar's width and the page header's height, until the `main` webview reports them.
        Pages { front: None, insets: Insets { left: 240.0, top: 44.0, right: 0.0, bottom: 0.0 }}
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

// ---------------------------------------------------------------------------
// What the app's window reads
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectView {
    id: String,
    name: String,
    path: String,
    /// `local`, `wsl` or `remote`.
    kind: &'static str,
    last_opened: Option<u64>,
    state: ProjectState,
    message: Option<String>,
    /// The maestro version its `ui` reported.
    version: Option<String>,
    waiting: usize,
    /// Whether its prototype viewer is open, so the page header offers it.
    prototype: bool,
    /// Whether a pull request's review canvas is open (maestro SPEC §26).
    review: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectWaiting {
    project_id: String,
    project_name: String,
    items: Vec<attention::Item>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EnvInfo {
    source: String,
    error: Option<String>,
    tools: Vec<env::Tool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: &'static str,
    /// Null while the login shell is still being read.
    env: Option<EnvInfo>,
    runtime: Option<&'static str>,
    runtime_error: Option<String>,
    notification_detail: NotificationDetail,
    /// Whether the app raises native notifications, for every project.
    notifications: bool,
    /// Whether this build updates itself.
    updates: bool,
    /// Whether "Add WSL project" applies: Windows only.
    wsl: bool,
}

fn views(app: &AppHandle, shared: &Shared) -> Vec<ProjectView> {
    let registry = lock(&shared.registry);
    let live = lock(&shared.live);
    registry
        .projects()
        .iter()
        .map(|project| {
            let state = live.get(&project.id);
            ProjectView {
                id: project.id.clone(),
                name: project.name.clone(),
                path: project.path.clone(),
                kind: kind_name(&project.kind),
                last_opened: project.last_opened,
                state: state.map_or(ProjectState::Closed, |live| live.state),
                message: state.and_then(|live| live.message.clone()),
                version: state
                    .and_then(|live| live.ui.as_ref().map(|ui| ui.handshake.version.clone()))
                    .filter(|version| !version.is_empty()),
                waiting: state.map_or(0, |live| live.items.len()),
                prototype: app.get_webview(&prototype_label(&project.id)).is_some(),
                review: app.get_webview(&review_label(&project.id)).is_some(),
            }
        })
        .collect()
}

fn kind_name(kind: &ProjectKind) -> &'static str {
    match kind {
        ProjectKind::Local => "local",
        ProjectKind::Wsl { .. } => "wsl",
        ProjectKind::Remote { .. } => "remote",
    }
}

fn changed(app: &AppHandle) {
    let _ = app.emit("projects-changed", ());
}

// ---------------------------------------------------------------------------
// Commands (the app's own window only; see capabilities/default.json)
// ---------------------------------------------------------------------------

#[tauri::command]
fn app_info(state: tauri::State<'_, Arc<Shared>>) -> AppInfo {
    let env = lock(&state.env).clone();
    let runtime = env.as_ref().map(|env| runtime::locate(state.resource_dir.as_deref(), env));
    // One guard: a second `lock` in the same expression would wait on the first for ever.
    let (notification_detail, notifications) = {
        let registry = lock(&state.registry);
        (registry.notification_detail(), registry.notifications())
    };
    AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        env: env.as_ref().map(|env| EnvInfo { source: env.source.clone(), error: env.error.clone(), tools: env.tools() }),
        runtime: runtime.as_ref().and_then(|found| found.as_ref().ok().map(|runtime| runtime.source)),
        runtime_error: runtime.and_then(|found| found.err()),
        notification_detail,
        notifications,
        updates: cfg!(feature = "updater"),
        wsl: cfg!(windows),
    }
}

#[tauri::command]
fn list_projects(app: AppHandle, state: tauri::State<'_, Arc<Shared>>) -> Vec<ProjectView> {
    views(&app, &state)
}

#[tauri::command]
fn add_project(app: AppHandle, state: tauri::State<'_, Arc<Shared>>, path: String) -> Result<String, String> {
    let entry = lock(&state.registry).add(Path::new(&path))?;
    changed(&app);
    Ok(entry.id)
}

#[tauri::command]
fn remove_project(app: AppHandle, state: tauri::State<'_, Arc<Shared>>, id: String) -> Result<(), String> {
    close(&app, &state, &id);
    lock(&state.registry).remove(&id)?;
    lock(&state.live).remove(&id);
    changed(&app);
    Ok(())
}

#[tauri::command]
fn open_project(app: AppHandle, state: tauri::State<'_, Arc<Shared>>, id: String) -> Result<(), String> {
    let project = lock(&state.registry).get(&id).cloned().ok_or("no such project")?;
    {
        let mut live = lock(&state.live);
        let entry = live.entry(id.clone()).or_default();
        if matches!(entry.state, ProjectState::Starting | ProjectState::Ready) {
            drop(live);
            requested(&app, &id);
            return Ok(());
        }
        if matches!(project.kind, ProjectKind::Remote { .. }) {
            return Err("paste the address maestro's ui printed: the app keeps a remote project's token only while it runs".into());
        }
        entry.state = ProjectState::Starting;
        entry.message = None;
    }
    changed(&app);
    let shared = Arc::clone(&state);
    std::thread::spawn(move || start(app, shared, project));
    Ok(())
}

/// Adds a remote project from the address its `ui` printed, and connects to it.
#[tauri::command]
async fn add_remote_project(app: AppHandle, address: String, name: String) -> Result<String, String> {
    let shared = Arc::clone(app.state::<Arc<Shared>>().inner());
    tauri::async_runtime::spawn_blocking(move || {
        let (url, token) = remote::parse(&address)?;
        remote::probe(&url, &token)?;
        let entry = lock(&shared.registry).add_remote(&name, &url)?;
        connected(&app, &shared, &entry.id, url, token);
        Ok(entry.id)
    })
    .await
    .map_err(|_| "the connection did not finish".to_string())?
}

/// Connects a listed remote project again, from the address its `ui` printed this time.
#[tauri::command]
async fn connect_remote(app: AppHandle, id: String, address: String) -> Result<(), String> {
    let shared = Arc::clone(app.state::<Arc<Shared>>().inner());
    tauri::async_runtime::spawn_blocking(move || {
        let (url, token) = remote::parse(&address)?;
        remote::probe(&url, &token)?;
        lock(&shared.registry).set_remote_url(&id, &url)?;
        close(&app, &shared, &id);
        connected(&app, &shared, &id, url, token);
        Ok(())
    })
    .await
    .map_err(|_| "the connection did not finish".to_string())?
}

/// Holds a remote `ui`'s address and token in memory and follows its attention stream with that
/// token: a remote `ui` hands out no attention token, and the app holds the operator's anyway.
fn connected(app: &AppHandle, shared: &Arc<Shared>, id: &str, url: String, token: String) {
    let handshake = Handshake { v: 1, url: url.clone(), token: token.clone(), attention_token: None, pid: 0, version: String::new() };
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut live = lock(&shared.live);
        let entry = live.entry(id.to_string()).or_default();
        entry.state = ProjectState::Ready;
        entry.message = None;
        entry.items.clear();
        entry.ui = Some(UiHandle { child: None, distro: None, handshake, stop: Arc::clone(&stop), stderr: Default::default() });
    }
    let _ = lock(&shared.registry).touch(id, now_ms());
    let (watcher_app, watcher_shared, watcher_id) = (app.clone(), Arc::clone(shared), id.to_string());
    std::thread::spawn(move || watch_attention(watcher_app, watcher_shared, watcher_id, url, token, stop));
    changed(app);
    requested(app, id);
}

/// Adds a WSL project picked from the distro list, by the path inside the distro. Windows only.
#[tauri::command]
async fn add_wsl_project(app: AppHandle, distro: String, linux_path: String) -> Result<String, String> {
    if !cfg!(windows) {
        return Err("WSL projects are added on Windows".into());
    }
    let linux_path = linux_path.trim().trim_end_matches('/').to_string();
    if !wsl::valid_distro(&distro) {
        return Err("pick a distro from the list".into());
    }
    if !wsl::valid_linux_path(&linux_path) || linux_path.is_empty() || linux_path.contains('\\') {
        return Err("give the project's folder as a path inside the distro, such as /home/you/project".into());
    }
    let shared = Arc::clone(app.state::<Arc<Shared>>().inner());
    tauri::async_runtime::spawn_blocking(move || {
        // The distro's own share: the registry recognises it as a WSL project (`wsl::parse_unc`).
        let unc = format!(r"\\wsl.localhost\{distro}{}", linux_path.replace('/', r"\"));
        let entry = lock(&shared.registry).add(Path::new(&unc))?;
        changed(&app);
        Ok(entry.id)
    })
    .await
    .map_err(|_| "adding the project did not finish".to_string())?
}

/// The distros installed in WSL, for "Add WSL project".
#[tauri::command]
async fn list_wsl_distros() -> Result<Vec<String>, String> {
    if !cfg!(windows) {
        return Err("WSL projects are added on Windows".into());
    }
    tauri::async_runtime::spawn_blocking(wsl::list_distros).await.map_err(|error| error.to_string())?
}

/// "Open in browser": a one-time link from the project's `ui`, so no URL the browser sees
/// carries the token (maestro SPEC §10).
#[tauri::command]
async fn open_in_browser(app: AppHandle, id: String) -> Result<(), String> {
    let shared = Arc::clone(app.state::<Arc<Shared>>().inner());
    let link = tauri::async_runtime::spawn_blocking(move || {
        let (url, token) = {
            let live = lock(&shared.live);
            let ui = live.get(&id).and_then(|entry| entry.ui.as_ref()).ok_or("the project is not open")?;
            (ui.handshake.url.clone(), ui.handshake.token.clone())
        };
        ui_api::open_link(&url, &token)
    })
    .await
    .map_err(|error| error.to_string())??;
    app.opener().open_url(link, None::<&str>).map_err(|error| error.to_string())
}

/// What to tell the person before closing a project, if anything: a WSL project with live runs,
/// on a machine whose `.wslconfig` lets WSL stop an idle distro (desktop plan §3.7).
#[tauri::command]
async fn close_warning(app: AppHandle, id: String) -> Result<Option<String>, String> {
    let shared = Arc::clone(app.state::<Arc<Shared>>().inner());
    tauri::async_runtime::spawn_blocking(move || {
        let (url, token) = {
            let live = lock(&shared.live);
            match live.get(&id).and_then(|entry| entry.ui.as_ref()) {
                Some(ui) if ui.distro.is_some() => (ui.handshake.url.clone(), ui.handshake.token.clone()),
                _ => return Ok(None),
            }
        };
        if wsl::wslconfig().is_some_and(|text| wsl::idle_shutdown_off(&text)) {
            return Ok(None);
        }
        // A `ui` that cannot answer has nothing to warn about that the person can act on.
        let live = ui_api::live_runs(&url, &token).unwrap_or(0);
        Ok((live > 0).then(|| wsl::idle_warning(live)))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn close_project(app: AppHandle, state: tauri::State<'_, Arc<Shared>>, id: String) -> Result<(), String> {
    close(&app, &state, &id);
    changed(&app);
    Ok(())
}

/// Shows an open project's page over the main area. Async: building a webview from a sync
/// command, which runs on the main thread, deadlocks on Windows.
#[tauri::command]
async fn show_project(app: AppHandle, id: String, route: Option<String>) -> Result<(), String> {
    let shared = Arc::clone(app.state::<Arc<Shared>>().inner());
    show(&app, &shared, &id, route)
}

/// Shows the project's open prototype viewer over the main area.
#[tauri::command]
fn show_prototype_page(app: AppHandle, state: tauri::State<'_, Arc<Shared>>, id: String) -> Result<(), String> {
    show_side_page(&app, &state, prototype_label(&id), "the prototype is not open")
}

/// Closes the project's prototype viewer, and shows its page if the viewer was in front.
#[tauri::command]
async fn close_prototype_page(app: AppHandle, id: String) -> Result<(), String> {
    close_side_page(&app, &id, prototype_label(&id))
}

/// Shows the project's open review canvas over the main area.
#[tauri::command]
fn show_review_page(app: AppHandle, state: tauri::State<'_, Arc<Shared>>, id: String) -> Result<(), String> {
    show_side_page(&app, &state, review_label(&id), "no review canvas is open")
}

/// Closes the project's review canvas, and shows its page if the canvas was in front.
#[tauri::command]
async fn close_review_page(app: AppHandle, id: String) -> Result<(), String> {
    close_side_page(&app, &id, review_label(&id))
}

/// Shows a project's prototype or review webview, which a link out of its page opened earlier.
fn show_side_page(app: &AppHandle, shared: &Shared, label: String, missing: &str) -> Result<(), String> {
    if app.get_webview(&label).is_none() {
        return Err(missing.into());
    }
    bring_to_front(app, shared, Some(label));
    Ok(())
}

/// Closes a project's prototype or review webview, and shows its page if that one was in front.
fn close_side_page(app: &AppHandle, id: &str, label: String) -> Result<(), String> {
    let shared = Arc::clone(app.state::<Arc<Shared>>().inner());
    let was_front = lock(&shared.pages).front.as_deref() == Some(label.as_str());
    if let Some(webview) = app.get_webview(&label) {
        webview.close().map_err(|error| error.to_string())?;
    }
    if was_front {
        show(app, &shared, id, None)?;
    }
    changed(app);
    Ok(())
}

/// Puts the `main` webview's own content back in front: Waiting on you, a project's details, Settings.
#[tauri::command]
fn hide_pages(app: AppHandle, state: tauri::State<'_, Arc<Shared>>) {
    bring_to_front(&app, &state, None);
}

/// Which page is in front, as `{id, page}`, or null when the `main` webview's own content is.
#[tauri::command]
fn front_page(state: tauri::State<'_, Arc<Shared>>) -> Option<FrontPage> {
    let front = lock(&state.pages).front.clone();
    front.as_deref().and_then(FrontPage::of)
}

/// The main area's margins, which the `main` webview measures whenever its layout changes.
#[tauri::command]
fn set_page_insets(app: AppHandle, state: tauri::State<'_, Arc<Shared>>, insets: Measured) {
    let Measured { insets: inner, viewport_width, viewport_height } = insets;
    let valid = [inner.left, inner.top, inner.right, inner.bottom, viewport_width, viewport_height]
        .iter()
        .all(|value| value.is_finite() && *value >= 0.0);
    let Some(window) = main_window_size(&app).filter(|_| valid) else { return };
    let insets = window_insets(insets, window);
    let front = {
        let mut pages = lock(&state.pages);
        pages.insets = insets;
        pages.front.clone()
    };
    if let Some(label) = front {
        place(&app, &state, &label);
    }
}

#[tauri::command]
fn waiting(state: tauri::State<'_, Arc<Shared>>) -> Vec<ProjectWaiting> {
    let registry = lock(&state.registry);
    let live = lock(&state.live);
    registry
        .projects()
        .iter()
        .filter_map(|project| {
            let items = live.get(&project.id).map(|live| live.items.clone()).unwrap_or_default();
            (!items.is_empty()).then(|| ProjectWaiting { project_id: project.id.clone(), project_name: project.name.clone(), items })
        })
        .collect()
}

#[tauri::command]
fn set_notification_detail(state: tauri::State<'_, Arc<Shared>>, detail: NotificationDetail) -> Result<(), String> {
    lock(&state.registry).set_notification_detail(detail)
}

/// Native notifications on or off, for every project at once. The attention streams are read
/// either way: "Waiting on you" and the tray count do not depend on it.
#[tauri::command]
fn set_notifications(state: tauri::State<'_, Arc<Shared>>, on: bool) -> Result<(), String> {
    lock(&state.registry).set_notifications(on)
}

/// `doctor --project --json`, run with the bundled runtime in the project's folder. Reads, never writes.
#[tauri::command]
async fn check_project(app: AppHandle, id: String) -> Result<serde_json::Value, String> {
    let shared = Arc::clone(app.state::<Arc<Shared>>().inner());
    tauri::async_runtime::spawn_blocking(move || {
        let project = lock(&shared.registry).get(&id).cloned().ok_or("no such project")?;
        let output = match &project.kind {
            ProjectKind::Remote { .. } => {
                return Err("a remote project is checked on its own machine: run `vinta-ai-maestro doctor --project` there".into())
            }
            ProjectKind::Wsl { distro, linux_path } => {
                let runtime_dir = wsl_runtime(&shared, distro)?;
                wsl::command(distro, linux_path, &runtime_dir, &["doctor", "--project", "--json", "--repo", linux_path])
                    .stdin(std::process::Stdio::null())
                    .output()
                    .map_err(|error| format!("could not run maestro in {distro}: {error}"))?
            }
            ProjectKind::Local => local_doctor(&shared, Path::new(&project.path))?,
        };
        let text = String::from_utf8_lossy(&output.stdout);
        let line = text.lines().rev().find(|line| line.starts_with('{')).ok_or("maestro printed no report")?;
        serde_json::from_str(line).map_err(|_| "maestro's report did not parse".to_string())
    })
    .await
    .map_err(|_| "the check did not finish".to_string())?
}

fn local_doctor(shared: &Shared, path: &Path) -> Result<std::process::Output, String> {
    let env = wait_for_env(shared)?;
    let runtime = runtime::locate(shared.resource_dir.as_deref(), &env)?;
    std::process::Command::new(&runtime.node)
        .args(&runtime.node_args)
        .arg(&runtime.cli)
        .args(["doctor", "--project", "--json", "--repo"])
        .arg(path)
        .current_dir(path)
        .env_clear()
        .envs(&env.vars)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|error| format!("could not run maestro: {error}"))
}

/// The Linux runtime inside `distro`, copied there from the bundle on first use of this version.
fn wsl_runtime(shared: &Shared, distro: &str) -> Result<String, String> {
    let bundled = shared
        .resource_dir
        .as_deref()
        .map(|dir| dir.join("runtime-linux"))
        .filter(|dir| dir.join("maestro").is_dir())
        .ok_or("this build carries no Linux runtime, so it cannot open WSL projects")?;
    wsl::prepare_runtime(distro, &bundled, env!("CARGO_PKG_VERSION"))
}

// ---------------------------------------------------------------------------
// Supervision
// ---------------------------------------------------------------------------

fn wait_for_env(shared: &Shared) -> Result<env::ResolvedEnv, String> {
    for _ in 0..300 {
        if let Some(env) = lock(&shared.env).clone() {
            return Ok(env);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Err("the login shell's environment is not ready".into())
}

fn start_ui(shared: &Shared, project: &ProjectEntry) -> Result<RunningUi, String> {
    let described = |error| match error {
        StartError::ServedElsewhere(message) => format!("served-elsewhere:{message}"),
        StartError::Failed(message) => message,
    };
    match &project.kind {
        ProjectKind::Local => {
            let env = wait_for_env(shared)?;
            let runtime = runtime::locate(shared.resource_dir.as_deref(), &env)?;
            supervisor::start(&runtime, &env, Path::new(&project.path)).map_err(described)
        }
        ProjectKind::Wsl { distro, linux_path } => {
            let runtime_dir = wsl_runtime(shared, distro)?;
            let mut args = vec!["ui", "--repo", linux_path.as_str()];
            args.extend(supervisor::UI_FLAGS);
            let mut running = supervisor::launch(wsl::command(distro, linux_path, &runtime_dir, &args)).map_err(described)?;
            if !wsl::reachable(&running.handshake.url) {
                wsl::stop(distro, running.handshake.pid);
                supervisor::stop(&mut running.child);
                return Err(wsl::UNREACHABLE.into());
            }
            Ok(running)
        }
        ProjectKind::Remote { .. } => Err("the app starts nothing for a remote project".into()),
    }
}

fn start(app: AppHandle, shared: Arc<Shared>, project: ProjectEntry) {
    let id = project.id.clone();
    let distro = match &project.kind {
        ProjectKind::Wsl { distro, .. } => Some(distro.clone()),
        _ => None,
    };
    match start_ui(&shared, &project) {
        Ok(RunningUi { child, handshake, stderr }) => {
            let stop = Arc::new(AtomicBool::new(false));
            let url = handshake.url.clone();
            let attention_token = handshake.attention_token.clone();
            {
                let mut live = lock(&shared.live);
                let entry = live.entry(id.clone()).or_default();
                entry.state = ProjectState::Ready;
                entry.message = None;
                entry.items.clear();
                entry.ui = Some(UiHandle { child: Some(child), distro, handshake, stop: Arc::clone(&stop), stderr });
            }
            let _ = lock(&shared.registry).touch(&id, now_ms());
            write_notifier_record(&shared);
            if let Some(token) = attention_token {
                let (app, shared, id) = (app.clone(), Arc::clone(&shared), id.clone());
                std::thread::spawn(move || watch_attention(app, shared, id, url, token, stop));
            }
            changed(&app);
            requested(&app, &id);
        }
        Err(message) => {
            let mut live = lock(&shared.live);
            let entry = live.entry(id).or_default();
            if let Some(holder) = message.strip_prefix("served-elsewhere:") {
                entry.state = ProjectState::ServedElsewhere;
                entry.message = Some(holder.to_string());
            } else {
                entry.state = ProjectState::Failed;
                entry.message = Some(message);
            }
            drop(live);
            changed(&app);
        }
    }
}

fn close(app: &AppHandle, shared: &Shared, id: &str) {
    let handle = {
        let mut live = lock(&shared.live);
        live.get_mut(id).and_then(|entry| {
            entry.state = ProjectState::Closed;
            entry.message = None;
            entry.items.clear();
            entry.ui.take()
        })
    };
    close_pages(app, shared, id);
    write_notifier_record(shared);
    update_tray(app, shared);
    if let Some(handle) = handle {
        std::thread::spawn(move || stop_ui(handle));
    }
}

/// Closes a project's page, prototype and review webviews, so its details show in their place.
fn close_pages(app: &AppHandle, shared: &Shared, id: &str) {
    let mut was_front = false;
    for label in [window_label(id), prototype_label(id), review_label(id)] {
        if let Some(webview) = app.get_webview(&label) {
            let _ = webview.close();
        }
        was_front |= lock(&shared.pages).front.as_deref() == Some(label.as_str());
    }
    if was_front {
        bring_to_front(app, shared, None);
    }
}

/// Stops following its stream and stops the `ui` the app started, if it started one.
fn stop_ui(mut handle: UiHandle) {
    handle.stop.store(true, Ordering::Relaxed);
    if let Some(distro) = &handle.distro {
        // Ending wsl.exe would leave the Linux process running.
        wsl::stop(distro, handle.handshake.pid);
    }
    if let Some(child) = handle.child.as_mut() {
        supervisor::stop(child);
    }
}

/// Notices a `ui` that stopped by itself, and says so.
fn watch_children(app: AppHandle, shared: Arc<Shared>) {
    loop {
        std::thread::sleep(Duration::from_secs(2));
        let mut stopped = Vec::new();
        {
            let mut live = lock(&shared.live);
            for (id, entry) in live.iter_mut() {
                let exited = entry
                    .ui
                    .as_mut()
                    .and_then(|ui| ui.child.as_mut())
                    .is_some_and(|child| matches!(child.try_wait(), Ok(Some(_))));
                if exited {
                    if let Some(ui) = entry.ui.take() {
                        ui.stop.store(true, Ordering::Relaxed);
                        let tail = supervisor::recent(&ui.stderr);
                        entry.message = Some(if tail.is_empty() { "maestro stopped".into() } else { tail });
                    }
                    entry.state = ProjectState::Failed;
                    entry.items.clear();
                    stopped.push(id.clone());
                }
            }
        }
        // Its page would only say the connection failed; its details say why.
        for id in &stopped {
            close_pages(&app, &shared, id);
        }
        if !stopped.is_empty() {
            write_notifier_record(&shared);
            update_tray(&app, &shared);
            changed(&app);
        }
    }
}

fn write_notifier_record(shared: &Shared) {
    let registry = lock(&shared.registry);
    let live = lock(&shared.live);
    let open: Vec<String> = registry
        .projects()
        .iter()
        // This machine's `ui`s only: a WSL or remote one reads another home's record.
        .filter(|project| project.kind == ProjectKind::Local)
        .filter(|project| live.get(&project.id).is_some_and(|entry| entry.ui.is_some()))
        .map(|project| project.path.clone())
        .collect();
    notifier_record::write(&open);
}

// ---------------------------------------------------------------------------
// Attention: home list, tray count, notifications
// ---------------------------------------------------------------------------

fn watch_attention(app: AppHandle, shared: Arc<Shared>, id: String, url: String, token: String, stop: Arc<AtomicBool>) {
    attention::follow(&url, &token, &stop, |event, data| {
        let announce = {
            let mut live = lock(&shared.live);
            let Some(entry) = live.get_mut(&id) else { return };
            if entry.ui.as_ref().is_none_or(|ui| !Arc::ptr_eq(&ui.stop, &stop)) {
                return;
            }
            match attention::apply(&mut entry.items, event, data) {
                attention::Applied::Opened(items) => Some((items, entry.items.len())),
                _ => None,
            }
        };
        if let Some((items, open)) = announce.filter(|_| lock(&shared.registry).notifications()) {
            let name = lock(&shared.registry).get(&id).map(|project| project.name.clone()).unwrap_or_default();
            let minimal = lock(&shared.registry).notification_detail() == NotificationDetail::Minimal;
            for item in items {
                let _ = app
                    .notification()
                    .builder()
                    .title(TITLE)
                    .body(attention::notification_body(&name, &item, minimal, open))
                    .show();
            }
        }
        update_tray(&app, &shared);
        let _ = app.emit("attention-changed", ());
    });
}

fn update_tray(app: &AppHandle, shared: &Shared) {
    let count: usize = lock(&shared.live).values().map(|entry| entry.items.len()).sum();
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tooltip = if count == 0 { format!("{TITLE}: nothing waiting") } else { format!("{TITLE}: {count} waiting on you") };
        let _ = tray.set_tooltip(Some(tooltip));
        #[cfg(target_os = "macos")]
        let _ = tray.set_title(if count == 0 { None } else { Some(count.to_string()) });
    }
}

// ---------------------------------------------------------------------------
// Pages: project, prototype and review webviews over the main area
// ---------------------------------------------------------------------------

fn window_label(id: &str) -> String {
    format!("project-{id}")
}

fn prototype_label(id: &str) -> String {
    format!("prototype-{id}")
}

fn review_label(id: &str) -> String {
    format!("review-{id}")
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FrontPage {
    id: String,
    /// `project`, `prototype` or `review`.
    page: &'static str,
}

impl FrontPage {
    fn of(label: &str) -> Option<FrontPage> {
        [("project-", "project"), ("prototype-", "prototype"), ("review-", "review")]
            .into_iter()
            .find_map(|(prefix, page)| label.strip_prefix(prefix).map(|id| FrontPage { id: id.to_string(), page }))
    }
}

/// Where a page webview goes: the window's inner size less the main area's margins.
fn page_rect(window: (f64, f64), insets: Insets) -> (LogicalPosition<f64>, LogicalSize<f64>) {
    let width = (window.0 - insets.left - insets.right).max(1.0);
    let height = (window.1 - insets.top - insets.bottom).max(1.0);
    (LogicalPosition::new(insets.left, insets.top), LogicalSize::new(width, height))
}

fn main_window_size(app: &AppHandle) -> Option<(f64, f64)> {
    let window = app.get_window(MAIN)?;
    let scale = window.scale_factor().ok()?;
    let size = window.inner_size().ok()?.to_logical::<f64>(scale);
    Some((size.width, size.height))
}

/// Sizes the `main` webview to the whole window. Its auto-resize does not hold once the window
/// has child webviews (Tauri's `unstable` multi-webview), so the app does it on every resize.
fn fill_main(app: &AppHandle) {
    let (Some(webview), Some((width, height))) = (app.get_webview(MAIN), main_window_size(app)) else { return };
    let _ = webview.set_position(LogicalPosition::new(0.0, 0.0));
    let _ = webview.set_size(LogicalSize::new(width, height));
}

/// Places a page webview over the main area, as the `main` webview last measured it.
fn place(app: &AppHandle, shared: &Shared, label: &str) {
    let (Some(webview), Some(size)) = (app.get_webview(label), main_window_size(app)) else { return };
    let (position, size) = page_rect(size, lock(&shared.pages).insets);
    let _ = webview.set_position(position);
    let _ = webview.set_size(size);
}

/// Shows `label` over the main area and hides every other page, or hides them all for `None`,
/// then tells the `main` webview, which mirrors it in the sidebar and the page header.
fn bring_to_front(app: &AppHandle, shared: &Shared, label: Option<String>) {
    let label = label.filter(|label| app.get_webview(label).is_some());
    lock(&shared.pages).front = label.clone();
    if let Some(window) = app.get_window(MAIN) {
        for webview in window.webviews() {
            if webview.label() != MAIN && Some(webview.label()) != label.as_deref() {
                let _ = webview.hide();
            }
        }
    }
    let title = match label.as_deref().and_then(FrontPage::of) {
        Some(front) => {
            let name = lock(&shared.registry).get(&front.id).map(|project| project.name.clone()).unwrap_or_default();
            match front.page {
                "prototype" => format!("{name} prototype — {TITLE}"),
                "review" => format!("{name} review — {TITLE}"),
                _ => format!("{name} — {TITLE}"),
            }
        }
        None => TITLE.to_string(),
    };
    if let Some(window) = app.get_window(MAIN) {
        let _ = window.set_title(&title);
    }
    match &label {
        Some(label) => {
            place(app, shared, label);
            if let Some(webview) = app.get_webview(label) {
                let _ = webview.show();
                let _ = webview.set_focus();
            }
        }
        None => {
            if let Some(webview) = app.get_webview(MAIN) {
                let _ = webview.set_focus();
            }
        }
    }
    let _ = app.emit_to(MAIN, "page-changed", ());
}

/// The label of the page in front, if one is. For the e2e driver.
#[cfg(feature = "e2e")]
pub(crate) fn front_label(app: &AppHandle) -> Option<String> {
    app.try_state::<Arc<Shared>>().and_then(|shared| lock(&shared.pages).front.clone())
}

/// Shows a page by its label, or the `main` webview's own content for `None`. For the e2e driver.
#[cfg(feature = "e2e")]
pub(crate) fn show_page(app: &AppHandle, label: Option<String>) {
    if let Some(shared) = app.try_state::<Arc<Shared>>() {
        bring_to_front(app, &shared, label);
    }
}

/// A project just opened: the `main` webview decides whether to show its page, since the
/// person may have moved on to another project while it started.
fn requested(app: &AppHandle, id: &str) {
    let _ = app.emit_to(MAIN, "page-requested", id);
}

/// Builds a page webview in the app's window, hidden until [`bring_to_front`] shows it.
fn add_page(app: &AppHandle, shared: &Shared, builder: WebviewBuilder<tauri::Wry>) -> Result<(), String> {
    let window = app.get_window(MAIN).ok_or("the app's window is gone")?;
    let size = main_window_size(app).ok_or("the app's window has no size")?;
    let (position, size) = page_rect(size, lock(&shared.pages).insets);
    let webview = window.add_child(builder, position, size).map_err(|error| error.to_string())?;
    let _ = webview.hide();
    Ok(())
}

fn show(app: &AppHandle, shared: &Shared, id: &str, route: Option<String>) -> Result<(), String> {
    let route = route.filter(|route| attention::safe_route(route));
    let label = window_label(id);
    if let Some(webview) = app.get_webview(&label) {
        if let Some(route) = &route {
            let js = format!("window.location.hash = {};", serde_json::to_string(route).map_err(|e| e.to_string())?);
            let _ = webview.eval(&js);
        }
        bring_to_front(app, shared, Some(label));
        return Ok(());
    }

    let (url, token) = {
        let live = lock(&shared.live);
        let ui = live.get(id).and_then(|entry| entry.ui.as_ref()).ok_or("the project is not open")?;
        (ui.handshake.url.clone(), ui.handshake.token.clone())
    };
    let origin = Url::parse(&url).map_err(|_| "maestro reported an unreadable address")?;
    let expected = origin.origin().ascii_serialization();
    let target = origin
        .join(&format!("/{}", route.as_deref().unwrap_or("#/")))
        .map_err(|_| "unreadable route")?;

    // Defines the token for the `ui`'s own origin and nothing else: a page this
    // webview is somehow navigated to never sees it.
    let script = format!(
        "(function () {{ if (window.location.origin !== {origin}) return; \
         Object.defineProperty(window, '__VINTA_AI_MAESTRO__', {{ value: Object.freeze({{ token: {token} }}), \
         configurable: false, writable: false }}); }})();",
        origin = serde_json::to_string(&expected).map_err(|e| e.to_string())?,
        token = serde_json::to_string(&token).map_err(|e| e.to_string())?,
    );
    let link = Link { app: app.clone(), id: id.to_string(), ui_url: url, token };
    let new_window = link.clone();
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(target))
        .initialization_script(&script)
        .on_navigation(move |url| {
            if url.origin().ascii_serialization() == expected || url.scheme() == "about" {
                return true;
            }
            // A link out of the page never loads in a webview holding the token.
            link.follow(url.clone());
            false
        })
        // `target="_blank"` links, such as Open prototype, are new-window requests.
        .on_new_window(move |url, _| {
            new_window.follow(url);
            tauri::webview::NewWindowResponse::Deny
        });
    add_page(app, shared, builder)?;
    bring_to_front(app, shared, Some(label));
    changed(app);
    Ok(())
}

/// Where a link out of a project page goes: the project's prototype viewer when it is one of
/// the project's prototype servers, its review webview when it is a pull request's canvas on
/// the person's pr-review server, the person's browser otherwise.
#[derive(Clone)]
struct Link {
    app: AppHandle,
    id: String,
    ui_url: String,
    token: String,
}

impl Link {
    fn follow(&self, url: Url) {
        if !matches!(url.scheme(), "http" | "https") {
            return;
        }
        let link = self.clone();
        // Asking the `ui` is a request, and a navigation handler must not wait on one.
        std::thread::spawn(move || {
            let origin = url.origin().ascii_serialization();
            let prototype = ui_api::prototype_origins(&link.ui_url, &link.token).is_ok_and(|origins| origins.contains(&origin));
            if prototype && show_prototype(&link.app, &link.id, url.clone()).is_ok() {
                return;
            }
            // Asked second, and only for a link that is no prototype's: most links are neither.
            let canvas = ui_api::review_server(&link.ui_url, &link.token).ok().flatten().filter(|server| server.serves(&url));
            if canvas.is_some_and(|server| show_review(&link.app, &link.id, url.clone(), server).is_ok()) {
                return;
            }
            let _ = link.app.opener().open_url(url.as_str(), None::<&str>);
        });
    }
}

/// A prototype in the app's window (SPEC §22.4's viewer, with its Maestro tab). The webview is
/// granted nothing and gets no token: the tab's comes from the prototype server itself. Links
/// out of it open in the person's browser.
fn show_prototype(app: &AppHandle, id: &str, url: Url) -> Result<(), String> {
    let shared = Arc::clone(app.state::<Arc<Shared>>().inner());
    let label = prototype_label(id);
    if let Some(webview) = app.get_webview(&label) {
        webview.navigate(url).map_err(|error| error.to_string())?;
        bring_to_front(app, &shared, Some(label));
        return Ok(());
    }
    let origin = url.origin().ascii_serialization();
    let opener = app.clone();
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(url))
        .on_navigation(move |url| {
            if url.origin().ascii_serialization() == origin || url.scheme() == "about" {
                return true;
            }
            if matches!(url.scheme(), "http" | "https") {
                let _ = opener.opener().open_url(url.as_str(), None::<&str>);
            }
            false
        })
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
    add_page(app, &shared, builder)?;
    bring_to_front(app, &shared, Some(label));
    changed(app);
    Ok(())
}

/// A pull request's review canvas in the app's window (maestro SPEC §26.3). One webview per
/// project: another pull request's canvas loads in it. It is granted nothing and gets no token;
/// the canvas is the person's own pr-review server, which this app neither starts nor stops.
///
/// That server serves every project the person opened, so the webview stays on this project's
/// path: a link to the server's project list, to another project or off the server opens in the
/// person's browser.
fn show_review(app: &AppHandle, id: &str, url: Url, server: ui_api::ReviewServer) -> Result<(), String> {
    let shared = Arc::clone(app.state::<Arc<Shared>>().inner());
    let label = review_label(id);
    if let Some(webview) = app.get_webview(&label) {
        webview.navigate(url).map_err(|error| error.to_string())?;
        bring_to_front(app, &shared, Some(label));
        return Ok(());
    }
    let opener = app.clone();
    let outside = app.clone();
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(url))
        .on_navigation(move |url| {
            if server.serves(url) || url.scheme() == "about" {
                return true;
            }
            if matches!(url.scheme(), "http" | "https") {
                let _ = opener.opener().open_url(url.as_str(), None::<&str>);
            }
            false
        })
        // The canvas's links to the forge are `target="_blank"`: new-window requests.
        .on_new_window(move |url, _| {
            if matches!(url.scheme(), "http" | "https") {
                let _ = outside.opener().open_url(url.as_str(), None::<&str>);
            }
            tauri::webview::NewWindowResponse::Deny
        });
    add_page(app, &shared, builder)?;
    bring_to_front(app, &shared, Some(label));
    changed(app);
    Ok(())
}

// ---------------------------------------------------------------------------
// Updates
// ---------------------------------------------------------------------------

/// Stops every `ui` and removes the notifier record. On quit and before an update restarts the app.
pub(crate) fn shutdown(app: &AppHandle) {
    if let Some(shared) = app.try_state::<Arc<Shared>>() {
        let handles: Vec<UiHandle> = lock(&shared.live).values_mut().filter_map(|entry| entry.ui.take()).collect();
        for handle in handles {
            stop_ui(handle);
        }
    }
    notifier_record::remove();
}

/// The version an update would bring, or none. A build without the updater says so.
#[tauri::command]
async fn check_update(app: AppHandle) -> Result<Option<String>, String> {
    #[cfg(feature = "updater")]
    return updater::check(&app).await;
    #[cfg(not(feature = "updater"))]
    {
        let _ = app;
        Err("this build does not update itself".into())
    }
}

/// Downloads and installs the update, then restarts. Runs keep going; each `ui` stops.
#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    #[cfg(feature = "updater")]
    return updater::install(app).await;
    #[cfg(not(feature = "updater"))]
    {
        let _ = app;
        Err("this build does not update itself".into())
    }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init());
    #[cfg(feature = "e2e")]
    let builder = match e2e::driver_file() {
        Some(_) => builder.plugin(e2e::dialog()),
        None => builder.plugin(tauri_plugin_dialog::init()),
    };
    #[cfg(not(feature = "e2e"))]
    let builder = builder.plugin(tauri_plugin_dialog::init());
    #[cfg(feature = "updater")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    let builder = builder
        .setup(|app| {
            #[cfg(feature = "e2e")]
            let data = match e2e::data_dir() {
                Some(dir) => dir,
                None => app.path().app_data_dir()?,
            };
            #[cfg(not(feature = "e2e"))]
            let data = app.path().app_data_dir()?;
            let shared = Arc::new(Shared {
                registry: Mutex::new(Registry::load(data.join("projects.json"))),
                env: Mutex::new(None),
                live: Mutex::new(HashMap::new()),
                resource_dir: app.path().resource_dir().ok(),
                pages: Mutex::new(Pages::default()),
            });
            app.manage(Arc::clone(&shared));
            #[cfg(feature = "e2e")]
            if let Some(file) = e2e::driver_file() {
                e2e::start(app.handle(), &file)?;
            }

            // The login shell is read once, off the main thread: a slow rc file must not freeze the window.
            {
                let (shared, handle) = (Arc::clone(&shared), app.handle().clone());
                std::thread::spawn(move || {
                    *lock(&shared.env) = Some(env::resolve());
                    changed(&handle);
                });
            }
            {
                let (shared, handle) = (Arc::clone(&shared), app.handle().clone());
                std::thread::spawn(move || watch_children(handle, shared));
            }
            #[cfg(feature = "updater")]
            updater::watch(app.handle().clone());
            fill_main(app.handle());

            let open = MenuItem::with_id(app, "open", "Open Maestro", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit Maestro", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let mut tray = TrayIconBuilder::with_id(TRAY_ID).menu(&menu).tooltip(format!("{TITLE}: nothing waiting"));
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.on_menu_event(|app, event| match event.id.as_ref() {
                "open" => {
                    if let Some(window) = app.get_window(MAIN) {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
                "quit" => app.exit(0),
                _ => {}
            })
            .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != MAIN {
                return;
            }
            match event {
                // Closing the app's window keeps it in the tray: runs and notifications go on.
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                // The `main` webview fills the window by itself; the page in front keeps the
                // main area's margins.
                WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                    let app = window.app_handle();
                    fill_main(app);
                    if let Some(shared) = app.try_state::<Arc<Shared>>() {
                        let front = lock(&shared.pages).front.clone();
                        if let Some(label) = front {
                            place(app, &shared, &label);
                        }
                    }
                }
                _ => {}
            }
        });
    let builder = builder.invoke_handler(tauri::generate_handler![
        app_info,
        list_projects,
        add_project,
        remove_project,
        open_project,
        add_remote_project,
        connect_remote,
        add_wsl_project,
        list_wsl_distros,
        open_in_browser,
        close_warning,
        close_project,
        show_project,
        show_prototype_page,
        close_prototype_page,
        show_review_page,
        close_review_page,
        hide_pages,
        front_page,
        set_page_insets,
        waiting,
        set_notification_detail,
        set_notifications,
        check_project,
        check_update,
        install_update,
    ]);
    let app = builder
        .build(tauri::generate_context!())
        .expect("Maestro Desktop could not start");

    app.run(|app, event| {
        // Quitting closes the `ui` children, never the runs: those are detached jobs.
        if let RunEvent::Exit = event {
            shutdown(app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_fills_the_main_area() {
        let insets = Insets { left: 240.0, top: 44.0, right: 0.0, bottom: 0.0 };
        let (position, size) = page_rect((1100.0, 720.0), insets);
        assert_eq!((position.x, position.y), (240.0, 44.0));
        assert_eq!((size.width, size.height), (860.0, 676.0));
    }

    #[test]
    fn a_page_never_gets_an_empty_rectangle() {
        let insets = Insets { left: 900.0, top: 900.0, right: 0.0, bottom: 0.0 };
        let (_, size) = page_rect((800.0, 600.0), insets);
        assert_eq!((size.width, size.height), (1.0, 1.0));
    }

    #[test]
    fn adds_the_strip_under_the_title_bar_to_the_top() {
        let measured = Measured {
            insets: Insets { left: 240.0, top: 44.0, right: 0.0, bottom: 0.0 },
            viewport_width: 1280.0,
            viewport_height: 768.0,
        };
        assert_eq!(window_insets(measured, (1280.0, 800.0)), Insets { left: 240.0, top: 76.0, right: 0.0, bottom: 0.0 });
        // A viewport the window's size, as on Windows and Linux, adds nothing.
        assert_eq!(window_insets(measured, (1280.0, 768.0)).top, 44.0);
    }

    #[test]
    fn reads_which_page_a_label_is() {
        assert_eq!(FrontPage::of("project-p1"), Some(FrontPage { id: "p1".into(), page: "project" }));
        assert_eq!(FrontPage::of("prototype-p1"), Some(FrontPage { id: "p1".into(), page: "prototype" }));
        assert_eq!(FrontPage::of("review-p1"), Some(FrontPage { id: "p1".into(), page: "review" }));
        assert_eq!(FrontPage::of(MAIN), None);
    }
}
