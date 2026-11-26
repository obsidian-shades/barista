//! The desktop app: the editor (Vite's build, or `pnpm dev` while developing) in a webview, the engine as commands.
//! Each command takes the same JSON body as its route in engine/src/main.rs, which stays for browser work.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use barista::edit::{relax as relax_island, reseam as reseam_part, Reseamed};
use barista::project::{format as engine_format, open_pack, save_pack, OpenReq, Saved};
use barista::texture::{export as texture_export_run, status, ExportDone};
use barista::req::{EdgeLoopReq, IslandsReq, PackReq, ReseamReq, UnwrapReq};
use barista::topology::edge_loop as walk_loop;
use barista::{repack, shapes as core_shapes, unwrap as unwrap_parts, Output};

/// Solver work runs off the async threads; a panic comes back as an error instead of killing the app.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| format!("unwrap crashed: {e}"))?
}

#[tauri::command]
async fn unwrap(body: UnwrapReq) -> Result<Output, String> {
    blocking(move || unwrap_parts(&body.parts, body.params)).await
}

#[tauri::command]
async fn reseam(body: ReseamReq) -> Result<Reseamed, String> {
    blocking(move || reseam_part(&body.part, &body.params)).await
}

#[tauri::command]
async fn pack(body: PackReq) -> Result<Vec<Vec<f32>>, String> {
    blocking(move || Ok(repack(body.islands, body.rotate))).await
}

#[tauri::command]
async fn relax(body: IslandsReq) -> Result<Vec<Vec<f32>>, String> {
    blocking(move || body.islands.iter().map(relax_island).collect()).await
}

#[tauri::command]
async fn edge_loop(body: EdgeLoopReq) -> Result<Vec<f32>, String> {
    blocking(move || walk_loop(&body.positions, &body.edge)).await
}

/// The Pack the next project_save / texture_export takes, sent in pieces (src/api.ts `tauriRaw`): one 100 MB raw
/// invoke ran WebView2's browser process out of memory. An empty piece starts a new one.
// ponytail: one global buffer, so two raw sends at once would mix; the editor runs them as tasks one at a time
static STAGED: std::sync::Mutex<Vec<u8>> = std::sync::Mutex::new(Vec::new());

#[tauri::command]
fn stage(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(piece) = request.body() else { return Err("stage takes raw bytes".into()) };
    let mut s = STAGED.lock().map_err(|e| e.to_string())?;
    if piece.is_empty() { s.clear() } else { s.extend_from_slice(piece) }
    Ok(())
}

fn staged() -> Result<Vec<u8>, String> {
    Ok(std::mem::take(&mut *STAGED.lock().map_err(|e| e.to_string())?))
}

/// The project format this build keeps (engine/src/project.rs `FORMAT`).
#[tauri::command]
fn project_format() -> i64 {
    engine_format()
}

/// `.barista` save: the Pack staged by `stage`.
#[tauri::command]
async fn project_save() -> Result<Saved, String> {
    let body = staged()?;
    blocking(move || save_pack(&body)).await
}

#[tauri::command]
async fn project_open(body: OpenReq) -> Result<tauri::ipc::Response, String> {
    blocking(move || open_pack(&body)).await.map(tauri::ipc::Response::new)
}

/// Full-resolution textures: the Pack staged by `stage`.
#[tauri::command]
async fn texture_export() -> Result<Option<ExportDone>, String> {
    let body = staged()?;
    blocking(move || texture_export_run(&body)).await
}

#[tauri::command]
fn texture_status() -> String {
    status()
}

#[tauri::command]
fn shapes() -> &'static [&'static str] {
    &core_shapes::NAMES[..]
}

#[tauri::command]
fn shape(body: String) -> Result<Vec<f32>, String> {
    core_shapes::get(&body).ok_or(format!("no shape called {body}"))
}

