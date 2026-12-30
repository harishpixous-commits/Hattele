// ---- HTML ----
fn __escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c { '&' => out.push_str("&amp;"), '<' => out.push_str("&lt;"), '>' => out.push_str("&gt;"), '"' => out.push_str("&quot;"), '\'' => out.push_str("&#39;"), _ => out.push(c) }
    }
    out
}
fn __ui_text(v: &V) -> String { __escape(&__disp(v)) }
fn __is_void(tag: &str) -> bool {
    ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"].contains(&tag.to_ascii_lowercase().as_str())
}
fn __tag_name(what: &str, tag: &str, line: i64) {
    if !tag.starts_with(|c: char| c.is_ascii_alphabetic()) || !tag.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') { __trap(&format!("{}: invalid tag name {}", what, __quote(tag)), line); }
}
fn __attr_name(what: &str, key: &str, line: i64) {
    let ok = key.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_' || c == ':') && key.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b));
    if !ok { __trap(&format!("{}: invalid attribute name {}", what, __quote(key)), line); }
}
fn __ui_el(tag: &str, attrs: &Dict, children: &Arr, line: i64) -> String {
    __tag_name("ui_el", tag, line);
    let mut out = format!("<{}", tag);
    for (k, v) in attrs.borrow().iter() {
        __attr_name("ui_el", __as_text(k), line);
        if !matches!(v, V::Null | V::Bool(false)) { out.push_str(&format!(" {}=\"{}\"", __as_text(k), __ui_text(v))); }
    }
    out.push('>');
    if !__is_void(tag) { out.push_str(&__ui_fragment(children)); out.push_str(&format!("</{}>", tag)); }
    out
}
/// CSS that cannot leave its element.
fn __css_text(css: &str) -> String {
    let (lower, mut out, mut from) = (css.to_ascii_lowercase(), String::new(), 0);
    for (at, _) in lower.match_indices("</style") { out.push_str(&css[from..at]); out.push_str("<\\/style"); from = at + 7; }
    out.push_str(&css[from..]);
    out
}
fn __ui_doc(title: &str, body: &str, css: &str) -> String {
    let style = if css.is_empty() { String::new() } else { format!("\n  <style>{}</style>", __css_text(css)) };
    format!("<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <title>{}</title>{}\n</head>\n<body>\n{}\n</body>\n</html>", __escape(title), style, body)
}
fn __ui_fragment(parts: &Arr) -> String { __texts(parts).concat() }
fn __ui_classes(names: &Arr) -> String { __texts(names).iter().map(|n| __trim(n)).filter(|n| !n.is_empty()).collect::<Vec<&str>>().join(" ") }
fn __web_only(name: &str, line: i64) -> V { __trap(&format!("{}() requires a web/browser target (build with --target web or run hattele dev; use render_to_string for server-side HTML)", name), line) }

