import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARM_DELAY_MS, armWhenSeen } from "../lib/arming";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function page(focused = true, visibilityState = "visible") {
  const window = new EventTarget(), state = { focused };
  const document = Object.assign(new EventTarget(), { visibilityState, hasFocus: () => state.focused });
  let armed: boolean | undefined;
  const stop = armWhenSeen({ window, document }, (now) => { armed = now; });
  return { stop, armed: () => armed,
    focus: (now: boolean) => { state.focused = now; window.dispatchEvent(new Event(now ? "focus" : "blur")); },
    show: (now: string) => { document.visibilityState = now; document.dispatchEvent(new Event("visibilitychange")); } };
}

describe("arming Approve", () => {
  it("waits a full second in a focused, visible window", () => {
    const p = page();
    expect(p.armed()).toBe(false);
    vi.advanceTimersByTime(ARM_DELAY_MS - 1);
    expect(p.armed()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(p.armed()).toBe(true);
  });

  it("starts over when the window loses focus or is hidden", () => {
    const p = page();
    vi.advanceTimersByTime(ARM_DELAY_MS);
    p.focus(false);
    expect(p.armed()).toBe(false);
    vi.advanceTimersByTime(10 * ARM_DELAY_MS);
    expect(p.armed()).toBe(false);
    p.focus(true);
    vi.advanceTimersByTime(ARM_DELAY_MS - 1);
    expect(p.armed()).toBe(false);
    p.show("hidden");
    vi.advanceTimersByTime(ARM_DELAY_MS);
    expect(p.armed()).toBe(false);
    p.show("visible");
    vi.advanceTimersByTime(ARM_DELAY_MS);
    expect(p.armed()).toBe(true);
  });

  it("never arms in a window that opened in the background, or after it was stopped", () => {
    const background = page(false);
    vi.advanceTimersByTime(ARM_DELAY_MS);
    expect(background.armed()).toBe(false);
    const p = page();
    vi.advanceTimersByTime(ARM_DELAY_MS);
    p.stop();
    expect(p.armed()).toBe(false);
    p.focus(true);
    vi.advanceTimersByTime(ARM_DELAY_MS);
    expect(p.armed()).toBe(false);
  });
});
