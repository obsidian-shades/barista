//! Windows Explorer's thumbnail for `.barista` projects: an `IThumbnailProvider` that reads the PNG the editor saves
//! into each project (blob `thumb`, lz4 like every blob: project.ts `docOf`, matview.ts `modelShot`), or for an older
//! project one drawn from its mesh and saved paint (`draw`). Opened by path
//! (`IInitializeWithFile`, so registered with `DisableProcessIsolation`): SQLite needs a file, not a stream, and a
//! project is tens of MB, too much to copy into memory for one 256 px picture. A file without the blob (saved before
//! thumbnails, or never shown in 3D) is drawn instead; one with no unwrapped mesh gets Explorer's plain icon.
#![allow(non_snake_case)]
use std::cell::RefCell;
use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::atomic::{AtomicIsize, Ordering};
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::Com::*;
use windows::Win32::System::LibraryLoader::GetModuleFileNameW;
use windows::Win32::System::Registry::*;
use windows::Win32::System::SystemServices::DLL_PROCESS_ATTACH;
use windows::Win32::UI::Shell::PropertiesSystem::*;
use windows::Win32::UI::Shell::*;
use windows_core::*;

mod draw;

const CLSID: GUID = GUID::from_u128(0x7b3c2e91_5a4d_4f8b_9c61_2d8e4a0b3f17);
const CLSID_STR: &str = "{7B3C2E91-5A4D-4F8B-9C61-2D8E4A0B3F17}";
/// The shell's category for thumbnail handlers (`IThumbnailProvider`'s IID).
const THUMB_HANDLER: &str = "{e357fccd-a995-4576-b01f-234630154e96}";

static MODULE: AtomicIsize = AtomicIsize::new(0);
/// Live thumbnailers and server locks: at 0 Explorer may unload the DLL, so an update can replace it.
static LIVE: AtomicIsize = AtomicIsize::new(0);

#[no_mangle]
extern "system" fn DllMain(module: HINSTANCE, reason: u32, _: *mut c_void) -> BOOL {
    if reason == DLL_PROCESS_ATTACH {
        MODULE.store(module.0 as isize, Ordering::Relaxed);
    }
    TRUE
}

/// The project's picture: the `thumb` blob, unpacked and decoded, else one drawn from the file (`draw`).
fn picture(path: &std::path::Path) -> Option<image::RgbaImage> {
    let c = rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
    let saved = c
        .query_row("SELECT data FROM blob WHERE name = 'thumb'", [], |r| r.get::<_, Vec<u8>>(0))
        .ok()
        .and_then(|packed| lz4_flex::decompress_size_prepended(&packed).ok())
        .and_then(|png| image::load_from_memory_with_format(&png, image::ImageFormat::Png).ok());
    match saved {
        Some(img) => Some(img.to_rgba8()),
        // saved before the editor stored a picture: draw one from the mesh and paint
        None => draw::draw(&c, 256),
    }
}

/// A top-down 32-bit DIB of `img` fitted into `cx` (never enlarged: Explorer scales up itself).
fn bitmap(img: image::RgbaImage, cx: u32) -> Option<HBITMAP> {
    let img = if img.width() > cx || img.height() > cx {
        image::imageops::thumbnail(&img, cx.min(img.width()), cx.min(img.height()))
    } else {
        img
    };
    let (w, h) = img.dimensions();
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w as i32,
            biHeight: -(h as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits = std::ptr::null_mut();
    let bmp = unsafe { CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0) }.ok()?;
    let out = unsafe { std::slice::from_raw_parts_mut(bits as *mut u8, (w * h * 4) as usize) };
    for (o, p) in out.chunks_exact_mut(4).zip(img.pixels()) {
        o.copy_from_slice(&[p[2], p[1], p[0], 255]);
    }
    Some(bmp)
}

#[implement(IThumbnailProvider, IInitializeWithFile)]
struct Thumb(RefCell<Option<PathBuf>>);

