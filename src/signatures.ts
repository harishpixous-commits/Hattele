// Types of everything built in: functions, methods and fields, in one compact notation.
//
//   name(params) result
//
// A capital letter is a type variable, shared within one line. Some letters are limited to
// a class: N M numbers, I J integers, O ordered, Q comparable with ==, K usable as a key,
// L has a length, P str or char, Y an integer or bool, W convertible to an integer, F to a
// float, X an ordered sort key, Z printable. In a method of `Vec`, O and Q are its elements,
// also when only named after `~`. `Reply` is what a request handler returns: a `Response` or
// a `str`. `?` marks an optional parameter, `*` any number of further ones, `!` a call that
// does not return.
// Every backend implements every line: src/common.ts and src/host.ts for the VM and JavaScript,
// src/native for native code.

const table = (text: string): Map<string, string> => {
  const m = new Map<string, string>();
  for (const line of text.split(/[;\n]/)) {
    const s = line.trim(), i = s.indexOf("(");
    if (i > 0) for (const name of s.slice(0, i).split("|")) m.set(name.trim(), s.slice(i));
  }
  return m;
};

/** Types whose values only built-in functions and methods can look into. */
export const OPAQUE_TYPES = new Set(["Db", "Ws", "Tcp", "TcpListener", "Udp", "Pg", "My", "Arena", "Pool", "Request", "Response", "View", "Route", "Effect", "Event"]);

const ROWS = "Result<Vec<Map<str, Json>>, str>";

