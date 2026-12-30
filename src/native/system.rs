// ---- what a program may do ----
fn __denied(kind: &str) -> bool { std::env::var(format!("HATTELE_DENY_{}", kind)).map_or(false, |v| v == "1") }
/// FS to read files, FS_WRITE to change them, NET, EXEC.
fn __may(kind: &str) -> Result<(), String> {
    let blocked = match kind {
        "FS_WRITE" if __denied(kind) => "filesystem writes",
        "FS" | "FS_WRITE" if __denied("FS") => "filesystem access",
        "NET" if __denied(kind) => "network access",
        "EXEC" if __denied(kind) => "process execution",
        _ => return Ok(()),
    };
    Err(format!("capability denied: {} blocked", blocked))
}
fn __io(kind: &str, f: impl FnOnce() -> std::io::Result<V>) -> V { __result(__may(kind).and_then(|_| f().map_err(|e| e.to_string()))) }

// ---- files, environment, time ----
fn __read_file(p: &str) -> V { __io("FS", || std::fs::read(p).map(|b| V::Str(String::from_utf8_lossy(&b).into_owned()))) }
fn __read_bytes(p: &str) -> V { __io("FS", || std::fs::read(p).map(|b| __arrv(b.into_iter().map(|b| V::Int(b as i64)).collect()))) }
fn __write_file(p: &str, text: &str) -> V { __io("FS_WRITE", || std::fs::write(p, text).map(|_| V::Null)) }
fn __write_bytes(p: &str, bytes: &Arr) -> V { __io("FS_WRITE", || std::fs::write(p, bytes.borrow().iter().map(|b| __as_i64(b, 0) as u8).collect::<Vec<u8>>()).map(|_| V::Null)) }
fn __append_file(p: &str, text: &str) -> V { __io("FS_WRITE", || std::fs::OpenOptions::new().append(true).create(true).open(p).and_then(|mut f| f.write_all(text.as_bytes())).map(|_| V::Null)) }
fn __path_exists(p: &str) -> bool { !__denied("FS") && std::path::Path::new(p).exists() }
fn __is_dir(p: &str) -> bool { !__denied("FS") && std::path::Path::new(p).is_dir() }
fn __list_dir(p: &str) -> V {
    __io("FS", || {
        let mut names = vec![];
        for e in std::fs::read_dir(p)? { names.push(e?.file_name().to_string_lossy().into_owned()); }
        names.sort();
        Ok(__arrv(names.into_iter().map(V::Str).collect()))
    })
}
fn __mkdir(p: &str) -> V { __io("FS_WRITE", || std::fs::create_dir_all(p).map(|_| V::Null)) }
fn __remove_file(p: &str) -> V { __io("FS_WRITE", || std::fs::remove_file(p).map(|_| V::Null)) }
fn __path_join(a: &str, b: &str) -> String { if a.is_empty() || b.is_empty() { format!("{}{}", a, b) } else { format!("{}/{}", a.trim_end_matches(['/', '\\']), b.trim_start_matches(['/', '\\'])) } }
fn __path_name(p: &str) -> String { p.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("").to_string() }
fn __path_ext(p: &str) -> String { let name = p.rsplit(['/', '\\']).next().unwrap_or(""); match name.rfind('.') { Some(i) if i > 0 => name[i + 1..].to_string(), _ => String::new() } }
fn __env(name: &str) -> String { __env_or(name, "") }
fn __env_or(name: &str, other: &str) -> String { if name.is_empty() || name.contains(['=', '\0']) { other.to_string() } else { std::env::var(name).unwrap_or_else(|_| other.to_string()) } }
fn __set_env(name: &str, value: &str, line: i64) {
    if name.is_empty() || name.contains(['=', '\0']) { __trap(&format!("set_env: {} is not a valid name", __quote(name)), line); }
    if value.contains('\0') { __trap(&format!("set_env: the value of {} has a character that is not allowed", name), line); }
    std::env::set_var(name, value);
}
fn __time_ms() -> i64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64) }
fn __now_iso() -> String { let ms = __time_ms(); let s = __date_format_ms(ms); if ms % 1000 == 0 { s.replace('Z', ".000Z") } else { s } }
fn __sleep_ms(ms: f64) { std::thread::sleep(std::time::Duration::try_from_secs_f64(ms.max(0.0) / 1000.0).unwrap_or(std::time::Duration::MAX)); }
fn __sleep_async(ms: f64) -> V { __sleep_ms(ms); __future(V::Int(0)) }
/// The answers of all futures, in their order.
fn __join_all(list: &Arr) -> V { __future(__arrv(__each_of(list).map(__ready).collect())) }
fn __args() -> Vec<V> { std::env::args().skip(1).map(V::Str).collect() }
fn __exit(code: i64) -> ! { std::process::exit(code as i32) }
fn __panic(message: &V, line: i64) -> ! { __trap(&__disp(message), line) }
fn __input() -> String {
    static LINES: std::sync::OnceLock<std::sync::Mutex<std::vec::IntoIter<String>>> = std::sync::OnceLock::new();
    let lines = LINES.get_or_init(|| {
        let mut all = vec![];
        let _ = std::io::stdin().lock().read_to_end(&mut all);
        std::sync::Mutex::new(String::from_utf8_lossy(&all).lines().map(str::to_string).collect::<Vec<String>>().into_iter())
    });
    lines.lock().unwrap_or_else(|e| e.into_inner()).next().unwrap_or_default()
}

