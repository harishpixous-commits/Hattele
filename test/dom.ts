// A small browser for tests: as much of the DOM as src/ui.ts and the checks of pages use, with the rules
// that matter to them. A node has one parent; who takes a focused element out of the page ends its focus,
// and moving is taking out; an input whose value was set does not show its attribute any more; in HTML
// texts side by side are one text, and an empty text is none.

const HTML = "http://www.w3.org/1999/xhtml", SVG = "http://www.w3.org/2000/svg", MATH = "http://www.w3.org/1998/Math/MathML";
const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/;
const inHtml = (parent: Element) => parent.namespaceURI === HTML || parent.localName === "foreignObject";

export class Event {
  target: any = null;
  defaultPrevented = false;
  stopped = false;
  bubbles: boolean;
  [key: string]: any;
  constructor(readonly type: string, init: Record<string, any> = {}) { this.bubbles = false; Object.assign(this, init); }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
}

export class Node {
  parentNode: Element | null = null;
  constructor(readonly ownerDocument: Document, readonly nodeType: number) {}
  get nextSibling(): any { const all = this.parentNode?.childNodes; return all?.[all.indexOf(this) + 1] ?? null; }
  get isConnected(): boolean { return this === (this.ownerDocument.body as Node) || !!this.parentNode?.isConnected; }
  contains(other: Node | null): boolean { for (let n = other; n; n = n.parentNode) if (n === this) return true; return false; }
  remove() {
    const up = this.parentNode, doc = this.ownerDocument;
    if (!up) return;
    if (this.contains(doc.activeElement)) doc.activeElement = doc.body;
    up.childNodes.splice(up.childNodes.indexOf(this), 1);
    this.parentNode = null;
  }
  replaceWith(other: Node) { const up = this.parentNode!, next = this.nextSibling; this.remove(); up.insertBefore(other, next === other ? other.nextSibling : next); }
}

export class Text extends Node {
  constructor(doc: Document, public data: string) { super(doc, 3); }
  get textContent() { return this.data; }
  splitText(at: number) {
    const rest = new Text(this.ownerDocument, this.data.slice(at));
    this.data = this.data.slice(0, at);
    this.parentNode?.insertBefore(rest, this.nextSibling);
    return rest;
  }
}

export class Element extends Node {
  readonly childNodes: any[] = [];
  readonly validity = { badInput: false };
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, ((e: Event) => void)[]>();
  private typed: string | null = null;
  private ticked: boolean | null = null;
  private chosen: Element | null = null;
  constructor(doc: Document, readonly localName: string, readonly namespaceURI: string, nodeType = 1) { super(doc, nodeType); }

  get firstChild(): any { return this.childNodes[0] ?? null; }
  get children(): Element[] { return this.childNodes.filter((n) => n.nodeType === 1); }
  get textContent(): string { return this.childNodes.map((n) => n.textContent).join(""); }
  get id() { return this.attrs.get("id") ?? ""; }
  set id(x: string) { this.setAttribute("id", x); }
  get name() { return this.attrs.get("name") ?? ""; }
  insertBefore(node: any, next: any) {
    if (next === node) next = node.nextSibling;
    if (node.contains(this)) throw new Error("a node cannot be inside itself");
    if (node.nodeType === 11) { for (const n of [...node.childNodes]) this.insertBefore(n, next); return node; }
    node.remove();
    const at = next ? this.childNodes.indexOf(next) : this.childNodes.length;
    if (at < 0) throw new Error("insertBefore: that is no child of this node");
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node: any) { return this.insertBefore(node, null); }
  replaceChildren(...nodes: any[]) { for (const n of [...this.childNodes]) n.remove(); for (const n of nodes) this.appendChild(n); }