export const FN_SIGS = table(`
len(L) usize; str(Z) str; int(W) i64; float(F) f64; abs(N) N; sqrt(N) f64; min|max(O, O, O*) O; pow(N, M) N
input() str; read_line() str; args() Vec<str>; exit(?I) !; panic(?Z) !
env(str) str; env_or(str, str) str; set_env(str, str) (); time_ms() i64; sleep_ms(N) (); now_iso() str
random_i64(I) i64; uuid_v4() str

read_file(str) Result<str, str>; write_file|append_file(str, str) Result<(), str>
read_bytes(str) Result<Vec<i64>, str>; write_bytes(str, Vec<I>) Result<(), str>
path_exists|is_dir(str) bool; list_dir(str) Result<Vec<str>, str>; mkdir|remove_file(str) Result<(), str>
path_join(str, str) str; path_name|path_ext(str) str

json_parse(str) Result<Json, str>; json_stringify(A) str
csv_parse(str) Result<Vec<Vec<str>>, str>; csv_build(Vec<Vec<A>>) str
url_encode|url_decode(str) str; url_query_parse|parse_cookies(str) Map<str, str>; url_query_build(Map<str, str>) str; query_get(str, str) str
make_cookie(str, str, I) str; multipart_parse(str, str) Vec<Map<str, str>>
money_parse|date_parse_ms(str) Result<i64, str>; money_format|date_format_ms(I) str
regex_test(str, str) bool; regex_find(str, str) str; regex_replace(str, str, str) str

sha256_hex|base64_encode|base64url_encode|gzip_b64|password_hash(str) str
base64_decode|base64url_decode|gunzip_b64|jwt_claims|pq_keygen|pq_public(str) Result<str, str>
secure_compare|password_verify|jwt_verify(str, str) bool; crypto_random_hex(I) str; keygen_hex() str
hmac_sha256_hex|jwt_sign(str, str) str; pbkdf2_hex(str, str, I) str
aes_gcm_encrypt|aes_gcm_decrypt|pq_sign(str, str) Result<str, str>; pq_verify(str, str, str) bool

log_debug|log_info|log_warn|log_error(Z) ()
has_flag(Vec<str>, str) bool; flag_value(Vec<str>, str, str) str; positionals(Vec<str>) Vec<str>
run_command(str) Result<str, str>; py_call|npm_call(str, str, A) Result<Json, str>; py_run(str, A) Result<Json, str>
gcd|lcm|binom(I, J) i64; mod_pow(I, J, I) i64; is_prime(I) bool; prime_factors(I) Vec<i64>

serve(I, fn(Request) -> Reply) (); serve_ws(I, fn(str) -> A) ()
respond(I, str) Response; html_response|file_response|redirect(str) Response; json_response(A) Response
with_header(Response, str, str) Response; with_cors(Response) Response; static_response(str, str) Response
http_get(str) Result<str, str>; http_post(str, str, str) Result<str, str>
http_get_async(str) Future<Result<str, str>>; http_post_async|web_fetch(str, str, str) Future<Result<str, str>>
sleep_async(N) Future<i64>; join_all(Vec<Future<T>>) Future<Vec<T>>
ws_connect(str) Future<Result<Ws, str>>; ws_send(Ws, str) Result<(), str>; ws_recv_async(Ws) Future<Result<str, str>>; ws_close(Ws) ()

db_open(str) Db; db_exec(Db, str) Result<(), str>; db_run(Db, str, ?Vec<A>) Result<(), str>
db_query(Db, str) ${ROWS}; db_query_p(Db, str, Vec<A>) ${ROWS}; db_close(Db) ()
pg_connect(str) Result<Pg, str>; pg_query(Pg, str) ${ROWS}; pg_query_p(Pg, str, Vec<A>) ${ROWS}
pg_exec(Pg, str) Result<i64, str>; pg_exec_p(Pg, str, Vec<A>) Result<i64, str>; pg_close(Pg) ()
my_connect(str) Result<My, str>; my_query(My, str) ${ROWS}; my_query_p(My, str, Vec<A>) ${ROWS}
my_exec(My, str) Result<i64, str>; my_exec_p(My, str, Vec<A>) Result<i64, str>; my_close(My) ()

tcp_connect(str, I) Result<Tcp, str>; tcp_listen(I) Result<TcpListener, str>; tcp_accept(TcpListener) Result<Tcp, str>
tcp_send(Tcp, str) Result<i64, str>; tcp_recv(Tcp, I) Result<str, str>; tcp_close(A) ()
udp_bind(I) Result<Udp, str>; udp_send(Udp, str, I, str) Result<i64, str>; udp_recv(Udp, I) Result<str, str>
udp_recv_from(Udp, I) Result<Map<str, Json>, str>

channel_new() Chan<T>; chan_send(Chan<T>, T) (); chan_recv(Chan<T>) T; chan_try_recv(Chan<T>) Option<T>
chan_recv_timeout(Chan<T>, I) Option<T>; chan_close(Chan<T>) (); spawn(fn() -> T) Result<Thread<T>, str>; thread_join(Thread<T>) Result<T, str>

vec_with_capacity(I) Vec<T>; map_with_capacity(I) Map<K, V>; set_new() HashSet<K>; map_get_or(Map<K, V>, K, V) V
arena_new() Arena; arena_alloc(Arena, T) T; arena_vec(Arena) Vec<T>; arena_string(Arena, str) str
arena_used|arena_count(Arena) usize; arena_reset|arena_free(Arena) ()
pool_new() Pool; pool_get(Pool) Vec<T>; pool_put(Pool, Vec<T>) (); pool_size(Pool) usize

ui_text|ui_attr(A) str; ui_el(str, Map<str, A>, Vec<str>) str; ui_doc(str, str, str) str; ui_fragment|ui_classes(Vec<str>) str
dom_mount|dom_set|dom_text|dom_append(str, A) (); dom_value(str) str; dom_attr(str, str, A) (); dom_on(str, str, fn(Event)) (); dom_remove(str) ()

signal|state(T) Signal<T>; computed(fn() -> T) Signal<T>; effect(fn() -> A) Effect; use_effect|batch(fn() -> A) (); untracked(fn() -> T) T
el(str, Map<str, str>, Vec<View>) View; text(A) View; fragment(Vec<View>) View; when(bool, fn() -> View) View
on(View, str, fn(Event)) View; each(Vec<T>, fn(T) -> View) View; each_keyed(Vec<T>, fn(T) -> A, fn(T) -> View) View
field(Signal<str>, Map<str, str>) View; number_field(Signal<i64>, Map<str, str>) View; checkbox(Signal<bool>, Map<str, str>) View
select_field(Signal<str>, Vec<str>, Map<str, str>) View; style(str) View; scoped(str, str, Vec<View>) View
ev_value|ev_key|ev_target(Event) str; ev_checked(Event) bool; ev_prevent(Event) ()
route(str, fn(Map<str, str>) -> View) Route; router(Vec<Route>) View; link(str, Map<str, str>, Vec<View>) View
navigate|router_mode(str) (); route_path() str
query_fetch(str, str, str) Query<str>; query_json(str) Query<Json>
mount|hydrate(str, fn() -> View) (); render_to_string(fn() -> View) str
`);

const COPY = "clone|to_owned";
const FLOAT_FNS = "sqrt|floor|ceil|round|trunc|fract|sin|cos|tan|ln|log2|log10|exp(N) f64".replace("(N)", "()");

