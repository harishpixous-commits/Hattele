// ---- sockets ----
fn __port(n: i64) -> Result<u16, String> { u16::try_from(n).map_err(|_| format!("port {} is not between 0 and 65535", n)) }
/// Runs f with something open. It is out of the list meanwhile, so nobody has to wait for f.
fn __with_open<T, R>(list: &'static Open<T>, v: &V, f: impl FnOnce(&mut T) -> Result<R, String>) -> Result<R, String> {
    __may("NET")?;
    let id = __handle_id(v);
    let mut x = __open(list).remove(&id).ok_or_else(|| format!("this {} is closed", __type_name(v).trim_matches(['<', '>'])))?;
    let r = f(&mut x);
    __open(list).insert(id, x);
    r
}
/// How many bytes the program wants: 4096 when it says nothing.
fn __at_most(max: i64) -> usize { if max < 1 { 4096 } else { max.min(1 << 24) as usize } }
fn __text_of(bytes: &[u8]) -> V { V::Str(String::from_utf8_lossy(bytes).into_owned()) }
static __TCP: Open<TcpStream> = OnceLock::new();
static __LISTENERS: Open<TcpListener> = OnceLock::new();
static __UDP: Open<UdpSocket> = OnceLock::new();
/// The addresses of a host, IPv4 first: the servers of this runtime listen there.
fn __addresses(host: &str, port: i64) -> Result<Vec<std::net::SocketAddr>, String> {
    use std::net::ToSocketAddrs;
    let mut all: Vec<_> = (host, __port(port)?).to_socket_addrs().map_err(|e| format!("cannot resolve host '{}' ({})", host, e))?.collect();
    all.sort_by_key(|a| a.is_ipv6());
    Ok(all)
}
fn __dial(host: &str, port: i64) -> Result<TcpStream, String> { __may("NET")?; TcpStream::connect(&__addresses(host, port)?[..]).map_err(|e| format!("connect failed: {}:{} ({})", host, port, e)) }
fn __listen(port: i64) -> Result<TcpListener, String> { __may("NET")?; TcpListener::bind(("0.0.0.0", __port(port)?)).map_err(|e| format!("bind failed on port {} ({})", port, e)) }
fn __tcp_connect(host: &str, port: i64) -> V { __result(__dial(host, port).map(|s| __keep(&__TCP, "Tcp", s))) }
fn __tcp_listen(port: i64) -> V { __result(__listen(port).map(|l| __keep(&__LISTENERS, "TcpListener", l))) }
fn __tcp_accept(l: &V) -> V { __result(__with_open(&__LISTENERS, l, |l| l.accept().map_err(|e| e.to_string())).map(|(s, _)| __keep(&__TCP, "Tcp", s))) }
fn __tcp_send(c: &V, data: &str) -> V { __result(__with_open(&__TCP, c, |s| s.write_all(data.as_bytes()).map_err(|e| e.to_string())).map(|_| V::Int(data.len() as i64))) }
fn __tcp_recv(c: &V, max: i64) -> V { __result(__with_open(&__TCP, c, |s| { let mut b = vec![0u8; __at_most(max)]; let n = s.read(&mut b).map_err(|e| e.to_string())?; Ok(__text_of(&b[..n])) })) }
fn __udp_bind(port: i64) -> V {
    let bound = __may("NET").and_then(|_| __port(port)).and_then(|p| UdpSocket::bind(("0.0.0.0", p)).map_err(|e| format!("udp bind failed on port {} ({})", port, e)));
    __result(bound.map(|s| __keep(&__UDP, "Udp", s)))
}
fn __udp_send(c: &V, host: &str, port: i64, data: &str) -> V {
    __result(__with_open(&__UDP, c, |s| s.send_to(data.as_bytes(), &__addresses(host, port)?[..]).map_err(|e| e.to_string())).map(|n| V::Int(n as i64)))
}
/// One packet, of which max bytes count, and who has sent it.
fn __udp_packet(c: &V, max: i64) -> Result<(V, std::net::SocketAddr), String> {
    __with_open(&__UDP, c, |s| { let mut b = vec![0u8; 65536]; let (n, from) = s.recv_from(&mut b).map_err(|e| e.to_string())?; Ok((__text_of(&b[..n.min(__at_most(max))]), from)) })
}
fn __udp_recv(c: &V, max: i64) -> V { __result(__udp_packet(c, max).map(|p| p.0)) }
fn __udp_recv_from(c: &V, max: i64) -> V {
    __result(__udp_packet(c, max).map(|(data, from)| {
        let parts = [("data", "Str", data), ("host", "Str", V::Str(from.ip().to_string())), ("port", "Num", V::Float(from.port() as f64))];
        V::Map(__dict(__map_from(parts.map(|(k, kind, v)| (__strv(k), __variant(kind, vec![v]))).into())))
    }))
}
fn __tcp_close(c: &V) {
    let id = __handle_id(c);
    __open(&__TCP).remove(&id);
    __open(&__LISTENERS).remove(&id);
    __open(&__UDP).remove(&id);
}

