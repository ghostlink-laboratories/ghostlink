/**
 * Budget step 2: check the approval the identity app made and open the
 * pocket with it. Runs on the Node.js runtime, as the sign-in check does.
 */
import { budgetRequest, openBudget } from "../../../../../lib/budget";
import { readBody } from "../../../../../lib/sign-in";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** An approval is a sign-in's size plus the rules; anything much larger is refused without reading the rest. */
const MAX_BODY_BYTES = 32_768;

export async function POST(request: Request): Promise<Response> {
  const context = budgetRequest(request);
  if (context instanceof Response) return context;
  const text = await readBody(request, MAX_BODY_BYTES);
  if (text === null) return Response.json({ code: "malformed_request" }, { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return Response.json({ code: "malformed_request" }, { status: 400 });
  }
  const result = await openBudget(context, body);
  if (!result.ok) return Response.json({ code: result.code }, { status: result.status });
  return Response.json({ pocket: result.budget.address }, { headers: { "cache-control": "no-store" } });
}
