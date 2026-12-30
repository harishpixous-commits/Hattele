// ---- databases ----
/// A parameter as text, or None for NULL.
fn __param_text(v: &V) -> Option<String> {
    match v {
        V::Null => None,
        V::Int(_) | V::Float(_) | V::Bool(_) | V::Str(_) => Some(__disp(v)),
        V::Obj(o) if o.borrow().variant => match o.borrow().name.as_str() {
            "None" | "Null" => None,
            "Str" | "Num" | "Bool" | "Some" => __param_text(&__variant_arg0(v)),
            _ => Some(__json_stringify(v)),
        },
        _ => Some(__json_stringify(v)),
    }
}
/// The rows of a query and how many rows it has changed.
type Rows = Result<(Vec<V>, i64), String>;
fn __rows(r: Rows) -> V { __result(r.map(|r| __arrv(r.0))) }
fn __affected(r: Rows) -> V { __result(r.map(|r| V::Int(r.1))) }
static __PG: Open<TcpStream> = OnceLock::new();
static __MY: Open<TcpStream> = OnceLock::new();
fn __pg_query(c: &V, sql: &str) -> V { __rows(__with_open(&__PG, c, "pg_query", |s| __pg_query_inner(s, sql))) }
fn __pg_exec(c: &V, sql: &str) -> V { __affected(__with_open(&__PG, c, "pg_exec", |s| __pg_query_inner(s, sql))) }
fn __pg_query_p(c: &V, sql: &str, params: &Arr) -> V { __rows(__with_open(&__PG, c, "pg_query_p", |s| __pg_extended_query(s, sql, &params.borrow()))) }
fn __pg_exec_p(c: &V, sql: &str, params: &Arr) -> V { __affected(__with_open(&__PG, c, "pg_exec_p", |s| __pg_extended_query(s, sql, &params.borrow()))) }
fn __my_query(c: &V, sql: &str) -> V { __rows(__with_open(&__MY, c, "my_query", |s| __my_query_inner(s, sql))) }
fn __my_exec(c: &V, sql: &str) -> V { __affected(__with_open(&__MY, c, "my_exec", |s| __my_query_inner(s, sql))) }
fn __my_query_p(c: &V, sql: &str, params: &Arr) -> V { __rows(__my_interpolate(sql, &params.borrow()).and_then(|q| __with_open(&__MY, c, "my_query_p", |s| __my_query_inner(s, &q)))) }
fn __my_exec_p(c: &V, sql: &str, params: &Arr) -> V { __affected(__my_interpolate(sql, &params.borrow()).and_then(|q| __with_open(&__MY, c, "my_exec_p", |s| __my_query_inner(s, &q)))) }
/// Says goodbye and closes the connection.
fn __end(list: &'static Open<TcpStream>, c: &V, bye: &[u8]) { if let Some(mut s) = __open(list).remove(&__handle_id(c)) { let _ = s.write_all(bye); } }
fn __pg_close(c: &V) { __end(&__PG, c, &[b'X', 0, 0, 0, 4]) }
fn __my_close(c: &V) { __end(&__MY, c, &[1, 0, 0, 0, 1]) }
fn __pg_connect(s: &str) -> V { __result(__pg_open(&__db_params(s)).map(|c| __keep(&__PG, "Pg", c))) }
fn __my_connect(s: &str) -> V {
    let mut p = __db_params(s);
    if !p.has_port { p.port = 3306; }
    __result(__my_open(&p).map(|c| __keep(&__MY, "My", c)))
}

// ---- the protocol of PostgreSQL ----
struct DbParams { host: String, port: i64, user: String, password: String, database: String, has_port: bool, has_db: bool }
fn __db_params(s: &str) -> DbParams {
    let mut p = DbParams { host: "127.0.0.1".to_string(), port: 5432, user: "postgres".to_string(), password: String::new(), database: String::new(), has_port: false, has_db: false };
    for tok in s.split_whitespace() {
        if let Some(eq) = tok.find('=') {
            if eq == 0 { continue; }
            let (k, v) = (&tok[..eq], &tok[eq + 1..]);
            match k {
                "host" => p.host = v.to_string(),
                "user" => p.user = v.to_string(),
                "password" => p.password = v.to_string(),
                "port" => { p.port = v.parse().unwrap_or(5432); p.has_port = true; }
                "dbname" | "database" => { p.database = v.to_string(); p.has_db = true; }
                _ => {}
            }
        }
    }
    if p.database.is_empty() { p.database = p.user.clone(); }
    p
}
fn __pg_read_msg(stream: &mut TcpStream) -> Result<(u8, Vec<u8>), String> {
    let mut head = [0u8; 5];
    stream.read_exact(&mut head).map_err(|e| e.to_string())?;
    let len = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
    if len < 4 || len > 64 * 1024 * 1024 { return Err("invalid PostgreSQL message length".to_string()); }
    let mut payload = vec![0u8; len - 4];
    stream.read_exact(&mut payload).map_err(|e| e.to_string())?;
    Ok((head[0], payload))
}
fn __pg_send_msg(stream: &mut TcpStream, ty: u8, payload: &[u8]) -> Result<(), String> {
    let mut out: Vec<u8> = Vec::with_capacity(payload.len() + 5);
    out.push(ty);
    out.extend_from_slice(&((payload.len() + 4) as u32).to_be_bytes());
    out.extend_from_slice(payload);
    stream.write_all(&out).and_then(|_| stream.flush()).map_err(|e| e.to_string())
}
fn __pg_cstr(s: &str) -> Vec<u8> { let mut v = s.as_bytes().to_vec(); v.push(0); v }
fn __pg_err_text(payload: &[u8]) -> String {
    let mut msg = String::new();
    let mut i = 0usize;
    while i < payload.len() && payload[i] != 0 {
        let code = payload[i];
        let end = payload[i + 1..].iter().position(|b| *b == 0).map(|p| i + 1 + p).unwrap_or(payload.len());
        if code == b'M' && msg.is_empty() { msg = String::from_utf8_lossy(&payload[i + 1..end]).to_string(); }
        i = end + 1;
    }
    if msg.is_empty() { "PostgreSQL error".to_string() } else { msg }
}
fn __pg_open(p: &DbParams) -> Result<TcpStream, String> {
    let mut stream = __dial(&p.host, p.port)?;
    let mut params: Vec<u8> = Vec::new();
    params.extend(__pg_cstr("user"));
    params.extend(__pg_cstr(&p.user));
    params.extend(__pg_cstr("database"));
    params.extend(__pg_cstr(&p.database));
    params.push(0);
    let mut body: Vec<u8> = Vec::new();
    body.extend_from_slice(&((params.len() + 8) as u32).to_be_bytes());
    body.extend_from_slice(&196608u32.to_be_bytes());
    body.extend_from_slice(&params);
    stream.write_all(&body).map_err(|e| e.to_string())?;
    let mut client_nonce = String::new();
    let mut client_first_bare = String::new();
    let mut auth_message = String::new();
    let mut salted: Option<[u8; 32]> = None;
    loop {
        let (ty, payload) = __pg_read_msg(&mut stream)?;
        if ty == b'R' {
            let code = i32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
            match code {
                0 => {}
                3 => { __pg_send_msg(&mut stream, b'p', &__pg_cstr(&p.password))?; }
                5 => {
                    let salt = &payload[4..8];
                    let inner = __hex(&__md5(format!("{}{}", p.password, p.user).as_bytes()));
                    let mut outer_in = inner.as_bytes().to_vec();
                    outer_in.extend_from_slice(salt);
                    __pg_send_msg(&mut stream, b'p', &__pg_cstr(&format!("md5{}", __hex(&__md5(&outer_in)))))?;
                }
                10 => {
                    client_nonce = __b64_encode(&__random_bytes(18));
                    let esc_user = p.user.replace('=', "=3D").replace(',', "=2C");
                    client_first_bare = format!("n={},r={}", esc_user, client_nonce);
                    let gs2 = format!("n,,{}", client_first_bare);
                    let mut pl = __pg_cstr("SCRAM-SHA-256");
                    pl.extend_from_slice(&(gs2.len() as i32).to_be_bytes());
                    pl.extend_from_slice(gs2.as_bytes());
                    __pg_send_msg(&mut stream, b'p', &pl)?;
                }
                11 => {
                    let server_first = String::from_utf8_lossy(&payload[4..]).to_string();
                    let mut combined = String::new();
                    let mut salt_b64 = String::new();
                    let mut iter: i64 = 4096;
                    for kv in server_first.split(',') {
                        if let Some(eq) = kv.find('=') {
                            match &kv[..eq] {
                                "r" => combined = kv[eq + 1..].to_string(),
                                "s" => salt_b64 = kv[eq + 1..].to_string(),
                                "i" => iter = kv[eq + 1..].parse().unwrap_or(4096),
                                _ => {}
                            }
                        }
                    }
                    if !combined.starts_with(&client_nonce) { return Err("SCRAM server nonce mismatch".to_string()); }
                    let salt = __b64_decode(&salt_b64).unwrap_or_default();
                    let salted_pw = __pbkdf2_sha256(p.password.as_bytes(), &salt, iter);
                    salted = Some(salted_pw);
                    let client_key = __hmac_sha256(&salted_pw, b"Client Key");
                    let stored_key = __sha256(&client_key);
                    let client_final_no_proof = format!("c=biws,r={}", combined);
                    auth_message = format!("{},{},{}", client_first_bare, server_first, client_final_no_proof);
                    let client_sig = __hmac_sha256(&stored_key, auth_message.as_bytes());
                    let mut proof = [0u8; 32];
                    for i in 0..32 { proof[i] = client_key[i] ^ client_sig[i]; }
                    __pg_send_msg(&mut stream, b'p', format!("{},p={}", client_final_no_proof, __b64_encode(&proof)).as_bytes())?;
                }
                12 => {
                    let salted_pw = match salted { Some(s) => s, None => return Err("SCRAM state error".to_string()) };
                    let server_final = String::from_utf8_lossy(&payload[4..]).to_string();
                    let mut vsig = String::new();
                    let mut ebind = String::new();
                    for kv in server_final.split(',') {
                        if let Some(eq) = kv.find('=') {
                            if &kv[..eq] == "v" { vsig = kv[eq + 1..].to_string(); }
                            if &kv[..eq] == "e" { ebind = kv[eq + 1..].to_string(); }
                        }
                    }
                    if !ebind.is_empty() { return Err(format!("SCRAM authentication failed: {}", ebind)); }
                    let server_key = __hmac_sha256(&salted_pw, b"Server Key");
                    let expected = __b64_encode(&__hmac_sha256(&server_key, auth_message.as_bytes()));
                    if vsig != expected { return Err("SCRAM server signature mismatch".to_string()); }
                }
                _ => return Err(format!("unsupported PostgreSQL authentication method {}", code)),
            }
        } else if ty == b'E' {
            let text = __pg_err_text(&payload);
            loop { let (t2, _) = __pg_read_msg(&mut stream)?; if t2 == b'Z' { break; } }
            return Err(text);
        } else if ty == b'Z' {
            return Ok(stream);
        }
    }
}
fn __pg_collect_results(stream: &mut TcpStream) -> Rows {
    let mut fields: Vec<String> = Vec::new();
    let mut rows: Vec<V> = Vec::new();
    let mut affected: i64 = 0;
    let mut err_text = String::new();
    loop {
        let (ty, payload) = __pg_read_msg(stream)?;
        match ty {
            b'T' => {
                let n = i16::from_be_bytes([payload[0], payload[1]]) as usize;
                let mut off = 2usize;
                fields = Vec::new();
                for _ in 0..n {
                    let end = payload[off..].iter().position(|b| *b == 0).map(|p| off + p).unwrap_or(payload.len());
                    fields.push(String::from_utf8_lossy(&payload[off..end]).to_string());
                    off = end + 1 + 18;
                }
            }
            b'D' => {
                let n = i16::from_be_bytes([payload[0], payload[1]]) as usize;
                let mut off = 2usize;
                let row = __map_new();
                for i in 0..n {
                    let len = i32::from_be_bytes([payload[off], payload[off + 1], payload[off + 2], payload[off + 3]]);
                    off += 4;
                    let fname = fields.get(i).cloned().unwrap_or_else(|| format!("col{}", i));
                    if len < 0 {
                        __map_insert(&row, V::Str(fname), __variant("Null", vec![]));
                    } else {
                        __map_insert(&row, V::Str(fname), __variant("Str", vec![V::Str(String::from_utf8_lossy(&payload[off..off + len as usize]).to_string())]));
                        off += len as usize;
                    }
                }
                rows.push(row);
            }
            b'C' => {
                let tag = String::from_utf8_lossy(&payload).to_string();
                let tag = tag.trim_matches('\0');
                if let Some(last) = tag.split_whitespace().last() { affected = last.parse().unwrap_or(0); }
            }
            b'E' => { err_text = __pg_err_text(&payload); }
            b'Z' => break,
            _ => {}
        }
    }
    if !err_text.is_empty() { return Err(err_text); }
    Ok((rows, affected))
}
fn __pg_query_inner(stream: &mut TcpStream, sql: &str) -> Rows {
    __pg_send_msg(stream, b'Q', &__pg_cstr(sql))?;
    __pg_collect_results(stream)
}
fn __pg_extended_query(stream: &mut TcpStream, sql: &str, params: &[V]) -> Rows {
    let mut parse: Vec<u8> = Vec::new();
    parse.extend_from_slice(&__pg_cstr(""));
    parse.extend_from_slice(&__pg_cstr(sql));
    parse.extend_from_slice(&0i16.to_be_bytes());
    __pg_send_msg(stream, b'P', &parse)?;
    let mut bind: Vec<u8> = Vec::new();
    bind.extend_from_slice(&__pg_cstr(""));
    bind.extend_from_slice(&__pg_cstr(""));
    bind.extend_from_slice(&0i16.to_be_bytes());
    bind.extend_from_slice(&(params.len() as i16).to_be_bytes());
    for v in params {
        match __param_text(v) {
            None => bind.extend_from_slice(&(-1i32).to_be_bytes()),
            Some(t) => { let bytes = t.as_bytes(); bind.extend_from_slice(&(bytes.len() as i32).to_be_bytes()); bind.extend_from_slice(bytes); }
        }
    }
    bind.extend_from_slice(&0i16.to_be_bytes());
    __pg_send_msg(stream, b'B', &bind)?;
    let mut desc: Vec<u8> = vec![b'P'];
    desc.extend_from_slice(&__pg_cstr(""));
    __pg_send_msg(stream, b'D', &desc)?;
    let mut exec: Vec<u8> = Vec::new();
    exec.extend_from_slice(&__pg_cstr(""));
    exec.extend_from_slice(&0i32.to_be_bytes());
    __pg_send_msg(stream, b'E', &exec)?;
    __pg_send_msg(stream, b'S', &[])?;
    __pg_collect_results(stream)
}

// ---- the protocol of MySQL ----
fn __my_read_packet(stream: &mut TcpStream) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::new();
    loop {
        let mut head = [0u8; 4];
        stream.read_exact(&mut head).map_err(|e| e.to_string())?;
        let len = (head[0] as usize) | ((head[1] as usize) << 8) | ((head[2] as usize) << 16);
        let mut payload = vec![0u8; len];
        stream.read_exact(&mut payload).map_err(|e| e.to_string())?;
        out.extend_from_slice(&payload);
        if len < 0xffffff { break; }
    }
    Ok(out)
}
fn __my_send_packet(stream: &mut TcpStream, seq: u8, payload: &[u8]) -> Result<(), String> {
    let mut out: Vec<u8> = Vec::with_capacity(payload.len() + 4);
    out.push((payload.len() & 0xff) as u8);
    out.push(((payload.len() >> 8) & 0xff) as u8);
    out.push(((payload.len() >> 16) & 0xff) as u8);
    out.push(seq);
    out.extend_from_slice(payload);
    stream.write_all(&out).and_then(|_| stream.flush()).map_err(|e| e.to_string())
}
fn __my_err_text(payload: &[u8]) -> String {
    if payload.len() >= 3 {
        let code = (payload[1] as u16) | ((payload[2] as u16) << 8);
        let msg = if payload.len() > 9 { String::from_utf8_lossy(&payload[9..]).to_string() } else { String::new() };
        return format!("MySQL error {}: {}", code, msg);
    }
    "MySQL error".to_string()
}
fn __my_token(plugin: &str, password: &str, scramble: &[u8]) -> Vec<u8> {
    if password.is_empty() { return Vec::new(); }
    let xorv = |a: &[u8], b: &[u8]| -> Vec<u8> { a.iter().enumerate().map(|(i, x)| x ^ b[i % b.len()]).collect() };
    if plugin == "caching_sha2_password" {
        let s1 = __sha256(password.as_bytes());
        let s2 = __sha256(&s1);
        let mut s3in: Vec<u8> = s2.to_vec();
        s3in.extend_from_slice(scramble);
        let s3 = __sha256(&s3in);
        return xorv(&s1, &s3);
    }
    let s1 = __sha1(password.as_bytes());
    let s2 = __sha1(&s1);
    let mut s3in: Vec<u8> = scramble.to_vec();
    s3in.extend_from_slice(&s2);
    let s3 = __sha1(&s3in);
    xorv(&s1, &s3)
}
fn __lenenc_u64(b: &[u8], off: &mut usize) -> Option<u64> {
    if *off >= b.len() { return None; }
    let first = b[*off];
    if first < 0xfb { *off += 1; return Some(first as u64); }
    if first == 0xfb { *off += 1; return None; }
    if first == 0xfc { let v = (b[*off + 1] as u64) | ((b[*off + 2] as u64) << 8); *off += 3; return Some(v); }
    if first == 0xfd { let v = (b[*off + 1] as u64) | ((b[*off + 2] as u64) << 8) | ((b[*off + 3] as u64) << 16); *off += 4; return Some(v); }
    let mut v: u64 = 0;
    for i in 0..8 { v |= (b[*off + 1 + i] as u64) << (8 * i); }
    *off += 9;
    Some(v)
}
fn __lenenc_str(b: &[u8], off: &mut usize) -> Option<String> {
    if *off >= b.len() { return None; }
    if b[*off] == 0xfb { *off += 1; return None; }
    let len = __lenenc_u64(b, off)? as usize;
    if *off + len > b.len() { return None; }
    let s = String::from_utf8_lossy(&b[*off..*off + len]).to_string();
    *off += len;
    Some(s)
}
fn __lenenc_count(b: &[u8]) -> usize {
    let mut off = 0usize;
    __lenenc_u64(b, &mut off).unwrap_or(0) as usize
}
fn __lenenc_bytes(v: usize) -> Vec<u8> {
    if v < 251 { return vec![v as u8]; }
    if v < 65536 { return vec![0xfc, (v & 0xff) as u8, ((v >> 8) & 0xff) as u8]; }
    if v < 16777216 { return vec![0xfd, (v & 0xff) as u8, ((v >> 8) & 0xff) as u8, ((v >> 16) & 0xff) as u8]; }
    let mut out = vec![0xfe];
    out.extend_from_slice(&(v as u64).to_le_bytes());
    out
}
fn __my_open(p: &DbParams) -> Result<TcpStream, String> {
    let mut stream = __dial(&p.host, p.port)?;
    let greeting = __my_read_packet(&mut stream)?;
    if !greeting.is_empty() && greeting[0] == 0xff { return Err(__my_err_text(&greeting)); }
    let mut off = 1usize;
    let nul = greeting[off..].iter().position(|b| *b == 0).map(|x| off + x).unwrap_or(greeting.len());
    off = nul + 1 + 4;
    if off + 8 > greeting.len() { return Err("malformed MySQL greeting".to_string()); }
    let part1: Vec<u8> = greeting[off..off + 8].to_vec();
    off += 8 + 1 + 2 + 1 + 2 + 2;
    let auth_len = greeting[off] as usize;
    off += 1 + 10;
    let part2len = std::cmp::max(13, auth_len.saturating_sub(8));
    let part2raw: Vec<u8> = greeting[off..off + part2len.min(greeting.len().saturating_sub(off))].to_vec();
    off += part2len;
    let mut plugin = "mysql_native_password".to_string();
    if off < greeting.len() {
        let end = greeting[off..].iter().position(|b| *b == 0).map(|x| off + x).unwrap_or(greeting.len());
        let pn = String::from_utf8_lossy(&greeting[off..end]).to_string();
        if !pn.is_empty() { plugin = pn; }
    }
    let part2trim: Vec<u8> = match part2raw.iter().position(|b| *b == 0) { Some(z) => part2raw[..z].to_vec(), None => part2raw };
    let mut scramble: Vec<u8> = part1;
    scramble.extend_from_slice(&part2trim);
    let do_login = |stream: &mut TcpStream, plugin_name: &str, scr: &[u8], seq: u8| -> Result<Vec<u8>, String> {
        let token = __my_token(plugin_name, &p.password, scr);
        let flags: u32 = 0x0200 | 0x8000 | 0x00080000 | if p.has_db { 0x0008 } else { 0 };
        let mut payload: Vec<u8> = Vec::new();
        payload.extend_from_slice(&flags.to_le_bytes());
        payload.extend_from_slice(&(1024 * 1024u32).to_le_bytes());
        payload.push(33);
        payload.extend_from_slice(&[0u8; 23]);
        payload.extend_from_slice(&__pg_cstr(&p.user));
        payload.extend_from_slice(&__lenenc_bytes(token.len()));
        payload.extend_from_slice(&token);
        if p.has_db { payload.extend_from_slice(&__pg_cstr(&p.database)); }
        payload.extend_from_slice(&__pg_cstr(plugin_name));
        __my_send_packet(stream, seq, &payload)?;
        __my_read_packet(stream)
    };
    let mut resp = do_login(&mut stream, &plugin.clone(), &scramble, 1)?;
    let mut seq: u8 = 2;
    loop {
        if resp.is_empty() { return Err("empty MySQL handshake response".to_string()); }
        match resp[0] {
            0x00 => return Ok(stream),
            0xff => return Err(__my_err_text(&resp)),
            0xfe => {
                let end = resp[1..].iter().position(|b| *b == 0).map(|x| x + 1).unwrap_or(resp.len());
                let new_plugin = String::from_utf8_lossy(&resp[1..end]).to_string();
                let pname = if new_plugin.is_empty() { "mysql_native_password".to_string() } else { new_plugin };
                let mut data: Vec<u8> = resp[end + 1..].to_vec();
                if let Some(z) = data.iter().position(|b| *b == 0) { data.truncate(z); }
                scramble = data.clone();
                let token = __my_token(&pname, &p.password, &data);
                let mut payload = __lenenc_bytes(token.len());
                payload.extend_from_slice(&token);
                __my_send_packet(&mut stream, seq, &payload)?;
                seq = seq.wrapping_add(1);
                resp = __my_read_packet(&mut stream)?;
            }
            0x01 if resp.len() > 1 && resp[1] == 3 => {
                resp = __my_read_packet(&mut stream)?;
                seq = seq.wrapping_add(1);
            }
            0x01 if resp.len() > 1 && resp[1] == 4 => {
                __my_send_packet(&mut stream, seq, &[0x02u8])?;
                seq = seq.wrapping_add(1);
                let key_pkt = __my_read_packet(&mut stream)?;
                if key_pkt.is_empty() || key_pkt[0] == 0xff { return Err(__my_err_text(&key_pkt)); }
                let pem = String::from_utf8_lossy(&key_pkt[1..]).to_string();
                let encrypted = __my_rsa_token(&p.password, &scramble, &pem)?;
                __my_send_packet(&mut stream, seq, &encrypted)?;
                seq = seq.wrapping_add(1);
                resp = __my_read_packet(&mut stream)?;
            }
            _ => return Err("unexpected MySQL handshake response".to_string()),
        }
    }
}
fn __my_query_inner(stream: &mut TcpStream, sql: &str) -> Rows {
    let mut payload = vec![0x03u8];
    payload.extend_from_slice(sql.as_bytes());
    __my_send_packet(stream, 0, &payload)?;
    let pkt = __my_read_packet(stream)?;
    if pkt.is_empty() { return Err("empty MySQL response".to_string()); }
    if pkt[0] == 0xff { return Err(__my_err_text(&pkt)); }
    if pkt[0] == 0x00 {
        let mut off = 1usize;
        let affected = __lenenc_u64(&pkt, &mut off).unwrap_or(0) as i64;
        return Ok((Vec::new(), affected));
    }
    let col_count = __lenenc_count(&pkt);
    let mut fields: Vec<String> = Vec::new();
    for _ in 0..col_count {
        let def = __my_read_packet(stream)?;
        let mut off = 0usize;
        let mut name = String::new();
        for f in 0..6 {
            match __lenenc_str(&def, &mut off) {
                Some(v) => { if f == 4 { name = v; } }
                None => { off = def.len(); }
            }
        }
        fields.push(name);
    }
    let term = __my_read_packet(stream)?;
    if !term.is_empty() && term[0] == 0xff { return Err(__my_err_text(&term)); }
    let mut rows: Vec<V> = Vec::new();
    loop {
        let pkt = __my_read_packet(stream)?;
        if pkt.is_empty() { break; }
        if pkt[0] == 0xff { return Err(__my_err_text(&pkt)); }
        if pkt[0] == 0xfe && pkt.len() < 9 { break; }
        let mut off = 0usize;
        let row = __map_new();
        for c in 0..col_count {
            let fname = fields.get(c).cloned().unwrap_or_else(|| format!("col{}", c));
            match __lenenc_str(&pkt, &mut off) {
                Some(v) => { __map_insert(&row, V::Str(fname), __variant("Str", vec![V::Str(v)])); }
                None => { __map_insert(&row, V::Str(fname), __variant("Null", vec![])); }
            }
        }
        rows.push(row);
    }
    let n = rows.len() as i64;
    Ok((rows, n))
}
fn __my_escape_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for ch in s.chars() {
        match ch {
            '\0' => out.push_str("\\0"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '"' => out.push_str("\\\""),
            '\u{1a}' => out.push_str("\\Z"),
            _ => out.push(ch),
        }
    }
    out
}
fn __my_rsa_token(password: &str, scramble: &[u8], pem: &str) -> Result<Vec<u8>, String> {
    let (n, e, k) = __parse_rsa_pem(pem)?;
    let mut pw: Vec<u8> = password.as_bytes().to_vec();
    pw.push(0);
    let msg: Vec<u8> = pw.iter().enumerate().map(|(i, &b)| {
        let s = if scramble.is_empty() { 0 } else { scramble[i % scramble.len()] };
        b ^ s
    }).collect();
    if k < msg.len() + 11 { return Err("password too long for RSA public key".to_string()); }
    let ps_len = k - msg.len() - 3;
    let mut padded = vec![0u8; k];
    padded[1] = 0x02;
    let mut filled = 0usize;
    while filled < ps_len {
        let rnd = __random_bytes(ps_len - filled + 8);
        for &b in &rnd {
            if b != 0 && filled < ps_len { padded[2 + filled] = b; filled += 1; }
        }
    }
    padded[2 + ps_len] = 0;
    padded[3 + ps_len..].copy_from_slice(&msg);
    let encrypted = __bn_pow_mod(&padded, &e, &n);
    let mut out = vec![0u8; k];
    let src = if encrypted.len() < k { &encrypted[..] } else { &encrypted[encrypted.len() - k..] };
    let start = k - src.len();
    out[start..].copy_from_slice(src);
    Ok(out)
}
/// A parameter as it stands in the text of a MySQL query.
fn __my_param_literal(v: &V) -> String {
    match v {
        V::Bool(b) => (*b as i64).to_string(),
        V::Obj(o) if o.borrow().variant && ["Str", "Num", "Bool", "Some"].contains(&o.borrow().name.as_str()) => __my_param_literal(&__variant_arg0(v)),
        _ => match __param_text(v) { None => "NULL".to_string(), Some(t) => if __is_num(v) { t } else { format!("'{}'", __my_escape_string(&t)) } },
    }
}
/// A MySQL query with its parameters in place of the "?" that stand outside of quotes.
fn __my_interpolate(sql: &str, params: &[V]) -> Result<String, String> {
    let (mut out, mut n, mut quote) = (String::new(), 0, None);
    let mut chars = sql.chars().peekable();
    while let Some(c) = chars.next() {
        if let Some(q) = quote {
            out.push(c);
            if c == '\\' && q != '`' { out.extend(chars.next()); }
            else if c == q { if q != '`' && chars.peek() == Some(&q) { out.extend(chars.next()); } else { quote = None; } }
        } else if c == '?' {
            out.push_str(&__my_param_literal(params.get(n).ok_or("my_query_p: not enough parameters for placeholders")?));
            n += 1;
        } else {
            if matches!(c, '\'' | '"' | '`') { quote = Some(c); }
            out.push(c);
        }
    }
    if n != params.len() { return Err(format!("my_query_p: {} parameter(s) supplied but {} placeholder(s) used", params.len(), n)); }
    Ok(out)
}