// ---- UI: signals, computed values, effects ----
/// subs are the computed values and effects that have read this one, deps what this one has read.
struct Node { kind: &'static str, value: RefCell<V>, f: V, dirty: Cell<bool>, stopped: Cell<bool>, deps: RefCell<Vec<Rc<Node>>>, subs: RefCell<Vec<std::rc::Weak<Node>>> }
/// held: batches and renders that run; effects wait until they have ended.
struct Ui { running: Option<Rc<Node>>, effects: Vec<Rc<Node>>, waiting: Vec<Rc<Node>>, held: i64, rendering: i64, settling: bool, path: Option<String>, hash: bool, root: Option<V> }
thread_local! { static __UI: RefCell<Ui> = RefCell::new(Ui { running: None, effects: vec![], waiting: vec![], held: 0, rendering: 0, settling: false, path: None, hash: false, root: None }); }
fn __ui<T>(f: impl FnOnce(&mut Ui) -> T) -> T { __UI.with(|u| f(&mut u.borrow_mut())) }
fn __node(kind: &'static str, value: V, f: V) -> Rc<Node> { Rc::new(Node { kind, value: RefCell::new(value), f, dirty: Cell::new(kind == "computed"), stopped: Cell::new(false), deps: RefCell::new(vec![]), subs: RefCell::new(vec![]) }) }
fn __as_node(v: &V) -> &Rc<Node> { match v { V::Node(n) => n, _ => __not_a("signal", v) } }
fn __signal(x: V) -> V { V::Node(__node("signal", x, V::Null)) }
fn __state(x: V) -> V { __signal(x) }
fn __computed(f: V) -> V { V::Node(__node("computed", V::Null, f)) }
/// n hears no longer of what it has read.
fn __forget(n: &Rc<Node>) {
    for d in std::mem::take(&mut *n.deps.borrow_mut()) { d.subs.borrow_mut().retain(|s| s.strong_count() > 0 && !std::ptr::eq(s.as_ptr(), Rc::as_ptr(n))); }
}
/// Runs f; what it reads belongs to n.
fn __run_for<T>(n: Option<Rc<Node>>, f: impl FnOnce() -> T) -> T {
    let before = __ui(|u| std::mem::replace(&mut u.running, n));
    __finally(f, || __ui(|u| u.running = before))
}
fn __run_node(n: &Rc<Node>) -> V { __forget(n); __run_for(Some(n.clone()), || __call_value(&n.f, &mut [])) }
fn __node_value(n: &Rc<Node>) -> V {
    if n.kind == "computed" && n.dirty.get() { let v = __run_node(n); *n.value.borrow_mut() = v; n.dirty.set(false); }
    n.value.borrow().clone()
}
fn __Signal_peek(s: &V) -> V { __node_value(__as_node(s)) }
fn __Signal_get(s: &V) -> V {
    let n = __as_node(s);
    if let Some(r) = __ui(|u| u.running.clone()) {
        if !r.deps.borrow().iter().any(|d| Rc::ptr_eq(d, n)) { r.deps.borrow_mut().push(n.clone()); n.subs.borrow_mut().push(Rc::downgrade(&r)); }
    }
    __node_value(n)
}
/// The signal behind s, which must not be a computed one.
fn __writable(s: &V, line: i64) -> &Rc<Node> { let n = __as_node(s); if n.kind == "computed" { __trap("computed signal is read-only; use .get()", line); } n }
fn __Signal_set(s: &V, x: V, line: i64) {
    let n = __writable(s, line);
    let same = match (&*n.value.borrow(), &x) {
        (V::Float(a), V::Float(b)) => a == b || (a.is_nan() && b.is_nan()),
        (a @ (V::Int(_) | V::Bool(_) | V::Str(_) | V::Null), b) => __eq(a, b),
        _ => false,
    };
    *n.value.borrow_mut() = x;
    if !same { __changed(n); __settle(); }
}
fn __Signal_update(s: &V, f: &V, line: i64) { let now = __writable(s, line).value.borrow().clone(); __Signal_set(s, __call_value(f, &mut [now]), line); }
/// Computed values that have read n are computed again, effects run again.
fn __changed(n: &Rc<Node>) {
    let subs: Vec<Rc<Node>> = n.subs.borrow().iter().filter_map(|s| s.upgrade()).collect();
    for s in subs {
        if s.stopped.get() || s.dirty.replace(true) { continue; }
        if s.kind == "computed" { __changed(&s); } else { __ui(|u| u.waiting.push(s)); }
    }
}
/// Runs the effects that wait.
fn __settle() {
    if __ui(|u| u.held > 0 || u.settling || u.waiting.is_empty()) { return; }
    __ui(|u| u.settling = true);
    __finally(|| {
        for round in 0.. {
            let list = __ui(|u| std::mem::take(&mut u.waiting));
            if list.is_empty() { break; }
            if round == 100 { __trap("effects do not come to an end: they have run 100 times", 0); }
            for e in list { if e.dirty.replace(false) && !e.stopped.get() { __run_node(&e); } }
        }
    }, || __ui(|u| u.settling = false));
}
fn __effect(f: V) -> V {
    let e = __node("effect", V::Null, f);
    if __ui(|u| u.rendering == 0) { __ui(|u| u.effects.push(e.clone())); __run_node(&e); }
    V::Node(e)
}
fn __use_effect(f: V) { __effect(f); }
fn __Effect_stop(e: &V) { let e = __as_node(e); e.stopped.set(true); __forget(e); __ui(|u| u.effects.retain(|x| !Rc::ptr_eq(x, e))); }
fn __batch(f: &V) { __ui(|u| u.held += 1); __finally(|| { __call_value(f, &mut []); }, || __ui(|u| u.held -= 1)); __settle(); }
fn __untracked(f: &V) -> V { __run_for(None, || __call_value(f, &mut [])) }

// ---- UI: views ----
/// A view: its HTML, the plain text of its own text nodes, the number of its nodes and how many of them are elements.
fn __view(html: String, text: String, nodes: i64, elements: i64) -> V { __record("__View", vec![V::Str(html), V::Str(text), V::Int(nodes), V::Int(elements)]) }
fn __html_of(v: &V) -> String { __disp(&__record_part(v, 0)) }
fn __joined(views: impl Iterator<Item = V>) -> V {
    let (mut html, mut text, mut nodes, mut elements) = (String::new(), String::new(), 0, 0);
    for v in views {
        let v = __held(&v);
        if let [V::Str(h), V::Str(t), V::Int(n), V::Int(e)] = &v.items[..] { html.push_str(h); text.push_str(t); nodes += n; elements += e; }
    }
    __view(html, text, nodes, elements)
}
fn __attrs(attrs: &[(V, V)], line: i64) -> HtMap { for (k, _) in attrs { __attr_name("el", __as_text(k), line); } __map_from(attrs.to_vec()) }
fn __element(tag: &str, attrs: &[(V, V)], more: &str, inner: &str) -> V {
    let mut out = format!("<{}", tag);
    for (k, v) in attrs { out.push_str(&format!(" {}=\"{}\"", __as_text(k), __ui_text(v))); }
    out.push_str(more);
    out.push('>');
    if !__is_void(tag) { out.push_str(inner); out.push_str(&format!("</{}>", tag)); }
    __view(out, String::new(), 1, 1)
}
fn __pairs(list: &[(&str, &str)]) -> Vec<(V, V)> { list.iter().map(|(k, v)| (__strv(k), __strv(v))).collect() }
fn __el(tag: &str, attrs: &Dict, children: &Arr, line: i64) -> V {
    __tag_name("el", tag, line);
    let inner = __fragment(children);
    __element(tag, &__attrs(&attrs.borrow(), line), "", &if tag.eq_ignore_ascii_case("style") { __css_text(&__disp(&__record_part(&inner, 1))) } else { __html_of(&inner) })
}
fn __text(v: &V) -> V { __view(__ui_text(v), __disp(v), 1, 0) }
fn __fragment(children: &Arr) -> V { __joined(__each_of(children)) }
fn __when(cond: bool, f: &V) -> V { if cond { __call_value(f, &mut []) } else { __text(&__strv("")) } }
fn __on(view: V, _event: &str, _f: &V, line: i64) -> V {
    if !__eq(&__record_part(&view, 2), &V::Int(1)) || !__eq(&__record_part(&view, 3), &V::Int(1)) { __trap("on: expects a single element view", line); }
    view
}
fn __each(items: &Arr, f: &V) -> V { __joined(__each_of(items).map(|x| __call_value(f, &mut [x])).collect::<Vec<V>>().into_iter()) }
fn __each_keyed(items: &Arr, key: &V, f: &V) -> V { __joined(__each_of(items).map(|x| { __call_value(key, &mut [x.clone()]); __call_value(f, &mut [x]) }).collect::<Vec<V>>().into_iter()) }
/// The attributes of an input: what the signal says is not among them.
fn __input_attrs(attrs: &Dict, without: &str, line: i64) -> HtMap { let mut m = __attrs(&attrs.borrow(), line); m.retain(|(k, _)| __as_text(k) != without); m }
fn __input_view(sig: &V, attrs: &Dict, kind: &str, line: i64) -> V {
    let mut m = __input_attrs(attrs, "value", line);
    if m.find(&__strv("type")).map_or(true, |i| __as_text(&m.items[i].1).is_empty()) { m.put(__strv("type"), __strv(kind)); }
    __element("input", &m, &format!(" value=\"{}\"", __ui_text(&__Signal_get(sig))), "")
}
fn __field(sig: &V, attrs: &Dict, line: i64) -> V { __input_view(sig, attrs, "text", line) }
fn __number_field(sig: &V, attrs: &Dict, line: i64) -> V { __input_view(sig, attrs, "number", line) }
fn __checkbox(sig: &V, attrs: &Dict, line: i64) -> V {
    let mut m = __input_attrs(attrs, "checked", line);
    m.put(__strv("type"), __strv("checkbox"));
    __element("input", &m, if __truthy(&__Signal_get(sig)) { " checked=\"\"" } else { "" }, "")
}
fn __select_field(sig: &V, options: &Arr, attrs: &Dict, line: i64) -> V {
    let now = __Signal_get(sig);
    let list: String = __each_of(options).map(|o| {
        let name = __disp(&o);
        let attrs = if __eq(&o, &now) { __pairs(&[("value", &name), ("selected", "")]) } else { __pairs(&[("value", &name)]) };
        __html_of(&__element("option", &attrs, "", &__escape(&name)))
    }).collect();
    __element("select", &__input_attrs(attrs, "value", line), "", &list)
}
// Nothing happens to a page that is only rendered: no handler ever sees an event.
fn __ev_value(_e: &V) -> String { String::new() }
fn __ev_key(_e: &V) -> String { String::new() }
fn __ev_target(_e: &V) -> String { String::new() }
fn __ev_checked(_e: &V) -> bool { false }
fn __ev_prevent(_e: &V) {}
fn __css_hash(s: &str) -> String {
    let mut h: u32 = 5381;
    for u in s.encode_utf16() { h = h.wrapping_mul(33) ^ (u as u32); }
    let mut out = String::new();
    loop { out.insert(0, char::from_digit(h % 36, 36).unwrap_or('0')); h /= 36; if h == 0 { return out; } }
}
fn __style(css: &str) -> V { __element("style", &__pairs(&[("data-ht-style", &__css_hash(css))]), "", &__css_text(css)) }
/// Every UTF-16 unit that cannot stand in a class name is a "-", as JavaScript counts them.
fn __scope_class(scope: &str) -> String { format!("ht-{}", scope.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c.to_string() } else { "-".repeat(c.len_utf16()) }).collect::<String>()) }
/// CSS that only reaches into the element with the class cls.
fn __scope_css(cls: &str, src: &str) -> String {
    let inside = |p: &str| if p == ":host" { cls.to_string() } else if p.contains(":self") { p.replace(":self", cls) } else if matches!(p, "body" | "html" | "root") { p.to_string() } else { format!("{} {}", cls, p) };
    let (mut out, mut rest) = (String::new(), src);
    while let Some(c) = rest.chars().next() {
        if __space(c) { out.push(c); rest = &rest[c.len_utf8()..]; continue; }
        if rest.starts_with("/*") { match rest[2..].find("*/") { Some(end) => { rest = &rest[end + 4..]; continue; } None => break } }
        let at = c == '@';
        let open = match rest.find(|c| c == '{' || (at && c == ';')) { Some(i) if rest.as_bytes()[i] == b'{' => i, Some(i) => { out.push_str(&rest[..=i]); rest = &rest[i + 1..]; continue; } None => { out.push_str(rest); break; } };
        let (mut depth, mut close) = (1, rest.len());
        for (i, b) in rest.bytes().enumerate().skip(open + 1) { if b == b'{' { depth += 1; } else if b == b'}' { depth -= 1; if depth == 0 { close = i; break; } } }
        let (head, body) = (&rest[..open], &rest[open + 1..close]);
        if at { out.push_str(head); } else { out.push_str(&head.split(',').map(__trim).filter(|p| !p.is_empty()).map(inside).collect::<Vec<String>>().join(", ")); }
        out.push('{');
        let nested = ["@media", "@supports", "@layer", "@container", "@document"].iter().any(|n| head.get(..n.len()).map_or(false, |h| h.eq_ignore_ascii_case(n)));
        if nested { out.push_str(&__scope_css(cls, body)); } else { out.push_str(body); }
        out.push('}');
        rest = rest.get(close + 1..).unwrap_or("");
    }
    out
}
fn __scoped(scope: &str, css: &str, children: &Arr) -> V {
    let class = __scope_class(scope);
    let body = __element("div", &__pairs(&[("class", &class), ("data-ht-scope", scope)]), "", &__html_of(&__fragment(children)));
    __joined([__style(&__scope_css(&format!(".{}", class), css)), body].into_iter())
}