impl Thumb {
    fn new() -> Self {
        LIVE.fetch_add(1, Ordering::Relaxed);
        Thumb(RefCell::new(None))
    }
}
impl Drop for Thumb {
    fn drop(&mut self) {
        LIVE.fetch_sub(1, Ordering::Relaxed);
    }
}

impl IInitializeWithFile_Impl for Thumb_Impl {
    fn Initialize(&self, path: &PCWSTR, _mode: u32) -> Result<()> {
        *self.0.borrow_mut() = Some(PathBuf::from(unsafe { path.to_string() }.map_err(|_| Error::from(E_INVALIDARG))?));
        Ok(())
    }
}

impl IThumbnailProvider_Impl for Thumb_Impl {
    fn GetThumbnail(&self, cx: u32, out: *mut HBITMAP, alpha: *mut WTS_ALPHATYPE) -> Result<()> {
        let path = self.0.borrow().clone().ok_or(Error::from(E_UNEXPECTED))?;
        // this runs inside explorer.exe: a panic must never take it down
        let bmp = std::panic::catch_unwind(|| picture(&path).and_then(|img| bitmap(img, cx))).ok().flatten().ok_or(Error::from(E_FAIL))?;
        unsafe {
            *out = bmp;
            *alpha = WTSAT_RGB;
        }
        Ok(())
    }
}

#[implement(IClassFactory)]
struct Factory;

impl IClassFactory_Impl for Factory_Impl {
    fn CreateInstance(&self, outer: Ref<IUnknown>, iid: *const GUID, object: *mut *mut c_void) -> Result<()> {
        if outer.is_some() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        let thumb: IUnknown = Thumb::new().into();
        unsafe { thumb.query(iid, object).ok() }
    }
    fn LockServer(&self, lock: BOOL) -> Result<()> {
        LIVE.fetch_add(if lock.as_bool() { 1 } else { -1 }, Ordering::Relaxed);
        Ok(())
    }
}

#[no_mangle]
unsafe extern "system" fn DllGetClassObject(clsid: *const GUID, iid: *const GUID, object: *mut *mut c_void) -> HRESULT {
    if unsafe { *clsid } != CLSID {
        return CLASS_E_CLASSNOTAVAILABLE;
    }
    let f: IClassFactory = Factory.into();
    unsafe { f.query(iid, object) }
}

