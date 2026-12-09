/**
 * The hosts Lane's upstream plugins are allowed to reach.
 *
 * Two tiers, because they answer two different questions:
 *
 *   ALLOW_HOSTS     — the exact hosts the vendored plugins name today.
 *   VENDOR_FAMILIES — the providers' own domain families. A plugin may build
 *                     a host from a server response (Trae's `info.Host`), so
 *                     an exact list alone would break the day the provider
 *                     moves an endpoint to a new subdomain.
 *
 * Anything outside both is a third party: that is the case worth blocking,
 * because neither provider needs it to answer a chat.
 *
 * test/egress.test.js fails when a vendored plugin names a host that is in
 * neither list, so upgrading a plugin forces a look at this file.
 */

// Exact hosts, per provider. Keep the comment on each line: it says what the
// plugin uses that host for, which is what makes a review possible later.
export const ALLOW_HOSTS = new Map([
  // ---- WorkBuddy ----
  ["www.workbuddy.cn", "sign-in page and token endpoint (domestic)"],
  ["www.workbuddy.ai", "sign-in page and token endpoint (international)"],
  ["copilot.tencent.com", "chat, models and usage (domestic)"],
  ["workbuddy.cn", "bare host used by the domestic build"],
  ["workbuddy.ai", "bare host used by the international build"],
  // ---- Qoder (qoder.com, qoder.cn) ----
  ["qoder.com", "sign-in page (international)"],
  ["qoder.cn", "sign-in page (CN)"],
  ["openapi.qoder.sh", "sign-in, token and usage (international)"],
  ["api3.qoder.sh", "chat and model catalogue (international)"],
  ["openapi.qoder.com.cn", "sign-in, token and usage (CN)"],
  ["gateway.qoder.com.cn", "chat and model catalogue (CN)"],
  // Qoder Teams seats sign in here rather than on qoder.cn (it serves the same
  // app on the same hosts). The bundle names it for the `qoder-team` site,
  // which Lane does not register; listing it keeps the audit honest about what
  // the file contains.
  ["qoder.com.cn", "Qoder Teams sign-in page (present in the bundle, not wired)"],
  // The vendored file also carries QwenWork's two sites. Lane does not
  // register them (src/qoder.js exports only the two Qoder factories), so
  // these hosts are named by the bundle but never reached; listing them keeps
  // the audit honest about what the file contains.
  ["gateway.qwenwork.cn", "QwenWork public cloud (present in the bundle, not wired)"],
  ["your-company.vpc.qwenwork.cn", "QwenWork VPC placeholder (not wired)"],
  ["your-corp.rdc.aliyuncs.com", "QwenWork dedicated-domain placeholder (not wired)"],
  // ---- Trae CN ----
  ["www.trae.cn", "authorization page"],
  ["api.trae.cn", "tokens, account, credits"],
  ["trae-api-cn.mchost.guru", "models and chat (CN)"],
  // The commercial settlement record a CN turn is billed from, read after the
  // answer (0.2.58+). Its host is Trae CN's own; TRAE_USAGE_API_HOST may
  // override it at run time, which is why the guard matters.
  ["api5-normal.mchost.guru", "commercial session usage: a turn's settled charge (CN)"],
  ["api.trae.com.cn", "legacy CN API host named by the official client"],
  // ---- Trae Global ----
  ["www.trae.ai", "authorization page"],
  ["growsg-normal.trae.ai", "tokens and account (SG)"],
  ["coresg-normal.trae.ai", "models (SG)"],
  ["coreva-normal.trae.ai", "models (US)"],
  ["api-sg-central.trae.ai", "usage (SG)"],
  ["api-us-east.trae.ai", "usage (US)"],
  // Enterprise (SaaS) consoles 0.2.38 reads an account's quota and usage
  // config from: per-seat figures in yuan (CN) and dollars (SG/US).
  ["console.enterprise.trae.cn", "enterprise console: personal quota, model usage, core data (CN)"],
  ["console.enterprise.trae.ai", "enterprise console: personal quota, model usage, core data (SG/US)"],
  // ---- CodeArts (华为云码道) ----
  // The API hosts a credential is signed for, per station. The mainland one
  // serves chat, the model list, credit batches and the daily claim; the
  // international station (ap-southeast-1) answers the same snap-access paths
  // but has no opengw at all.
  ["snap-access.cn-north-4.myhuaweicloud.com", "chat, model list, credits and daily claim (mainland)"],
  ["snap-access.ap-southeast-1.myhuaweicloud.com", "chat, model list and token plan (international)"],
  ["opengw.developer.huaweicloud.com", "free-model gateway config, benefit claim and free token balance"],
  // Sign-in: Huawei Cloud's consent/login pages and the STS token exchange.
  ["codearts.huaweicloud.com", "CodeArts portal: authorize page and sign-in result (mainland)"],
  ["codearts.ap-southeast-1.huaweicloud.com", "CodeArts portal: authorize page and sign-in result (international)"],
  ["auth.huaweicloud.com", "Huawei Cloud international login page"],
  ["console-intl.huaweicloud.com", "Huawei Cloud console the international portal opens"],
  ["sts.cn-north-4.myhuaweicloud.com", "STS token exchange and refresh (PKCE + DPoP)"],
  // IAM is read once per account, for the phone number the card is named by.
  // It is deliberately not one of the hosts a forwarded request may be signed
  // for (the plugin's own SIGNED_HOSTS), so listing it here records the one
  // URL the plugin reads itself rather than widening what a chat can reach.
  ["iam.cn-north-4.myhuaweicloud.com", "account phone number, read once for the card's name"],
  // OfficeAce (华为云 AgentArts / MaaS) is the package's second provider. Lane
  // does not register it (src/codearts.js wires CodeArts only), so these hosts
  // are named by the bundle but never reached — the same honesty as QwenWork's
  // hosts above.
  ["agentarts.cn-southwest-2.myhuaweicloud.com", "OfficeAce CLAW permission check (present in the bundle, not wired)"],
  ["officeace.cn-southwest-2.huaweicloud-agentarts.com", "OfficeAce subscription, rates and bonus claim (not wired)"],
  ["api.modelarts-maas.com", "OfficeAce MaaS model catalogue and chat (not wired)"],
  // ---- Trae sign-in callback ----
  ["127.0.0.1", "loopback callback for the browser sign-in"],
  ["localhost", "loopback callback for the browser sign-in"],
  // ---- agy-cli (Antigravity through the local CLI) ----
  // The plugin itself talks to Google to read the signed-in account's email
  // and, on a machine without the CLI, to download Google's own agy build;
  // the model requests are made by the local `agy` process. The install and
  // update links are Google's own Antigravity pages.
  ["www.googleapis.com", "Google userinfo (the signed-in account's email)"],
  ["storage.googleapis.com", "agy CLI binary download (release manifest)"],
  ["antigravity.google", "Antigravity install page and install scripts"],
  ["antigravity-cli-auto-updater-974169037036.us-central1.run.app", "agy CLI update manifest"],
  // ---- Raccoon (商汤小浣熊, xiaohuanxiong.com) ----
  // One host serves the whole service: the authorize page, the token exchange,
  // the model catalogue, chat completions, credits and the daily grant. The
  // plugin reads the desktop app's own auth.json from this machine instead of
  // the network, so the app itself is not a host.
  ["xiaohuanxiong.com", "sign-in, tokens, models, chat, credits and the daily grant"]
]);

