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
/// Does something with a file. The reason why it fails has the same words on every system.
fn __on_file(kind: &str, path: &str, f: impl FnOnce() -> std::io::Result<V>) -> V {
    use std::io::ErrorKind::*;
    __result(__may(kind).and_then(|_| f().map_err(|e| format!("{}: {}", if path.is_empty() { "\"\"" } else { path }, match e.kind() {
        NotFound | InvalidFilename => "no such file or directory",
        IsADirectory => "it is a directory",
        PermissionDenied if std::path::Path::new(path).is_dir() => "it is a directory",
        PermissionDenied => "permission denied",
        AlreadyExists => "it exists already",
        NotADirectory => "it is not a directory",
        StorageFull => "no space is left",
        InvalidInput => "the name is not valid",
        _ => return e.to_string(),
    }))))
}

// ---- files, environment, time ----
fn __read_file(p: &str) -> V { __on_file("FS", p, || std::fs::read(p).map(|b| V::Str(String::from_utf8_lossy(&b).into_owned()))) }
fn __read_bytes(p: &str) -> V { __on_file("FS", p, || std::fs::read(p).map(|b| __arrv(b.into_iter().map(|b| V::Int(b as i64)).collect()))) }
fn __write_file(p: &str, text: &str) -> V { __on_file("FS_WRITE", p, || std::fs::write(p, text).map(|_| V::Null)) }
fn __write_bytes(p: &str, bytes: &Arr) -> V { __on_file("FS_WRITE", p, || std::fs::write(p, bytes.borrow().iter().map(|b| __as_i64(b, 0) as u8).collect::<Vec<u8>>()).map(|_| V::Null)) }
fn __append_file(p: &str, text: &str) -> V { __on_file("FS_WRITE", p, || std::fs::OpenOptions::new().append(true).create(true).open(p).and_then(|mut f| f.write_all(text.as_bytes())).map(|_| V::Null)) }
fn __path_exists(p: &str) -> bool { !__denied("FS") && std::path::Path::new(p).exists() }
fn __is_dir(p: &str) -> bool { !__denied("FS") && std::path::Path::new(p).is_dir() }
fn __list_dir(p: &str) -> V {
    __on_file("FS", p, || {
        let mut names = vec![];
        for e in std::fs::read_dir(p)? { names.push(e?.file_name().to_string_lossy().into_owned()); }
        names.sort();
        Ok(__arrv(names.into_iter().map(V::Str).collect()))
    })
}
fn __mkdir(p: &str) -> V { __on_file("FS_WRITE", p, || std::fs::create_dir_all(p).map(|_| V::Null)) }
fn __remove_file(p: &str) -> V { __on_file("FS_WRITE", p, || std::fs::remove_file(p).map(|_| V::Null)) }
fn __path_join(a: &str, b: &str) -> String { if a.is_empty() || b.is_empty() { format!("{}{}", a, b) } else { format!("{}/{}", a.trim_end_matches(['/', '\\']), b.trim_start_matches(['/', '\\'])) } }
fn __path_name(p: &str) -> String { p.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("").to_string() }
fn __path_ext(p: &str) -> String { let name = p.rsplit(['/', '\\']).next().unwrap_or(""); match name.rfind('.') { Some(i) if i > 0 => name[i + 1..].to_string(), _ => String::new() } }
fn __env(name: &str) -> String { __env_or(name, "") }
fn __env_or(name: &str, other: &str) -> String { if name.is_empty() || name.contains(['=', '\0']) { other.to_string() } else { std::env::var(name).unwrap_or_else(|_| other.to_string()) } }
fn __set_env(name: &str, value: &str, line: i64) {
    if name.is_empty() || name.contains(['=', '\0']) { __trap(&format!("set_env: {} is not a valid name", __quote(name)), line); }
    if value.contains('\0') { __trap(&format!("set_env: the value of {} has a character that is not allowed", name), line); }
    let right = name.to_uppercase();
    if value != "1" && right.strip_prefix("HATTELE_DENY_").is_some_and(__denied) { __trap(&format!("set_env: a program cannot take back what {} denies", name), line); }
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
/// What a program prints. When it fails, that is the reason, or else what it says about its errors.
fn __ran(program: &str, command: &mut std::process::Command, input: &str) -> Result<String, String> {
    use std::process::Stdio;
    let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { format!("cannot start {}", program) } else { e.to_string() })?;
    // Another thread writes, since the program may begin to answer before it has read everything.
    let (stdin, input) = (child.stdin.take(), input.as_bytes().to_vec());
    if input.is_empty() { drop(stdin); } else { std::thread::spawn(move || if let Some(mut to) = stdin { let _ = to.write_all(&input); }); }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
    if out.status.success() { return Ok(text(&out.stdout)); }
    Err(if !out.stdout.is_empty() { text(&out.stdout) } else if !out.stderr.is_empty() { text(&out.stderr) } else { match out.status.code() { Some(n) => format!("exit code {}", n), None => "stopped by a signal".to_string() } })
}
/// A command for the shell of the system.
fn __shell(command: &str) -> std::process::Command {
    #[cfg(windows)]
    { use std::os::windows::process::CommandExt; let mut c = std::process::Command::new("cmd"); c.raw_arg(format!("/d /s /c \"{}\"", command)); c }
    #[cfg(not(windows))]
    { let mut c = std::process::Command::new("sh"); c.args(["-c", command]); c }
}
fn __run_command(command: &str) -> V { __result(__may("EXEC").and_then(|_| __ran(command, &mut __shell(command), "")).map(V::Str)) }
/// An address for curl. Only HTTP: a file:// address would go around what the program may read.
fn __web_address(url: &str) -> Result<String, String> {
    let scheme = url.split("://").next().unwrap_or("");
    if scheme.len() == url.len() || !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")) { return Err("only http and https addresses are allowed".to_string()); }
    Ok(url.bytes().map(|b| if b.is_ascii_graphic() { (b as char).to_string() } else { format!("%{:02X}", b) }).collect())
}
/// Only HTTP, also where an answer leads to another address. No settings of the user count, and no letter of the address has a meaning for curl.
fn __curl(args: &[&str], url: &str, input: &str) -> Result<String, String> {
    __may("NET")?;
    __ran("curl", std::process::Command::new("curl").args(["-qgsSL", "-m", "15", "--max-redirs", "20", "--proto", "=http,https"]).args(args).args(["--", &__web_address(url)?]), input)
}
/// The text goes through stdin, so that it can have any size.
fn __curl_send(args: &[&str], url: &str, content_type: &str, body: &str) -> Result<String, String> {
    if content_type.bytes().any(|b| (b < 0x20 && b != b'\t') || b == 0x7f) { return Err("http: the value of content-type has a character that is not allowed".to_string()); }
    __curl(&[args, &["-H", &format!("content-type: {}", content_type), "-H", "expect:", "--data-binary", "@-"]].concat(), url, body)
}
fn __http_get(url: &str) -> V { __result(__curl(&[], url, "").map(V::Str)) }
fn __http_post(url: &str, body: &str, content_type: &str) -> V { __result(__curl_send(&[], url, content_type, body).map(V::Str)) }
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