// ---- other programs, HTTP client ----
fn __ran(out: std::io::Result<std::process::Output>) -> Result<String, String> {
    let out = out.map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    if out.status.success() { Ok(text) } else if !text.is_empty() { Err(text) } else { Err(String::from_utf8_lossy(&out.stderr).into_owned()) }
}
fn __run_command(cmd: &str) -> V {
    let (shell, flag) = if cfg!(windows) { ("cmd", "/C") } else { ("sh", "-c") };
    __result(__may("EXEC").and_then(|_| __ran(std::process::Command::new(shell).args([flag, cmd]).output())).map(V::Str))
}
/// Only HTTP: a file:// address would go around what the program may read.
fn __curl(args: &[&str], url: &str) -> Result<String, String> {
    __may("NET")?;
    __ran(std::process::Command::new("curl").args(["-sS", "-m", "15", "--proto", "=http,https"]).args(args).args(["--", url]).output())
}
fn __http_get(url: &str) -> V { __result(__curl(&[], url).map(V::Str)) }
fn __http_post(url: &str, body: &str, content_type: &str) -> V { __result(__curl(&["-X", "POST", "-H", &format!("content-type: {}", content_type), "--data-binary", body], url).map(V::Str)) }
fn __http_get_async(url: &str) -> V { __future(__http_get(url)) }
fn __http_post_async(url: &str, body: &str, content_type: &str) -> V { __future(__http_post(url, body, content_type)) }
fn __foreign(name: &str, cmds: &[&str], argv: &[&str], env: &str, req: &[(String, V)]) -> V {
    if let Err(e) = __may("EXEC") { return __result_err(&e); }
    let own = std::env::var(env).ok();
    let mut list: Vec<&str> = match &own { Some(c) => vec![c.as_str()], None => cmds.to_vec() };
    if cfg!(windows) && name != "npm_call" { list.reverse(); }
    let mut body = String::new();
    __json_fields(&mut body, req);
    for cmd in &list {
        let child = std::process::Command::new(cmd).args(argv).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn();
        let mut child = match child { Ok(c) => c, Err(_) => continue };
        // The bootstrap reads all of stdin before it writes, so this cannot deadlock.
        if let Some(mut si) = child.stdin.take() { let _ = si.write_all(body.as_bytes()); }
        let out = match child.wait_with_output() { Ok(o) => String::from_utf8_lossy(&o.stdout).into_owned(), Err(_) => continue };
        if let Some(json) = out.strip_prefix('O') { return __json_parse(json); }
        if let Some(msg) = out.strip_prefix('E') { return __result_err(msg); }
    }
    __result_err(&format!("{}: could not run {}", name, list.join(" or ")))
}