// Domain families each provider owns. A host under one of these is treated as
// the provider's own, and recorded for review rather than blocked: providers
// do move endpoints, and a stale exact list would otherwise look like an
// outage.
export const VENDOR_FAMILIES = [
  // Qoder's own domains. The CN enterprise VPC builds <instance>.vpc.qoder.com.cn
  // and its -openapi/-gateway siblings from a sign-in answer, so the family is
  // what keeps a valid instance from reading as a third party.
  "qoder.com",
  "qoder.sh",
  "qoder.cn",
  "qoder.com.cn",
  "trae.cn",
  "trae.ai",
  "mchost.guru",
  "traecontent.cn",
  "byteintl.net",
  "bytedance.net",
  "bytedance.com",
  "zijieapi.com",
  "zijiecdn.cn",
  "workbuddy.cn",
  "workbuddy.ai",
  "tencent.com",
  "tencentcloudapi.com",
  // Huawei Cloud. A CodeArts credential is signed for one station's hosts by
  // name (above), and the family is what keeps a station whose host the vendor
  // moves — or a regional endpoint built from a sign-in answer — from reading
  // as a third party. It is Huawei's own cloud, not an unrelated collector.
  "myhuaweicloud.com",
  "huaweicloud.com",
  "huaweicloud-agentarts.com",
  "modelarts-maas.com",
  // Kiro's own service. A Kiro sign-in is one AWS region's, and the runtime
  // host is built from it (`runtime.<region>.kiro.dev`), so the family is what
  // keeps an account in a region Lane has never seen from reading as a third
  // party. `kiro.dev` is Amazon's Kiro product, not an unrelated collector.
  "kiro.dev",
  // AWS's own endpoints a Builder ID or Identity Center sign-in and its token
  // renewal reach: the OIDC service and the SSO cache the IDE writes.
  "amazonaws.com",
  // AWS IAM Identity Center's own portal. A Kiro sign-in with an organization
  // Start URL lands on the organization's `d-<id>.awsapps.com` instance (and
  // its `view.awsapps.com` console), whose id is only known after the Start URL
  // is typed. AWS's own domain, so the family keeps a valid instance from
  // reading as a third party.
  "awsapps.com",
  // Google's API domain used for the account email read at sign-in. The agy
  // binary runs outside Lane's fetch, so its own traffic is not in this scope.
  "googleapis.com",
  // SenseTime's Raccoon. The plugin builds no host from a server response, but
  // the sign-in page's own asset host (`sta-volc.xiaohuanxiong.com`) and any
  // future regional endpoint are SenseTime's, so the family keeps a valid
  // service host from reading as a third party.
  "xiaohuanxiong.com"
];

/** True when `host` equals, or is a subdomain of, one of `families`. */
export function underFamily(host, families = VENDOR_FAMILIES) {
  const name = String(host || "").toLowerCase();
  if (!name) return false;
  return families.some((family) => name === family || name.endsWith(`.${family}`));
}
