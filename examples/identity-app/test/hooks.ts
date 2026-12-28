/**
 * No DOM renderer is installed, so the tests that press buttons call one
 * component at a time under this small hook runtime: state lives in call
 * order, effects run after each render when their dependencies change, and
 * rendering again is calling the component again.
 *
 *   vi.mock("react", async (original) => (await import("./hooks")).withHooks(await original()));
 */
import type { ReactElement, ReactNode } from "react";

type Slot = { value?: unknown; deps?: readonly unknown[]; cleanup?: void | (() => void) };
let slots: Slot[] = [], index = 0, effects: (() => void)[] = [], context: unknown = null;

const changed = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined) =>
  !a || !b || a.length !== b.length || a.some((x, i) => !Object.is(x, b[i]));

export function withHooks<T extends object>(react: T): T {
  const next = (): Slot => (slots[index++] ??= {});
  const memo = (make: () => unknown, deps?: readonly unknown[]) => {
    const slot = next();
    if (changed(slot.deps, deps)) Object.assign(slot, { value: make(), deps });
    return slot.value;
  };
  return { ...react,
    useContext: () => context,
    useState: (initial: unknown) => {
      const slot = next();
      if (!("value" in slot)) slot.value = typeof initial === "function" ? initial() : initial;
      return [slot.value, (to: unknown) => { slot.value = typeof to === "function" ? to(slot.value) : to; }];
    },
    useRef: (current: unknown) => memo(() => ({ current }), []),
    useMemo: memo,
    useCallback: (fn: unknown, deps?: readonly unknown[]) => memo(() => fn, deps),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const slot = next();
      if (changed(slot.deps, deps)) effects.push(() => { slot.cleanup?.(); slot.deps = deps; slot.cleanup = effect(); });
    },
  };
}

/** Starts a fresh component; `value` is what every context gives it. */
export function mount(value: unknown): void {
  slots = []; context = value;
}

export function render(component: () => ReactNode): ReactNode {
  index = 0; effects = [];
  const tree = component();
  for (const run of effects) run();
  return tree;
}

/** Lets promises that are already resolved run their course. */
export const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

// Not React's own check: importing react here would wait for the mock that is waiting for this file.
const isValidElement = (node: ReactNode): boolean => typeof node === "object" && node !== null && "$$typeof" in node && "props" in node;

type Element = ReactElement<{ children?: ReactNode; onClick?: () => void; [prop: string]: unknown }>;

function* elements(node: ReactNode): Generator<Element> {
  if (Array.isArray(node)) { for (const child of node) yield* elements(child as ReactNode); return; }
  if (!isValidElement(node)) return;
  yield node as Element;
  yield* elements((node as Element).props.children);
}

export function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map((n) => text(n as ReactNode)).join("");
  if (isValidElement(node)) return text((node as Element).props.children);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}

/** The button (or link) whose text starts with `label`. */
export function button(tree: ReactNode, label: string): Element {
  const found = [...elements(tree)].find((e) => e.props.onClick && text(e).replace(/\s+/g, " ").trim().startsWith(label));
  if (!found) throw new Error(`no button "${label}" in: ${text(tree)}`);
  return found;
}

export function find(tree: ReactNode, match: (props: Element["props"]) => boolean): Element | undefined {
  return [...elements(tree)].find((e) => match(e.props));
}
