// ---- hashes ----
fn __md5(data: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
    let mut a0: u32 = 0x67452301;
    let mut b0: u32 = 0xefcdab89;
    let mut c0: u32 = 0x98badcfe;
    let mut d0: u32 = 0x10325476;
    let bitlen = (data.len() as u64).wrapping_mul(8);
    let mut msg: Vec<u8> = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 { msg.push(0); }
    msg.extend_from_slice(&bitlen.to_le_bytes());
    for chunk in msg.chunks(64) {
        let mut m = [0u32; 16];
        for i in 0..16 { m[i] = u32::from_le_bytes([chunk[i*4], chunk[i*4+1], chunk[i*4+2], chunk[i*4+3]]); }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let k = (__num_sin(i as f64 + 1.0).abs() * 4294967296.0) as u32;
            let (f, g) = match i / 16 {
                0 => ((b & c) | (!b & d), i),
                1 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                2 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let tmp = f.wrapping_add(a).wrapping_add(k).wrapping_add(m[g]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(tmp.rotate_left(S[i]));
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
}
fn __sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let bitlen = (data.len() as u64).wrapping_mul(8);
    let mut msg: Vec<u8> = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 { msg.push(0); }
    msg.extend_from_slice(&bitlen.to_be_bytes());
    for chunk in msg.chunks(64) {
        let mut w = [0u32; 80];
        for i in 0..16 { w[i] = u32::from_be_bytes([chunk[i*4], chunk[i*4+1], chunk[i*4+2], chunk[i*4+3]]); }
        for i in 16..80 { w[i] = (w[i-3] ^ w[i-8] ^ w[i-14] ^ w[i-16]).rotate_left(1); }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for i in 0..80 {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let tmp = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(w[i]);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = tmp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for i in 0..5 { out[i*4..i*4+4].copy_from_slice(&h[i].to_be_bytes()); }
    out
}
const SHA256_K: [u32; 64] = [
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
];
fn __sha256_block(h: &mut [u32; 8], block: &[u8]) {
    let mut w = [0u32; 64];
    for (x, b) in w.iter_mut().zip(block.chunks_exact(4)) { *x = u32::from_be_bytes([b[0], b[1], b[2], b[3]]); }
    for i in 16..64 {
        let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
        let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
    }
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut z] = *h;
    for i in 0..64 {
        let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let t1 = z.wrapping_add(s1).wrapping_add((e & f) ^ (!e & g)).wrapping_add(SHA256_K[i]).wrapping_add(w[i]);
        let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let t2 = s0.wrapping_add((a & b) ^ (a & c) ^ (b & c));
        (z, g, f, e, d, c, b, a) = (g, f, e, d.wrapping_add(t1), c, b, a, t1.wrapping_add(t2));
    }
    for (x, y) in h.iter_mut().zip([a, b, c, d, e, f, g, z]) { *x = x.wrapping_add(y); }
}
/// The hash of `before` bytes that led to the state h and of the data behind them.
fn __sha256_on(mut h: [u32; 8], before: usize, data: &[u8]) -> [u8; 32] {
    let blocks = data.chunks_exact(64);
    let rest = blocks.remainder();
    for b in blocks { __sha256_block(&mut h, b); }
    let mut end = [0u8; 128];
    let n = if rest.len() < 56 { 64 } else { 128 };
    end[..rest.len()].copy_from_slice(rest);
    end[rest.len()] = 0x80;
    end[n - 8..n].copy_from_slice(&((before + data.len()) as u64 * 8).to_be_bytes());
    for b in end[..n].chunks_exact(64) { __sha256_block(&mut h, b); }
    let mut out = [0u8; 32];
    for (o, x) in out.chunks_exact_mut(4).zip(h) { o.copy_from_slice(&x.to_be_bytes()); }
    out
}
const SHA256_START: [u32; 8] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
fn __sha256(data: &[u8]) -> [u8; 32] { __sha256_on(SHA256_START, 0, data) }
/// The states of the inner and the outer hash behind the key: the same for every message.
fn __hmac_key(key: &[u8]) -> [[u32; 8]; 2] {
    let mut block = [0u8; 64];
    if key.len() > 64 { block[..32].copy_from_slice(&__sha256(key)); } else { block[..key.len()].copy_from_slice(key); }
    [0x36, 0x5c].map(|pad| { let mut h = SHA256_START; __sha256_block(&mut h, &block.map(|b| b ^ pad)); h })
}
fn __hmac_with(key: &[[u32; 8]; 2], message: &[u8]) -> [u8; 32] { __sha256_on(key[1], 64, &__sha256_on(key[0], 64, message)) }
fn __hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] { __hmac_with(&__hmac_key(key), message) }
fn __pbkdf2_sha256(password: &[u8], salt: &[u8], rounds: i64) -> [u8; 32] {
    let key = __hmac_key(password);
    let mut u = __hmac_with(&key, &[salt, &[0, 0, 0, 1]].concat());
    let mut out = u;
    for _ in 1..rounds {
        u = __hmac_with(&key, &u);
        for (o, x) in out.iter_mut().zip(u) { *o ^= x; }
    }
    out
}
fn __b64_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        out.push(T[(b[0] >> 2) as usize] as char);
        out.push(T[(((b[0] & 3) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 { T[(((b[1] & 15) << 2) | (b[2] >> 6)) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[(b[2] & 63) as usize] as char } else { '=' });
    }
    out
}
fn __hex(bytes: &[u8]) -> String {
    let mut s = String::new();
    for b in bytes { s.push_str(&format!("{:02x}", b)); }
    s
}

// ---- cryptography ----
fn __sha256_hex(s: &str) -> String { __hex(&__sha256(s.as_bytes())) }
fn __hmac_sha256_hex(key: &str, message: &str) -> String { __hex(&__hmac_sha256(key.as_bytes(), message.as_bytes())) }
fn __pbkdf2_hex(password: &str, salt: &str, rounds: i64) -> String { __hex(&__pbkdf2_sha256(password.as_bytes(), salt.as_bytes(), rounds)) }
/// Takes the same time wherever the two differ.
fn __same_bytes(a: &[u8], b: &[u8]) -> bool { a.len() == b.len() && std::hint::black_box(a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y))) == 0 }
fn __secure_compare(a: &str, b: &str) -> bool { __same_bytes(a.as_bytes(), b.as_bytes()) }
/// Bytes from the random source of the system; without one the program stops.
fn __random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    if !__fill_random(&mut buf) { __trap("secure random generation failed", 0); }
    buf
}
#[cfg(windows)]
fn __fill_random(buf: &mut [u8]) -> bool {
    #[link(name = "bcrypt")]
    extern "C" { fn BCryptGenRandom(alg: *mut u8, buf: *mut u8, len: u32, flags: u32) -> i32; }
    buf.chunks_mut(1 << 30).all(|part| unsafe { BCryptGenRandom(std::ptr::null_mut(), part.as_mut_ptr(), part.len() as u32, 2) } == 0)
}
#[cfg(unix)]
fn __fill_random(buf: &mut [u8]) -> bool { std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(buf)).is_ok() }
#[cfg(target_os = "wasi")]
fn __fill_random(buf: &mut [u8]) -> bool {
    #[link(wasm_import_module = "wasi_snapshot_preview1")]
    extern "C" { fn random_get(buf: *mut u8, len: usize) -> i32; }
    buf.chunks_mut(1 << 16).all(|part| unsafe { random_get(part.as_mut_ptr(), part.len()) } == 0)
}
#[cfg(not(any(windows, unix, target_os = "wasi")))]
fn __fill_random(_buf: &mut [u8]) -> bool { false }
fn __crypto_random_hex(n: i64) -> String { __hex(&__random_bytes(n.max(0) as usize)) }
fn __keygen_hex() -> String { __crypto_random_hex(32) }
fn __random_i64(n: i64, line: i64) -> i64 {
    if n <= 0 { __trap("random_i64() expects a positive integer bound", line); }
    (__random_bytes(16).iter().fold(0u128, |x, b| (x << 8) | *b as u128) % n as u128) as i64
}
fn __password_hash(password: &str) -> String {
    let (salt, rounds) = (__random_bytes(16), 210000);
    format!("pbkdf2${}${}${}", rounds, __b64_encode(&salt), __b64_encode(&__pbkdf2_sha256(password.as_bytes(), &salt, rounds)))
}
fn __password_verify(password: &str, stored: &str) -> bool {
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() != 4 || parts[0] != "pbkdf2" { return false; }
    let rounds = if parts[1].bytes().all(|b| b.is_ascii_digit()) && parts[1].len() < 10 { parts[1].parse::<i64>().unwrap_or(0) } else { 0 };
    match (__b64_decode(parts[2]), __b64_decode(parts[3])) {
        (Some(salt), Some(hash)) if rounds > 0 && hash.len() == 32 => __same_bytes(&__pbkdf2_sha256(password.as_bytes(), &salt, rounds), &hash),
        _ => false,
    }
}
/// One-time signatures of Lamport: 512 secrets of 32 bytes, two for each bit of a hash.
fn __pq_key(b64: &str) -> Result<Vec<u8>, String> {
    let key = __b64_decode(b64).ok_or("invalid Lamport private key")?;
    if key.len() == 512 * 32 { Ok(key) } else { Err("invalid Lamport private key length".to_string()) }
}
/// The place in a key that belongs to bit i of a hash.
fn __pq_place(hash: &[u8; 32], i: usize) -> usize { (i * 2 + ((hash[i >> 3] >> (7 - (i & 7))) & 1) as usize) * 32 }
fn __pq_keygen(seed: &str) -> V {
    let hex = |i: usize| seed.get(i..i + 2).and_then(|h| u8::from_str_radix(h, 16).ok());
    if seed.len() != 64 || !seed.bytes().all(|b| b.is_ascii_hexdigit()) { return __result_err("pq_keygen seed must be 32 bytes (64 hex chars), such as keygen_hex() gives"); }
    let seed: Vec<u8> = (0..64).step_by(2).filter_map(hex).collect();
    __result_ok(V::Str(__b64_encode(&(0..512u32).flat_map(|i| __sha256(&[&seed[..], &i.to_be_bytes()].concat())).collect::<Vec<u8>>())))
}
fn __pq_public(key: &str) -> V { __result(__pq_key(key).map(|k| V::Str(__b64_encode(&k.chunks(32).flat_map(__sha256).collect::<Vec<u8>>())))) }
fn __pq_sign(key: &str, message: &str) -> V {
    let hash = __sha256(message.as_bytes());
    __result(__pq_key(key).map(|k| V::Str(__b64_encode(&(0..256).flat_map(|i| k[__pq_place(&hash, i)..][..32].to_vec()).collect::<Vec<u8>>()))))
}
fn __pq_verify(public: &str, message: &str, signature: &str) -> bool {
    let hash = __sha256(message.as_bytes());
    match (__b64_decode(public), __b64_decode(signature)) {
        (Some(p), Some(s)) if p.len() == 512 * 32 && s.len() == 256 * 32 => (0..256).all(|i| __same_bytes(&__sha256(&s[i * 32..][..32]), &p[__pq_place(&hash, i)..][..32])),
        _ => false,
    }
}
fn __aes_gcm_encrypt(_key: &str, _text: &str) -> V { __result_err("aes_gcm unavailable in AOT backend - use --native (JS) backend") }
fn __aes_gcm_decrypt(key: &str, data: &str) -> V { __aes_gcm_encrypt(key, data) }
// What native programs do not have.
fn __no_sqlite(name: &str, line: i64) -> V { __trap(&format!("{} unavailable in AOT backend - use --native (JS) backend (synchronous SQLite)", name), line) }
fn __unavailable(name: &str, line: i64) -> V { __trap(&format!("{} unavailable in AOT backend - use the --native (JS) backend", name), line) }

