/**
 * Just enough of a browser page to run the real app in Node: elements, clicks,
 * the address bar, questions, and Google's sign-in window. No layout, no CSS.
 */
class Node {
  constructor() { this.childNodes = []; this.parent = null; }
  get firstChild() { return this.childNodes[0] || null; }
  append(...nodes) { nodes.forEach((n) => this.appendChild(n)); }
  appendChild(node) { node.remove(); this.childNodes.push(node); node.parent = this; return node; }
  get isConnected() { let top = this; while (top.parent) top = top.parent; return Boolean(top.isPage); }
  removeChild(node) { this.childNodes = this.childNodes.filter((n) => n !== node); node.parent = null; return node; }
  remove() { this.parent?.removeChild(this); }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(text) { this.childNodes = []; if (text !== '') this.appendChild(new Text(text)); }
}

class Text extends Node {
  constructor(text) { super(); this.text = text; }
  get textContent() { return this.text; }
}

class Element extends Node {
  constructor(tag) {
    super();
    Object.assign(this, { tag, style: {}, dataset: {}, attributes: {}, listeners: {}, className: '', value: '', disabled: false });
    const names = () => this.className.split(' ').filter(Boolean);
    const toggle = (name, on = !names().includes(name)) => { this.className = [...names().filter((n) => n !== name), ...(on ? [name] : [])].join(' '); };
    this.classList = { toggle, add: (n) => toggle(n, true), remove: (n) => toggle(n, false), contains: (n) => names().includes(n) };
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
    if (name === 'value') this.value = value;
    if (name === 'checked' || name === 'disabled') this[name] = true;
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  removeEventListener(type, listener) { this.listeners[type] = (this.listeners[type] || []).filter((l) => l !== listener); }
  fire(type, event = {}) { return Promise.all((this.listeners[type] || []).map((l) => l({ target: this, stopPropagation() {}, preventDefault() {}, ...event }))); }
  click() { if (!this.disabled) return this.fire('click'); throw new Error(`This button is switched off: ${this.textContent}`); }
  all(test, found = []) {
    for (const child of this.childNodes) if (child instanceof Element) { if (test(child)) found.push(child); child.all(test, found); }
    return found;
  }
  querySelector(selector) { return this.all((e) => (selector.startsWith('.') ? e.classList.contains(selector.slice(1)) : e.tag === selector.split('[')[0]))[0] || null; }
  contains(node) { return node === this || this.all((e) => e === node).length > 0; }
  get shown() { for (let n = this; n; n = n.parent) if (n.style?.display === 'none') return false; return true; }
  focus() {} select() {} scrollTo() {}
}

/** Whoever wants to know that the screen was turned; the app's modules live longer than one page. */
const turned = new Set();

/** Puts the page in place of Node's globals. `restore()` takes it away again. */
export function installPage({ phone = false } = {}) {
  const page = {
    questions: [], answers: [], saved: [], signIns: [], store: new Map(), listeners: {}, hash: '',
    /** What Google's window answers next: a token, an { error }, or nothing until `answerSignIn`. */
    nextSignIn: []
  };
  const document = {
    createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag), createTextNode: (text) => new Text(text),
    body: new Element('body'), head: new Element('head'), documentElement: new Element('html'), baseURI: 'http://page.example/',
    querySelector: () => null, getElementById: () => null, addEventListener() {}, removeEventListener() {}
  };
  const google = { accounts: { oauth2: {
    initTokenClient: (client) => ({
      requestAccessToken() {
        page.signIns.push(client.client_id);
        page.answerSignIn = (answer) => (answer.error ? client.error_callback({ type: answer.error }) : client.callback({ expires_in: 3600, scope: client.scope, ...answer }));
        const next = page.nextSignIn.shift();
        if (next) setTimeout(() => page.answerSignIn(next), 1);
      }
    }),
    revoke() {}
  } } };
  const location = {
    origin: 'http://page.example', pathname: '/',
    get hash() { return page.hash; },
    set hash(value) {
      const next = value.startsWith('#') ? value : `#${value}`;
      if (next === page.hash) return;
      visits.splice(at + 1, Infinity, { hash: next, state: null });
      moveTo(at + 1);
    },
    replace(value) { visits[at] = { hash: value, state: null }; moveTo(at); }
  };
  // The pages behind the Back button. A step to another address also tells the app that the address changed.
  const visits = [{ hash: '', state: null }];
  let at = 0;
  const moveTo = (next) => {
    const moved = visits[next].hash !== page.hash;
    at = next;
    page.hash = visits[at].hash;
    setTimeout(() => ['popstate', ...(moved ? ['hashchange'] : [])].forEach((type) => page.listeners[type]?.forEach((l) => l())), 0);
  };
  const history = {
    get state() { return visits[at].state; },
    replaceState(state) { visits[at] = { hash: page.hash, state }; },
    pushState(state) { visits.splice(at + 1, Infinity, { hash: page.hash, state }); at += 1; },
    go(steps) { if (visits[at + steps]) setTimeout(() => moveTo(at + steps), 0); },
    back() { this.go(-1); }
  };
  const { setTimeout: realTimeout } = globalThis;
  const globals = {
    // A page is closed long before some of its timers end; they must not keep the tests running.
    setTimeout: (act, ms) => { const timer = realTimeout(act, ms); if (ms > 1000) timer.unref(); return timer; },
    Node, document, google, location, history, window: globalThis,
    localStorage: { getItem: (k) => page.store.get(k) ?? null, setItem: (k, v) => page.store.set(k, String(v)) },
    matchMedia: (query) => ({ get matches() { return phone && query.includes('max-width'); }, addEventListener: (_, act) => turned.add(act) }),
    addEventListener: (type, listener) => (page.listeners[type] ||= []).push(listener),
    confirm: (question) => { page.questions.push(question); return page.answers.shift() ?? true; }
  };
  const before = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const urls = [URL.createObjectURL, URL.revokeObjectURL];
  URL.createObjectURL = (blob) => { page.saved.push(blob); return 'blob:page'; };
  URL.revokeObjectURL = () => {};

  page.root = document.createElement('div');
  page.root.isPage = true;
  page.body = document.body;
  page.turn = (toPhone) => { phone = toPhone; turned.forEach((act) => act()); };
  page.text = () => page.root.textContent;
  page.button = (label) => [page.root, page.body].flatMap((r) => r.all((e) => e.tag === 'button' && label.test(e.textContent) && e.shown))[0];
  page.pause = (ms = 5) => new Promise((resolve) => { setTimeout(resolve, ms); });
  page.until = async (test) => {
    const start = Date.now();
    while (!test()) {
      if (Date.now() - start > 10_000) throw new Error(`Waited too long. The page says: ${page.text().slice(-400)}`);
      await page.pause();
    }
  };
  page.restore = () => {
    [URL.createObjectURL, URL.revokeObjectURL] = urls;
    for (const [key, old] of Object.entries(before)) old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key];
  };
  return page;
}
