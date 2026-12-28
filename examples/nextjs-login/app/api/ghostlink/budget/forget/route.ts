/**
 * Stops the budget from this site's side: deletes the session key, so nothing
 * here can trade again (the form on the budget page posts here). The session
 * on chain runs until it ends; the user ends it in their identity app.
 */
import { budgetRequest } from "../../../../../lib/budget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const context = budgetRequest(request);
  if (context instanceof Response) return context;
  context.keys.forget(context.appId);
  return new Response(null, { status: 303, headers: { location: `${context.config.siteOrigin}/budget` } });
}
