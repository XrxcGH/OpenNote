//! Sync through a WebDAV server: a small one in this process, on a loopback port, that keeps files in memory and
//! asks for a test user name and password. Nothing reaches a network.

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;

use common::*;
use opennote_sync::{Backend, SyncError, WebDavBackend, WebDavConfig};
use zeroize::Zeroizing;

#[derive(Default)]
struct Dav {
    files: BTreeMap<String, Vec<u8>>,
    dirs: BTreeSet<String>,
    requests: Vec<String>,
    /// Answers HEAD with 405, as some small servers and proxies do.
    no_head: bool,
    /// What a proxy in front left off the addresses in a listing.
    behind: Option<&'static str>,
}

/// A password for this test process only, so no password is written in the source.
fn password() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    format!("t{}-{}", std::process::id(), nanos % 1000)
}

/// The same password for every call in the process.
fn shared_password() -> &'static str {
    static PASSWORD: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    PASSWORD.get_or_init(password)
}

/// "Basic " and the base64 of `sam:` and the password.
fn auth() -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let raw = format!("sam:{}", shared_password());
    let mut out = String::from("Basic ");
    for chunk in raw.as_bytes().chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, b)| n | (u32::from(*b) << (16 - 8 * i)));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(TABLE[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

fn serve(listener: TcpListener, dav: Arc<Mutex<Dav>>, no_move: bool) {
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let dav = dav.clone();
        thread::spawn(move || {
            let _ = connection(stream, dav, no_move);
        });
    }
}

fn connection(stream: TcpStream, dav: Arc<Mutex<Dav>>, no_move: bool) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut out = stream;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            return Ok(());
        }
        let mut parts = line.split_whitespace();
        let (method, target) = (
            parts.next().unwrap_or("").to_owned(),
            parts.next().unwrap_or("").to_owned(),
        );
        let mut headers = BTreeMap::new();
        loop {
            let mut header = String::new();
            reader.read_line(&mut header)?;
            let header = header.trim_end();
            if header.is_empty() {
                break;
            }
            if let Some((k, v)) = header.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
            }
        }
        let len: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
        let mut body = vec![0; len];
        reader.read_exact(&mut body)?;
        let (status, reply) = handle(&dav, &method, &target, &headers, body, no_move);
        let head_only = method == "HEAD";
        write!(out, "HTTP/1.1 {status} X\r\nContent-Length: {}\r\n", reply.len())?;
        if status == 207 {
            write!(out, "Content-Type: application/xml\r\n")?;
        }
        write!(out, "\r\n")?;
        if !head_only {
            out.write_all(&reply)?;
        }
        out.flush()?;
    }
}

fn parent(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rsplit_once('/') {
        Some((dir, _)) => format!("{dir}/"),
        None => "/".into(),
    }
}

