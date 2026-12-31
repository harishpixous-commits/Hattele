// ---- handles ----
/// What is open, by the numbers in the handles.
type Open<T> = OnceLock<Mutex<HashMap<usize, T>>>;
fn __open<T>(list: &'static Open<T>) -> MutexGuard<'static, HashMap<usize, T>> { list.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner()) }
/// Keeps x and gives the handle for it.
fn __keep<T>(list: &'static Open<T>, kind: &str, x: T) -> V {
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);
    let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    __open(list).insert(id, x);
    __objv(&format!("<{}>", kind), vec![("id".to_string(), V::Int(id as i64))])
}
fn __handle_id(v: &V) -> usize { match __get_field(v, "id", 0) { V::Int(i) => i as usize, _ => 0 } }

// ---- channels and threads ----
// A value that goes to another thread is copied whole, so no thread sees what another one has.
unsafe impl Send for V {}
fn __own(v: &V) -> V { __own_parts(v, &mut HashMap::new()) }
/// seen: the parts that are copied already, by their addresses. What was one thing stays one thing.
fn __own_parts(v: &V, seen: &mut HashMap<usize, V>) -> V {
    let at = match v {
        V::Arr(a) => Rc::as_ptr(a) as usize,
        V::Map(m) | V::Set(m) => Rc::as_ptr(m) as usize,
        V::Obj(o) => Rc::as_ptr(o) as usize,
        V::Closure(c) => Rc::as_ptr(c) as usize,
        V::Cell(c) => Rc::as_ptr(c) as usize,
        V::Node(n) => Rc::as_ptr(n) as usize,
        _ => return v.clone(),
    };
    if let Some(done) = seen.get(&at) { return done.clone(); }
    if let V::Cell(c) = v {
        // A closure can hold a variable that holds the closure.
        let copy = Rc::new(RefCell::new(V::Null));
        seen.insert(at, V::Cell(copy.clone()));
        let inner = __own_parts(&c.borrow(), seen);
        *copy.borrow_mut() = inner;
        return V::Cell(copy);
    }
    let mut own = |x: &V| __own_parts(x, seen);
    let copy = match v {
        V::Arr(a) => __arrv(a.borrow().iter().map(own).collect()),
        V::Map(m) => V::Map(__dict(__map_from(m.borrow().iter().map(|(k, x)| (own(k), own(x))).collect()))),
        V::Set(m) => V::Set(__dict(__map_from(m.borrow().iter().map(|(k, _)| (own(k), V::Null)).collect()))),
        V::Obj(o) => {
            let o = o.borrow();
            let fields = o.fields.iter().map(|(k, x)| (k.clone(), own(x))).collect();
            __obj(&o.name, o.variant, fields, o.items.iter().map(own).collect())
        }
        V::Closure(c) => __closure(c.id, c.caps.iter().map(own).collect()),
        V::Node(n) => { let value = own(&n.value.borrow()); V::Node(__node(n.kind, value, own(&n.f))) }
        _ => v.clone(),
    };
    seen.insert(at, copy.clone());
    copy
}
type Chan = Arc<(Mutex<ChanState>, Condvar)>;
struct ChanState { queue: std::collections::VecDeque<V>, closed: bool }
static __CHANS: Open<Chan> = OnceLock::new();
fn __chan(v: &V) -> Chan { __open(&__CHANS).get(&__handle_id(v)).cloned().unwrap_or_else(|| __not_a("Chan", v)) }
fn __chan_state(c: &Chan) -> MutexGuard<'_, ChanState> { c.0.lock().unwrap_or_else(|e| e.into_inner()) }
fn __channel_new() -> V { __keep(&__CHANS, "Chan", Arc::new((Mutex::new(ChanState { queue: Default::default(), closed: false }), Condvar::new()))) }
fn __chan_send(c: &V, v: &V, line: i64) {
    let c = __chan(c);
    let v = __own(v);
    let mut st = __chan_state(&c);
    if st.closed { drop(st); __trap("chan_send on closed channel", line); }
    st.queue.push_back(v);
    c.1.notify_one();
}
/// The next value; None when the channel is closed and empty, or at the end of the time.
fn __chan_next(c: &V, time: Option<std::time::Duration>) -> Option<V> {
    let (c, start) = (__chan(c), std::time::Instant::now());
    let mut st = __chan_state(&c);
    loop {
        if let Some(v) = st.queue.pop_front() { return Some(v); }
        if st.closed { return None; }
        st = match time {
            None => c.1.wait(st).unwrap_or_else(|e| e.into_inner()),
            Some(t) => { let left = t.saturating_sub(start.elapsed()); if left.is_zero() { return None; } c.1.wait_timeout(st, left).unwrap_or_else(|e| e.into_inner()).0 }
        };
    }
}
fn __chan_recv(c: &V, line: i64) -> V { __chan_next(c, None).unwrap_or_else(|| __trap("chan_recv on closed channel", line)) }
fn __chan_try_recv(c: &V) -> Option<V> { __chan_recv_timeout(c, 0) }
fn __chan_recv_timeout(c: &V, ms: i64) -> Option<V> { __chan_next(c, Some(std::time::Duration::from_millis(ms.max(0) as u64))) }
fn __chan_close(c: &V) { let c = __chan(c); __chan_state(&c).closed = true; c.1.notify_all(); }

/// Room for deep recursion. The system gives a thread its memory only when it uses it.
fn __thread<T: Send + 'static>(megabytes: usize, f: impl FnOnce() -> T + Send + 'static) -> std::io::Result<std::thread::JoinHandle<T>> { std::thread::Builder::new().stack_size(megabytes << 20).spawn(f) }
static __THREADS: Open<std::thread::JoinHandle<Result<V, String>>> = OnceLock::new();
fn __spawn(f: &V) -> V {
    let f = __own(f);
    let run = move || { let f = f; __guarded(2, || __own(&__call_value(&f, &mut []))) };
    __result(__thread(64, run).map(|t| __keep(&__THREADS, "Thread", t)).map_err(|e| e.to_string()))
}
fn __thread_join(t: &V) -> V {
    let t = __open(&__THREADS).remove(&__handle_id(t));
    __result(match t { Some(t) => t.join().unwrap_or_else(|_| Err("unexpected failure".to_string())), None => Err("thread_join on an unknown or already-joined Thread".to_string()) })
}
/// Runs the program.
fn __start(main: fn()) {
    if cfg!(target_family = "wasm") { return main(); }
    match __thread(512, main) { Ok(t) => if t.join().is_err() { std::process::exit(101); }, Err(_) => main() }
}
