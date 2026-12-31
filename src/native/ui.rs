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
// The same steps as in src/ui.ts, which says more about them.
#[derive(Clone, Copy, PartialEq)]
enum Kind { Signal, Computed, Effect }
/// What a reader keeps of a value: itself, or of a list or a struct, which can change inside, how many there have been. Nothing is the same as an error.
enum Seen { Value(V), Count(u64), Failed }
/// What a computed value or an effect has read, in that order; many finds one of many.
#[derive(Default)]
struct Deps { list: Vec<(Rc<Node>, Seen)>, many: std::collections::HashSet<*const Node> }
impl Deps {
    fn has(&self, s: &Rc<Node>) -> bool { if self.list.len() < 16 { self.list.iter().any(|(d, _)| Rc::ptr_eq(d, s)) } else { self.many.contains(&Rc::as_ptr(s)) } }
    fn put(&mut self, s: &Rc<Node>, seen: Seen) {
        self.list.push((s.clone(), seen));
        if self.list.len() == 16 { self.many = self.list.iter().map(|(d, _)| Rc::as_ptr(d)).collect(); } else if self.list.len() > 16 { self.many.insert(Rc::as_ptr(s)); }
    }
}
/// clock: when a computed value was last found to be right, -1 when it has none; an effect that has run has 0. subs are those who hear when it changes, made the effects that this one has made.
struct Node { id: u64, kind: Kind, value: RefCell<V>, f: V, version: Cell<u64>, clock: Cell<i64>, told: Cell<bool>, busy: Cell<bool>, stopped: Cell<bool>, turn: Cell<u64>, runs: Cell<u32>, deps: RefCell<Deps>, subs: RefCell<HashMap<*const Node, Rc<Node>>>, made: RefCell<Vec<Rc<Node>>> }
/// running: the computed value or effect that runs, to which all that is read belongs. waiting: effects that have to run, in the order in which they were made. held: batches and renderings that go on; effects wait until they have ended. clock counts the changes of all signals, turn the times that effects ran because of one. place: the path, once somebody has asked for it.
#[derive(Default)]
struct Ui { running: Option<Rc<Node>>, waiting: std::collections::BTreeMap<u64, Rc<Node>>, held: i64, rendering: i64, settling: bool, clock: i64, turn: u64, nodes: u64, hash: bool, place: Option<Rc<Node>>, root: Option<V>, lost: bool }
thread_local! { static __UI: RefCell<Ui> = RefCell::default(); }
fn __ui<T>(f: impl FnOnce(&mut Ui) -> T) -> T { __UI.with(|u| f(&mut u.borrow_mut())) }
fn __node(kind: Kind, value: V, f: V) -> Rc<Node> {
    let id = __ui(|u| { u.nodes += 1; u.nodes });
    Rc::new(Node { id, kind, value: RefCell::new(value), f, version: Cell::new(0), clock: Cell::new(-1), told: Cell::new(false), busy: Cell::new(false), stopped: Cell::new(false), turn: Cell::new(0), runs: Cell::new(0), deps: RefCell::default(), subs: RefCell::default(), made: RefCell::default() })
}
fn __as_node(v: &V) -> &Rc<Node> { match v { V::Node(n) => n, _ => __not_a("signal", v) } }
fn __signal(x: V) -> V { V::Node(__node(Kind::Signal, x, V::Null)) }
fn __state(x: V) -> V { __signal(x) }
fn __computed(f: V) -> V { V::Node(__node(Kind::Computed, V::Null, f)) }
/// Can nobody see a difference? Of a list or a struct that cannot be said: it may have changed inside.
fn __same(a: &V, b: &V) -> bool {
    match (a, b) {
        (V::Float(x), V::Float(y)) => x == y || (x.is_nan() && y.is_nan()),
        (V::Null | V::Int(_) | V::Bool(_) | V::Str(_) | V::Float(_), _) => __eq(a, b),
        _ => false,
    }
}
fn __seen(s: &Node) -> Seen { match &*s.value.borrow() { v @ (V::Null | V::Int(_) | V::Float(_) | V::Bool(_) | V::Str(_)) => Seen::Value(v.clone()), _ => Seen::Count(s.version.get()) } }
fn __follow(s: &Rc<Node>, reader: &Rc<Node>) {
    if s.subs.borrow().is_empty() { for (d, _) in &s.deps.borrow().list { __follow(d, s); } }
    s.subs.borrow_mut().insert(Rc::as_ptr(reader), reader.clone());
}
fn __unfollow(s: &Rc<Node>, reader: &Rc<Node>) {
    let heard = s.subs.borrow_mut().remove(&Rc::as_ptr(reader)).is_some();
    if heard && s.subs.borrow().is_empty() { for (d, _) in &s.deps.borrow().list { __unfollow(d, s); } }
}
/// Something that n has read may have another value now.
fn __tell(n: &Rc<Node>) {
    if n.told.replace(true) { return; }
    if n.kind == Kind::Computed { for reader in n.subs.borrow().values() { __tell(reader); } } else { __ui(|u| u.waiting.insert(n.id, n.clone())); }
}
/// Has something that n has read another value? It is asked in the order in which n has read it, up to the first that has.
fn __outdated(n: &Rc<Node>) -> bool {
    let read: Vec<Rc<Node>> = n.deps.borrow().list.iter().map(|(s, _)| s.clone()).collect();
    read.iter().enumerate().any(|(i, s)| {
        __refresh(s);
        let deps = n.deps.borrow();
        match deps.list.get(i) { Some((_, Seen::Value(v))) => !__same(&s.value.borrow(), v), Some((_, Seen::Count(k))) => s.version.get() != *k, _ => true }
    })
}
/// Computes the value of a computed signal again if it can be another one.
fn __refresh(n: &Rc<Node>) {
    if n.kind != Kind::Computed { return; }
    if n.busy.get() { __trap("a computed signal needs its own value", 0); }
    let (clock, own) = (__ui(|u| u.clock), n.clock.get());
    if own == clock || (own >= 0 && !n.subs.borrow().is_empty() && !n.told.get()) { return; }
    n.told.set(false);
    n.clock.set(-1);
    __holding(|| if own < 0 || __outdated(n) { let v = __run(n); *n.value.borrow_mut() = v; n.version.set(n.version.get() + 1); });
    n.clock.set(clock);
    __settle();
}
/// Runs f; what it reads belongs to n.
fn __run_for<T>(n: Option<Rc<Node>>, f: impl FnOnce() -> T) -> T {
    let before = __ui(|u| std::mem::replace(&mut u.running, n));
    __finally(f, || __ui(|u| u.running = before))
}
/// Runs the closure of n and notes what it reads. The effects that it made the last time end.
fn __run(n: &Rc<Node>) -> V {
    for e in n.made.take() { __stop(&e); }
    let before = n.deps.take();
    n.busy.set(true);
    __finally(|| __run_for(Some(n.clone()), || __call_value(&n.f, &mut [])), || {
        n.busy.set(false);
        let hears = n.kind == Kind::Effect || !n.subs.borrow().is_empty();
        for (s, _) in &before.list { if !hears || !n.deps.borrow().has(s) { __unfollow(s, n); } }
        if n.stopped.get() { __stop(n); }
    })
}
fn __Signal_get(s: &V) -> V {
    let n = __as_node(s);
    let failed = Cell::new(true);
    __finally(|| { __refresh(n); failed.set(false); }, || if let Some(r) = __ui(|u| u.running.clone()) {
        if !failed.get() && r.deps.borrow().has(n) { return; }
        r.deps.borrow_mut().put(n, if failed.get() { Seen::Failed } else { __seen(n) });
        if r.kind == Kind::Effect || !r.subs.borrow().is_empty() { __follow(n, &r); }
    });
    let v = n.value.borrow().clone();
    v
}
fn __Signal_peek(s: &V) -> V { let n = __as_node(s); __refresh(n); let v = n.value.borrow().clone(); v }
/// The signal behind s, which must not be a computed one.
fn __writable(s: &V, line: i64) -> &Rc<Node> { let n = __as_node(s); if n.kind == Kind::Computed { __trap("computed signal is read-only; use .get()", line); } n }
fn __Signal_set(s: &V, x: V, line: i64) {
    let n = __writable(s, line);
    let same = __same(&x, &n.value.borrow());
    *n.value.borrow_mut() = x;
    if same { return; }
    n.version.set(n.version.get() + 1);
    __ui(|u| u.clock += 1);
    for reader in n.subs.borrow().values() { __tell(reader); }
    __settle();
}
fn __Signal_update(s: &V, f: &V, line: i64) { let now = __writable(s, line).value.borrow().clone(); __Signal_set(s, __call_value(f, &mut [now]), line); }
/// Runs an effect for the first time, or when something that it has read has another value.
fn __update(e: &Rc<Node>) -> bool {
    e.told.set(false);
    if e.stopped.get() || (e.clock.get() == 0 && !__outdated(e)) { return false; }
    e.clock.set(0);
    __run(e);
    true
}
/// Runs the effects that wait, and those that wait because of them.
fn __settle() {
    if __ui(|u| u.held > 0 || u.settling || u.waiting.is_empty()) { return; }
    let turn = __ui(|u| { u.settling = true; u.turn += 1; u.turn });
    __finally(|| while let Some((_, e)) = __ui(|u| u.waiting.pop_first()) {
        if e.turn.replace(turn) != turn { e.runs.set(0); }
        if !__update(&e) { continue; }
        e.runs.set(e.runs.get() + 1);
        if e.runs.get() > 100 {
            for x in __ui(|u| std::mem::take(&mut u.waiting)).into_values() { x.told.set(false); }
            __trap("effects do not come to an end: one has run 100 times", 0);
        }
    }, || __ui(|u| u.settling = false));
}
/// Runs f; effects wait.
fn __holding<T>(f: impl FnOnce() -> T) -> T { __ui(|u| u.held += 1); __finally(f, || __ui(|u| u.held -= 1)) }
/// Runs f; the effects of what it changes wait until it has ended.
fn __hold<T>(f: impl FnOnce() -> T) -> T { let v = __holding(f); __settle(); v }
fn __effect(f: V) -> V {
    let e = __node(Kind::Effect, V::Null, f);
    if __ui(|u| u.rendering > 0) { e.stopped.set(true); return V::Node(e); }
    if let Some(r) = __ui(|u| u.running.clone()) { r.made.borrow_mut().push(e.clone()); }
    __hold(|| { __update(&e); });
    V::Node(e)
}
fn __use_effect(f: V) { __effect(f); }
fn __stop(e: &Rc<Node>) {
    e.stopped.set(true);
    for (s, _) in e.deps.take().list { __unfollow(&s, e); }
    for inner in e.made.take() { __stop(&inner); }
}
fn __Effect_stop(e: &V) { __stop(__as_node(e)); }
fn __batch(f: &V) { __hold(|| { __call_value(f, &mut []); }); }
fn __untracked(f: &V) -> V { __run_for(None, || __call_value(f, &mut [])) }

