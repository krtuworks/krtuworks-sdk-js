/** A small DOM for the ready-made screens: elements, classes, attributes, a few selectors, events, a window. No layout. */
type Listener = (event: FakeEvent) => void;

export interface FakeEvent {
  type: string;
  key?: string;
  persisted?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  [name: string]: unknown;
}

const matches = (el: FakeElement, selector: string): boolean => {
  const alternatives = splitTop(selector, ',');
  if (alternatives.length > 1) return alternatives.some((alt) => matches(el, alt.trim()));
  // A compound selector: tag, .class, [attr], [attr="v"] and :not(...) of those.
  const parts = selector.match(/(:not\((?:[^()]|\([^()]*\))*\))|(:disabled)|(\[[^\]]+\])|(\.[\w-]+)|([a-zA-Z][\w-]*)/g) ?? [];
  for (const part of parts) {
    if (part === ':disabled') {
      if (!el.disabled) return false;
    } else if (part.startsWith(':not(')) {
      if (matches(el, part.slice(5, -1))) return false;
    } else if (part.startsWith('[')) {
      const m = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part)!;
      const value = el.getAttribute(m[1]!);
      if (value === null || (m[2] !== undefined && value !== m[2])) return false;
    } else if (part.startsWith('.')) {
      if (!el.classList.contains(part.slice(1))) return false;
    } else if (el.tagName.toLowerCase() !== part.toLowerCase()) return false;
  }
  return true;
};

/** Splits `text` at `separator` where it is outside brackets and parentheses. */
function splitTop(text: string, separator: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (ch === separator && depth === 0) {
      out.push(text.slice(from, i));
      from = i + 1;
    }
  }
  out.push(text.slice(from));
  return out;
}

class ClassList {
  constructor(private readonly el: FakeElement) {}
  private names(): string[] {
    return this.el.className.split(/\s+/).filter(Boolean);
  }
  contains(name: string): boolean {
    return this.names().includes(name);
  }
  add(name: string): void {
    if (!this.contains(name)) this.el.className = [...this.names(), name].join(' ');
  }
  remove(name: string): void {
    this.el.className = this.names().filter((n) => n !== name).join(' ');
  }
  toggle(name: string, force?: boolean): void {
    if (force === undefined ? !this.contains(name) : force) this.add(name);
    else this.remove(name);
  }
}

export class FakeElement {
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  className = '';
  innerHTML = '';
  private text = '';
  disabled = false;
  inert = false;
  scrollHeight = 0;
  clientHeight = 0;
  offsetHeight = 0;
  readonly style: Record<string, unknown> = styleOf();
  readonly classList = new ClassList(this);
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Listener[]>();
  focused = false;
  checked = false;
  value = '';
  readonly dataset: Record<string, string> = {};
  shadow: FakeRoot | null = null;
  readonly tagName: string;
  constructor(
    tag: string,
    private readonly owner: FakeDocument,
  ) {
    this.tagName = tag.toUpperCase();
  }

  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(value: string) {
    this.text = value;
    this.children.length = 0;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  getAttribute(name: string): string | null {
    if (name === 'disabled') return this.disabled ? '' : null;
    if (name === 'inert') return this.inert ? '' : null;
    return this.attrs.get(name) ?? null;
  }
  append(...kids: Array<FakeElement | string>): void {
    for (const kid of kids) {
      if (typeof kid === 'string') {
        this.text += kid;
        continue;
      }
      kid.parentElement = this;
      this.children.push(kid);
    }
  }
  replaceChildren(): void {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this.text = '';
  }
  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l !== fn));
  }
  dispatch(event: FakeEvent): void {
    for (const fn of this.listeners.get(event.type) ?? []) fn(event);
  }
  click(): void {
    if (this.disabled) return;
    this.dispatch(makeEvent('click'));
  }
  focus(): void {
    this.owner.focused = this;
    this.focused = true;
  }
  all(): FakeElement[] {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
  querySelectorAll(selector: string): FakeElement[] {
    // Compound selectors joined by descendant combinators (spaces outside brackets and parentheses).
    if (splitTop(selector, ',').length > 1) return this.all().filter((e) => matches(e, selector));
    const chain = selector.match(/(?:\[[^\]]*\]|\((?:[^()]|\([^()]*\))*\)|[^\s])+/g) ?? [];
    return this.all().filter((e) => {
      if (!matches(e, chain[chain.length - 1]!)) return false;
      let at: FakeElement | null = e.parentElement;
      for (let i = chain.length - 2; i >= 0; i -= 1) {
        while (at && !matches(at, chain[i]!)) at = at.parentElement;
        if (!at) return false;
        at = at.parentElement;
      }
      return true;
    });
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  closest(selector: string): FakeElement | null {
    for (let e: FakeElement | null = this; e; e = e.parentElement) if (matches(e, selector)) return e;
    return null;
  }
  setPointerCapture(): void {}
  /** The options of a select (its option children). */
  get options(): FakeElement[] {
    return this.children.filter((c) => c.tagName === 'OPTION');
  }
  remove(): void {
    const siblings = this.parentElement?.children;
    if (siblings) siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }
  attachShadow(): FakeRoot {
    this.shadow = new FakeRoot('#shadow', this.owner);
    return this.shadow;
  }
  get shadowRoot(): FakeRoot | null {
    return this.shadow;
  }
  matchesSelector(selector: string): boolean {
    return matches(this, selector);
  }
}

