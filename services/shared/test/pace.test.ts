import { afterEach, describe, expect, it, vi } from "vitest";
import { RequestPace } from "../src/pace.js";

afterEach(() => { vi.useRealTimers(); });
const always = () => true;
/** The times at which `count` waiting reads get their turns. */
async function turns(pace: RequestPace, count: number): Promise<number[]> {
  const at: number[] = [], waiting = Promise.all(Array.from({ length: count }, async () => { await pace.turn(always); at.push(performance.now()); }));
  await vi.runAllTimersAsync(); await waiting; return at;
}

describe("request pace", () => {
  it("lets one read start in each interval, however many wait", async () => {
    vi.useFakeTimers(); const start = performance.now(), at = await turns(new RequestPace(120), 9);
    expect(at).toHaveLength(9); expect(at[0]).toBe(start); for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBe(120);
  });
  it("does not hold reads back at 0 until the provider refuses one", async () => {
    vi.useFakeTimers(); const start = performance.now(), pace = new RequestPace(0); expect(await turns(pace, 20)).toEqual(Array(20).fill(start));
    pace.refused(); const at = await turns(pace, 3); expect(at.map(time => time - start)).toEqual([50, 100, 150]);
  });
  it("gives turns in the order they were asked for, so that nobody who waits is overtaken", async () => {
    vi.useFakeTimers(); const pace = new RequestPace(120), order: string[] = [], ask = (name: string) => { void pace.turn(always).then(() => order.push(name)); };
    ask("first"); setTimeout(() => ask("late"), 120); ask("second"); ask("third"); await vi.runAllTimersAsync(); expect(order).toEqual(["first", "second", "third", "late"]);
  });
  it("doubles the gap at each refusal, up to a second, and closes it slowly as reads succeed", () => {
    const pace = new RequestPace(120), gaps = Array.from({ length: 6 }, () => { pace.refused(); return pace.gapMs; }); expect(gaps).toEqual([240, 480, 960, 1000, 1000, 1000]);
    pace.answered(); expect(pace.gapMs).toBeCloseTo(970); for (let i = 0; i < 40; i++) pace.answered(); expect(pace.gapMs).toBeGreaterThan(200);
    for (let i = 0; i < 100; i++) pace.answered(); expect(pace.gapMs).toBe(120); // Never faster than the operator allows.
    const free = new RequestPace(0); free.refused(); for (let i = 0; i < 300; i++) free.answered(); expect(free.gapMs).toBe(0);
  });
  it("reads faster while the service is behind, unless the provider refuses", () => {
    vi.useFakeTimers(); const pace = new RequestPace(120, 40), answers = (count: number) => { for (let i = 0; i < count; i++) pace.answered(); return pace.gapMs; };
    expect(answers(100)).toBe(120); pace.catchUp(true); expect(pace.gapMs).toBe(120); expect(answers(5)).toBeGreaterThan(100); expect(answers(100)).toBe(40);
    pace.refused(); expect(pace.gapMs).toBe(240); expect(answers(200)).toBe(120); // As far back as without the faster pace, and there for a while.
    vi.advanceTimersByTime(300_000); expect(answers(100)).toBe(40); pace.catchUp(false); expect(pace.gapMs).toBe(120);
  });
  it("never goes below the pace that is set as the limit", () => { const pace = new RequestPace(120); pace.catchUp(true); for (let i = 0; i < 100; i++) pace.answered(); expect(pace.gapMs).toBe(120); });
  it("stops waiting without using a turn once the read is not wanted", async () => {
    vi.useFakeTimers(); const pace = new RequestPace(1000); let wanted = true; expect(await pace.turn(always)).toBe(true);
    const refused = pace.turn(() => wanted); wanted = false; await vi.advanceTimersByTimeAsync(100); expect(await refused).toBe(false); // Long before its turn.
    const read = vi.fn(async () => "answer"); let hurry = false; const asked = pace.ask(read, () => hurry); await vi.advanceTimersByTimeAsync(100); expect(read).not.toHaveBeenCalled();
    hurry = true; await vi.advanceTimersByTimeAsync(100); expect(await asked).toBe("answer");
  });
  it("refuses a pace out of range", () => { for (const value of [-1, 1001, 1.5, NaN]) expect(() => new RequestPace(value)).toThrow(/pace/); for (const value of [-1, 121, 1.5]) expect(() => new RequestPace(120, value)).toThrow(/catching up/); });
});
