// ---- responses ----
fn __response(status: i64, body: String, content_type: &str) -> V {
    __objv("Response", vec![("status".to_string(), V::Int(status)), ("body".to_string(), V::Str(body)), ("contentType".to_string(), __strv(content_type)), ("headers".to_string(), __map_new())])
}
fn __respond(status: i64, body: &str) -> V { __response(status, body.to_string(), "text/plain; charset=utf-8") }
fn __html_response(body: &str) -> V { __response(200, body.to_string(), "text/html; charset=utf-8") }
fn __json_response(v: &V) -> V { __response(200, __json_stringify(v), "application/json") }
/// What a handler returns, as a Response.
fn __reply(v: V) -> V {
    match &v {
        V::Obj(o) if o.borrow().name == "Response" && !o.borrow().variant => {}
        V::Str(s) => return __respond(200, s),
        _ => return __json_response(&v),
    }
    v
}
fn __more_headers(r: &V, list: &[(&str, &str)]) -> V {
    let r = __clone(r);
    let headers = __get_field(&r, "headers", 0);
    for (k, v) in list { __as_dict(&headers).borrow_mut().put(__strv(k), __strv(v)); }
    r
}
fn __with_header(r: &V, name: &str, value: &str, line: i64) -> V { __header("with_header", name, value, line); __more_headers(r, &[(name, value)]) }
fn __with_cors(r: &V) -> V { __more_headers(r, &[("access-control-allow-origin", "*"), ("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS"), ("access-control-allow-headers", "Content-Type, Authorization")]) }
fn __redirect(url: &str, line: i64) -> V { __with_header(&__respond(302, ""), "Location", url, line) }
/// What a file is, by the end of its name; FILE_TYPES in src/host.ts says the same.
fn __content_type(p: &str) -> &'static str {
    match p.rsplit('.').next().unwrap_or("").to_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "xml" => "application/xml",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}
fn __served_file(p: &str) -> Option<V> { std::fs::read(p).ok().map(|b| __response(200, String::from_utf8_lossy(&b).into_owned(), __content_type(p))) }
fn __file_response(p: &str) -> V {
    if let Err(e) = __may("FS") { return __respond(403, &e); }
    __served_file(p).unwrap_or_else(|| __respond(404, &format!("not found: {}", p)))
}
/// A file of the folder, or its index.html: no path leads out of the folder.
fn __static_response(dir: &str, path: &str) -> V {
    if let Err(e) = __may("FS") { return __respond(403, &e); }
    let clean: Vec<&str> = path.split(['/', '\\']).filter(|p| !p.is_empty() && *p != "." && *p != "..").collect();
    let index = format!("{}/index.html", dir);
    let file = if clean.is_empty() { index.clone() } else { format!("{}/{}", dir, clean.join("/")) };
    __served_file(&file).or_else(|| __served_file(&index)).unwrap_or_else(|| __respond(404, &format!("not found: {}", path)))
}
/// The status, body, kind and headers of what a handler returned.
fn __response_parts(r: V) -> (i64, String, String, Vec<(String, String)>) {
    let r = __reply(r);
    let part = |name: &str| __get_field(&r, name, 0);
    let headers = __as_dict(&part("headers")).borrow().iter().map(|(k, v)| (__disp(k), __disp(v))).collect();
    (__as_i64(&part("status"), 0), __disp(&part("body")), __disp(&part("contentType")), headers)
}