// ---- WebSocket ----
struct WsConn { stream: TcpStream, buf: Vec<u8> }
static __WS: Open<WsConn> = OnceLock::new();
fn __ws_read_exact(conn: &mut WsConn, n: usize) -> Result<Vec<u8>, String> {
    while conn.buf.len() < n {
        let mut tmp = [0u8; 8192];
        let got = conn.stream.read(&mut tmp).map_err(|e| e.to_string())?;
        if got == 0 { return Err("connection closed".to_string()); }
        conn.buf.extend_from_slice(&tmp[..got]);
    }
    let out: Vec<u8> = conn.buf.drain(..n).collect();
    Ok(out)
}
fn __ws_read_frame(conn: &mut WsConn) -> Result<Option<(u8, Vec<u8>)>, String> {
    let head = match __ws_read_exact(conn, 2) { Ok(h) => h, Err(_) => return Ok(None) };
    let opcode = head[0] & 0x0f;
    let masked = head[1] & 0x80 != 0;
    let mut len = (head[1] & 0x7f) as usize;
    if len == 126 {
        let b = __ws_read_exact(conn, 2)?;
        len = ((b[0] as usize) << 8) | b[1] as usize;
    } else if len == 127 {
        let b = __ws_read_exact(conn, 8)?;
        let mut v: u64 = 0;
        for x in &b { v = (v << 8) | *x as u64; }
        len = v as usize;
    }
    if len > __http_max_body() { return Err("the message is too long".to_string()); }
    let mask_key: Option<[u8; 4]> = if masked { let b = __ws_read_exact(conn, 4)?; Some([b[0], b[1], b[2], b[3]]) } else { None };
    let mut payload = __ws_read_exact(conn, len)?;
    if let Some(k) = mask_key {
        for i in 0..payload.len() { payload[i] ^= k[i % 4]; }
    }
    Ok(Some((opcode, payload)))
}
fn __ws_write_frame(conn: &mut WsConn, opcode: u8, payload: &[u8], mask: bool) -> Result<(), String> {
    let mut out: Vec<u8> = Vec::new();
    out.push(0x80 | opcode);
    let mask_bit: u8 = if mask { 0x80 } else { 0 };
    if payload.len() < 126 {
        out.push(mask_bit | payload.len() as u8);
    } else if payload.len() < 65536 {
        out.push(mask_bit | 126);
        out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        out.push(mask_bit | 127);
        out.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    if mask {
        let k = __random_bytes(4);
        out.extend_from_slice(&k);
        let masked: Vec<u8> = payload.iter().enumerate().map(|(i, b)| b ^ k[i % 4]).collect();
        out.extend_from_slice(&masked);
    } else {
        out.extend_from_slice(payload);
    }
    conn.stream.write_all(&out).and_then(|_| conn.stream.flush()).map_err(|e| e.to_string())
}
fn __ws_header_value(headers: &str, name: &str) -> String {
    for line in headers.split("\r\n") {
        if let Some(c) = line.find(':') {
            if line[..c].trim().eq_ignore_ascii_case(name) { return line[c + 1..].trim().to_string(); }
        }
    }
    String::new()
}
/// The head of a request or an answer, up to the empty line.
fn __ws_head(conn: &mut WsConn) -> Result<String, String> {
    let mut head = vec![];
    while !head.ends_with(b"\r\n\r\n") && !head.ends_with(b"\n\n") {
        if head.len() > 65536 { return Err("the head is too long".to_string()); }
        head.extend(__ws_read_exact(conn, 1)?);
    }
    Ok(String::from_utf8_lossy(&head).into_owned())
}
/// The next message; the server or the client (mask) answers pings meanwhile. None at the end.
fn __ws_message(conn: &mut WsConn, mask: bool) -> Result<Option<String>, String> {
    loop {
        match __ws_read_frame(conn)? {
            Some((1 | 2, data)) => return Ok(Some(String::from_utf8_lossy(&data).into_owned())),
            Some((8, data)) => { let _ = __ws_write_frame(conn, 8, &data, mask); return Ok(None); }
            Some((9, data)) => __ws_write_frame(conn, 10, &data, mask)?,
            Some(_) => {}
            None => return Ok(None),
        }
    }
}
fn __serve_ws(port: i64, handler: &V, line: i64) {
    let listener = __listen(port).unwrap_or_else(|e| __trap(&e, line));
    __out_write(&format!("hattele websocket listening on port {}\n", listener.local_addr().map_or(port, |a| a.port() as i64)));
    for stream in listener.incoming().flatten() { let _ = __ws_serve(WsConn { stream, buf: vec![] }, handler); }
}
fn __ws_serve(mut conn: WsConn, handler: &V) -> Result<(), String> {
    let key = __ws_header_value(&__ws_head(&mut conn)?, "sec-websocket-key");
    let answer = if key.is_empty() { "HTTP/1.1 400 Bad Request\r\ncontent-length: 26\r\nconnection: close\r\n\r\nwebsocket upgrade required".to_string() } else {
        let accept = __b64_encode(&__sha1(format!("{}258EAFA5-E914-47DA-95CA-C5AB0DC85B11", key).as_bytes()));
        format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n", accept)
    };
    conn.stream.write_all(answer.as_bytes()).map_err(|e| e.to_string())?;
    if key.is_empty() { return Ok(()); }
    while let Some(text) = __ws_message(&mut conn, false)? {
        let answer = match __guarded(1, || __ws_text(&__ready(__call_value(handler, &mut [V::Str(text)])))) { Ok(None) => continue, Ok(Some(text)) => text, Err(e) => format!("error: {}", e) };
        __ws_write_frame(&mut conn, 1, answer.as_bytes(), false)?;
    }
    Ok(())
}
/// What a handler returns, as the text of a message.
fn __ws_text(r: &V) -> Option<String> {
    Some(match r {
        V::Null => return None,
        V::Obj(o) if o.borrow().variant => __json_stringify(r),
        V::Obj(o) if o.borrow().name == "Response" => __disp(&__get_field(r, "body", 0)),
        _ => __disp(r),
    })
}
fn __ws_connect(url: &str) -> V { __future(__result(__ws_dial(url).map(|c| __keep(&__WS, "Ws", c)))) }
fn __ws_dial(url: &str) -> Result<WsConn, String> {
    __may("NET")?;
    let rest = url.strip_prefix("ws://").ok_or("ws_connect requires a ws:// URL (wss:// needs TLS, not supported in AOT)")?;
    let (place, path) = match rest.find('/') { Some(i) => rest.split_at(i), None => (rest, "/") };
    let (host, port) = match place.rsplit_once(':') { Some((h, p)) => (h, p.parse::<i64>().map_err(|_| format!("{} is not a port", __quote(p)))?), None => (place, 80) };
    if url.bytes().any(|b| b <= b' ') { return Err("the URL has a character that is not allowed".to_string()); }
    let mut conn = WsConn { stream: __dial(host, port)?, buf: vec![] };
    let key = __b64_encode(&__random_bytes(16));
    let head = format!("GET {} HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {}\r\nSec-WebSocket-Version: 13\r\n\r\n", path, place, key);
    conn.stream.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
    if __ws_head(&mut conn)?.starts_with("HTTP/1.1 101") { Ok(conn) } else { Err("websocket upgrade rejected".to_string()) }
}
fn __ws_send(c: &V, message: &str) -> V { __result(__with_open(&__WS, c, |c| __ws_write_frame(c, 1, message.as_bytes(), true)).map(|_| V::Null)) }
fn __ws_recv_async(c: &V) -> V { __future(__result(__with_open(&__WS, c, |c| __ws_message(c, true)?.ok_or("connection closed".to_string())).map(V::Str))) }
fn __ws_close(c: &V) { if let Some(mut c) = __open(&__WS).remove(&__handle_id(c)) { let _ = __ws_write_frame(&mut c, 8, &[], true); } }