// ---- UI: routes ----
fn __route_path() -> String { __ui(|u| u.path.clone()).or_else(|| std::env::var("HATTELE_PATH").ok().filter(|p| !p.is_empty())).unwrap_or_else(|| "/".to_string()) }
fn __absolute(to: &str) -> String { if to.starts_with('/') { to.to_string() } else { format!("/{}", to) } }
fn __navigate(to: &str) { let to = __absolute(to); __ui(|u| u.path = Some(to)); }
fn __router_mode(mode: &str) { __ui(|u| u.hash = mode == "hash"); }
fn __link(to: &str, attrs: &Dict, children: &Arr, line: i64) -> V {
    let mut m = __attrs(&attrs.borrow(), line);
    m.put(__strv("href"), V::Str(format!("{}{}", if __ui(|u| u.hash) { "#" } else { "" }, __absolute(to))));
    __element("a", &m, "", &__html_of(&__fragment(children)))
}
fn __route(pattern: &str, f: V) -> V { __record("__Route", vec![__strv(pattern), f]) }
/// The parameters of a route like /user/:id when the path is one of its paths.
fn __match_route(pattern: &str, path: &str) -> Option<V> {
    let parts = |p: &str| -> Vec<String> { let s = p.trim_matches('/'); if s.is_empty() { vec![] } else { s.split('/').map(str::to_string).collect() } };
    let (path, query) = path.split_once('?').unwrap_or((path, ""));
    let (have, params) = (parts(path), __url_query_parse(query));
    let rest = pattern == "*" || pattern.ends_with("/*");
    let want = parts(if rest { &pattern[..pattern.len() - 1] } else { pattern });
    if if rest { have.len() < want.len() } else { have.len() != want.len() } { return None; }
    let set = |k: &str, v: String| { __as_dict(&params).borrow_mut().put(__strv(k), V::Str(v)); };
    for (w, h) in want.iter().zip(&have) {
        if let Some(name) = w.strip_prefix(':') { set(name, __unescape_url(h)); } else if w != "*" && w != h { return None; }
    }
    if rest { set("*", have[want.len()..].iter().map(|h| __unescape_url(h)).collect::<Vec<String>>().join("/")); }
    Some(params)
}
fn __router(routes: &Arr) -> V {
    let path = __route_path();
    for wild in [false, true] {
        for r in __each_of(routes) {
            let pattern = __disp(&__record_part(&r, 0));
            if (pattern == "*" || pattern.ends_with("/*")) != wild { continue; }
            if let Some(params) = __match_route(&pattern, &path) { return __call_value(&__record_part(&r, 1), &mut [params]); }
        }
    }
    __element("div", &__pairs(&[("class", "ht-not-found")]), "", &__escape(&format!("404: {}", path)))
}