/** T is the element type (K and V for a map, T and E for a result), S the number itself. */
export const METHOD_SIGS = new Map<string, Map<string, string>>([
  ["Vec", table(`
    len|count|capacity() usize; is_empty() bool; push(T) (); pop() Option<T>; insert(I, T) (); clear|shrink_to_fit|reverse() (); reserve(I) ()
    get(I) Option<T>; first|last() Option<T>; contains(Q) bool; join(str) str
    iter|into_iter|cloned|copied|to_vec|as_slice|${COPY}() Vec<T>
    map(fn(T) -> U) Vec<U>; filter|retain(fn(T) -> bool) Vec<T>; fold(A, fn(A, T) -> A) A; reduce(fn(T, T) -> T) Option<T>
    find(fn(T) -> bool) Option<T>; any|all(fn(T) -> bool) bool; enumerate() Vec<(usize, T)>; zip(Vec<U>) Vec<(T, U)>; repeat(I) Vec<T>
    sort() () ~O; min|max() Option<O>; min_by|max_by(fn(T, T) -> Y) Option<T>; sort_by(fn(T, T) -> Y) (); sort_by_key(fn(T) -> X) (); dedup() () ~Q
    bytes() Vec<i64>`)],
  ["str", table(`
    len|count|capacity() usize; is_empty|is_alphabetic|is_numeric|is_whitespace|is_ascii_alphabetic|is_ascii_digit() bool
    get(I) Option<char>; chars() Vec<char>; split(P) Vec<str>; split_whitespace|lines() Vec<str>; bytes() Vec<i64>
    trim|trim_start|trim_end|to_lowercase|to_uppercase|to_string|as_str|${COPY}() str
    contains|starts_with|ends_with(P) bool; replace(P, str) str; repeat(I) str; cmp(str) i64`)],
  ["char", table(`
    is_alphabetic|is_numeric|is_whitespace|is_ascii_alphabetic|is_ascii_digit() bool; to_lowercase|to_uppercase|to_string() str; len() usize; ${COPY}() char; cmp(char) i64`)],
  ["bool", table(`to_string() str; ${COPY}() bool`)],
  ["int", table(`
    abs|signum|wrapping_neg|saturating_neg|${COPY}() S; pow(I) S; clamp(S, S) S; gcd|lcm|rem_euclid|div_euclid(I) S
    wrapping_add|wrapping_sub|wrapping_mul|wrapping_div|wrapping_rem|saturating_add|saturating_sub|saturating_mul|saturating_div(I) S
    cmp(I) i64; partial_cmp(I) Option<i64>; to_string() str; powi(I) f64; powf(N) f64; ${FLOAT_FNS}`)],
  ["float", table(`
    abs|signum|${COPY}() S; clamp(S, S) S; pow|powi|powf(N) S; rem_euclid|div_euclid(S) S; is_nan|is_infinite|is_finite() bool
    cmp(S) i64; partial_cmp(S) Option<i64>; to_string() str; ${FLOAT_FNS}`)],
  ["Option", table(`
    is_some|is_none() bool; unwrap() T; expect(str) T; unwrap_or(T) T; unwrap_or_else(fn() -> T) T
    map(fn(T) -> U) Option<U>; and_then(fn(T) -> Option<U>) Option<U>; flatten() T; ${COPY}|cloned|copied() Option<T>`)],
  ["Result", table(`
    is_ok|is_err() bool; unwrap() T; expect(str) T; unwrap_or(T) T; unwrap_or_else(fn(E) -> T) T; ok() Option<T>
    map(fn(T) -> U) Result<U, E>; and_then(fn(T) -> Result<U, E>) Result<U, E>; ${COPY}() Result<T, E>`)],
  ["Map", table(`
    insert(K, V) Option<V>; get|remove(K) Option<V>; contains_key(K) bool; keys() Vec<K>; values() Vec<V>
    len|capacity() usize; is_empty() bool; clear|shrink_to_fit() (); reserve(I) (); ${COPY}() Map<K, V>`)],
  ["HashSet", table(`
    insert|remove|contains(T) bool; len|count() usize; is_empty() bool; clear() (); iter|to_vec() Vec<T>; ${COPY}() HashSet<T>
    union|intersection|difference(HashSet<T>) HashSet<T>`)],
  ["Signal", table(`get|peek() T; set(T) (); update(fn(T) -> T) ()`)],
  ["Query", table(`state|error() str; data() T; reload() ()`)],
  ["Effect", table(`stop() ()`)],
]);