// ---- UI: views ----
/// A view: its HTML, the plain text of its own text nodes, the number of its nodes and how many of them are elements.
fn __view(html: String, text: String, nodes: i64, elements: i64) -> V { __record("<View>", vec![V::Str(html), V::Str(text), V::Int(nodes), V::Int(elements)]) }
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
/// The signal with the path of the app; () as long as nobody has asked for it.
fn __where() -> V {
    if let Some(n) = __ui(|u| u.place.clone()) { return V::Node(n); }
    let n = __node(Kind::Signal, V::Null, V::Null);
    __ui(|u| u.place = Some(n.clone()));
    V::Node(n)
}
fn __absolute(to: &str) -> String { if to.starts_with('/') { to.to_string() } else { format!("/{}", to) } }
fn __route_path() -> String {
    let at = __where();
    if __same(&__Signal_peek(&at), &V::Null) { *__as_node(&at).value.borrow_mut() = V::Str(__absolute(&std::env::var("HATTELE_PATH").unwrap_or_default())); }
    __disp(&__Signal_get(&at))
}
/// What comes after a "#" is a place in the page, unless that is where the path is.
fn __navigate(to: &str) {
    let to = __absolute(to);
    let path = if __ui(|u| u.hash) { &to[..] } else { to.split('#').next().unwrap_or("/") };
    __Signal_set(&__where(), __strv(path), 0);
}
fn __router_mode(mode: &str) { __ui(|u| u.hash = mode == "hash"); }
fn __link(to: &str, attrs: &Dict, children: &Arr, line: i64) -> V {
    let mut m = __attrs(&attrs.borrow(), line);
    m.put(__strv("href"), V::Str(format!("{}{}", if __ui(|u| u.hash) { "#" } else { "" }, __absolute(to))));
    __element("a", &m, "", &__html_of(&__fragment(children)))
}
fn __route(pattern: &str, f: V) -> V { __record("<Route>", vec![__strv(pattern), f]) }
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
        if let Some(name) = w.strip_prefix(':') { set(name, __unescape_url(h)); } else if w != "*" && w != h && *w != __unescape_url(h) { return None; }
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
    __ui(|u| u.lost = true);
    __element("div", &__pairs(&[("class", "ht-not-found")]), "", &__escape(&format!("404: {}", path)))
}