// ---- UI: data, rendering ----
/// A Query: the signals for state, data and error, then what it asks for.
fn __query(method: &str, url: &str, body: &str, json: bool) -> V {
    let empty = if json { __variant("Null", vec![]) } else { __strv("") };
    let q = __record("__Query", vec![__signal(__strv("loading")), __signal(empty), __signal(__strv("")), __strv(method), __strv(url), __strv(body), V::Bool(json)]);
    __Query_reload(&q);
    q
}
fn __query_fetch(method: &str, url: &str, body: &str) -> V { __query(method, url, body, false) }
fn __query_json(url: &str) -> V { __query("GET", url, "", true) }
fn __Query_state(q: &V) -> V { __Signal_get(&__record_part(q, 0)) }
fn __Query_data(q: &V) -> V { __Signal_get(&__record_part(q, 1)) }
fn __Query_error(q: &V) -> V { __Signal_get(&__record_part(q, 2)) }
fn __Query_reload(q: &V) {
    if __ui(|u| u.rendering > 0) { return; }
    let text = |i: usize| __disp(&__record_part(q, i));
    let set = |i: usize, v: V| __Signal_set(&__record_part(q, i), v, 0);
    let (method, mut url) = (text(3).to_uppercase(), text(4));
    let done = if url.starts_with("http://") || url.starts_with("https://") { Ok(()) } else {
        match std::env::var("HATTELE_BASE_URL") {
            Ok(base) if !base.is_empty() => { url = format!("{}{}", base.trim_end_matches('/'), __absolute(&url)); Ok(()) }
            _ => Err(format!("query: relative URL {} needs an absolute URL or HATTELE_BASE_URL outside the browser", __quote(&url))),
        }
    };
    let body = text(5);
    let answer = done.and_then(|_| {
        let mut args = vec!["-f"];
        if method != "GET" && method != "HEAD" { args.extend(["-X", &method, "-H", "content-type: text/plain; charset=utf-8", "--data-binary", &body]); }
        __curl(&args, &url)
    }).map(V::Str).and_then(|t| {
        if !__truthy(&__record_part(q, 6)) { return Ok(t); }
        let v = __json_parse(__as_text(&t));
        if __is_var(&v, "Ok") { Ok(__variant_arg0(&v)) } else { Err(__disp(&__variant_arg0(&v))) }
    });
    match answer {
        Ok(v) => { set(2, __strv("")); set(1, v); set(0, __strv("ok")); }
        Err(e) => { set(2, V::Str(e)); set(0, __strv("error")); }
    }
}
fn __render_to_string(f: &V) -> String {
    let path = __ui(|u| { u.held += 1; u.rendering += 1; u.path.clone() });
    let html = __finally(|| __run_for(None, || __html_of(&__call_value(f, &mut []))), || __ui(|u| { u.held -= 1; u.rendering -= 1; u.path = path; }));
    __settle();
    html
}
/// There is no page to put the app into: it is what a server that renders pages will show.
fn __mount(_selector: &str, f: V) { __ui(|u| u.root = Some(f)); }
fn __hydrate(selector: &str, f: V) { __mount(selector, f); }