#[no_mangle]
extern "system" fn DllCanUnloadNow() -> HRESULT {
    if LIVE.load(Ordering::Relaxed) == 0 { S_OK } else { S_FALSE }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

/// Set `value` (None: the key's default) under HKCU\Software\Classes\`key`: a string, or with `dword` a number.
fn set(key: &str, value: Option<&str>, data: &str, dword: bool) -> WIN32_ERROR {
    let mut h = HKEY::default();
    let k = wide(&format!("Software\\Classes\\{key}"));
    let r = unsafe { RegCreateKeyW(HKEY_CURRENT_USER, PCWSTR(k.as_ptr()), &mut h) };
    if r != ERROR_SUCCESS {
        return r;
    }
    let name = value.map(wide);
    let (kind, bytes): (_, Vec<u8>) = if dword {
        (REG_DWORD, data.parse::<u32>().unwrap_or(0).to_le_bytes().to_vec())
    } else {
        (REG_SZ, wide(data).iter().flat_map(|c| c.to_le_bytes()).collect())
    };
    let r = unsafe { RegSetValueExW(h, name.as_ref().map_or(PCWSTR::null(), |n| PCWSTR(n.as_ptr())), None, kind, Some(&bytes)) };
    let _ = unsafe { RegCloseKey(h) };
    r
}

fn changed() {
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
}

#[no_mangle]
extern "system" fn DllRegisterServer() -> HRESULT {
    let mut buf = [0u16; 1024];
    let n = unsafe { GetModuleFileNameW(Some(HMODULE(MODULE.load(Ordering::Relaxed) as *mut c_void)), &mut buf) } as usize;
    let dll = String::from_utf16_lossy(&buf[..n]);
    let clsid = format!("CLSID\\{CLSID_STR}");
    let steps = [
        set(&clsid, None, "Barista project thumbnail", false),
        set(&clsid, Some("DisableProcessIsolation"), "1", true),
        set(&format!("{clsid}\\InprocServer32"), None, &dll, false),
        set(&format!("{clsid}\\InprocServer32"), Some("ThreadingModel"), "Apartment", false),
        set(&format!(".barista\\ShellEx\\{THUMB_HANDLER}"), None, CLSID_STR, false),
    ];
    if let Some(e) = steps.into_iter().find(|r| *r != ERROR_SUCCESS) {
        return e.to_hresult();
    }
    changed();
    S_OK
}

#[no_mangle]
extern "system" fn DllUnregisterServer() -> HRESULT {
    for k in [format!("CLSID\\{CLSID_STR}"), format!(".barista\\ShellEx\\{THUMB_HANDLER}")] {
        let w = wide(&format!("Software\\Classes\\{k}"));
        let _ = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, PCWSTR(w.as_ptr())) };
    }
    changed();
    S_OK
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A project holding a 300 px red picture comes out of the COM path as a 256 px bitmap.
    #[test]
    fn a_saved_picture_is_the_thumbnail() {
        let path = std::env::temp_dir().join(format!("thumb-{}.barista", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let mut png = Vec::new();
        image::RgbaImage::from_pixel(300, 300, image::Rgba([200, 30, 30, 255]))
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let c = rusqlite::Connection::open(&path).unwrap();
        c.execute_batch("CREATE TABLE blob(name TEXT PRIMARY KEY, data BLOB NOT NULL);").unwrap();
        c.execute("INSERT INTO blob VALUES ('thumb', ?1)", [lz4_flex::compress_prepend_size(&png)]).unwrap();
        drop(c);

        let mut f: Option<IClassFactory> = None;
        unsafe { DllGetClassObject(&CLSID, &IClassFactory::IID, &mut f as *mut _ as *mut *mut c_void) }.ok().unwrap();
        let t: IThumbnailProvider = unsafe { f.unwrap().CreateInstance(None) }.unwrap();
        let w = wide(path.to_str().unwrap());
        unsafe { t.cast::<IInitializeWithFile>().unwrap().Initialize(PCWSTR(w.as_ptr()), 0) }.unwrap();
        let (mut bmp, mut alpha) = (HBITMAP::default(), WTS_ALPHATYPE::default());
        unsafe { t.GetThumbnail(256, &mut bmp, &mut alpha) }.unwrap();
        let mut b = BITMAP::default();
        unsafe { GetObjectW(bmp.into(), size_of::<BITMAP>() as i32, Some(&mut b as *mut _ as *mut c_void)) };
        assert_eq!((b.bmWidth, b.bmHeight, alpha), (256, 256, WTSAT_RGB));
        let _ = unsafe { DeleteObject(bmp.into()) };
        let _ = std::fs::remove_file(&path);
        // a file with no picture: Explorer's plain icon
        assert!(picture(std::path::Path::new("C:\nowhere.barista")).is_none());
    }

    /// A project without a picture is drawn from its mesh and paint: `THUMB_FILE=<x.barista> cargo test --release
    /// -- --ignored` writes `<x>.thumb.png` beside it to judge by eye.
    #[test]
    #[ignore]
    fn draws_an_old_project() {
        let path = PathBuf::from(std::env::var("THUMB_FILE").expect("THUMB_FILE"));
        let c = rusqlite::Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let t = std::time::Instant::now();
        let img = draw::draw(&c, 256).expect("an unwrapped mesh");
        println!("drawn in {:?}", t.elapsed());
        img.save(std::env::var("THUMB_OUT").map(PathBuf::from).unwrap_or(path.with_extension("thumb.png"))).unwrap();
    }
}