// ---- UI: data, rendering ----
/// A Query: the signals for state, data and error, then what it asks for.
fn __query(method: &str, url: &str, body: &str, json: bool) -> V {
    let empty = if json { __variant("Null", vec![]) } else { __strv("") };
    let q = __record("<Query>", vec![__signal(__strv("loading")), __signal(empty), __signal(__strv("")), __strv(method), __strv(url), __strv(body), V::Bool(json)]);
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
    let (method, mut url, body) = (text(3).to_uppercase(), text(4), text(5));
    let lower = url.to_ascii_lowercase();
    let whole = if method.is_empty() || !method.bytes().all(|b| b.is_ascii_uppercase()) { Err(format!("invalid HTTP method {}", __quote(&method))) } else if lower.starts_with("http://") || lower.starts_with("https://") { Ok(()) } else {
        match std::env::var("HATTELE_BASE_URL") {
            Ok(base) if !base.is_empty() => { url = format!("{}{}", base.trim_end_matches('/'), __absolute(&url)); Ok(()) }
            _ => Err(format!("query: relative URL {} needs an absolute URL or HATTELE_BASE_URL outside the browser", __quote(&url))),
        }
    };
    let answer = whole.and_then(|_| match &method[..] {
        "GET" => __curl(&["-f"], &url, ""),
        "HEAD" => __curl(&["-f", "-I"], &url, "").map(|_| String::new()),
        _ => __curl_send(&["-f", "-X", &method], &url, "text/plain; charset=utf-8", &body),
    }).map(V::Str).and_then(|t| {
        if !__truthy(&__record_part(q, 6)) { return Ok(t); }
        let v = __json_parse(__as_text(&t));
        if __is_var(&v, "Ok") { Ok(__variant_arg0(&v)) } else { Err(__disp(&__variant_arg0(&v))) }
    });
    let set = |i: usize, v: V| __Signal_set(&__record_part(q, i), v, 0);
    __hold(|| match answer {
        Ok(v) => { set(2, __strv("")); set(1, v); set(0, __strv("ok")); }
        Err(e) => { set(2, V::Str(e)); set(0, __strv("error")); }
    });
}
/// The HTML of an app. It is made once: no effects run and no queries ask, and what the app changes on the way counts afterwards.
fn __render_to_string(f: &V) -> String {
    let (at, path) = (__where(), __Signal_peek(&__where()));
    __hold(|| {
        __ui(|u| u.rendering += 1);
        __finally(|| __run_for(None, || __html_of(&__call_value(f, &mut []))), || { __ui(|u| u.rendering -= 1); __Signal_set(&at, path, 0); })
    })
}
/// There is no page to put the app into: it is what a server that renders pages will show.
fn __mount(_selector: &str, f: V) { __ui(|u| u.root = Some(f)); }
fn __hydrate(selector: &str, f: V) { __mount(selector, f); }

