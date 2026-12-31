# The Hattele Language — Specification (v1.0)

Hattele is a Rust-like, statically-checked systems language with first-class
contracts and machine-checked proof obligations. Source files use `.ht`.
Semicolons terminate statements; the last expression of a block is its value
(no semicolon). `//` and nested `/* */` comments.

## 1. Items

```
item      := attr* visibility? (function | struct | enum | impl | trait | const | type | mod | use)
visibility:= 'pub'
attr      := '#[' ident ( '(' ... ')' )? ']'        // #[total] #[never_panics] #[unconfined] #[derive(...)]
crateAttr := '#![' ... ']'                          // #![total] at file head
```

- `fn name<Generics>(params) -> Type contracts? block`
- `const NAME: Type = expr;` (type required)
- `type Alias<...> = Type;`
- `struct Name<...> { field: Type, ghost g: { expr }, }` | tuple `struct Name(Type, ...);` | unit `struct Name;`
- `enum Name { Variant, Variant(Type, ...), Variant { field: Type } }`
- `impl<...> [Trait for] Type { fn/const/type items }`
- `trait Name<...> { fn sig; fn sig { default body } const ...; }`
- `mod name;` loads `name.ht` / `name/mod.ht`; `mod name { items }` inline; `use a::f;` (see Namespaces in section 6).
- A type has one method of a name: its own `fn name` next to a trait's default `name`, or two traits
  that both have one, is `duplicate-definition`.

### Functions and contracts

```
#[total] pub fn at(&self, i: i64) -> i64
    requires { i >= 0 && i < len(self.data) }
    ensures  { result >= 0 }
    decreases { i }            // termination measure (with #[total])
{ ... }
```

Contract clauses: `requires { boolExpr }` (assumed on entry, enforced at runtime in
debug), `ensures { boolExpr }` (`result` names the return value), `invariant { boolExpr }`,
`decreases { intExpr }`. In `ensures`, `x.old` is the value of a reference on entry, `x.new` and
`x.now` the current one. The verifier keeps them apart; the check that a debug build makes while
it runs has no copy of the old value yet and reads the current one for all three.
Attributes: `#[total]` (the function and everything it runs has to be shown to end, see section 3),
`#[never_panics]` (nothing it runs may stop the program, see section 5), `#[unconfined]` (I/O allowed;
documentation-level in v1), `#![total]` / `#![never_panics]` crate defaults; trait default method
bodies are used when an impl omits them.

Parameters: `name: Type`, `mut name: Type`, `&self`, `&mut self`, `self`. Parameter and
return types may be omitted; section 2 says how they are found.

## 2. Types

`i8 i16 i32 i64 u8 u16 u32 u64 usize isize f32 f64 bool char str`
`Vec<T>`, `Option<T>`, `Result<T, E>`, `Map<K, V>`, `[T; N]`, `[T]`, `(A, B, ...)`, `()`,
`&T`, `&mut T`, `dyn Trait`, generic names `T`, user struct/enum/alias names, paths.

References are erased at runtime (values are shared where the host semantics requires);
the checker distinguishes `&self` (no field assignment) from `&mut self`.

### Type rules

Every expression has one type, known before the program runs. What does not fit is an error,
and so is a type nothing in the program decides (`type-unknown`: write an annotation).

- `let` types, closure types, omitted parameter and return types and the type arguments of
  generic code are worked out from their use.
- A function with omitted parameter types, or with generics, has its own code for each set of types
  it is called with, and each is checked, verified and compiled like a function that was written for
  these types. So `fn add(a, b) { a + b }` works for two numbers and for two strings and is an error
  for one of each, and a generic function may use its value twice when it is called with `i64`, not
  when it is called with `str`. A message about such a function that is not the same for all its types
  names them. A function that calls itself with a new type each time has no end of codes (`too-many-types`).
- The only conversions without `as` or a call: any integer where another integer type is
  declared (range-checked, section 4) and an integer where a float is declared. In arithmetic
  and comparisons an integer and a float give a float. `str`, `char`, `bool`, `Option` and
  `Result` never convert by themselves.
- `==` and `!=` need two values of the same type (not functions). They compare part by part, so a
  value with a NaN in it is not equal to itself; signals and handles are equal only to themselves.
  `< <= > >=` work on numbers, `str` and `char`. `sort`, `min` and `max` also order `bool` (`false`
  first), tuples and `Vec` (element by element), `Option` (`None` first) and `Result` (`Ok` first);
  text is ordered by code point and NaN comes last. A struct or enum has no order: use `sort_by_key`
  or `sort_by`.
- `& | ^` take two integers or two `bool`s; both sides run.
- `as` converts between numbers, from `bool` and `char` to an integer, from an integer to
  `char`, and anything printable to `str`. Text becomes a number with `parse`, `int` or `float`.
- Conditions are `bool`. The branches of an `if` or `match` whose value is used have one type;
  an `if` without `else` has no value.
- A generic function (`fn say<T: Show>(x: T)`) takes every type that implements the trait. A trait value
  (`x: Show`, `Vec<Show>`) says at run time which type it is, and only a struct can do that so far: put an
  enum, a number or a text into one. A trait method with type parameters of its own cannot be called on
  a trait value (`unsupported`).
- A name means its innermost binding: a local, then the program's own functions and constants,
  then the built-in functions. Two items of the same kind cannot share a name.

## 3. Expressions (precedence low → high)

assignment `= += -= *= /= %= <<= >>=` · range `.. ..=` · `||` · `&&` ·
`== !=` · `< <= > >=` · `|` · `^` · `&` · `<< >>` · `+ -` · `* / %` ·
`as` cast · unary `- ! ~ * & &mut` · postfix calls/index/field/method/`?`

So `a + b as i64 * 2` is `a + ((b as i64) * 2)`, and `-x.abs()` is `-(x.abs())`. `!` turns a `bool`
around and flips the bits of an integer, as `~` does: `-1 - x`, or the largest value minus `x` for an
unsigned type.

Forms: literals (int decimal/hex/oct/bin with `_`, floats, both with an optional
type suffix as in `200u8` or `1.5f32`, strings with `\n \t \r \\ \" \' \0 \x41 \u{...}` and
line continuations (any other escape is an error), raw strings `r"..."`/`r#"..."#`, chars), names (letters and digits of any script, `_`)/paths, tuple `(a, b)`,
array `[a, b]`, repeat `[v; n]` / `vec![v; n]`, struct literals `Name { f: v, g }`, blocks, `if/else if/else`,
`match`, `while`, `loop`, `for pat in expr`, closures `|a, b| expr` / `|a| { block }`,
calls `f(x)`, associated `Type::method(x)`, methods `x.m(y)`, turbofish `x.m::<T>(y)`,
fields `x.f`, tuple index `x.0`, indexing `v[i]`, slicing via ranges in `for`,
casts `e as T`, `return e`, `break e`, `continue`,
macros `println!(...) print! eprintln! eprint! format! assert!(c, msg) assert_eq!(a, b) assert_ne!(a, b) panic!(msg) todo!() unimplemented!() unreachable!() vec![...] dbg!(e) prove! { e }`
(also `debug_assert!`, `debug_assert_eq!`, `debug_assert_ne!`; the message of an assertion is only made when it fails).
`Map<K, V>` methods: `new insert get remove contains_key keys values clear len is_empty clone`; `m[k]` indexing panics on missing keys.

