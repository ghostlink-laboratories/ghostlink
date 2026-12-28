/**
 * The content security policy of an app that holds everyone's identity: only
 * its own scripts run, they connect only to the configured services, and
 * nothing may frame it. Injected markup can then neither run code nor send
 * the identity anywhere else.
 */
export function contentSecurityPolicy(options: { nonce?: string; connect: readonly string[]; development?: boolean }): string {
  const { nonce, connect, development } = options;
  return [
    "default-src 'none'",
    // 'wasm-unsafe-eval' lets the prover compile its circuit; it does not allow eval(). React's development build needs eval().
    // 'strict-dynamic' trusts what a script with this response's nonce loads, and nothing else on the page.
    `script-src 'self' 'wasm-unsafe-eval'${nonce ? ` 'nonce-${nonce}' 'strict-dynamic'` : ""}${development ? " 'unsafe-eval'" : ""}`,
    // The prover's worker is a file of this app; snarkjs starts its helpers from blobs that inherit this policy.
    "worker-src 'self' blob:",
    ["connect-src 'self'", ...connect].join(" "),
    // The app's styles are style attributes; it has no stylesheet.
    development ? "style-src 'self' 'unsafe-inline'" : "style-src 'self'; style-src-attr 'unsafe-inline'",
    "img-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