  get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }
  private attr(name: string) { return this.namespaceURI === HTML ? name.toLowerCase() : name; }
  getAttribute(name: string) { return this.attrs.get(this.attr(name)) ?? null; }
  setAttribute(name: string, value: string) { this.attrs.set(this.attr(name), String(value)); }
  removeAttribute(name: string) { this.attrs.delete(this.attr(name)); }

  private get options(): Element[] { return this.children.flatMap((c) => (c.localName === "option" ? [c] : c.options)); }
  get value(): any {
    if (this.localName === "option") return this.attrs.get("value") ?? this.textContent;
    if (this.localName === "select") {
      const list = this.options, now = this.chosen && list.includes(this.chosen) ? this.chosen : list.findLast((o) => o.attrs.has("selected")) ?? list[0];
      return now?.value ?? "";
    }
    if (!/^(input|textarea)$/.test(this.localName)) return undefined;
    return this.typed ?? this.attrs.get("value") ?? (this.localName === "textarea" ? this.textContent : "");
  }
  set value(x: any) {
    if (this.localName === "select") { this.chosen = this.options.find((o) => o.value === x) ?? null; return; }
    this.typed = this.attrs.get("type") === "number" && !Number.isFinite(parseFloat(x)) ? "" : String(x);
    this.validity.badInput = false;
  }
  get checked(): any { return this.localName === "input" ? this.ticked ?? this.attrs.has("checked") : undefined; }
  set checked(x: any) { this.ticked = !!x; }

  addEventListener(type: string, f: (e: Event) => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), f]); }
  dispatchEvent(e: Event) {
    e.target = this;
    for (let n: Element | null = this; n; n = e.bubbles && !e.stopped ? n.parentNode : null) for (const f of n.listeners.get(e.type) ?? []) f(e);
    // What the browser does itself if nobody has forbidden it.
    if (e.type === "click" && !e.defaultPrevented) for (let n: Element | null = this; n; n = n.parentNode) if (n.localName === "a" && n.attrs.has("href")) { this.ownerDocument.left.push(n.getAttribute("href")!); break; }
    return !e.defaultPrevented;
  }
  focus() { if (this.isConnected) this.ownerDocument.activeElement = this; }
  scrollIntoView() { this.ownerDocument.scrolled.push("#" + this.id); }

  set innerHTML(html: string) { this.replaceChildren(); parse(this, html); }
  get innerHTML(): string {
    const text = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return this.childNodes.map((n) => {
      if (n.nodeType === 3) return text(n.data);
      const open = `<${[n.localName, ...n.attributes.map((a: any) => `${a.name}="${text(a.value).replace(/"/g, "&quot;")}"`)].join(" ")}>`;
      return VOID.test(n.localName) ? open : `${open}${n.innerHTML}</${n.localName}>`;
    }).join("");
  }
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const plain = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (e) => ENTITIES[e]!);
/** Reads HTML that is written as src/ui.ts writes it: every tag is closed, every value stands in quotes. */
function parse(root: Element, html: string) {
  const doc = root.ownerDocument, token = /<(\/?)([A-Za-z][\w-]*)((?:\s+[^\s=>]+(?:="[^"]*")?)*)\s*>|[^<]+/y;
  let at: Element = root;
  while (token.lastIndex < html.length) {
    const from = token.lastIndex, m = token.exec(html);
    if (!m) throw new Error(`not the HTML of a view: ${html.slice(from, from + 60)}`);
    const [all, end, tag, attrs] = m;
    if (!tag) { at.appendChild(doc.createTextNode(plain(all))); continue; }
    if (end) { if (at.localName.toLowerCase() !== tag.toLowerCase()) throw new Error(`</${tag}> closes <${at.localName}>`); at = at.parentNode!; continue; }
    const name = tag.toLowerCase(), ns = name === "svg" ? SVG : name === "math" ? MATH : inHtml(at) ? HTML : at.namespaceURI;
    const e = at.appendChild(new Element(doc, ns === HTML ? name : tag, ns)) as Element;
    for (const [, k, v] of attrs!.matchAll(/([^\s=]+)(?:="([^"]*)")?/g)) e.setAttribute(k!, plain(v ?? ""));
    if (ns === HTML && VOID.test(name)) continue;
    at = e;
    if (ns !== HTML || !/^(style|script)$/.test(name)) continue;
    const stop = html.indexOf(`</${name}>`, token.lastIndex);
    if (stop > token.lastIndex) e.appendChild(doc.createTextNode(html.slice(token.lastIndex, stop)));
    token.lastIndex = stop;
  }
  if (at !== root) throw new Error(`<${at.localName}> is not closed`);
}

export class Document {
  readonly body: Element = new Element(this, "body", HTML);
  activeElement: Element = this.body;
  /** The links that the browser has followed itself, and the places to which the page has scrolled. */
  readonly left: string[] = [];
  readonly scrolled: string[] = [];
  createElement(name: string) { return new Element(this, name.toLowerCase(), HTML); }
  createElementNS(ns: string, name: string) { return new Element(this, name, ns); }
  createTextNode(text: string) { return new Text(this, text); }
  createDocumentFragment() { return new Element(this, "#document-fragment", HTML, 11); }
  /** Knows `#id`, `.class` and tags. */
  querySelector(selector: string): Element | null {
    const kind = selector[0], name = selector.replace(/^[#.]/, "");
    const find = (e: Element): Element | null => {
      if (kind === "#" ? e.id === name : kind === "." ? (e.getAttribute("class") ?? "").split(" ").includes(name) : e.localName === name) return e;
      for (const c of e.children) { const found = find(c); if (found) return found; }
      return null;
    };
    return find(this.body);
  }
  getElementById(id: string) { return this.querySelector("#" + id); }
}

/** A window with a page of its own: the names that a web app finds in a browser. */
export function openWindow(address = "http://app.test/") {
  const document = new Document(), listeners = new Map<string, (() => void)[]>();
  const url = new URL(address), before: string[] = [], errors: string[] = [];
  const tell = (type: string) => { for (const f of listeners.get(type) ?? []) f(); };
  const go = (to: string) => { before.push(url.href); url.href = new URL(to, url).href; };
  const location = {
    get protocol() { return url.protocol; }, get pathname() { return url.pathname; }, get search() { return url.search; }, get href() { return url.href; },
    get hash() { return url.hash; },
    set hash(x: string) { if (new URL(x, url).href !== url.href) { go(x); queueMicrotask(() => tell("hashchange")); } },
  };
  const history = {
    pushState(_: any, __: string, to: string) { go(to); },
    /** What the "back" button of a browser does. */
    back() { const last = before.pop(); if (last === undefined) return; const hash = url.hash; url.href = last; tell("popstate"); if (url.hash !== hash) tell("hashchange"); },
  };
  const names = {
    document, location, history,
    addEventListener(type: string, f: () => void) { listeners.set(type, [...(listeners.get(type) ?? []), f]); },
    scrollTo(x: number, y: number) { document.scrolled.push(`${x},${y}`); },
    console: { ...console, error(what: string, e: any) { errors.push(`${what} ${e instanceof Error ? e.message : e}`); } },
  };
  return { ...names, errors, names };
}
