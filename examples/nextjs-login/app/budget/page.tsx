/** "Give this site a budget": off, and a 404, unless BUDGET_POLICY is set (example.env). */
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { slotsToDuration, toBase58 } from "@ghostlink/common";
import { BudgetButton } from "../../components/budget";
import { readBudget, type Budget } from "../../lib/budget";
import { BudgetKeys } from "../../lib/budget-keys";
import { budgetButtonConfig, budgetConfig, siteConfig } from "../../lib/config";
import { SESSION_COOKIE, store } from "../../lib/store";
import { code, main, muted, secondary } from "../../lib/styles";
import { about, dollars } from "../../lib/words";

export const dynamic = "force-dynamic";

export default async function BudgetPage() {
  const budget = budgetConfig();
  if (!budget) notFound();
  const session = store().session((await cookies()).get(SESSION_COOKIE)?.value);
  if (!session) redirect("/");
  const config = siteConfig(), keys = new BudgetKeys(budget.keyDir, budget.keySecret);
  let now: Budget | null = null;
  try {
    now = await readBudget({ config, budget, keys, appId: session.appId });
  } catch { /* said below */ }
  const pocket = now?.pocket;
  return (
    <main style={main}>
      <h1>Give this site a budget</h1>
      {!now && <p role="alert">The chain cannot be read right now. Reload the page in a moment.</p>}
      {now?.state === "none" && <>
        <p>This site can trade for you from a separate account, called a pocket. You decide how much is in it. The rules below are enforced
          on chain, not by this site.</p>
        <Rules policy={budget.policy} />
        <p>This site asks for a session of {about(slotsToDuration(budget.sessionSlots, now.slotMs))}. After that it can do nothing until you approve again.</p>
      </>}
      {now?.state === "ended" && <p>This site&apos;s session with your pocket is over. It cannot trade. Approve again to go on under the pocket&apos;s own rules.</p>}
      {now?.state === "lost" && <p>Your pocket has a session, but this site does not hold its key, so it cannot trade. End the session in your
        identity app, or approve again to replace the key.</p>}
      {now?.state === "open" && <p role="status"><strong>This site can trade from your pocket</strong> for {about(pocket!.endsInMs)}.</p>}
      {now && pocket && <>
        <h2>What the chain says</h2>
        <Rules policy={pocket.policy} />
        <p>Pocket: <span style={code}>{now.address}</span></p>
        <p>Money goes back only to your home address: <span style={code}>{pocket.home}</span></p>
        <p style={muted}>Whatever you move into the pocket can be traded within these rules. Move in no more than you are ready to lose.</p>
      </>}
      {now && now.state !== "open" && <BudgetButton config={budgetButtonConfig(config, budget)} />}
      {now && now.state !== "none" && <>
        <h2>Stop</h2>
        {now.state === "open" && <>
          <p>This site can throw its key away. It cannot trade after that, and it cannot get the key back.</p>
          <form method="post" action="/api/ghostlink/budget/forget">
            <button type="submit" style={secondary}>Forget the key</button>
          </form>
        </>}
        <p>You do not have to trust this site to stop. In <a href={config.identityOrigin} target="_blank" rel="noopener noreferrer">your identity
          app</a>, look up {config.siteOrigin}, press <strong>Revoke session</strong> to end the session on chain, and <strong>Sweep funds
          home</strong> to get the money back.</p>
      </>}
      <p style={muted}>Trades inside the rules can still lose money. The pocket, your ID on this site and your home address are public, side by side.
        This software has not been audited.</p>
      <p><a href="/signed-in">Back</a></p>
    </main>
  );
}

function Rules({ policy }: { policy: NonNullable<Budget["pocket"]>["policy"] }) {
  // Without a list, only tokens the rules name a price for can be bought, unless tokens without one are allowed too.
  const tokens = policy.allowedOutMints.length > 0 ? policy.allowedOutMints : policy.speculative ? null : policy.oracleFeeds.map((f) => f.mint);
  return (
    <ul>
      <li>It can spend at most {dollars(policy.dailyCapUsdE6)} in any 24 hours{policy.bigActionThresholdUsdE6 < policy.dailyCapUsdE6
        ? `, and at most ${dollars(policy.bigActionThresholdUsdE6)} in one trade.` : ". One trade may use all of it."}</li>
      <li>Where both tokens have a published price, a trade may give up to {policy.maxSlippageBps / 100}% less than that price.</li>
      {policy.speculative && <li>It may also buy tokens nobody publishes a price for, up to {dollars(policy.speculative.dailyBuyCapUsdE6)} a day
        and {dollars(policy.speculative.maxCostExposureUsdE6)} in all. Such tokens can become worth nothing.</li>}
      <li>{tokens ? <>It may buy only these tokens: <span style={code}>{tokens.map((mint) => toBase58(mint)).join(", ")}</span></>
        : "It may buy any token within these limits."}</li>
      <li>It cannot send your money anywhere else.</li>
    </ul>
  );
}