// ---- UI: a server for the pages of the app ----
/// What the app shows for a path.
fn __page(path: &str) -> String {
    match __ui(|u| { u.path = Some(__absolute(path)); u.root.clone() }) { Some(f) => __render_to_string(&f), None => String::new() }
}
/// A file next to the program that a page may ask for. What the server is made of is none.
fn __page_file(dir: &std::path::Path, path: &str) -> Option<Vec<u8>> {
    let parts: Vec<&str> = path.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
    let name = parts.last()?.to_lowercase();
    if parts.iter().any(|p| p.starts_with('.') || p.contains([':', '\0'])) || name == "server.mjs" || name == "index.html" || name.ends_with(".ht") { return None; }
    let file = parts.iter().fold(dir.to_path_buf(), |d, p| d.join(p));
    if std::env::current_exe().map_or(false, |own| own == file) || !file.is_file() { return None; }
    std::fs::read(file).ok()
}
fn __serve_pages(port: i64, title: &str) {
    let args: Vec<String> = std::env::args().collect();
    let arg = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let port = arg("--port").or_else(|| std::env::var("PORT").ok()).and_then(|p| p.parse::<i64>().ok()).unwrap_or(port);
    let host = arg("--host").unwrap_or_else(|| "127.0.0.1".to_string());
    let dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf())).unwrap_or_default();
    let listener = match __port(port).and_then(|p| TcpListener::bind((host.as_str(), p)).map_err(|e| e.to_string())) {
        Ok(l) => l,
        Err(e) => { __err_write(&format!("hattele ssr server: cannot bind {}:{}: {}\n", host, port, e)); std::process::exit(1) }
    };
    __out_write(&format!("hattele ssr server listening on http://{}:{}\n", host, listener.local_addr().map_or(port, |a| a.port() as i64)));
    let fresh = [("cache-control".to_string(), "no-store".to_string())];
    __http_serve(listener, |q| {
        let path = __unescape_url(&q.path);
        if path == "/favicon.ico" { return __http_answer(q, 204, "text/plain", &[], b""); }
        if path == "/app.mjs" {
            return match std::fs::read(dir.join("app.mjs")) {
                Ok(code) => __http_answer(q, 200, __content_type("app.mjs"), &fresh, &code),
                Err(_) => __http_answer(q, 404, __content_type(".txt"), &[], b"app.mjs not found"),
            };
        }
        if let Some(data) = __page_file(&dir, &path) { return __http_answer(q, 200, __content_type(&path), &[], &data); }
        let target = if q.query.is_empty() { q.path.clone() } else { format!("{}?{}", q.path, q.query) };
        match __guarded(1, || __page(&target)) {
            Ok(html) => {
                let head = format!("<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>{}</title>\n</head>\n<body>\n<div id=\"app\">", __escape(title));
                __http_answer(q, 200, __content_type(".html"), &fresh, [&head, &html, "</div>\n<script type=\"module\" src=\"/app.mjs\"></script>\n</body>\n</html>\n"].concat().as_bytes())
            }
            Err(e) => __http_answer(q, 500, "text/plain", &[], format!("internal error: {}", e).as_bytes()),
        }
    });
}