// ---- large integers (base 256, the highest byte first) for RSA ----
fn __bn_trim(v: &[u8]) -> Vec<u8> {
    let mut i = 0usize;
    while i + 1 < v.len() && v[i] == 0 { i += 1; }
    v[i..].to_vec()
}
fn __bn_cmp(a: &[u8], b: &[u8]) -> i32 {
    let a = __bn_trim(a); let b = __bn_trim(b);
    if a.len() != b.len() { return if a.len() < b.len() { -1 } else { 1 }; }
    for i in 0..a.len() { if a[i] != b[i] { return if a[i] < b[i] { -1 } else { 1 }; } }
    0
}
fn __bn_add(a: &[u8], b: &[u8]) -> Vec<u8> {
    let n = std::cmp::max(a.len(), b.len());
    let mut out = vec![0u8; n + 1];
    let mut carry: u16 = 0;
    for i in 0..n {
        let av = if i < a.len() { a[a.len() - 1 - i] as u16 } else { 0 };
        let bv = if i < b.len() { b[b.len() - 1 - i] as u16 } else { 0 };
        let s = av + bv + carry;
        out[n - i] = (s & 0xff) as u8;
        carry = s >> 8;
    }
    out[0] = carry as u8;
    __bn_trim(&out)
}
fn __bn_sub(a: &[u8], b: &[u8]) -> Vec<u8> {
    let n = a.len();
    let mut out = vec![0u8; n];
    let mut borrow: i16 = 0;
    for i in 0..n {
        let av = a[n - 1 - i] as i16;
        let bv = if i < b.len() { b[b.len() - 1 - i] as i16 } else { 0 };
        let mut d = av - bv - borrow;
        if d < 0 { d += 256; borrow = 1; } else { borrow = 0; }
        out[n - 1 - i] = d as u8;
    }
    __bn_trim(&out)
}
fn __bn_add_mod(a: &[u8], b: &[u8], m: &[u8]) -> Vec<u8> {
    let mut r = __bn_add(a, b);
    if __bn_cmp(&r, m) >= 0 { r = __bn_sub(&r, m); }
    r
}
fn __bn_mod(a: &[u8], m: &[u8]) -> Vec<u8> {
    let mut r: Vec<u8> = vec![0];
    for &byte in a {
        for bit in (0..8).rev() {
            r = __bn_add(&r, &r);
            if (byte >> bit) & 1 == 1 { r = __bn_add(&r, &[1]); }
            if __bn_cmp(&r, m) >= 0 { r = __bn_sub(&r, m); }
        }
    }
    __bn_trim(&r)
}
fn __bn_mul_mod(a: &[u8], b: &[u8], m: &[u8]) -> Vec<u8> {
    let mut result: Vec<u8> = vec![0];
    let mut cur = __bn_mod(a, m);
    for &byte in b.iter().rev() {
        for bit in 0..8 {
            if (byte >> bit) & 1 == 1 { result = __bn_add_mod(&result, &cur, m); }
            cur = __bn_add_mod(&cur, &cur, m);
        }
    }
    result
}
fn __bn_pow_mod(base: &[u8], exp: &[u8], m: &[u8]) -> Vec<u8> {
    let mut result: Vec<u8> = vec![1];
    let mut cur = __bn_mod(base, m);
    for &byte in exp.iter().rev() {
        for bit in 0..8 {
            if (byte >> bit) & 1 == 1 { result = __bn_mul_mod(&result, &cur, m); }
            cur = __bn_mul_mod(&cur, &cur, m);
        }
    }
    if __bn_cmp(&result, m) >= 0 { result = __bn_mod(&result, m); }
    result
}
fn __der_tlv(buf: &[u8], off: usize) -> Result<(u8, usize, usize, usize), String> {
    if off + 2 > buf.len() { return Err("truncated DER".to_string()); }
    let tag = buf[off];
    let mut pos = off + 1;
    let mut len = buf[pos] as usize;
    pos += 1;
    if len & 0x80 != 0 {
        let nb = len & 0x7f;
        len = 0;
        for _ in 0..nb { if pos >= buf.len() { return Err("truncated DER length".to_string()); } len = (len << 8) | buf[pos] as usize; pos += 1; }
    }
    if pos + len > buf.len() { return Err("truncated DER value".to_string()); }
    Ok((tag, pos, pos + len, pos + len))
}
fn __parse_rsa_pem(pem: &str) -> Result<(Vec<u8>, Vec<u8>, usize), String> {
    let mut b64 = String::new();
    for line in pem.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("-----") { continue; }
        b64.push_str(t);
    }
    let der = match __b64_decode(&b64) { Some(d) => d, None => return Err("invalid RSA public key PEM".to_string()) };
    let (_t, start, _end, _n) = __der_tlv(&der, 0)?;
    let (_tag_alg, _as, _ae, alg_next) = __der_tlv(&der, start)?;
    let (_tag_bits, bs, be, _bn) = __der_tlv(&der, alg_next)?;
    if bs >= be { return Err("invalid RSA public key".to_string()); }
    let rsa = &der[bs + 1..be];
    let (_ts, seq_start, _se, _sn) = __der_tlv(rsa, 0)?;
    let (_tn, ns, ne, n_next) = __der_tlv(rsa, seq_start)?;
    let (_te, es, ee, _en) = __der_tlv(rsa, n_next)?;
    let n = __bn_trim(&rsa[ns..ne]);
    let e = __bn_trim(&rsa[es..ee]);
    let k = n.len();
    Ok((n, e, k))
}