fn handle(
    dav: &Mutex<Dav>,
    method: &str,
    target: &str,
    headers: &BTreeMap<String, String>,
    body: Vec<u8>,
    no_move: bool,
) -> (u16, Vec<u8>) {
    let mut dav = dav.lock().expect("lock");
    dav.requests.push(format!("{method} {target}"));
    if headers.get("authorization").map(String::as_str) != Some(auth().as_str()) {
        return (401, Vec::new());
    }
    let path = target.to_owned();
    let dir_exists = |dav: &Dav, dir: &str| dir == "/" || dir == "/dav/" || dav.dirs.contains(dir);
    match method {
        "MKCOL" => {
            if dav.dirs.contains(&path) || dav.files.contains_key(path.trim_end_matches('/')) {
                (405, Vec::new())
            } else if !dir_exists(&dav, &parent(&path)) {
                (409, Vec::new())
            } else {
                dav.dirs.insert(path);
                (201, Vec::new())
            }
        }
        "PUT" => {
            if !dir_exists(&dav, &parent(&path)) {
                return (409, Vec::new());
            }
            dav.files.insert(path, body);
            (201, Vec::new())
        }
        "HEAD" if dav.no_head => (405, Vec::new()),
        "GET" | "HEAD" => match dav.files.get(&path) {
            Some(bytes) => (200, bytes.clone()),
            None => (404, Vec::new()),
        },
        "DELETE" => {
            let removed = dav.files.remove(&path).is_some();
            (if removed { 204 } else { 404 }, Vec::new())
        }
        "MOVE" if no_move => (405, Vec::new()),
        "MOVE" => {
            let destination = headers.get("destination").cloned().unwrap_or_default();
            let to = destination
                .split_once("://")
                .and_then(|(_, r)| r.split_once('/'))
                .map(|(_, p)| format!("/{p}"));
            match (to, dav.files.remove(&path)) {
                (Some(to), Some(bytes)) if dir_exists(&dav, &parent(&to)) => {
                    dav.files.insert(to, bytes);
                    (201, Vec::new())
                }
                (_, Some(bytes)) => {
                    dav.files.insert(path, bytes);
                    (409, Vec::new())
                }
                _ => (404, Vec::new()),
            }
        }
        "PROPFIND" if headers.get("depth").map(String::as_str) == Some("0") && dav.files.contains_key(&path) => {
            let xml = format!(
                r#"<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>{path}</D:href></D:response></D:multistatus>"#
            );
            (207, xml.into_bytes())
        }
        "PROPFIND" => {
            if !dav.dirs.contains(&path) && path != "/dav/" {
                return (404, Vec::new());
            }
            let mut xml = String::from(r#"<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">"#);
            let behind = dav.behind.unwrap_or_default();
            let entry = |href: &str, folder: bool| {
                let kind = if folder { "<D:collection/>" } else { "" };
                let prop = format!("<D:propstat><D:prop><D:resourcetype>{kind}</D:resourcetype></D:prop></D:propstat>");
                format!("<D:response><D:href>{behind}{href}</D:href>{prop}</D:response>")
            };
            xml.push_str(&entry(&path, true));
            for dir in dav.dirs.iter().filter(|d| parent(d) == path && **d != path) {
                xml.push_str(&entry(dir, true));
            }
            for file in dav.files.keys().filter(|f| parent(f) == path) {
                // Some servers send whole addresses and escape characters; the client must cope.
                xml.push_str(&entry(
                    &format!("http://127.0.0.1{}", file.replacen("/dav/", "/d%61v/", 1)),
                    false,
                ));
            }
            xml.push_str("</D:multistatus>");
            (207, xml.into_bytes())
        }
        _ => (405, Vec::new()),
    }
}

fn server(no_move: bool) -> (String, Arc<Mutex<Dav>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("binds");
    let port = listener.local_addr().expect("addr").port();
    let dav = Arc::new(Mutex::new(Dav::default()));
    let shared = dav.clone();
    thread::spawn(move || serve(listener, shared, no_move));
    (format!("http://127.0.0.1:{port}/dav/"), dav)
}

fn backend(url: &str, password: &str) -> Arc<dyn Backend> {
    let config = WebDavConfig {
        url: url.to_owned(),
        username: "sam".into(),
        password: Zeroizing::new(password.into()),
    };
    Arc::new(WebDavBackend::new(&config).expect("backend"))
}

#[test]
fn two_devices_sync_through_a_webdav_server() {
    for no_move in [false, true] {
        let (url, dav) = server(no_move);
        let store = backend(&url, shared_password());
        let d = devices(store.clone(), 2);
        d[0].write(
            &format!("{}/page.json", page_dir(1)),
            &page(1, "Over WebDAV", 1, &[], 1_000, &[]),
        );
        d[0].write("Bio/big.bin", &vec![8u8; 1024 * 1024 + 9]);
        settle(&d, 3);
        assert_eq!(d[1].files(), d[0].files());
        d[1].remove("Bio/big.bin");
        settle(&d, 3);
        assert_eq!(d[0].read("Bio/big.bin"), None);
        let dav = dav.lock().expect("lock");
        assert!(
            dav.files.keys().all(|k| !k.contains("Bio") && !k.contains("page")),
            "no names on the server"
        );
        assert!(
            !dav.files.keys().any(|k| k.starts_with("/dav/tmp/") && no_move),
            "direct puts leave no temp files"
        );
        if !no_move {
            assert!(
                dav.requests.iter().any(|r| r.starts_with("MOVE ")),
                "blobs are moved into place"
            );
        }
    }
}

#[test]
fn a_wrong_password_says_so_calmly() {
    let (url, _) = server(false);
    let store = backend(&url, &format!("{}-wrong", shared_password()));
    let error = store.put("vault", b"x").unwrap_err();
    assert!(
        matches!(&error, SyncError::Storage(why) if why.contains("user name or password")),
        "{error}"
    );
    assert!(error.to_string().contains("Check the folder or server"));
}

#[test]
fn a_server_that_is_not_there_is_an_error_not_a_hang() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("binds");
    let port = listener.local_addr().expect("addr").port();
    drop(listener);
    let store = backend(&format!("http://127.0.0.1:{port}/dav/"), shared_password());
    assert!(matches!(store.get("vault"), Err(SyncError::Storage(_))));
}