// HTTP/1.1 server. Values are not Send, so handlers run one at a time on the
// calling thread; each connection has a small I/O thread, so a slow or idle
// client never holds up the others.
struct HttpReq { method: String, path: String, query: String, headers: Vec<(String, String)>, body: Vec<u8>, reply: std::sync::mpsc::Sender<Vec<u8>>, keep: bool }
const __HTTP_MAX_CONNS: usize = 1024;
const __HTTP_MAX_HEAD: usize = 64 * 1024;
fn __http_max_body() -> usize { std::env::var("HATTELE_MAX_BODY").ok().and_then(|v| v.parse().ok()).unwrap_or(128 * 1024 * 1024) }
fn __http_line(r: &mut BufReader<TcpStream>, left: &mut usize) -> Option<String> {
    let mut line: Vec<u8> = Vec::new();
    let got = r.by_ref().take(*left as u64).read_until(b'\n', &mut line).ok()?;
    if line.last() != Some(&b'\n') { if got == *left { *left = 0; } return None; }
    *left -= got;
    while matches!(line.last(), Some(b'\n') | Some(b'\r')) { line.pop(); }
    Some(String::from_utf8_lossy(&line).into_owned())
}
fn __http_body(r: &mut BufReader<TcpStream>, len: usize, body: &mut Vec<u8>) -> bool {
    // Grows with the data received, never with what the client merely claims.
    matches!(r.by_ref().take(len as u64).read_to_end(body), Ok(n) if n == len)
}
fn __http_conn(stream: TcpStream, jobs: std::sync::mpsc::Sender<HttpReq>, busy: bool) -> Option<()> {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(15)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(30)));
    let mut out = stream.try_clone().ok()?;
    let mut r = BufReader::new(stream);
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let max_body = __http_max_body();
    loop {
        let mut left = __HTTP_MAX_HEAD;
        let mut first = __http_line(&mut r, &mut left)?;
        if first.is_empty() { first = __http_line(&mut r, &mut left)?; }
        let started = std::time::Instant::now();
        let mut refuse = |code: &str| -> Option<()> {
            let _ = out.write_all(format!("HTTP/1.1 {}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n", code).as_bytes());
            None
        };
        let mut headers: Vec<(String, String)> = Vec::new();
        loop {
            let line = match __http_line(&mut r, &mut left) { Some(l) => l, None => return if left == 0 { refuse("431 Request Header Fields Too Large") } else { None } };
            if line.is_empty() { break; }
            if started.elapsed().as_secs() > 30 { return refuse("408 Request Timeout"); }
            let colon = match line.find(':') { Some(c) => c, None => return refuse("400 Bad Request") };
            if line[..colon].is_empty() || line[..colon].contains(|c: char| c.is_whitespace()) { return refuse("400 Bad Request"); }
            let (k, v) = (line[..colon].to_ascii_lowercase(), line[colon + 1..].trim().to_string());
            match headers.iter_mut().find(|(n, _)| *n == k) {
                Some((n, old)) => { if n == "content-length" || n == "host" { return refuse("400 Bad Request"); } old.push_str(", "); old.push_str(&v); }
                None => headers.push((k, v)),
            }
        }
        let mut parts = first.split_whitespace();
        let (method, target, version) = match (parts.next(), parts.next(), parts.next()) { (Some(m), Some(t), Some(v)) if v.starts_with("HTTP/1.") => (m.to_string(), t.to_string(), v), _ => return refuse("400 Bad Request") };
        let get = |n: &str| headers.iter().find(|(k, _)| k == n).map(|(_, v)| v.as_str());
        let conn = get("connection").unwrap_or("").to_ascii_lowercase();
        let keep = !busy && if version == "HTTP/1.0" { conn.contains("keep-alive") } else { !conn.contains("close") };
        let length = match get("content-length") {
            Some(v) if !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()) => match v.parse::<usize>() { Ok(n) => n, Err(_) => return refuse("413 Payload Too Large") },
            Some(_) => return refuse("400 Bad Request"),
            None => 0,
        };
        let chunked = match get("transfer-encoding") {
            None => false,
            // Both framings at once is how requests get smuggled past a proxy.
            Some(v) if v.eq_ignore_ascii_case("chunked") && get("content-length").is_none() => true,
            Some(_) => return refuse("400 Bad Request"),
        };
        if length > max_body { return refuse("413 Payload Too Large"); }
        if get("expect").map_or(false, |v| v.eq_ignore_ascii_case("100-continue")) { r.get_mut().write_all(b"HTTP/1.1 100 Continue\r\n\r\n").ok()?; }
        let mut body: Vec<u8> = Vec::new();
        if chunked {
            loop {
                let mut room = 1024usize;
                let size = __http_line(&mut r, &mut room)?;
                let hex = size.split(';').next().unwrap_or("").trim();
                if hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) { return refuse("400 Bad Request"); }
                let n = match usize::from_str_radix(hex, 16) { Ok(n) if n <= max_body - body.len() => n, _ => return refuse("413 Payload Too Large") };
                if n == 0 {
                    let mut trail = __HTTP_MAX_HEAD;
                    while !__http_line(&mut r, &mut trail)?.is_empty() {}
                    break;
                }
                if !__http_body(&mut r, n, &mut body) { return None; }
                let mut end = 2usize;
                if !__http_line(&mut r, &mut end)?.is_empty() { return refuse("400 Bad Request"); }
            }
        } else if length > 0 && !__http_body(&mut r, length, &mut body) { return None; }
        // A client may ask for the whole address, like one that asks a proxy.
        let target = match target.find("://") {
            Some(i) if i > 0 && target[..i].bytes().all(|b| b.is_ascii_alphabetic()) => target[i + 3..].find(['/', '?']).map_or_else(|| "/".to_string(), |j| target[i + 3 + j..].to_string()),
            _ => target,
        };
        let (path, query) = match target.find('?') { Some(q) => (target[..q].to_string(), target[q + 1..].to_string()), None => (target, String::new()) };
        jobs.send(HttpReq { method, path, query, headers, body, reply: tx.clone(), keep }).ok()?;
        let resp = rx.recv().ok()?;
        out.write_all(&resp).ok()?;
        if !keep { return None; }
    }
}
// Closing with unread input resets the connection and can lose the reply, so
// finish our side first and briefly discard what is still arriving.
fn __http_close(mut s: TcpStream) {
    let _ = s.shutdown(std::net::Shutdown::Write);
    let _ = s.set_read_timeout(Some(std::time::Duration::from_millis(200)));
    let mut buf = [0u8; 8192];
    for _ in 0..64 { if !matches!(s.read(&mut buf), Ok(n) if n > 0) { break; } }
}
fn __http_reason(status: i64) -> &'static str {
    match status {
        200 => "OK", 201 => "Created", 202 => "Accepted", 204 => "No Content", 206 => "Partial Content", 301 => "Moved Permanently", 302 => "Found", 303 => "See Other",
        304 => "Not Modified", 307 => "Temporary Redirect", 308 => "Permanent Redirect", 400 => "Bad Request", 401 => "Unauthorized", 403 => "Forbidden", 404 => "Not Found",
        405 => "Method Not Allowed", 409 => "Conflict", 413 => "Payload Too Large", 415 => "Unsupported Media Type", 422 => "Unprocessable Entity", 429 => "Too Many Requests",
        500 => "Internal Server Error", 502 => "Bad Gateway", 503 => "Service Unavailable", _ => "Status",
    }
}
/// The bytes of an answer: its head and, where it has one, its body.
fn __http_answer(q: &HttpReq, status: i64, kind: &str, headers: &[(String, String)], body: &[u8]) -> Vec<u8> {
    let status = if (200..=599).contains(&status) { status } else { 500 };
    let mut head = format!("HTTP/1.1 {} {}\r\n", status, __http_reason(status));
    // A line break in a value would let data add headers of its own.
    let mut put = |k: &str, v: &str| {
        let plain = |s: &str| s.chars().filter(|c| !matches!(c, '\r' | '\n' | '\0')).collect::<String>();
        head.push_str(&format!("{}: {}\r\n", plain(k), plain(v)));
    };
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")) { put("content-type", kind); }
    for (k, v) in headers { if !["content-length", "connection", "transfer-encoding"].iter().any(|n| k.eq_ignore_ascii_case(n)) { put(k, v); } }
    let bodyless = status == 204 || status == 304;
    if !bodyless { put("content-length", &body.len().to_string()); }
    put("connection", if q.keep { "keep-alive" } else { "close" });
    [head.as_bytes(), b"\r\n", if bodyless || q.method == "HEAD" { b"" } else { body }].concat()
}
/// Answers every request of the listener with what handle makes of it.
fn __http_serve(listener: TcpListener, handle: impl Fn(&HttpReq) -> Vec<u8>) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let (tx, rx) = std::sync::mpsc::channel::<HttpReq>();
    std::thread::spawn(move || {
        static CONNS: AtomicUsize = AtomicUsize::new(0);
        struct Slot;
        impl Drop for Slot { fn drop(&mut self) { CONNS.fetch_sub(1, Ordering::SeqCst); } }
        for conn in listener.incoming() {
            let stream = match conn { Ok(s) => s, Err(_) => { std::thread::sleep(std::time::Duration::from_millis(5)); continue } };
            while CONNS.load(Ordering::SeqCst) >= __HTTP_MAX_CONNS { std::thread::sleep(std::time::Duration::from_millis(1)); }
            let busy = CONNS.fetch_add(1, Ordering::SeqCst) > __HTTP_MAX_CONNS * 3 / 4;
            let slot = Slot;
            let jobs = tx.clone();
            let _ = std::thread::Builder::new().stack_size(256 * 1024).spawn(move || {
                let _slot = slot;
                let end = stream.try_clone();
                __http_conn(stream, jobs, busy);
                if let Ok(s) = end { __http_close(s); }
            });
        }
    });
    for q in rx { let _ = q.reply.send(handle(&q)); }
}
fn __http_run(handler: &V, q: &HttpReq) -> Vec<u8> {
    let req = __objv("Request", vec![
        ("method".to_string(), __strv(&q.method)),
        ("path".to_string(), __strv(&q.path)),
        ("query".to_string(), __strv(&q.query)),
        ("body".to_string(), __text_of(&q.body)),
        ("headers".to_string(), __text_map(q.headers.iter().cloned())),
    ]);
    match __guarded(1, || __response_parts(__ready(__call_value(handler, &mut [req])))) {
        Ok((status, body, kind, headers)) => __http_answer(q, status, &kind, &headers, body.as_bytes()),
        Err(e) => __http_answer(q, 500, "text/plain", &[], format!("internal error: {}", e).as_bytes()),
    }
}
fn __serve(port: i64, handler: &V, line: i64) {
    let listener = __may("NET").and_then(|_| __port(port)).and_then(|p| TcpListener::bind(("0.0.0.0", p)).map_err(|e| format!("cannot bind port {}: {}", port, e))).unwrap_or_else(|e| __trap(&e, line));
    __out_write(&format!("hattele listening on port {}\n", listener.local_addr().map_or(port, |a| a.port() as i64)));
    __http_serve(listener, |q| __http_run(handler, q));
}