### Control flow and order

`return`, `break`, `continue` and `?` are expressions of type `!` and may stand wherever an
expression may: `let n = match x { Some(v) => v, None => return 0 };`, `f(1, if c { break } else { 2 })`.
What was to run after them does not run. `break e` gives a `loop` its value. The condition of a
`while` is not part of the loop, so it can hold no `break` or `continue` (`break-outside`).

As in Rust, operands, arguments, elements and fields run from left to right, fields in the order
in which the program writes them. `&&`, `||`, `if` and `match` run only what they need. An assignment
computes its value first and then the place, so `v[i] = { i = 0; 5 }` writes `v[0]`, and `x += e`
reads `x` after `e` has run. All backends keep this order, also when an operand leaves the function.

### Constants

A constant is a fixed value that is known when the program is checked: literals, other constants,
operators, casts, `if`, `match`, tuples, arrays, `vec![..]`, structs and enum values. A call, a loop or
a constant that needs itself is an error (`const-expr`), and so is a value that cannot be computed, like
`1 / 0`, even if nothing uses it. Every use stands for the value, so a `Vec` constant is a new `Vec`
each time.

### Patterns

`name`, `mut name`, `_`, literals, ranges `0..=9`, tuples `(a, b)`, struct
`Name { f, g: pat, .. }`, variants `Enum::Var(pat)` / `Some(pat)` / unit `None`,
references `&pat`, or-patterns `A | B` (match arms, with optional `if guard`).
A `match` has to cover every value: enums, `bool`, tuples and structs at any depth, integer and
`char` ranges, with `_` for `str` and floats. Missing patterns are listed (`non-exhaustive`), an
arm that can never be reached is a warning (`unreachable-arm`), and the pattern of a `let` or
`for` has to match always (`refutable-pattern`).

### Loops and termination annotations

`while c invariant { P } decreases { m } { ... }`, `loop invariant { P } decreases { m } { ... }`,
`for x in iter invariant { P } { ... }`. A `for` over a range or a collection ends by itself: the
loop may not change the variable or field it goes over (`use-while-borrowed`; go over a `.clone()`
or over the indices). In a `#[total]` function, and in all functions that it runs,

- `while` and `loop` need a `decreases` measure that is known to stay non-negative and gets smaller
  on every pass;
- a call that can lead back to its function, directly or through other functions, methods and
  implementations of a trait, has to make the measure smaller: the `decreases` of the called function,
  worked out for its arguments, is below the one that the caller had when it began. Without a
  `decreases` the measure is the first argument, if it is an integer;
- what waits for something outside of the program (`input`, `serve`, `chan_recv`, …) or runs a
  function that is not known there is never shown to end.

What cannot be shown is `unknown`, with the function and the line that is the reason.

## 4. Semantics notes

- Integers are exact in the JS safe range ±(2⁵³−1). Debug arithmetic traps on overflow,
  division/remainder by zero, bad shifts, out-of-bounds indexing. `--release` wraps
  (`wrapping_*` methods always wrap; `saturating_*` clamp).
- `i8 i16 i32 u8 u16 u32` arithmetic is held to the declared width: a result outside it
  traps in debug and wraps in release, on every backend. `wrapping_*`/`saturating_*` use the
  declared width too. A literal outside its declared type is a compile error (`literal-range`).
- `&mut` to a scalar (`int`, float, `bool`, `char`, `str`) is allowed as a call argument, on
  a variable, field or element; writes are visible to the caller when the call returns.
  Binding, storing or returning one, or replacing a whole `Vec`/struct through `&mut`, is
  rejected (`mut-ref-unsupported`), as are borrowing an immutable variable
  (`borrow-immutable`), borrowing one variable twice in a call (`double-mut-borrow`), using it in
  a later argument of the same call, as in `f(&mut n, n)` (`use-while-borrowed`), and writing
  through `&T` (`assign-shared-ref`).
- Float division by zero yields ±∞ (IEEE), as in Rust, and creates no obligation.
- Calls nest until the stack is full, which ends the program with `stack overflow`: after 200,000
  calls on the VM and at the limit of the JS engine or the operating system elsewhere.
- Strings are immutable; `+` concatenates; indexing yields `char` (codepoint);
  `s[i]` bounds are codepoint indices.
- A number becomes text with the fewest digits that give it back and never with an exponent: `1e21`
  is `1000000000000000000000`, a whole float has no `.0`, and there are `inf`, `-inf` and `NaN`. Zero
  has no sign. `{:.2}` rounds the exact value, and what lies in the middle goes to the even digit.
- `s.parse::<T>()` reads the whole text, with spaces around it if there are any: `-12` and `+7`, for a
  float also `1e3`, `.5`, `inf` and `NaN`, `true` or `false`, one `char`. Anything else, and a number
  that does not fit in `T`, is an `Err`. `int(s)` and `float(s)` stop the program there. None of the
  messages holds the text, which may be a secret. `int(x)` of a float is `x as i64`.
- `clone()` copies all that a value holds, at any depth. Closures, signals and handles stay the ones
  they are. A handle (a socket, a database, a channel, an arena, a signal, a view) is equal only to itself,
  prints as its kind, like `<Tcp>`, and is `null` in JSON. After `tcp_close` or `db_close` every other
  use of it is an error. `clamp(low, high)` needs `low <= high`. `min(a, b, ...)` and `max` take two or
  more values.
- An integer `pow`, `lcm`, `binom` or `sum` whose result is outside ±(2⁵³−1) stops the program, on every
  backend and in every build mode.
- Every built-in that a backend has gives the same answer there (`test/builtins.ts` calls all that only
  compute, `test/fixtures/host.ht` those for files, programs, HTTP, sockets and secrets, and
  `test/fuzz_signals.ts` writes random programs with signals).
- `sin cos tan exp ln log2 log10 sqrt powi powf` and `pow` of floats give the float nearest to the exact
  value. The functions of processors, C libraries and browsers do not, and differ from each other;
  `test/math.test.ts` holds the proof that these do.
