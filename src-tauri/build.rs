fn main() {
    // The libraries the app reads from disk (main.rs `library`): the main checkout's public/, found beside git's common
    // dir, so a build in a worktree (which has no git-ignored libraries) still points at them.
    let git = std::process::Command::new("git").args(["rev-parse", "--path-format=absolute", "--git-common-dir"]).output().ok();
    let common = git.filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    let public = match common {
        Some(c) => std::path::Path::new(&c).parent().unwrap().join("public"),
        None => std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../public"),
    };
    println!("cargo:rustc-env=BARISTA_LIBRARY={}", public.display());
    tauri_build::build()
}
