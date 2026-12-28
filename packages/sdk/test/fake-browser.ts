/**
 * What matters about `window.postMessage`, in memory: a message reaches a
 * window only when `targetOrigin` is "*" or the origin that window shows
 * now, and the receiver sees the sender's real origin and window object,
 * whatever the payload says.
 */
import type { HandoffMessageEvent, HandoffPopup } from "../src/index.js";

type Listener = (event: HandoffMessageEvent) => void;

export class FakeWindow {
  listeners = new Set<Listener>();
  opener: FakeWindow | null = null;
  closed = false;
  /** Every message delivered to this window. */
  inbox: HandoffMessageEvent[] = [];
  /** Every `postMessage` to this window, delivered or not. */
  calls: { message: any; targetOrigin: string }[] = [];
  opens: { url: string; target: string }[] = [];
  onOpen?: (popup: FakeWindow) => void;
  #handles = new Map<FakeWindow, HandoffPopup>();
  constructor(public origin: string) {}
  get location() { return { origin: this.origin }; }
  addEventListener(_type: "message", listener: Listener) { this.listeners.add(listener); }
  removeEventListener(_type: "message", listener: Listener) { this.listeners.delete(listener); }
  /** This window as a script in `viewer` holds it: one stable object per viewer. */
  heldBy(viewer: FakeWindow): HandoffPopup {
    let handle = this.#handles.get(viewer);
    if (!handle) {
      const isClosed = () => this.closed;
      handle = {
        get closed() { return isClosed(); },
        postMessage: (message, targetOrigin) => this.receive(viewer, message, targetOrigin),
        close: () => { this.closed = true; },
      };
      this.#handles.set(viewer, handle);
    }
    return handle;
  }
  receive(sender: FakeWindow, message: unknown, targetOrigin: string) {
    this.calls.push({ message, targetOrigin });
    if (this.closed || (targetOrigin !== "*" && targetOrigin !== this.origin)) return;
    const event = { data: structuredClone(message), origin: sender.origin, source: sender.heldBy(this) };
    this.inbox.push(event);
    for (const listener of [...this.listeners]) listener(event);
  }
  open(url: string, target: string) {
    this.opens.push({ url, target });
    const popup = new FakeWindow(new URL(url).origin);
    popup.opener = this;
    this.onOpen?.(popup);
    return popup.heldBy(this);
  }
  /** This window as its own script sees it, with `opener` held the way a popup holds it. */
  get self() {
    const window = this;
    return {
      get location() { return window.location; },
      get opener() { return window.opener ? window.opener.heldBy(window) : null; },
      addEventListener: (type: "message", listener: Listener) => window.addEventListener(type, listener),
      removeEventListener: (type: "message", listener: Listener) => window.removeEventListener(type, listener),
    };
  }
}