- `Vec<T>` is a growable array. Methods include (non-exhaustive): `len is_empty push pop
  insert get first last iter into_iter cloned collect map filter fold reduce sum count
  find any all min max sort sort_by sort_by_key reverse retain enumerate zip join
  contains`, string methods `chars split split_whitespace lines trim trim_start trim_end
  to_lowercase to_uppercase starts_with ends_with contains replace repeat is_alphabetic
  is_numeric is_whitespace parse as_str to_string`, numeric `abs sqrt floor ceil round
  trunc fract sin cos tan ln log2 log10 exp pow powi powf signum clamp gcd lcm
  rem_euclid div_euclid wrapping_* saturating_* is_nan is_finite is_infinite cmp`,
  Option/Result `unwrap expect unwrap_or unwrap_or_else is_some is_none is_ok is_err ok map and_then flatten`.
  On a `Vec`, `min max min_by max_by reduce first last get find pop` give an `Option`, `None` when
  there is no element. The function given to `sort_by`, `min_by` and `max_by` answers with a number
  like `a.cmp(b)`, or with a `bool` that is true when `a` goes first.
- Builtin functions: `len(x)`, `str(x)`, `int(x)`, `float(x)`, `abs`, `min`, `max`,
  `sqrt`, `pow`, `input()` (next stdin line, `""` at EOF), `args()` (`Vec<str>` program args), `exit(code)`,
  `env(name)`, `env_or(name, default)`, `time_ms()`, `sleep_ms(n)`, `random_i64(bound)` (uniform in `[0, bound)`),
  `read_file(path) -> Result<str, str>`, `write_file(path, content) -> Result<(), str>`.
- JSON: built-in enum `Json { Null, Bool(bool), Num(f64), Str(str), Arr(Vec<Json>), Obj(Map<str, Json>) }`
  with `json_parse(s) -> Result<Json, str>` and `json_stringify(v) -> str`. Match on variants as usual.
  `json_stringify` takes any value: a struct or `Map` becomes an object, a `Vec`, tuple or
  `HashSet` an array, `Some(x)` is `x`, `None` is `null`, and any other enum value is
  `"Name"`, `{"Name": x}`, `{"Name": [x, y]}` or, with named fields, `{"Name": {"field": x}}`.
  `json_parse` keeps the order of the keys, takes the last of two equal ones, reads at most 500
  levels and says in its `Err` which character is wrong.
