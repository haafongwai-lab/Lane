/**
 * Which usage window answers "how many credits does this account have left".
 *
 * The plugin's `auth.usage` hook shapes its `windows` by version:
 *
 *   0.1.30      one "Credits" window, plan and extra packages summed.
 *   0.2.11+     "Credits" (the plan's) and "Extra credits" as two windows,
 *               one of them `aside` — the one whose running out does not
 *               stop the account.
 *   0.2.24+     both of those plus a "Total credits" window that is their
 *               sum, with the two originals set aside.
 *   0.2.0+      also "Prepaid credits" (a balance with no cycle limit) and
 *               "Free model tokens" (a token count, not credits at all).
 *   0.2.27+     also one measured per-model token window each (named after
 *               the model, carrying `models`), which is likewise not credits.
 *
 * The card must show the total credits, so a "Total credits" window wins; a
 * build without one has its two credit windows summed exactly the way
 * 0.2.24's `totalOf` does. A token window is never a credit window: shown as
 * credits it read "176,000,000 / 200,000,000" with "积分" beside it.
 *
 * CodeArts (the fourth upstream) names its buckets in Chinese — 总积分 for the
 * total, 基础积分包 for the month's plan, 按需积分包 and 赠送积分包 for the ones
 * that lapse on their own — so the same rule has to know both spellings. The
 * vendored plugin is not ours to change, and a name it does not recognise
 * would leave a CodeArts account with no credits card at all.
 *
 * Pure and dependency-free, so the renderer and the gateway read one rule.
 */

// One rule, several spellings: the window a build calls the account's total,
// its plan's grant, and the pools that lapse on their own dates.
export const CREDIT_WINDOW_NAMES = {
  total: ["Total credits", "总积分"],
  // Raccoon's daily check-in pool: 300 credits a day, each slice good for 7
  // days, and the only balance there that lapses. It is a *slice* of the
  // aggregate "Credits" window beside it, not another balance — so the
  // aggregate is still the account's total, and this is what the card shows
  // apart as the part about to be lost.
  daily: ["Daily pool", "每日池"],
  plan: ["Credits", "基础积分包"],
  extra: ["Extra credits", "Add-on credits", "Shared credits", "Dedicated credits", "按需积分包", "赠送积分包"]
};

/** A window that counts tokens for one model, not credits for the account. */
export function isTokenWindow(window) {
  if (!window) return false;
  if (window.unit === "tokens") return true;
  // 0.2.27's China windows carry no unit (their name already says tokens) but
  // name the model ids they cover.
  return Array.isArray(window.models) && window.models.length > 0;
}

/** The per-model token windows 0.2.27 reports, which the card shows apart. */
export function tokenWindowsOf(usage) {
  const windows = Array.isArray(usage?.windows) ? usage.windows : [];
  return windows.filter((item) => isTokenWindow(item) && Number(item.limit) > 0);
}

export function creditWindowOf(usage) {
  const windows = Array.isArray(usage?.windows) ? usage.windows : [];
  const credit = windows.filter((item) => !isTokenWindow(item));
  const firstOf = (names) => credit.find((item) => names.includes(item?.name));
  const allOf = (names) => credit.filter((item) => names.includes(item?.name));
  const total = firstOf(CREDIT_WINDOW_NAMES.total);
  if (total) return total;
  const plan = firstOf(CREDIT_WINDOW_NAMES.plan);
  // Every pool that lapses on its own date. WorkBuddy and Qoder report one
  // ("Extra credits" / "Add-on credits"); CodeArts reports two (按需, 赠送),
  // and both are spendable credit the account holds.
  const extras = allOf(CREDIT_WINDOW_NAMES.extra).filter((item) => Number(item.limit) > 0);
  if (plan && extras.length) {
    const used = (Number(plan.amount) || 0) + extras.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
    const limit = (Number(plan.limit) || 0) + extras.reduce((sum, item) => sum + (Number(item.limit) || 0), 0);
    if (limit > 0) {
      // The same merge as 0.2.24's totalOf: the plan's reset date, and the
      // earliest of the "runs out" dates (all of them when they agree).
      const at = (item) => (item.runsOutAt ? Date.parse(item.runsOutAt) : 0);
      const dated = [plan, ...extras].filter((item) => at(item) > 0);
      const soon = dated.length
        ? dated.reduce((a, b) => (at(a) <= at(b) ? a : b))
        : null;
      const earliest = soon ? at(soon) : 0;
      return {
        name: "Total credits",
        used: (100 * used) / limit,
        amount: used,
        limit,
        unit: "credits",
        ...(plan.resetsAt ? { resetsAt: plan.resetsAt } : {}),
        ...(plan.span ? { span: plan.span } : {}),
        ...(soon ? {
          runsOutAt: soon.runsOutAt,
          // Every pool that lapses on that same day counts; the later ones
          // are not lost yet, so they stay out of the figure.
          runsOut: [plan, ...extras]
            .filter((item) => at(item) === earliest)
            .reduce((sum, item) => sum + (Number(item.runsOut) || 0), 0)
        } : {})
      };
    }
  }
  if (plan) return plan;
  // A build that reports only the daily pool (Raccoon answers it without an
  // aggregate when the bills cannot account for the whole balance) still has
  // a balance to show, and it is the only one there is.
  const daily = firstOf(CREDIT_WINDOW_NAMES.daily);
  if (daily) return daily;
  // Trae Global reports a dollar entitlement window rather than credits.
  const dollar = windows.find((item) => item?.unit === "usd" || item?.name === "Dollar Usage");
  if (dollar) return dollar;
  // A balance with no cycle limit: real credits, just not a meter.
  const prepaid = credit.find((item) => item?.name === "Prepaid credits");
  if (prepaid && Number(prepaid.balance) > 0) return prepaid;
  return null;
}