const styleOf = (): Record<string, unknown> => ({ setProperty() {} });

export const makeEvent = (type: string, extra: Record<string, unknown> = {}): FakeEvent => ({ type, preventDefault() {}, stopPropagation() {}, ...extra });

class FakeDocument {
  focused: FakeElement | null = null;
  readonly body = new FakeElement('body', this);
  get activeElement(): FakeElement | null {
    return this.focused;
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createTextNode(text: string): FakeElement {
    const node = new FakeElement('#text', this);
    node.textContent = text;
    return node;
  }
}

/** The root a screen draws into (stands for a shadow root): its active element is the last one focused. */
export class FakeRoot extends FakeElement {
  get activeElement(): FakeElement | null {
    return this.documentOf().focused;
  }
  private documentOf(): FakeDocument {
    return (this as unknown as { owner: FakeDocument }).owner;
  }
}

export interface DomHandle {
  document: FakeDocument;
  newRoot(): FakeRoot;
  /** Fires a window event (keydown...). */
  fire(type: string, extra?: Record<string, unknown>): void;
  windowListeners(type: string): number;
  /** Pictures whose url contains `fail` fail to load; the others load at once. */
  opened: string[];
  frames: Array<() => void>;
  restore(): void;
}

/** Puts the fake DOM on `globalThis` (document, window, Image, requestAnimationFrame, CSS, getComputedStyle); `restore` takes it away. */
export function installDom(options: { pad?: () => unknown } = {}): DomHandle {
  const g = globalThis as Record<string, unknown>;
  const names = ['document', 'window', 'HTMLElement', 'Image', 'requestAnimationFrame', 'cancelAnimationFrame', 'CSS', 'getComputedStyle'];
  const saved = new Map(names.map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)]));
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const document = new FakeDocument();
  const windowListeners = new Map<string, Array<Listener>>();
  const opened: string[] = [];
  const frames: Array<() => void> = [];
  const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define('document', document);
  define('HTMLElement', FakeElement);
  define('window', {
    innerHeight: 800,
    addEventListener: (type: string, fn: Listener) => windowListeners.set(type, [...(windowListeners.get(type) ?? []), fn]),
    removeEventListener: (type: string, fn: Listener) => windowListeners.set(type, (windowListeners.get(type) ?? []).filter((l) => l !== fn)),
    open: (url: string) => opened.push(url),
  });
  define(
    'Image',
    class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(url: string) {
        setTimeout(() => (url.includes('fail') ? this.onerror?.() : this.onload?.()), 0);
      }
    },
  );
  define('requestAnimationFrame', (fn: () => void) => frames.push(fn));
  define('cancelAnimationFrame', () => undefined);
  define('CSS', { escape: (s: string) => s });
  define('getComputedStyle', () => ({ position: 'static', paddingTop: '0' }));
  define('navigator', { getGamepads: () => [options.pad?.() ?? null] });
  return {
    document,
    newRoot: () => new FakeRoot('root', document),
    fire: (type, extra = {}) => {
      for (const fn of windowListeners.get(type) ?? []) fn(makeEvent(type, extra));
    },
    windowListeners: (type) => (windowListeners.get(type) ?? []).length,
    opened,
    frames,
    restore: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete g[name];
      }
      if (nav) Object.defineProperty(globalThis, 'navigator', nav);
    },
  };
}