// ---- UI: a server for the pages of the app ----
/// What the app shows for a path, and the status: 404 where it has no route.
fn __page(path: &str) -> (i64, String) {
    let (at, before, root) = (__where(), __Signal_peek(&__where()), __ui(|u| { u.lost = false; u.root.clone() }));
    __hold(|| {
        __Signal_set(&at, V::Str(__absolute(path)), 0);
        let html = __finally(|| root.map_or_else(String::new, |f| __render_to_string(&f)), || __Signal_set(&at, before, 0));
        (if __ui(|u| u.lost) { 404 } else { 200 }, html)
    })
}
/// A file next to the program that a page may ask for: nothing hidden, and nothing that the server itself is made of.
fn __page_file(dir: &std::path::Path, own: &str, path: &str) -> Option<Vec<u8>> {
    let parts: Vec<&str> = path.split(['/', '\\']).collect();
    let name = parts.last()?.to_lowercase();
    if ["", own, "server.mjs", "index.html"].contains(&&name[..]) || name.ends_with(".ht") { return None; }
    // Windows drops a dot or a space at the end of a name, and ":" leads to other streams of a file.
    if parts.iter().any(|p| p.starts_with('.') || p.contains([':', '\0']) || p.ends_with(['.', ' '])) { return None; }
    let file = parts.iter().fold(dir.to_path_buf(), |d, p| d.join(p));
    if file.is_file() { std::fs::read(file).ok() } else { None }
}
/// Answers like the server that src/pages.ts makes for Node and Bun.
fn __serve_pages(port: i64, title: &str) {
    let args: Vec<String> = std::env::args().collect();
    let given = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned().filter(|v| !v.is_empty());
    let host = given("--host").unwrap_or_else(|| "127.0.0.1".to_string());
    let port = given("--port").or_else(|| std::env::var("PORT").ok().filter(|p| !p.is_empty())).unwrap_or_else(|| port.to_string());
    let number = port.parse::<u16>().map_err(|_| format!("port {} is not between 0 and 65535", port));
    let listener = number.and_then(|p| TcpListener::bind((host.as_str(), p)).map_err(|e| e.to_string())).unwrap_or_else(|e| {
        __err_write(&format!("hattele ssr server: cannot bind {}:{}: {}\n", host, port, e));
        std::process::exit(1)
    });
    __out_write(&format!("hattele ssr server listening on http://{}:{}\n", host, listener.local_addr().map_or(port, |a| a.port().to_string())));
    let program = std::env::current_exe().unwrap_or_default();
    let own = program.file_name().map_or_else(String::new, |n| n.to_string_lossy().to_lowercase());
    let dir = program.parent().map(|d| d.to_path_buf()).unwrap_or_default();
    let code = std::fs::read(dir.join("app.mjs")).unwrap_or_default();
    let head = format!("<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>{}</title>\n</head>\n<body>\n<div id=\"app\">", __escape(title));
    let tail = "</div>\n<script type=\"module\" src=\"/app.mjs\"></script>\n</body>\n</html>\n";
    let fresh = [("cache-control".to_string(), "no-store".to_string())];
    __http_serve(listener, |q| {
        let path = __unescape_url(&q.path);
        if path == "/app.mjs" { return __http_answer(q, 200, __content_type(&path), &fresh, &code); }
        if let Some(data) = __page_file(&dir, &own, &path) { return __http_answer(q, 200, __content_type(&path), &[], &data); }
        if path == "/favicon.ico" { return __http_answer(q, 204, "text/plain", &[], b""); }
        let target = if q.query.is_empty() { q.path.clone() } else { format!("{}?{}", q.path, q.query) };
        let (status, html) = __guarded(1, || __page(&target)).unwrap_or_else(|e| { __err_write(&format!("error in the page: {}\n", e)); (500, String::new()) });
        __http_answer(q, status, __content_type(".html"), &fresh, [&head, &html, tail].concat().as_bytes())
    });
}