#[test]
fn an_https_address_fails_cleanly_instead_of_crashing() {
    // ureq panics on https without a TLS provider. A server that answers in plain HTTP must give an error.
    let listener = TcpListener::bind("127.0.0.1:0").expect("binds");
    let port = listener.local_addr().expect("addr").port();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { break };
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
        }
    });
    let store = backend(&format!("https://127.0.0.1:{port}/dav/"), shared_password());
    assert!(matches!(store.get("vault"), Err(SyncError::Storage(_))));
}

#[test]
fn a_server_that_refuses_head_is_asked_for_properties_instead() {
    let (url, dav) = server(false);
    dav.lock().expect("lock").no_head = true;
    let store = backend(&url, shared_password());
    let d = devices(store.clone(), 2);
    d[0].write("Bio/big.bin", &vec![3u8; 1024 * 1024 + 5]);
    settle(&d, 3);
    assert_eq!(
        d[1].read("Bio/big.bin").as_deref(),
        Some(&vec![3u8; 1024 * 1024 + 5][..])
    );
    store.put("m/probe", b"x").expect("puts");
    assert!(store.exists("m/probe").expect("asks"));
    assert!(!store.exists("m/absent").expect("asks"));
    let dav = dav.lock().expect("lock");
    assert!(
        dav.requests.iter().any(|r| r.starts_with("HEAD ")),
        "it tried HEAD first"
    );
    assert!(dav
        .requests
        .iter()
        .any(|r| r.starts_with("PROPFIND ") && r.ends_with("/dav/m/probe")));
}

/// What one device sends through the folder `name` of the server arrives on another.
fn a_folder_syncs(name: &str) {
    let (url, _) = server(false);
    let d = devices(backend(&format!("{url}{name}"), shared_password()), 2);
    d[0].write("Bio/todo.txt", b"buy a microscope");
    settle(&d, 2);
    assert_eq!(
        d[1].read("Bio/todo.txt").as_deref(),
        Some(&b"buy a microscope"[..]),
        "{name}"
    );
}

#[test]
fn a_folder_that_is_not_there_yet_is_made() {
    a_folder_syncs("Notes/OpenNote");
}

#[test]
fn devices_see_each_other_in_a_folder_whose_address_needs_escaping() {
    for name in [
        "sam%20smith",
        "sam%40example.org/OpenNote",
        "sam smith",
        "Physik\u{fc}bung",
    ] {
        a_folder_syncs(name);
    }
}

#[test]
fn a_listing_of_another_folder_is_an_error_and_not_an_empty_storage() {
    let (url, dav) = server(false);
    let store = backend(&url, shared_password());
    store.put("h/0f/1", b"head").expect("puts");
    dav.lock().expect("lock").behind = Some("/internal");
    assert!(matches!(store.list("h/"), Err(SyncError::Storage(_))));
}
