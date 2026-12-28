/** Budget step 1: this server makes a session key for the signed-in user and answers with its public half only. */
import { bytesToHex } from "@ghostlink/common";
import { budgetRequest } from "../../../../../lib/budget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const context = budgetRequest(request);
  if (context instanceof Response) return context;
  return Response.json({ sessionKeyHex: bytesToHex(context.keys.create(context.appId)) }, { headers: { "cache-control": "no-store" } });
}
