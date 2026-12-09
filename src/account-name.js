import { updateAccountLabel } from "./accounts.js";

/**
 * The display name an account's own sign-in gave it, when the stored row only
 * has an internal id.
 *
 * `accountLabel()` in accounts.js picks `auth.accountId`, and only when that is
 * empty falls back to the uid. Two providers put an *identifier* there rather
 * than a name:
 *
 *   - Qoder CN signs in by device code and stores the uid as `accountId`;
 *   - CodeArts stores the IAM URN (`iam::<domain>:user:<name>`), which is the
 *     account's stable key, not something a person recognises.
 *
 * Both also carry a friendlier name on the credential — Qoder's `name` (the
 * nickname the user set) and `phoneLabel`/`cardName` (the masked phone), and
 * CodeArts' `user_phone` (masked the same way). This picks the most useful of
 * those: a nickname first, then the masked number, and only then the id that
 * was there before. Nothing is fetched; these are the fields the sign-in
 * already wrote, so a label is repaired offline.
 */
export function friendlyLabel(account) {
  if (!account || typeof account !== "object") return "";
  const auth = account.auth && typeof account.auth === "object" ? account.auth : {};
  // The user's own nickname wins: it is the one they chose and can recognise.
  for (const key of ["name", "cardName", "phoneLabel", "email", "accountId"]) {
    const value = String(auth[key] || "").trim();
    // accountId is only a candidate when it is not an internal id. The check
    // is the shape of the value, not the provider: a URN or a uuid is a key,
    // not a name, whatever the provider calls it.
    if (value && !(key === "accountId" && looksLikeId(value))) return value;
  }
  // CodeArts keeps the masked phone inside the credential's JSON `access`.
  const access = typeof auth.access === "string" ? auth.access : "";
  if (access.startsWith("{")) {
    try {
      const cred = JSON.parse(access);
      for (const key of ["user_phone", "user_name", "account_name", "domain_name"]) {
        const value = String(cred?.[key] || "").trim();
        if (value && !looksLikeId(value)) return value;
      }
    } catch {
      // A credential that cannot be parsed has nothing better to offer.
    }
  }
  return String(account.label || "").trim() || String(account.id || "").trim();
}

/** Is this an internal id rather than a name a person would recognise? */
export function looksLikeId(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  return (
    /^iam::/i.test(text) ||
    /^urn:/i.test(text) ||
    // Raccoon's JWT names the signer `Raccoon-pu-<uuid>` (or `Raccoon-<uid>`):
    // the provider's own product name in front of an opaque id. The card
    // should show the account's masked phone instead.
    /^Raccoon-[\w-]+$/i.test(text) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text) ||
    /^[0-9a-f]{16,}$/i.test(text) ||
    /^\d{8,}$/.test(text)
  );
}

/**
 * Repairs the stored label when it is an id, using the credential's own fields.
 * Goes through updateAccountLabel(), which keeps the DPAPI encryption of the
 * accounts file intact — writing the JSON directly would store it in plaintext.
 * Only a row whose label is an internal id is touched, so a name the user set
 * themselves (or one a previous repair found) is never replaced by a worse one.
 */
export async function repairAccountLabel(account, env = process.env) {
  if (!account?.id) return false;
  const current = String(account.label || "").trim();
  // A label that already reads as a name is left alone; only an id is repaired.
  if (current && !looksLikeId(current)) return false;
  const better = friendlyLabel(account);
  if (!better || better === current || looksLikeId(better)) return false;
  await updateAccountLabel(account.id, better, env);
  account.label = better;
  return true;
}