/**
 * Built-ins that have an answer for every argument, wherever the program runs. All others may stop it:
 * `unwrap`, `int("x")`, a power that is too large, a file that may not be read, what a browser does
 * not have. The verifier looks at divisions, indexes and shifts itself.
 */
export const TOTAL: Record<string, Set<string>> = Object.fromEntries(Object.entries({
  "": "len str sqrt min max args input read_line env env_or time_ms now_iso exit has_flag flag_value positionals json_parse json_stringify csv_parse base64_encode base64url_encode path_join path_name path_ext set_new channel_new log_debug log_info log_warn log_error",
  Vec: "len count capacity is_empty push pop clear shrink_to_fit reverse get first last contains join iter into_iter cloned copied to_vec as_slice clone to_owned collect map filter retain fold reduce find any all enumerate zip sort min max min_by max_by sort_by sort_by_key dedup",
  str: "len count capacity is_empty is_alphabetic is_numeric is_whitespace is_ascii_alphabetic is_ascii_digit get chars split split_whitespace lines bytes trim trim_start trim_end to_lowercase to_uppercase to_string as_str clone to_owned contains starts_with ends_with replace cmp parse min max",
  char: "is_alphabetic is_numeric is_whitespace is_ascii_alphabetic is_ascii_digit to_lowercase to_uppercase to_string len clone to_owned cmp min max",
  bool: "to_string clone to_owned",
  int: "signum wrapping_add wrapping_sub wrapping_mul wrapping_neg saturating_add saturating_sub saturating_mul saturating_neg clone to_owned min max cmp partial_cmp to_string powf sqrt floor ceil round trunc fract sin cos tan ln log2 log10 exp",
  float: "abs signum clone to_owned min max is_nan is_infinite is_finite cmp partial_cmp to_string pow powf sqrt floor ceil round trunc fract sin cos tan ln log2 log10 exp",
  Option: "is_some is_none unwrap_or unwrap_or_else map and_then clone to_owned cloned copied",
  Result: "is_ok is_err unwrap_or unwrap_or_else ok map and_then clone to_owned",
  Map: "insert get remove contains_key keys values len capacity is_empty clear shrink_to_fit clone to_owned",
  HashSet: "insert remove contains len count is_empty clear iter to_vec clone to_owned union intersection difference",
}).map(([type, names]) => [type, new Set(names.split(" "))]));
/** Does the built-in `name` always have an answer? `type` is the type of the value a method is called on, "" for a function. */
export function isTotal(type: string, name: string): boolean { return !!TOTAL[type && tableOf(type)]?.has(name); }

/** The name under which METHOD_SIGS has the methods of a type; "any" when it has none of its own. */
export function tableOf(type: string): string {
  const t = type.replace(/^(&mut\s+|&)+/, "").replace(/<.*$/, "");
  return /^([iu](8|16|32|64|size)|int)$/.test(t) ? "int" : /^(f32|f64|float)$/.test(t) ? "float" : /^([Rr]ange$|\[)/.test(t) ? "Vec" : METHOD_SIGS.has(t) ? t : "any";
}

const same = (text: string) => new Map(text.split(" ").map((x) => x.split("=") as [string, string]));
const SAME_TEXT = same("count=len capacity=len as_str=to_string to_owned=clone");
/** Built-ins with a second name: what it is the same as. Lowering leaves only the first name for the backends. */
const SAME = new Map<string, Map<string, string>>([
  ["", same("read_line=input arena_free=arena_reset ui_attr=ui_text")],
  ["Vec", same("count=len into_iter=iter as_slice=iter collect=iter to_vec=clone cloned=clone copied=clone")],
  ["str", SAME_TEXT], ["char", SAME_TEXT],
  ["int", same("powi=powf")], ["float", same("pow=powf powi=powf")],
  ["Option", same("cloned=clone copied=clone")], ["HashSet", same("count=len iter=to_vec")],
]);
/** The first name of a built-in method, or of a function where `table` is "". */
export function firstName(table: string, name: string): string { return SAME.get(table)?.get(name) ?? (name === "to_owned" && table ? "clone" : name); }

export const FIELD_SIGS = new Map<string, Map<string, string>>([
  ["Request", new Map([["method", "str"], ["path", "str"], ["query", "str"], ["body", "str"], ["headers", "Map<str, str>"]])],
  ["Response", new Map([["status", "i64"], ["body", "str"], ["contentType", "str"], ["headers", "Map<str, str>"]])],
]);