/// The purchased libraries Vite leaves out of dist (the material pack, 4.3 GB, and the DECALmachine reliefs) and the
/// core set's maps (git-ignored, so a build from a fresh checkout has none): an NSIS installer holds 2 GB, and
/// frontendDist is embedded in the exe, so the app reads every `/assets/…` file dist lacks from a folder on disk.
/// That folder: $BARISTA_PUBLIC, else the main checkout's `public/` (build.rs: beside git's common dir, so a build in a
/// worktree still finds the libraries).
fn library() -> std::path::PathBuf {
    std::env::var_os("BARISTA_PUBLIC").map(Into::into).unwrap_or_else(|| env!("BARISTA_LIBRARY").into())
}

/// The webview asks for `/assets/materials/pack/…` as the browser editor does; when the embedded dist has no such file
/// (Tauri answers its index.html instead) the answer comes from disk (same URLs everywhere: index.json, saved projects,
/// the export's ExportReq).
fn from_disk(dir: &std::path::Path, path: &str, res: &mut tauri::http::Response<std::borrow::Cow<'static, [u8]>>) {
    use tauri::http::{header::CONTENT_TYPE, HeaderValue, StatusCode};
    let fallback = res.headers().get(CONTENT_TYPE).is_some_and(|t| t.as_bytes().starts_with(b"text/html")) && !path.ends_with(".html");
    if !path.starts_with("/assets/") || !fallback { return; }
    // ponytail: no percent-decoding; no file under public/assets has a space or a %
    let file = (!path.contains("..")).then(|| dir.join(path.trim_start_matches('/'))).and_then(|f| std::fs::read(f).ok());
    let Some(bytes) = file else { *res.status_mut() = StatusCode::NOT_FOUND; *res.body_mut() = (&[][..]).into(); return };
    let mime = match path.rsplit('.').next() { Some("jpg" | "jpeg") => "image/jpeg", Some("png") => "image/png", Some("json") => "application/json", Some("svg") => "image/svg+xml", _ => "application/octet-stream" };
    res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static(mime));
    *res.status_mut() = StatusCode::OK;
    *res.body_mut() = bytes.into();
}

/// A `.barista` among a launch's arguments (Explorer passes the double-clicked file after the exe), made absolute.
fn project_arg(args: Vec<String>, cwd: &str) -> Option<String> {
    let p = args.into_iter().skip(1).find(|a| a.to_lowercase().ends_with(".barista"))?;
    Some(std::path::Path::new(cwd).join(p).display().to_string())
}

/// The project this run was launched with, handed to the editor once it has loaded (App.tsx opens it).
static LAUNCH: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

#[tauri::command]
fn launch_path() -> Option<String> {
    LAUNCH.lock().ok()?.take()
}

fn main() {
    // the engine's texture export reads the same `/…` URLs from $BARISTA_PUBLIC (engine/src/texture/mod.rs `public_dir`)
    let dir = library();
    std::env::set_var("BARISTA_PUBLIC", &dir);
    let cwd = std::env::current_dir().map(|d| d.display().to_string()).unwrap_or_default();
    *LAUNCH.lock().unwrap() = project_arg(std::env::args().collect(), &cwd);
    tauri::Builder::default()
        // a second launch (another double-clicked project) opens its file in this window instead of a second app
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            use tauri::{Emitter, Manager};
            if let Some(w) = app.get_webview_window("main") { let _ = w.unminimize(); let _ = w.set_focus(); }
            if let Some(p) = project_arg(args, &cwd) { let _ = app.emit("open-project", p); }
        }))
        .setup(move |app| {
            let config = app.config().app.windows[0].clone();
            tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
                .on_web_resource_request(move |req, res| from_disk(&dir, req.uri().path(), res))
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![launch_path, unwrap, reseam, pack, relax, edge_loop, stage, project_format, project_save, project_open, texture_export, texture_status, shapes, shape])
        .run(tauri::generate_context!())
        .expect("couldn't start Barista");
}