- Python and npm libraries (VM, JS and native backends; not in browsers or WASM):
  `py_call(module, function, args)` calls a Python function (`function` may be dotted),
  `py_run(code, input)` runs Python code that reads `input` and sets `result`, and
  `npm_call(module, function, args)` calls an export of a Node module or npm package found from
  the working directory, awaiting a promise. `args` is a `Vec`. All return `Result<Json, str>`;
  a Python exception or JS error is the `Err`. Values cross as JSON, and what the library
  prints goes to stderr. Each call starts a new interpreter (tens of milliseconds or more plus
  the library's import time) and keeps no state, so send work in batches. Python comes from
  `python3`/`python`, JavaScript from `node`/`bun`; `HATTELE_PYTHON` and `HATTELE_NODE` name
  another one (a virtualenv's, for example). These calls have effect `exec`, are blocked by
  `--deny-exec` and `--sandbox`, and reject tainted module, function and code arguments
  (data in `args` and `input` is allowed). The called library itself is not sandboxed.
- Backend servers (JavaScript and native programs): `serve(port, handler)` starts an HTTP server.
  `handler` receives a `Request` value with fields `method`, `path`,
  `query`, `body`, `headers`, and returns a response (it may be an `async fn` and may
  take as long as it needs): a `str` (200 text/plain), a
  `Json` value (200 application/json), or a `Response` built by `respond(status, body)`,
  `html_response(body)`, `json_response(v)`, or `file_response(path)` (static files
  with content type by extension, 404 when missing). `with_header(resp, k, v)` and
  `with_cors(resp)` add headers to any response (CORS: allow-origin `*`, common
  methods/headers); a name or value that could start another header stops the program, there and in
  `redirect` and `make_cookie`; `static_response(dir, path)` serves a built SPA directory —
  the file if present under `dir`, else `dir/index.html` (client-route fallback,
  `..` segments stripped). The response helpers also work
  on the VM (pure values); `serve` itself traps on the VM with a clear error — run
  backend programs with `--native`, or build them with `--exe` or `--aot`. See `examples/backend.ht`,
  `examples/webapp.ht`, `examples/spa_backend.ht`, and `docs/FRONTEND.md`.
- HTTP client (all backends): `http_get(url) -> Result<str, str>` and
  `http_post(url, body, contentType) -> Result<str, str>`. They run `curl`, for at most 15 seconds, and
  give the text of the page, also when its status says that it is an error (404, 500). A body has any size
  and goes out as it is. An address begins with `http://` or `https://` (anything else is an `Err`), its
  letters are only letters (no patterns, no options), and at most 20 redirects are followed, to such
  addresses only. The settings in the user's `.curlrc` do not count.
- UI in Hattele (all backends for HTML rendering; reactive/DOM builtins need
  the web/JS backend): `ui_text(s) -> str` (HTML-escapes text), `ui_attr(s) -> str`
  (escapes an attribute value), `ui_el(tag, attrs: Map<str, str>, children: Vec<str>) -> str`
  (validates tag/attribute names, self-closes void elements),
  `ui_fragment(children) -> str`, `ui_classes(names: Vec<str>) -> str`,
  `ui_doc(title, body, css) -> str` (full HTML5 document with viewport meta and
  optional inline style). Browser DOM builtins: `dom_mount(selector, html)`,
  `dom_set(selector, html)`, `dom_text(selector, text)`, `dom_value(selector) -> str`,
  `dom_attr(selector, name, value)`, `dom_on(selector, event, closure)`,
  `dom_remove(selector)`, `dom_append(selector, html)`, and
  `web_fetch(method, url, body) -> Future<Result<str, str>>` (browser `fetch`).
  These trap with guidance on non-browser targets. Build an app with
  `hattele build app.ht --target web -o app.html` (self-contained file) or
  `-o dist` (`dist/index.html` + `dist/app.mjs`), or serve it through
  `static_response("dist", req.path)`.
- Reactive UI framework in Hattele. The rules are the same on every backend; a live page exists only in a
  browser. Elsewhere `render_to_string(|| app) -> str` gives the HTML, `navigate` sets the route path (until
  then `route_path()` is `HATTELE_PATH` or `/`), and queries ask with `curl` (an absolute URL, or a relative
  one with `HATTELE_BASE_URL`).
  - Signals: `signal(init)` / `state(init) -> Signal<T>` (`.get/.peek/.set/.update`),
    `computed(|| ...) -> Signal<T>`, `effect(|| ...) -> Effect` (`.stop`), `use_effect(|| ...)`,
    `batch(|| ...)`, `untracked(|| ...)`. A computed value is worked out when somebody asks for it, and again
    only when something that it has read has another value now. An effect runs when it is made, and again when
    something that it has read has another value: before `set` or `update` returns, in the order in which the
    effects were made. Inside `batch`, another effect or a drawing they wait until that has ended. An effect
    that another one makes ends when that one runs again or stops; made inside `untracked` it lasts. Setting a
    number, a text or a `bool` to the value that it has changes nothing; setting a list or a struct always
    counts as a change. What cannot come to an end is an error: a computed value that needs itself, effects of
    which one has run 100 times.
  - Views are values that never change: `el(tag, attrs, Vec<View>)`, `text(s)`, `fragment(Vec<View>)`,
    `when(cond, || view)`, `each(items, |x| view)`, `each_keyed(items, |x| key, |x| view)`;
    `on(view, event, |e| ...)` is the same view with a handler more. A component is a function that returns a
    `View`. Forms that show a signal and write to it: `field(Signal<str>, attrs)`,
    `number_field(Signal<i64>, attrs)`, `checkbox(Signal<bool>, attrs)`,
    `select_field(Signal<str>, Vec<str>, attrs)`. Events: `ev_value(e)`, `ev_checked(e)`, `ev_key(e)`,
    `ev_target(e)`, `ev_prevent(e)`. CSS: `style(css)` and `scoped(scope, css, children)` (rewrites selectors
    under `.ht-<scope>`, `:self` for the wrapper).
  - Pages: `mount(selector, || app)` draws the app into an element, `hydrate(selector, || app)` takes over the
    HTML that a server has made there; without a browser both only name the app that the page server shows.
    When something changes that the app has read, it is drawn again after the code that runs now, once for all
    changes, and only what is different is changed in the page. What `state`, `use_effect`, `query_fetch` and
    `query_json` have made in a component belongs to the place of the call: the calls that lead there, the key
    of a row of `each_keyed` (in `each` its position) and the route. It is there again in the next drawing,
    also behind an `if`, and ends when a drawing does not come to that place. `use_effect` runs after the
    drawing. In `render_to_string` no effects run and no queries ask (they stay `loading`). An error in a
    handler, an effect or a drawing goes to the console and ends nothing else.
  - Routes: `route(pattern, |params| view)`, `router(Vec<Route>)` (`:param` segments plus query values in
    `Map<str, str>`; patterns that end in `*` come last; without a route that fits it shows the path and `404`),
    `link(to, attrs, children)`, `navigate(to)` (`/docs#intro` scrolls to the element with this id),
    `route_path()`, `router_mode(mode)` (`auto`: history on HTTP, hash on `file://`).
  - Data: `query_fetch(method, url, body) -> Query<str>`, `query_json(url) -> Query<Json>` (`.state()` =
    `"loading"|"ok"|"error"`, `.data()`, `.error()`, `.reload()`).
  - `hattele build app.ht --target web --ssr -o dist` writes `app.mjs`, `index.html` and `server.mjs`
    (`node dist/server.mjs --port 3000`, or `bun`); with `--aot` a native `server` (`server.exe` on Windows)
    in place of `server.mjs`, which needs neither. Both take `--port` and `--host` (or `PORT`) and answer alike:
    each path with the HTML of the app, a path without a route with status 404, an app that fails with status
    500, and the files of the folder with their type; hidden files, `.ht` files and the server itself are not
    given away.
  - `hattele dev app.ht [--port 3000] [--host 127.0.0.1] [--no-ssr]` is the same server with live reload
    (events at `/__hattele/reload`): it builds again when the file or one of its modules changes, and an app
    that does not compile, or has a failed obligation, leaves the last good one in place. See
    `examples/ui_framework.ht` and `docs/FRONTEND.md`.
- Math stdlib (all backends, exact integers): `gcd(a, b)`, `lcm(a, b)`,
  `is_prime(n) -> bool`, `prime_factors(n) -> Vec<i64>`, `binom(n, k)`,
  `mod_pow(base, exp, modulus)`. Integer methods also include `gcd`/`lcm`.
- Bound database parameters: `pg_query_p(pg, sql, params)` / `pg_exec_p(...)`
  use the PostgreSQL extended query protocol (Parse/Bind/Describe/Execute/Sync;
  `$1`, `$2`, ... placeholders, values sent separately from SQL), and
  `my_query_p(my, sql, params)` / `my_exec_p(...)` use `?` placeholders with
  strict escaping. MySQL `caching_sha2_password` full auth is supported via RSA
  public-key exchange (PKCS#1 v1.5) on VM, JS and AOT backends.
- Database (VM and JavaScript; synchronous SQLite of Bun, or of Node 22 and newer): `db_open(path) -> Db`,
  `db_exec(db, sql) -> Result<(), str>` (DDL/multi-statement, incl.
  `PRAGMA journal_mode=WAL` for synced/WAL durability), `db_run(db, sql, params)`,
  `db_query(db, sql) -> Result<Vec<Map<str, Json>>, str>`, `db_query_p(...)` with
  `Vec<Json>` bound parameters, `db_close(db)`. All calls are synchronous; errors are
  `Err(str)` values, and only `db_open` stops the program when it cannot open the file. An `Arr` or `Obj` parameter is stored as its JSON text,
  a `Bool` as 0 or 1. An integer outside ±(2⁵³−1) in a column is an `Err`: it is never rounded.
  Native programs (`--aot`) have no SQLite and trap with a clear error.
- AOT native backend: `hattele build --target rust` emits a single-file Rust program
  (a runtime + one Rust fn per Hattele fn and set of types it is called with;
  `serve` uses the networking of `std`). `hattele build --aot` compiles it
  with `rustc` (auto-detects the GNU toolchain on Windows) to a small native binary
  (measured ~5 MB, ms startup). The Rust prelude is compiled once into a cached
  rlib (`~/.hattele/cache/aot`, override with `HATTELE_CACHE` or `HATTELE_AOT_CACHE`) and programs
  link against it, so later `--aot` builds skip the prelude (about 1 s warm vs
  about 11 s single-file; `HATTELE_NO_CACHE=1` forces the single-file LTO build).
  AOT subsets: `db_*`, `gzip_*` and `regex_*` trap with a clear error there and
  `aes_gcm_*` give an `Err` — use `--native` (JS backend) for those.
- Ownership: non-Copy values (structs, enums, `Vec`, `Map`, `String`/`str` variables,
  closures) *move* when passed by value to a function, bound by `let`, assigned, or
  placed in a tuple/array/struct literal. Use after a definite move is a compile error
  (`use-after-move`); a move in any branch of `if`/`match` makes later use an error, unless that
  branch leaves by `return`, `break` or `continue`. A variable that is assigned again can be used again.
  `Copy` types: integers, floats, `bool`, `char`, unit, shared references `&T`,
  tuples/arrays of Copy elements, an `Option` or `Result` of Copy values (not of arrays), ranges.
  Borrowing never moves: `&`-typed parameters,
  method receivers, `clone()`, indexing/field reads, and macro arguments.
- `?` unwraps `Option`/`Result`, returning `None`/`Err` from the enclosing function.
- An integer may be used where a narrower integer type is declared (an `i64` for a `u8` binding,
  parameter, field, element or return value). The verifier states a `narrowing` obligation and the
  value is range-checked at run time in every build mode, `--release` included, so a `u8` always holds
  0..=255. A `u64`/`usize` that would go below zero traps in every mode too, by a subtraction or by
  `x += d`, `x *= d` and `x /= d` with a negative `d`. An owned `Vec`,
  array or `Option` of a wider integer is checked element by element; through a reference, a `Map`
  or a tuple it is a type error. `&mut` arguments need exactly the parameter's integer type. Mixed
  arithmetic, `min` and `max` have the wider type. Closures, and functions used as values, check
  the declared types of their own parameters. Use `as` to truncate on purpose.
- `as` between integers keeps the low bits: `300 as u8` is 44, `-1 as u32` is 4294967295. (`i64`
  has 54 bits here and `u64`/`usize` 53, so `-1 as usize` is 2⁵³−1.) A float goes toward zero and
  stops at the ends of the integer type: `-1.5 as u8` is 0, `1e300 as i32` is `i32::MAX`, NaN is 0.
  `bool` gives 0 or 1. `char` and integers convert by code point; a number that is none stops the
  program (`55555 is not a char`). Anything as `str` is its display text.
- A closure shares the variables it uses with the code around it: each sees what the other changes.
- Tail-recursive self calls are optimized to loops.

## 5. Verification (normative-ish)

The verifier follows control flow: facts about a variable are dropped when it is assigned,
borrowed mutably or captured by a closure that writes it; branches are joined; loops are
analysed to a fixpoint, so a fact holds inside a loop only if every iteration keeps it.
A call to a function with `requires` creates a `requires` obligation in the caller; a call
that breaks it is reported as unknown (and traps in debug), so `--strict` rejects it.

The verifier computes intervals for program variables. `requires` clauses seed
intervals (`x > c`, `x <= c`, `x == c`, `len(v) > c`, `i < len(v)` relations,
`x != c` exclusions). Obligations (§README table) are classified **proved** (intervals
decide), **failed** (intervals refute), or **unknown**. Ensures clauses are checked at
every return point with `result` substituted by the returning expression, branch
conditions contributing relational assumptions (`x < y` proves `y >= x`).
Ghost invariants are evaluated at struct construction. `#![total]` makes termination
obligations errors in `--strict` mode via unknowns.

Every body is checked: functions, methods, the default methods of traits, and what modules hold at
any depth.

`#[never_panics]` creates one `never-panics` obligation. It is proved when nothing the function can
run may stop the program: its own divisions, arithmetic, indexes, casts, `unwrap()`, assertions,
`panic!`, `requires` of callees and its `ensures`, and the same for every function it runs, called by
name, through a trait (then every implementation counts) or passed as a value. A built-in function
counts only when it has an answer for all arguments. Otherwise the message says what may stop the
program and in which line. Running out of memory or stack is not covered.

Limits: no dependent types, no separation logic, no proof that the compiler preserves
semantics, no FFI/unsafe proofs. Unknown ≠ unsafe — unknown means "interval analysis
could not decide"; add stronger `requires`, `prove!`, or bounds, or accept the warning
(non-strict) / debug runtime checks.

## 6. Tooling semantics

- `check`: errors on type errors and failed obligations; `--strict` also on unknowns.
  `--json` emits `{ok, diagnostics[{file,line,column,severity,message,code}], obligations, summary, hash, functions, compileMs}`.
- `run`: like check, then executes; program exit code propagates (`exit(n)`, trap → 1).
  Output appears as the program makes it, so a prompt is there before `input()` waits.
  `--release` strips contracts/`prove!` and wraps overflow. `--no-verify` skips the gate.
- `verify --cert-out cert.json` writes a proof certificate (format `hattele-proof-certificate/1`):
  source SHA-256, verifier version, every obligation with status and message, summary and
  completeness (HMAC-SHA256 when `HATTELE_CERT_KEY` is set). `--check-cert cert.json`
  compares a certificate with a fresh verification and exits 1 on any mismatch.
- `build`: writes a `.htb` bytecode bundle (JSON), which `hattele run app.htb` executes on
  the VM of the same version without the source; `--target js` writes transpiled
  JS; `--exe` writes a standalone binary from the transpiled JS (Bun-compiled).
- `run --native`: transpiles to JS and executes it under Bun/Node (release
  semantics: contracts and `prove!` stripped, integer ops are JS-number ops).
  The VM (default) is the reference backend with checked arithmetic and runtime
  contracts. Both backends must agree on program output for valid programs
  (parity is test-covered over all examples).
- `fmt`: canonical formatting; `--check` verifies. Formatting is idempotent.
- `repl`: statements/items accumulate and replay (toy semantics; see CLI source).
- `serve`: see docs/AGENT.md.
- `disasm`: prints bytecode listings.
- `new <name>`: scaffolds `main.ht` + `hattele.toml`.
- `add <path>`: appends a dependency path to `hattele.toml` `deps` (deduplicated).
- `package <file> [--platform docker|compose|systemd|windows|aws|ecs|fly|render|nginx|shared|static|kubernetes|all]
  [--aot] [-o dir]`: generates deploy artifacts (Dockerfile for JS/AOT backend,
  docker-compose, Procfile, PM2 ecosystem, Nginx vhost, shared-hosting Node/Passenger
  bundle, systemd unit, Windows WinSW/IIS files, ECS task
  definition + CloudFormation, fly.toml, render.yaml, DEPLOY.md) into `dist-package/`
  by default; copies `frontend/` and `hattele.toml` when present; port is detected
  from the `serve`/`serve_ws` call (literal or `int(env_or("PORT", "…"))` pattern).
- `deploy <file> [--platform docker|fly]`: package, then `docker build` (or
  `flyctl deploy`) when the CLI is available, else printed guidance.
- `service install|uninstall <app.exe> [name]`: Windows service via `sc.exe`
  (Windows only; WinSW recommended for console exes — see `docs/DEPLOY.md`).
- `test <files...>`: runs `#[test]` functions (VM by default, `--native` via transpiled
  subprocesses, `--json` for structured results); exit 1 if any fail.
- `doc <file> [-o out.html]`: generates HTML API documentation from signatures/contracts.
- `lsp`: Language Server (diagnostics incl. failed obligations, hover types,
  go-to-definition, document symbols, completion) over stdio Content-Length framing. It sees
  the whole program that a document belongs to: the project around it, or its own modules, with
  the text that is not saved yet.
- Sandbox & limits: `--sandbox` denies network, process execution, and filesystem
  writes; granular `--deny-net/--deny-fs/--deny-fs-write/--deny-exec`;
  `--max-steps N`, `--timeout-ms N`, `--max-memory <bytes|KB|MB>` bound VM execution
  (step/time/memory traps). `HATTELE_DENY_NET=1`, `HATTELE_DENY_FS=1`, `HATTELE_DENY_FS_WRITE=1` and
  `HATTELE_DENY_EXEC=1` in the environment deny the same on every backend, compiled programs too, and
  `set_env` can add such a denial but not take one back. A denied function gives
  `Err("capability denied: …")`; one that has no `Result` stops the program, `path_exists` and `is_dir`
  say `false`, and `file_response` answers 403. Step and memory limits exist only on the VM.
- Effects: `#[effects("fs", "net", "exec")]` declares a function's capabilities.
  The checker computes each function's effective effects (direct builtins + everything it can run,
  also through a trait or as a value) and errors (`missing-effect`) when declared effects don't
  cover computed ones; `#[unconfined]` opts out. `hattele fix` auto-inserts/extends
  declarations. Taint (sources → sanitizers → sinks) and `secret` print-lints are
  separate compile-time security checks (codes `tainted-sink`, `secret-print`).
- Smart memory allocation: three cooperating mechanisms, identical semantics on
  VM / JS-native / Rust-AOT backends (see `examples/smart_memory.ht`):
  - Capacity hints: `Vec::with_capacity(n)` / `Map::with_capacity(n)` (also
    `vec_with_capacity(n)` / `map_with_capacity(n)`), grown exactly once;
    `v.reserve(n)` ensures `v.capacity() >= n`; `v.capacity()` reports the hint
    (AOT uses the real Rust capacity; VM/JS track it alongside the buffer);
    `v.shrink_to_fit()` releases excess; `v.clear()` empties but keeps capacity.
    `String::with_capacity(n)` is an advisory hint returning `""` (real
    preallocation in AOT via `String::with_capacity`).
  - Arenas (bulk allocation): `arena_new()` creates an `Arena`; `arena_alloc(a, v)`
    registers `v` and returns it; `arena_vec(a)` / `arena_string(a, s)` register
    a fresh empty buffer/string. `arena_used(a)` / `arena_count(a)` report current
    estimated bytes/items (including post-registration growth). `arena_reset(a)`
    (alias `arena_free(a)`) bulk-frees everything at once — on the VM it credits
    live bytes back against `--max-memory`, so arena-scoped loops run in bounded
    memory. Values remain readable after reset on VM/JS (host GC), but the arena
    no longer accounts for them: treat reset as the end of their lifetime.
  - Pools (buffer reuse): `pool_new()` creates a `Pool`; `pool_get(p)` returns a
    cleared recycled `Vec` (or a fresh one); `pool_put(p, v)` clears `v` (capacity
    retained) and recycles it (pool keeps at most 64 buffers; `pool_put` consumes
    `v` — use-after-put is a compile error); `pool_size(p)` counts pooled buffers.
  - `hattele mem <file> [--json]`: static analyzer reporting per-function
    allocations, loop allocations, clones, pushes, capacity hints, arena/pool
    uses and string concats, with tips (hoist loop allocations into capacity
    hints/arenas/pools, avoid `clone()` and string concat in loops).
  - `hattele run --mem-stats`: VM allocator summary on stderr (live/total/peak
    bytes, allocation count, arena bulk-freed bytes, pool reuse/put counts).
- The Harness (`hattele harness <file> [--cases cases.json] [--input in.txt]
  [--native] [--bench] [--strict] [--lenient] [--timeout-ms N] [--max-steps N]
  [--max-memory SIZE] [--json]`): Hattele's single agent evaluation loop.
  One run executes compile → verify → smart-memory analysis → sandboxed VM
  execution (single-shot via `--input`/args, or case-based via `--cases`) →
  optional native-backend parity (`--native`: for every case, the JS-backend
  run with the same input/args and the same sandbox env must match the VM
  stdout and exit code) → optional compile bench (`--bench`: warm compile
  average in the same debug/release mode as the run), and returns one structured
  verdict `{ok, verdict, failures[], hash, durationMs, limits{timeoutMs,
  maxSteps, maxMemoryBytes}, stages{compile,verify,mem,run|cases,parity?,bench?}}`.
  Exit code is 0 iff no stage failed (skipped stages never fail the verdict).
  Cases are a JSON array `[{name?, input?, args?, expectedStdout?,
  expectedExitCode?}]`: stdout is compared after CRLF/trailing-newline
  normalization, a runtime trap always fails its case, and later cases still
  run after a failure. An empty `cases` array runs the single-shot `run`
  stage. `args` must be an array of strings. Runs are always sandboxed (network/exec/fs-writes
  denied; fs reads allowed) with step/time/memory limits (defaults 5s /
  5,000,000 steps / 64 MiB). The same loop is exposed to every agent surface:
  daemon method `harness` on `hattele serve` and MCP tool `hattele_harness`
  (both take `source|path` plus the same case/limit options), so any agent —
  Claude, Codex, Gemini, Copilot, Cursor, Aider — submits code, reads the
  per-stage failures (diagnostic codes, failed obligations, case diffs,
  traps), fixes, and resubmits against one identical verdict. See
  `examples/harness_demo.ht` + `examples/harness_cases.json`.
- Completeness round (stdlib + toolchain, identical semantics on VM / JS-native /
  Rust-AOT unless noted; see `examples/completeness.ht`):
  - `HashSet<T>` (`HashSet::new()`, `insert`/`contains`/`remove` → bool, `len`,
    `is_empty`, `clear`, `clone`, `iter`/`to_vec` snapshots, `union`/
    `intersection`/`difference`; `len()` support in all backends).
  - Web/data text helpers: `url_encode`/`url_decode` (RFC 3986 unreserved set,
    `+` → space on decode), `url_query_parse` → sorted-stable `Map<str,str>`,
    `url_query_build` (keys sorted), `query_get`, `csv_parse`/`csv_build`
    (quoted fields, `""` escapes, CRLF/LF; unterminated quote is an `Err`),
    `money_parse`/`money_format` (integer cents, grouped formatting),
    `date_parse_ms`/`date_format_ms` (ISO-8601 dates/times with optional
    `Z`/`±HH:MM` offset ↔ epoch milliseconds, civil-date arithmetic identical
    on every backend), `map_get_or(map, key, fallback)`.
  - Binary I/O: `read_bytes` → `Result<Vec<i64>, str>` (byte values 0–255),
    `write_bytes(path, bytes)` (values masked to bytes), `append_file`;
    all three are `fs` effects and honor `--deny-fs`/`--deny-fs-write`.
  - When a file function fails, its `Err` is `path: reason`, with the same reasons on every system and
    backend: `no such file or directory`, `permission denied`, `it exists already`, `it is a directory`,
    `it is not a directory`, `no space is left`, `the name is not valid`. `list_dir` is sorted.
  - `run_command(line)` gives the line to the shell of the system. `Ok` has what it prints, of any size.
    When it fails, the `Err` has what it printed, else what it wrote to stderr, else `exit code N`.
  - Web auth/session: `base64url_encode`/`base64url_decode`, HS256 JWT —
    `jwt_sign(secret, payloadJson)`, `jwt_verify(secret, token)` (constant-time
    compare, `alg` pinned to HS256), `jwt_claims(token)` (payload segment as
    JSON string; verify before trusting), `parse_cookies(header)` →
    `Map<str,str>`, `make_cookie(name, value, maxAgeSecs)`,
    `redirect(location)` → 302 `Response`.
  - Structured logging: `log_debug`/`log_info`/`log_warn`/`log_error(msg)`
    emit one JSON line `{ts, level, msg}` to stderr; `HATTELE_LOG_LEVEL`
    (debug<info<warn<error, default info) filters.
  - CLI tools: `has_flag(args, "--x")`, `flag_value(args, "--x", fallback)`
    (`--x v` and `--x=v` forms), `positionals(args)` (non-flag tokens; a flag's
    following value token is consumed; `--` ends flag parsing), `uuid_v4()`.
  - `Vec::dedup()` (consecutive-duplicate removal) and `str::bytes()` →
    `Vec<i64>` of UTF-8 bytes (also identity-clones a byte Vec).
  - Toolchain: `hattele clean` (removes `.hattele-build/`+`.hattele-native/`),
    `hattele completions <bash|zsh|powershell|fish> [-o file]`,
    `hattele remove <dep>` (edits `hattele.toml` deps), `hattele profile
    <file> [--json]` (VM per-function step profile, hottest first, with mem
    stats), `build --aot --triple <rustc-target>` cross-compilation
    pass-through, and project deps that are package directories (entry
    resolved from the dependency's own `hattele.toml`).
  - Networking, databases, WASM, coverage (limits round):
  - Raw sockets: `tcp_connect(host, port)` / `tcp_listen(port)` /
    `tcp_accept(listener)` / `tcp_send(conn, str)` / `tcp_recv(conn, maxBytes)`
    (one blocking read; empty string means peer closed) / `tcp_close(v)`;
    `udp_bind(port)` / `udp_send(u, host, port, data)` / `udp_recv(u, max)` /
    `udp_recv_from(u, max)` → `Map<str, Json>` `{data, host, port}`.
    VM/JS backends use real blocking syscalls via Bun FFI (winsock/libc) —
    numeric IPv4 or `localhost` only there (no DNS resolver); the Rust AOT
    backend uses `std::net` (DNS names supported). `tcp_recv` and `udp_recv` take
    4096 bytes when `max` is not positive; a UDP packet is read whole and cut to `max`.
    A closed socket gives `Err("this Tcp is closed")`, never the data of another one.
    All are `net` effects.
  - HTTP/WebSocket serving now works in the **AOT backend** too (`serve` via
    std TCP, `serve_ws`/`ws_connect`/`ws_send`/`ws_recv_async`/`ws_close` via a
    std-only RFC 6455 implementation with SHA-1 handshake — `wss://` TLS is
    not supported in AOT). SQLite `db_*` is missing in AOT (Rust's std has none);
    use the Postgres/MySQL drivers below or `--native` for embedded SQLite.
  - PostgreSQL: `pg_connect("host=.. port=.. user=.. password=.. dbname=..")`
    → `Result<Pg, str>`, `pg_query(pg, sql)` → rows as `Vec<Map<str, Json>>`
    (text values, SQL NULL → `Json::Null`), `pg_exec(pg, sql)` → affected
    rows from the command tag, `pg_close(pg)`, and bound parameters
    `pg_query_p(pg, sqlWith$1Placeholders, params)` / `pg_exec_p` via the
    extended query protocol (Parse/Bind/Describe/Execute — parameters are
    sent separately from the SQL text, never interpolated). Wire protocol
    implemented directly: trust, cleartext, MD5, and SCRAM-SHA-256
    authentication. MySQL: `my_connect` (same connection-string form; default
    port 3306, database only when dbname given), `my_query`, `my_exec`,
    `my_close`, and `my_query_p`/`my_exec_p` with quote-aware `?`
    interpolation (MySQL text protocol has no server-side bind in this
    driver; string literals are escaped with the
    `mysql_real_escape_string` set and placeholders inside quoted SQL are
    left untouched). Authentication: `mysql_native_password` and
    `caching_sha2_password` including the full-auth RSA path (server public
    key request + PKCS#1 v1.5 encryption of the scrambled password,
    implemented with real bignum modexp in every backend). Mock-wire-server
    protocol tests cover bound params and the RSA handshake on VM + native;
    live-server integration tests are env-gated (`HATTELE_PG_CONN` /
    `HATTELE_MY_CONN`).
  - `multipart_parse(body, boundary)` → `Vec<Map<str,str>>` parts with
    `name`/`filename`/`content_type`/`data` (string-based; binary payloads
    are lossy through the UTF-8 request body — text fields and ASCII-safe
    uploads are exact). See `examples/multipart.ht`.
  - `build --target wasm -o app.wasm`: compiles the Rust prelude for
    `wasm32-wasip1` (requires `rustup target add wasm32-wasip1`); run it with
    any WASI runtime (wasmtime, Node `node:wasi`). Pure-compute/CLI programs
    run identically; socket/process/filesystem calls trap or fail at runtime
    under WASI as the host allows. Browser JS library builds
    (`--target browser`) remain the frontend path.
  - `hattele test --coverage [--json]`: VM line coverage from executed
    bytecode lines (percent + covered/total + the uncovered lines with their function and module;
    `--native` coverage is reported as unsupported and falls back to VM
    accounting).
  - Packages: deps may be version-pinned (`path@x.y.z`, validated by
    `hattele add`), vendored from a local registry directory
    (`hattele add --registry <dir> <name>@<version>` → `.hattele-packages/`),
    hashed into `hattele.lock` by `hattele lock` (run/check/test/harness
    verify it and fail on drift), and audited with `hattele audit`.
    `hattele watch` re-checks (or `--run`s) on file change.
  - The answers of the verifier are kept between runs in `~/.hattele/cache/proofs`
    (another folder: `HATTELE_CACHE`, none: `HATTELE_NO_CACHE=1`), at most about 1 MB.
    An answer is used again only for exactly the same function, signatures, contracts, types,
    imports and compiler. The file is never read from the project, and `verify` with
    `--cert-out` or `--check-cert` proves everything anew.
  - Concurrency: `channel_new`/`chan_send`/`chan_recv`/`chan_try_recv`/
    `chan_recv_timeout`/`chan_close` mpsc channels plus `spawn`/`thread_join`
    tasks — real OS threads in AOT (deep-cloned captures) and a real Worker
    thread in the VM (shared-memory channel rings, sandbox flags propagated);
    the single-threaded JS backend runs spawn eagerly (documented
    cooperative semantics). `Chan` is a Copy handle type.
  - Macros: user `macro_rules!` with token-level expansion (ident/literal/
    tt/block/expr/ty fragments, repetition `$(...),*`, recursive and
    item-generating macros; expr fragments must parse as complete
    expressions; expansion depth cap 64).
  - Verification beyond intervals: a symbolic linear prover cancels like
    terms over atoms (variables, `len()`s, opaque pure subterms such as
    `x*x`) so identities like `result == a + 2*b - b` prove where interval
    arithmetic alone returns unknown. It is integer-only (float sides bail
    out) and only upgrades unknowns, never weakens a verdict.
  - Known gaps / roadmap (honest): no hosted central package registry yet
    (local registry directories + lockfiles today); no native GUI/mobile
    bindings and no GPU/ML runtime (Hattele UI targets the browser/DOM and
    headless SSR on every backend); no `#[derive]` (unneeded — `clone`/`==`/
    debug printing are structural builtins); HashSet equality is not
    order-insensitive (use `union`/`intersection`/`difference`/`contains`);
    TLS clients are `http_get`/`http_post` via curl (certificate-verifying), and
    fetch/WebSocket in the JS backend (`wss://` in AOT is not supported). Verification remains obligation-level
    (proved/failed/unknown), not machine-code proof.
- `schema`: prints the machine-readable language schema (commands, builtins,
  types, effects, smart-memory APIs, harness, diagnostic codes) as JSON for agent tooling.
- `fix <file>`: auto-fixes `unused-variable` (rename to `_name`, in the pattern of a struct
  `name: _name`) and `missing-effect` where they are, also in modules. When the program would have
  more errors than before, nothing is changed.
- Browser target: `build --target browser` emits an ES module (library exports,
  lazy host imports, no static Node imports) loadable in browsers/frontends.
- JavaScript output holds the part of the runtime that the program uses and nothing else:
  a hello world has 4.5 KB, and no module of Node or Bun is loaded that the program does not need.
- `debug <file>`: interactive VM debugger — `break [file:]<line>`, `step`, `print`/`locals`,
  `continue`, `quit`; pauses at the entry point, prompts per breakpoint.
- `fuzz <file> [--runs N] [--seed N]`: deterministic mutation fuzzer over
  `fn fuzz_case(x: str) -> ...` (seeds = program string literals + defaults,
  mutated; contract violations are expected rejections, other traps are crashes).
- Library mode: `build --target js --library` emits an ES module exporting Hattele
  functions by name for use from React/Angular/Node frontends. It needs no `main`. A function that
  is generic or leaves out types of parameters is not exported (the build says so): only a call in
  Hattele tells its types.
- Native `serve`: HTTP/1.1 with keep-alive and chunked request bodies. Handlers run one at a
  time; connections have their own I/O thread, so an idle client blocks nobody. A handler
  that traps answers 500 and the server keeps running. Bodies over `HATTELE_MAX_BODY` bytes
  (default 128 MiB) get 413; ambiguous framing gets 400. Line breaks in header values are dropped.
- Async: `async fn` calls return `Future<T>`; postfix `.await` unwraps; `async { }`
  blocks; `sleep_async`, `http_get_async`, `http_post_async`, `join_all(futures)`.
  VM futures are eager; native futures are real Promises. `serve_ws(port, handler)`
  is a WebSocket echo server (native backend) and `ws_connect/ws_send/ws_recv_async/
  ws_close` the matching client.
- Daemon/MCP incremental verification: `serve`/`mcp` keep the same per-function answers in memory:
  unchanged functions skip re-verification across edits in a long-lived session.
- Namespaces: functions of different modules may have one name. A bare `f()` is the `f` of the same
  module, else the one outside all modules, else the one that `use a::f;` names, else the only other
  one there is (unless a built-in is called `f`); if several are left the call has to say `a::f()`.
  `self::f`, `super::f` and `crate::f` work. Structs, enums, traits, constants and type aliases
  share one namespace for the whole program: two of a name are `duplicate-definition`.
- Projects: with no file argument, `run`/`check` read `hattele.toml` in the current
  directory (`entry = "main.ht"`, optional `deps = ["lib.ht", ...]` — deps are compiled
  as additional roots and resolved with `mod` relative to each file).
- `bench`: compile/run timing summary.

## 7. Diagnostics

`file:line:col: error[code]: message`, or `diagnostics` in `--json`. A program with an error is
never run or built. A mistake in a module is shown with the file of the module, seen from the current
directory, and so are proofs, run-time errors (`in f, line 4 of b.ht`), coverage and source maps.
The codes are stable; `hattele schema` lists them too:

- names: `unknown-name unknown-function unknown-field unknown-method unknown-variant unknown-struct unknown-type unknown-trait unknown-macro unknown-edition ambiguous-variant duplicate-definition`
- types: `type-mismatch return-type branch-type cond-type operand-type arity index-type invalid-cast deref not-callable not-iterable try-type await-non-future break-value builtin-value if-without-else uninitialised format assert-type prove-type contract-type ghost-type`
- declarations: `type-unknown type-arguments trait-bound trait-signature missing-field missing-trait-method literal-range integer-width too-many-types unsupported`
- patterns: `non-exhaustive unreachable-arm empty-match pattern-type constant-pattern refutable-pattern let-else`
- variables, references, loops: `assign-immutable assign-const const-expr assign-ref-self assign-shared-ref assign-target use-after-move borrow-immutable double-mut-borrow use-while-borrowed mut-ref-unsupported break-outside continue-outside`
- effects and data flow: `missing-effect tainted-sink secret-print unused-variable`
- `parse-error` (editors): the text is not Hattele; the commands print it without a code.
