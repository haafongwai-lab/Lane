/**
 * Which external URLs the desktop shell may open.
 *
 * The renderer is CSP-restricted, but a compromised renderer could otherwise
 * ask the main process to open any HTTPS page it likes. The only pages Lane
 * itself ever opens are the upstream sign-in hosts — measured from each
 * plugin's own authorize(): WorkBuddy hands back
 * `https://www.workbuddy.cn/login?...` and `https://www.workbuddy.ai/login?...`,
 * Trae `https://www.trae.cn/authorization?...` and its global twin, Qoder
 * `https://qoder.com/device/selectAccounts?...` and `https://qoder.cn/...`,
 * CodeArts its portal's authorize page on the mainland
 * (`codearts.huaweicloud.com`) or, for the international station, Huawei
 * Cloud's international login (`auth.huaweicloud.com`) first, and Kiro
 * `https://app.kiro.dev/signin?...` — or, for an AWS sign-in, the
 * organization's own Start URL under `*.awsapps.com` and the region's OIDC
 * authorize page under `oidc.<region>.amazonaws.com`. agy-cli opens Google's
 * own consent page (`accounts.google.com`) for agy's sign-in, and Raccoon
 * its own authorize page on `https://xiaohuanxiong.com/code/authorize?...`.
 * API traffic goes to the providers' own gateways. The check-in card links
 * the project's own repository, so github.com is openable too. Anything else
 * is refused.
 *
 * Kept out of main.js so it can be tested without an Electron runtime: this
 * is the one security decision in the desktop shell that a unit test can
 * hold, and it is exactly the kind that decays silently.
 */
const OPENABLE_HOSTS = new Set([
  "www.workbuddy.cn",
  "www.workbuddy.ai",
  "copilot.tencent.com",
  "www.trae.cn",
  "www.trae.ai",
  // Qoder hands its device sign-in pages back on these two hosts.
  "qoder.com",
  "qoder.cn",
  // CodeArts signs in on Huawei Cloud's own pages: the mainland portal, the
  // international portal, and the international login page that portal sends
  // a signed-out browser to. The API hosts are never opened in a browser.
  "codearts.huaweicloud.com",
  "codearts.ap-southeast-1.huaweicloud.com",
  "auth.huaweicloud.com",
  // Kiro's own sign-in page. The AWS sign-ins it hands the browser on to are
  // matched by suffix below, because both the organization's Start URL and
  // the OIDC endpoint carry a per-account name in front of the domain.
  "app.kiro.dev",
  "view.awsapps.com",
  // agy-cli's sign-in opens Google's consent page.
  "accounts.google.com",
  // Raccoon signs in on its own site: the authorize page lives on
  // xiaohuanxiong.com. The page loads its own assets (a CDN subdomain) in the
  // browser, which is not a URL Lane opens, so only the exact host is listed.
  "xiaohuanxiong.com",
  "github.com"
]);

/**
 * Hosts whose whole family Lane may open, matched by suffix: an AWS sign-in
 * is per organization (`d-xxxxxxxxxx.awsapps.com`) and per region
 * (`oidc.us-east-1.amazonaws.com`), so neither can be listed by name.
 */
const OPENABLE_FAMILIES = ["awsapps.com", "amazonaws.com"];

function openableHost(hostname) {
  const name = String(hostname || "").toLowerCase();
  if (OPENABLE_HOSTS.has(name)) return true;
  return OPENABLE_FAMILIES.some((family) => name === family || name.endsWith(`.${family}`));
}

export function openableUrl(url) {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    if (!openableHost(parsed.hostname)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export const openableHosts = [...OPENABLE_HOSTS];
/**
 * The suffix-matched families. Exported so the test that pins the allowlist
 * can hold these too: a family is wider than a host, so an addition here is
 * the one that most deserves a second look.
 */
export const openableFamilies = [...OPENABLE_FAMILIES];
