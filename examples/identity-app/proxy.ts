/**
 * Sets the content security policy on every response, for each request: the
 * service addresses come from the environment at run time, and the nonce
 * must be new each time. Next.js reads the nonce from the request's policy
 * and puts it on its own scripts. Files get the policy too, because the
 * prover's worker follows the policy of its own file, not of the page.
 */
import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { connectOrigins } from "./lib/config";
import { contentSecurityPolicy } from "./lib/security";

export function proxy(request: NextRequest): NextResponse {
  const shared = { connect: connectOrigins(), development: process.env.NODE_ENV === "development" };
  const file = request.nextUrl.pathname.startsWith("/_next/static/");
  const policy = contentSecurityPolicy(file ? shared : { ...shared, nonce: randomBytes(16).toString("base64") });
  const headers = new Headers(request.headers);
  headers.set("content-security-policy", policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", policy);
  return response;
}
