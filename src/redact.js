import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "./config.js";
import { redactionFeed } from "./redaction-feed.js";

/**
 * Reversible redaction for text Lane sends upstream.
 *
 * A secret is replaced with an opaque, typed placeholder such as
 * `{{secret:api_key:7f3a91c2}}`. The mapping lives only in this process's
 * memory: the cloud model sees the placeholder, and a response (including a
 * streaming one) is rewritten back before the client sees it. If Lane
 * restarts, old placeholders are left untouched — the raw value is never
 * recoverable from disk because it was never written there.
 *
 * Detection is conservative and individually configurable: known credential
 * shapes and key=value assignments are caught by default; emails, phones,
 * ID cards, bank cards and addresses are PII rules that can be switched off.
 * Users can also provide literal allow-list entries and custom sensitive terms.
 *
 * The line-local rules run through a windowed, span-collecting scan (see
 * `scanSpans`) whose cost is linear in the text length: every quantifier in
 * those patterns is bounded, so no crafted input can drive the matcher into
 * quadratic backtracking on the chat path.
 */

// 128 bits, not 32: an eight-hex-digit id is small enough to guess from one
// observed placeholder, and the vault is shared across requests in a process.
const PLACEHOLDER_ID = "[0-9a-f]{32}";
const PLACEHOLDER = new RegExp(`\\{\\{secret:([a-z_]+):(${PLACEHOLDER_ID})\\}\\}`, "g");
// A value is "already a placeholder" only when the WHOLE value is one or more
// well-formed markers. A bare `{{secret:` substring is not proof: user text can
// carry that prefix and the rest of the secret then skips every rule. Unlike
// PLACEHOLDER this matcher has no `g`, so .test() is stateless.
const PLACEHOLDER_EXACT = new RegExp(`^(?:${PLACEHOLDER.source})+$`);
const LOG_MASK = "«redacted»";

/** The public rule vocabulary used by settings.json and the settings page. */
export const DEFAULT_RULES = {
  apiKey: true,
  password: true,
  bearer: true,
  jwt: true,
  privateKey: true,
  email: true,
  phone: true,
  idCard: true,
  bankCard: true,
  address: true,
  authHeader: true,
  cookie: true,
  queryToken: true
};

export const RULE_GROUPS = {
  credential: ["apiKey", "password", "bearer", "jwt", "privateKey", "authHeader", "cookie", "queryToken"],
  personal: ["email", "phone", "idCard", "bankCard", "address"]
};

export function resolveRules(rules = {}, { secrets = true, personal = true } = {}) {
  const out = { ...DEFAULT_RULES };
  for (const key of Object.keys(DEFAULT_RULES)) {
    if (typeof rules?.[key] === "boolean") out[key] = rules[key];
  }
  if (!secrets) for (const key of RULE_GROUPS.credential) out[key] = false;
  if (!personal) for (const key of RULE_GROUPS.personal) out[key] = false;
  return out;
}

function validChineseId(value) {
  const text = String(value).toUpperCase();
  if (!/^\d{17}[\dX]$/.test(text)) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const checks = "10X98765432";
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(text[i]) * weights[i];
  return checks[sum % 11] === text[17];
}

function validBankCard(value) {
  const digits = String(value).replace(/[ -]/g, "");
  if (!/^\d{16,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

// ---- patterns --------------------------------------------------------------
//
// The matching part of every quantifier is bounded. An unbounded class inside
// a global regex rescans the whole run once per start position when the tail
// of the pattern fails to match, which turns a long crafted prompt into
// quadratic work on the request path. The caps are far above any real value
// (a JWT tops out around 2 KB, a URL credential at a couple hundred
// characters), so they cost nothing honest and starve the pathological case.
// Credentials longer than a cap are still masked whole: the pattern captures
// the remainder in a simple tail group, and the handler marks prefix + tail
// together.

const PEM_BEGIN = "-----BEGIN ";
const PEM_END = "-----END ";
const PEM_TAIL = "PRIVATE KEY-----";
const PEM_LABEL = /^[A-Z0-9 ]*$/;

/**
 * Replaces PEM private-key blocks in linear time. A lazy cross-line regex
 * rescanned the whole tail from every BEGIN and gave a long crafted prompt
 * quadratic work on the chat path; indexing the END markers once keeps every
 * scan monotone. The label (RSA, EC, OPENSSH, …) must match on both ends, as
 * the old pattern did, and the block is passed to `mark` whole.
 */
function redactPrivateKeys(text, mark, protectedRanges = []) {
  const endsByLabel = new Map();
  for (let at = text.indexOf(PEM_END); at !== -1; at = text.indexOf(PEM_END, at + 1)) {
    const tailAt = text.indexOf(PEM_TAIL, at + PEM_END.length);
    if (tailAt === -1) continue;
    const label = text.slice(at + PEM_END.length, tailAt);
    if (!PEM_LABEL.test(label)) continue;
    let positions = endsByLabel.get(label);
    if (!positions) endsByLabel.set(label, positions = []);
    positions.push(at);
  }
  if (!endsByLabel.size) return text;
  const pointers = new Map();
  let out = "";
  let cursor = 0;
  let search = 0;
  // `begin` only ever moves forward, so the protected-range pointer does too:
  // a prompt of many pasted keys stays linear instead of rescanning the
  // marker list once per block.
  let protectedFrom = 0;
  for (;;) {
    const begin = text.indexOf(PEM_BEGIN, search);
    if (begin === -1) break;
    const afterBegin = begin + PEM_BEGIN.length;
    const tailAt = text.indexOf(PEM_TAIL, afterBegin);
    if (tailAt === -1) break;
    const label = text.slice(afterBegin, tailAt);
    if (!PEM_LABEL.test(label)) {
      search = tailAt + PEM_TAIL.length;
      continue;
    }
    const headerEnd = tailAt + PEM_TAIL.length;
    const endMarker = PEM_END + label + PEM_TAIL;
    const positions = endsByLabel.get(label) || [];
    let pointer = pointers.get(label) || 0;
    while (pointer < positions.length && positions[pointer] < headerEnd) pointer += 1;
    if (pointer === positions.length) {
      pointers.set(label, pointer);
      search = headerEnd;
      continue;
    }
    const matchEnd = positions[pointer] + endMarker.length;
    pointers.set(label, pointer + 1);
    // A block that has a sentinel inside it would swallow a value that is
    // already settled: the marker is never restored, so an allow-listed term
    // or an existing placeholder inside a pasted key would come out as this
    // rule's own marker. Leave such a block as it came — a key whose body
    // carries a marker is not a key this pass can judge.
    protectedFrom = firstRangeEndingAfter(protectedRanges, begin, protectedFrom);
    if (overlapsProtected(begin, matchEnd, protectedRanges, protectedFrom)) {
      search = matchEnd;
      continue;
    }
    out += text.slice(cursor, begin) + mark(text.slice(begin, matchEnd), "private_key");
    cursor = matchEnd;
    search = matchEnd;
  }
  return out + text.slice(cursor);
}
const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/-]{20,2048})([A-Za-z0-9._~+/=-]*)/gi;
// `token` and the session spellings are assignments too — a bare `token=…`
// was exactly the blind spot; `code`/`auth`/`sig` stay query-only because as
// prose keys they would mask status codes and ordinary words.
//
// The separator tolerates the JSON shape (`"password": "x"`): the key's own
// closing quote sits between the name and the `:` there, and without letting
// the separator cross it every quoted assignment passed through unmasked —
// the shape pasted configs and request bodies actually use.
const ASSIGNMENT = /\b(password|passwd|pwd|secret|api[_-]?key|apikey|access[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|id[_-]?token|refresh[_-]?token|session[_-]?id|sessionid|sid|token)\b(\s*["']?\s*[:=]\s*)(["']?)([^\s"'`,;&#)]{4,2048})([^\s"'`,;&#)]*)\3/gi;
const KEYED_ASSIGNMENT = /\b([A-Za-z][A-Za-z0-9_]*(?:API_KEY|APIKEY|SECRET_KEY|SECRET|ACCESS_KEY|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|api[_-]?key|apikey|access[_-]?key|auth[_-]?token|client[_-]?secret|password|passwd|pwd))\b(\s*["']?\s*[:=]\s*)(["']?)([^\s"'`,;&#)]{4,2048})([^\s"'`,;&#)]*)\3/gi;
const CN_ASSIGNMENT = /(密码|口令|密钥|令牌)(\s*["']?\s*[：:=]\s*)(["']?)([^\s"'`,;&#)]{4,2048})([^\s"'`,;&#)]*)\3/g;
const CONNECTION = /(\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]{1,256})([^:\s/@]*)(:)([^@\s/]{1,256})([^@\s/]*)(@)/g;
// `Authorization:` with a scheme word (Basic, Digest, …) or a long unlabelled
// credential value. Short bare words after the header name stay untouched, so
// "authorization: required" in prose is not masked.
const AUTH_HEADER = /(\bauthorization\b(\s*["']?\s*[:=]\s*)(["']?))((?:basic|bearer|digest|token|apikey|hmac|negotiate|ntlm)\s+[A-Za-z0-9._~+/=-]{6,2048}|[A-Za-z0-9._~+/=-]{24,2048})([A-Za-z0-9._~+/=-]*)\3/gi;
// The whole header value up to the end of the line: cookie pairs come in
// chains, and masking only the first pair would leave the rest in the clear.
const COOKIE_HEADER = /\b((?:set-)?cookie)\b(\s*["']?\s*[:=]\s*)(["']?)([^\r\n]{4,4096})([^\r\n]*)/gi;
// Query-string credentials: OAuth `?code=`, signed URLs, `?token=` shapes the
// assignment rules cannot see because `?` is not a word boundary before them.
const QUERY_TOKEN = /([?&](?:code|auth|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|token|session|session[_-]?id|sid|sig|signature|apikey|api[_-]?key|key|pass|pwd|passphrase)=)([^&#\s"'`]{4,2048})([^&#\s"'`]*)/gi;
const LABELLED_ADDRESS = /(地址|住址|收货地址|家庭住址)(\s*[:：]\s*)([^\n，。；;]{5,80})/g;
const ADDRESS = /(?:[\u4e00-\u9fa5]{2,16}(?:市|自治州|地区))[\u4e00-\u9fa5]{1,32}(?:区|县)[\u4e00-\u9fa5\dA-Za-z-]{2,32}(?:路|街|道|巷|弄)[^\s，。；;]{0,40}/g;

/**
 * Emails, matched without a regex.
 *
 * This is the one rule whose honest shape makes a bounded quantifier
 * backtrack once per start position over long non-email runs: a body of word
 * characters measured ~600ms per MB, and the data plane takes 64MB bodies
 * unauthenticated — one request stalled the whole gateway for half a minute.
 * The scan is a linear indexOf('@') walk instead; the local part expands
 * backward from each `@` and the domain forward, both bounded.
 *
 * The object satisfies the same exec()/lastIndex contract collectSpans uses
 * regexes with, so it rides the windowed scan unchanged.
 */
function makeEmailPattern() {
  const LOCAL = /[A-Za-z0-9._%+-]/;
  const DOMAIN = /[A-Za-z0-9.-]/;
  return {
    lastIndex: 0,
    exec(text) {
      let at = text.indexOf("@", this.lastIndex);
      while (at >= 0) {
        let begin = at;
        while (begin > 0 && at - begin < 128 && LOCAL.test(text[begin - 1])) begin -= 1;
        let end = at + 1;
        while (end < text.length && end - (at + 1) < 256 && DOMAIN.test(text[end])) end += 1;
        // Look for the dot inside the bounded domain span only. Asking the
        // whole text (lastIndexOf without a start bound walked backwards to
        // the beginning whenever there was no dot anywhere) made a body full
        // of `@` quadratic: 4MB took 26s on the request path.
        const domain = text.slice(at + 1, end);
        const dotted = domain.lastIndexOf(".");
        const tld = dotted >= 0 ? domain.slice(dotted + 1) : "";
        if (at > begin && tld.length >= 2 && tld.length <= 16 && /^[A-Za-z]+$/.test(tld)) {
          const match = [text.slice(begin, end)];
          match.index = begin;
          this.lastIndex = end;
          return match;
        }
        at = text.indexOf("@", at + 1);
      }
      this.lastIndex = 0;
      return null;
    }
  };
}

const EMAIL_PATTERN = makeEmailPattern();

// Whole-match rules that are line-local and run in the windowed scan. A PEM
// block is the one credential that spans lines, so it is applied to the whole
// text separately, before the windows are cut.
const SEGMENT_MATCH_RULES = [
  ["apiKey", "api_key", /\b(?:sk|sk-ant|sk-proj)-[A-Za-z0-9_-]{16,2048}\b/g],
  ["apiKey", "api_key", /\b(?:gh[pousr])_[A-Za-z0-9]{20,2048}\b/g],
  ["apiKey", "api_key", /\bgithub_pat_[A-Za-z0-9_]{20,2048}\b/g],
  ["apiKey", "api_key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["apiKey", "api_key", /\bxox[baprs]-[A-Za-z0-9-]{10,2048}\b/g],
  ["apiKey", "api_key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["jwt", "jwt", /\beyJ[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,2048}\b/g],
  ["email", "email", EMAIL_PATTERN],
  ["phone", "phone", /(?<!\d)1[3-9]\d{9}(?!\d)/g],
  ["idCard", "id_card", /\b\d{17}[\dXx]\b/g, validChineseId],
  ["bankCard", "bank_card", /\b(?:\d[ -]?){15,18}\d\b/g, validBankCard],
  // A labelled address is the highest-confidence form. The bare pattern
  // below needs a city + district + street hierarchy, which keeps it from
  // swallowing ordinary prose that merely mentions a road.
  ["address", "address", ADDRESS]
];

// ---- the windowed scan -----------------------------------------------------

// One source window per scan. Windows end at a line boundary, because every
// rule here is line-local: cutting a line at a fixed byte offset let a long
// Cookie value extend into the next window, where the first window's prefix
// was masked but its remaining bytes were never seen by that match.
const SEGMENT_CHUNK = 16384;

// A value that is a flag rather than a credential. The assignment rules key
// off the NAME, so `apiKey: true` — a perfectly ordinary config line, and the
// literal shape of this file's own DEFAULT_RULES — was masked, leaving the
// model reading a placeholder where a boolean belonged. `false` and `null`
// are the same story.
//
// Deliberately narrow: only the literals a config language reads as a flag.
// A bare number can be a PIN or a numeric token, a short word can be a real
// password (`hunter`), and `none` earns its place only because YAML and TOML
// configs spell an explicit flag that way - so nothing else is exempt. Guessing
// wrong there leaks a credential; guessing wrong the other way only costs one
// masked flag. Every entry is at least four characters, which is what the
// rules' own `{4,2048}` floor requires before a value reaches this check.
const NOT_A_SECRET = /^(?:true|false|null|undefined|none)$/i;

/** The line-local rules in application order; earlier rules win a region. */
function lineRules(mark, effective) {
  const assignment = (type) => (match) => {
    // Group 4 is the bounded first window and group 5 is the rest of the
    // value. Marking only group 4 left every byte past the cap in the clear.
    const value = match[4] + (match[5] || "");
    if (PLACEHOLDER_EXACT.test(value) || value === LOG_MASK) return null;
    if (NOT_A_SECRET.test(value)) return null;
    return `${match[1]}${match[2]}${match[3]}${mark(value, type)}${match[3]}`;
  };
  const rules = [
    { pattern: KEYED_ASSIGNMENT, enabled: true, handler: assignment("password") },
    { pattern: ASSIGNMENT, enabled: true, handler: assignment("password") },
    { pattern: CN_ASSIGNMENT, enabled: true, handler: assignment("password") },
    { pattern: CONNECTION, enabled: true, handler: (match) => `${match[1]}${match[2]}${match[3]}${mark(match[4] + (match[5] || ""), "password")}${match[6]}` },
    { pattern: BEARER, enabled: effective.bearer !== false, handler: (match) => `${match[1]}${mark(match[2] + (match[3] || ""), "bearer")}` },
    {
      pattern: AUTH_HEADER,
      enabled: effective.authHeader !== false,
      handler: (match) => {
        const value = match[4] + (match[5] || "");
        // A bearer value keeps its own type: the BEARER rule above already
        // claimed the token, and this rule only covers the other schemes
        // (Basic, Digest, raw credentials) it cannot see.
        if (/^bearer\s/i.test(value) || PLACEHOLDER_EXACT.test(value)) return null;
        return `${match[1]}${mark(value, "password")}${match[3]}`;
      }
    },
    { pattern: COOKIE_HEADER, enabled: effective.cookie !== false, handler: (match) => `${match[1]}${match[2]}${match[3]}${mark(match[4] + (match[5] || ""), "password")}` },
    { pattern: QUERY_TOKEN, enabled: effective.queryToken !== false, handler: (match) => `${match[1]}${mark(match[2] + (match[3] || ""), "password")}` }
  ];
  if (effective.address) {
    rules.push({
      pattern: LABELLED_ADDRESS,
      enabled: true,
      handler: (match) => `${match[1]}${match[2]}${mark(match[3], "address")}`
    });
  }
  for (const [rule, type, pattern, validate] of SEGMENT_MATCH_RULES) {
    rules.push({
      pattern,
      enabled: effective[rule] !== false,
      handler: (match) => (validate && !validate(match[0]) ? null : mark(match[0], type))
    });
  }
  return rules.filter((rule) => rule.enabled);
}

/** The first protected range that ends after `at`, as an index into `ranges`. */
function firstRangeEndingAfter(ranges, at, from = 0) {
  let low = from;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ranges[middle].end <= at) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Whether a match touches a region that is already final.
 *
 * `ranges` is sorted and only the ones that can still reach `end` are walked,
 * so a body with many sentinels costs one pointer per window, not one scan
 * per match.
 */
function overlapsProtected(start, end, ranges, from = 0) {
  for (let i = from; i < ranges.length && ranges[i].start < end; i += 1) {
    if (ranges[i].end > start) return true;
  }
  return false;
}

function collectSpans(window, base, rules, spans, protectedRanges = []) {
  const from = firstRangeEndingAfter(protectedRanges, base);
  for (const rule of rules) {
    rule.pattern.lastIndex = 0;
    let match;
    while ((match = rule.pattern.exec(window))) {
      if (!match[0].length) {
        rule.pattern.lastIndex += 1;
        continue;
      }
      const start = base + match.index;
      const end = start + match[0].length;
      // A sentinel stands for a value that is already settled — an existing
      // placeholder, an allow-listed term, one this call just minted. A rule
      // that matched into or across one would mask the marker itself, and the
      // value it stands for would never be restored; worse, the marker
      // carries the per-call nonce, so the id it produced changed on every
      // request and the resent prefix stopped matching (see `placeholderId`).
      // Such a match is not a finding.
      if (overlapsProtected(start, end, protectedRanges, from)) continue;
      const replacement = rule.handler(match);
      if (replacement != null && replacement !== match[0]) {
        spans.push({ start, end, text: replacement });
      }
    }
  }
}

/**
 * Collects every replacement as a span over the source text.
 *
 * The scan walks the text in chunks that always end at a line boundary, so a
 * line-local match is never cut in half; every quantifier in the rules is
 * bounded, so the cost stays linear in the text length no matter what a
 * client puts in a prompt.
 */
function scanSpans(text, rules, protectedRanges = []) {
  const spans = [];
  let at = 0;
  while (at < text.length) {
    let end = Math.min(text.length, at + SEGMENT_CHUNK);
    if (end < text.length) {
      // Include the rest of this line. A single enormous line becomes one
      // chunk; a value too long for the fixed prefix must still be seen.
      const newline = text.indexOf("\n", end);
      end = newline === -1 ? text.length : newline + 1;
    }
    collectSpans(text.slice(at, end), at, rules, spans, protectedRanges);
    at = end;
  }
  return spans;
}

/**
 * The ranges a sentinel occupies, so no rule can match into one.
 *
 * A sentinel is the two `\u0001` bytes around `nonce:index`, and it stands for
 * a value that is already decided: an existing placeholder, an allow-listed
 * term, a placeholder this call minted. Nothing may rewrite it.
 */
function sentinelRanges(text, nonce) {
  const ranges = [];
  const marker = `\u0001${nonce}:`;
  let at = text.indexOf(marker);
  while (at >= 0) {
    const close = text.indexOf("\u0001", at + marker.length);
    if (close < 0) break;
    ranges.push({ start: at, end: close + 1 });
    at = text.indexOf(marker, close + 1);
  }
  return ranges;
}

/**
 * Applies the collected spans once, over the original text.
 *
 * Longer spans are preferred when two rules report the same region (a cookie
 * header also looks like an assignment); the wider replacement must survive.
 * A span that merely overlaps an accepted one is dropped — the earlier
 * rule's replacement already covers the text it saw.
 */
function applySpans(text, spans) {
  if (!spans.length) return text;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept = [];
  for (const span of spans) {
    const previous = kept[kept.length - 1];
    if (previous && span.start < previous.end) {
      if (span.end <= previous.end) continue;
      if (span.start <= previous.start) {
        kept[kept.length - 1] = span;
        continue;
      }
      continue;
    }
    kept.push(span);
  }
  let out = "";
  let at = 0;
  for (const span of kept) {
    out += text.slice(at, span.start) + span.text;
    at = span.end;
  }
  return out + text.slice(at);
}

/**
 * The install's redaction salt.
 *
 * Placeholder ids are derived from the value (see `SecretVault`), so the same
 * secret must map to the same id in every request, in every conversation, and
 * across a restart — otherwise the bytes Lane sends upstream change under the
 * model's prefix cache and the cache can never extend past the change.
 *
 * Deriving the id needs a secret of its own, or a placeholder would be
 * computable from a guessed value: `{{secret:email:...}}` for an address
 * anyone can try. The salt therefore lives in the data directory, next to the
 * control token, created once per install and never rotated — rotating it
 * would re-mint every id and reintroduce the very break it exists to prevent.
 *
 * It is read and created synchronously on first use, because the vault is
 * built by a provider constructor that cannot await. The create is exclusive
 * (`wx`) and a loser re-reads the winner's salt, so two processes starting at
 * once converge on one value instead of each keeping its own.
 */
const SALT_FILE = "redact.salt";
const SALT_SHAPE = /^[0-9a-f]{64}$/;
// Cached per salt file, not once per process: two profiles (or a test run and
// a real run) have different data directories and must not share a salt.
const salts = new Map();

export function redactionSaltPath(env = process.env) {
  return path.join(dataDir(env), SALT_FILE);
}

/** The install's salt, creating it on first use. "" only if it cannot be kept. */
export function redactionSalt(env = process.env) {
  const file = redactionSaltPath(env);
  const cached = salts.get(file);
  if (cached) return cached;
  try {
    const stored = fs.readFileSync(file, "utf8").trim();
    if (SALT_SHAPE.test(stored)) {
      salts.set(file, stored);
      return stored;
    }
  } catch {}
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  } catch {}
  const fresh = randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(file, fresh, { flag: "wx", mode: 0o600 });
    salts.set(file, fresh);
    return fresh;
  } catch {
    // Another process won the create (or the file is unwritable). Re-read what
    // is there: the winner's salt is the install's salt, and agreeing with it
    // is what keeps the ids stable across both processes.
    try {
      const stored = fs.readFileSync(file, "utf8").trim();
      if (SALT_SHAPE.test(stored)) {
        salts.set(file, stored);
        return stored;
      }
    } catch {}
    // No salt can be kept. A process-local one still keeps this process's ids
    // stable, which is strictly better than a new id per mint.
    salts.set(file, fresh);
    return fresh;
  }
}

/** Test seam: forget the cached salts so the next read hits the disk again. */
export function resetRedactionSalt() {
  salts.clear();
}

/**
 * A stable identity for one redacted value.
 *
 * This used to be `randomBytes(16)`, minted fresh whenever a value was not
 * already in the vault's LRU. That made the placeholder text depend on process
 * state, and the upstream caches a request's token *prefix*: every time the
 * vault evicted a value (it holds 2000) or the gateway restarted (Lane's
 * journal shows 276 pids over 29k requests), the resent history carried a new
 * id at that message and the cache could only serve up to it. `cached_tokens`
 * then pinned at one number while `input_tokens` climbed — a hit rate sliding
 * 99% -> 16% with nothing wrong upstream. Measured on this machine: 68 frozen
 * runs of five or more requests in Lane, none in magpie, whose ids are derived
 * from the value the same way.
 *
 * Derived from the value and the install salt, so it is the same id in every
 * conversation, on every account, and after any restart.
 */
function placeholderId(salt, type, value) {
  return createHmac("sha256", salt).update(`${type}\u0000${value}`).digest("hex").slice(0, 32);
}

export class SecretVault {
  constructor({ max = 20000, salt = null, env = process.env } = {}) {
    // The cap bounds memory for values that have LEFT the conversation. It no
    // longer affects what the upstream sees: an evicted value re-mints under
    // the same id, so the resent prefix stays byte-identical. The old default
    // of 2000 was small enough that a long coding session's logs and configs
    // overflowed it mid-conversation.
    this.max = max;
    // Resolved lazily: a provider builds its vault before the data directory
    // is necessarily ready, and reading the salt on first mint keeps that
    // ordering free. An explicit salt (tests) is used as given; `env` is the
    // provider's own environment, so a vault built for a test or a second
    // profile reads that profile's data directory rather than the ambient one.
    this.salt = salt;
    this.env = env;
    this.byValue = new Map();
    this.byId = new Map();
  }

  idFor(type, value) {
    this.salt ||= redactionSalt(this.env);
    return placeholderId(this.salt, type, value);
  }

  placeholder(value, type = "secret") {
    const text = String(value);
    const key = `${type}\u0000${text}`;
    const known = this.byValue.get(key);
    if (known) {
      // Refresh LRU position; the same secret keeps one placeholder across
      // every turn of a conversation.
      this.byValue.delete(key);
      this.byValue.set(key, known);
      return known.token;
    }
    const id = this.idFor(type, text);
    const token = `{{secret:${type}:${id}}}`;
    // A different value can share an id only through a hash collision, which
    // 128 bits makes negligible; if one ever did, the newer mapping wins and
    // the older entry is dropped so restore() is never ambiguous.
    const clash = this.byId.get(id);
    if (clash) {
      const clashKey = `${clash.type}\u0000${clash.value}`;
      if (this.byValue.get(clashKey) === clash) this.byValue.delete(clashKey);
    }
    const entry = { id, token, value: text, type };
    this.byValue.set(key, entry);
    this.byId.set(id, entry);
    while (this.byValue.size > this.max) {
      const oldestKey = this.byValue.keys().next().value;
      const oldest = this.byValue.get(oldestKey);
      this.byValue.delete(oldestKey);
      if (this.byId.get(oldest.id) === oldest) this.byId.delete(oldest.id);
    }
    return token;
  }

  restore(text) {
    if (!text || !this.byId.size) return text;
    return String(text).replace(PLACEHOLDER, (match, type, id) => {
      const entry = this.byId.get(id);
      return entry && entry.type === type ? entry.value : match;
    });
  }
}

function replacementFor(vault, issued = null, context = {}) {
  return (value, type) => {
    if (!vault) return LOG_MASK;
    const token = vault.placeholder(value, type);
    // A marker generated on THIS call is the only one a response for this
    // call may restore. Without the set, a token any other request produced
    // was a global lookup key into the process-wide vault, so echoing one
    // back in a later turn disclosed that requester's plaintext.
    const id = token.slice(token.lastIndexOf(":") + 1, -2);
    if (issued) issued.add(id);
    // The feed keeps the masked preview and a link back to the vault; the
    // value itself never enters the row. A log-only mask (vault null) returns
    // above and records nothing.
    redactionFeed.noteReplacement({
      vault,
      value,
      type,
      source: context.source,
      path: context.path,
      secretId: id
    });
    return token;
  };
}

function listOf(value, max = 200) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, max);
}

export function redactText(text, { vault = null, personal = true, rules = DEFAULT_RULES, allowlist = [], custom = [], issued = null, source = "unknown", path = "" } = {}) {
  if (typeof text !== "string" || !text) return text;
  const mark = replacementFor(vault, issued, { source, path });
  const effective = resolveRules(rules, { personal });
  const saved = [];
  // The sentinel is unique per call: those two bytes can arrive inside the
  // user's own text (echoed back from a model turn, say), and a collision
  // materialized an allowlist term or a placeholder at the wrong position.
  const nonce = Math.random().toString(36).slice(2, 10);
  const sentinel = (value) => {
    saved.push(value);
    return `\u0001${nonce}:${saved.length - 1}\u0001`;
  };
  let out = text.replace(PLACEHOLDER, (match) => sentinel(match));

  // Literal allow-list entries win over every rule. Longest first so a
  // specific address/vendor value is protected before a common substring.
  for (const term of listOf(allowlist).sort((a, b) => b.length - a.length)) {
    out = out.split(term).join(sentinel(term));
  }

  // The PEM rule is the one credential that spans lines, so it runs on the
  // whole text, before the line-local rules cut it into windows. It indexes
  // the end markers up front so the scan stays linear even on a prompt full
  // of unterminated BEGIN lines.
  if (effective.privateKey !== false) {
    out = redactPrivateKeys(out, mark, sentinelRanges(out, nonce));
  }

  // User-supplied literal terms are a separate, explicit rule. A term that is
  // itself a sentinel's text cannot occur here: the sentinels were just
  // substituted in, and a user term is a plain string from settings.
  for (const term of listOf(custom).sort((a, b) => b.length - a.length)) {
    out = out.split(term).join(mark(term, "custom"));
  }

  // The two passes above can have generated placeholders of their own; protect
  // them before the line-local rules run, exactly as the old rule-by-rule
  // loop did, so an assignment rule cannot re-mask the text inside one.
  out = out.replace(PLACEHOLDER, (match) => sentinel(match));

  // Line-local rules through the windowed scan, then one splice of the spans.
  //
  // The sentinels are handed to the scan as regions no rule may match into.
  // Without that, `AGY_BRIDGE_TOKEN: {{secret:password:…}}` — a placeholder
  // standing in a config line — read as an assignment whose VALUE was the
  // sentinel itself, and the rules minted a placeholder from the nonce. That
  // id changed on every request, so the same message came out differently
  // each turn and the upstream could only serve a prefix up to it: the stall
  // this file's `placeholderId` exists to prevent, reintroduced through the
  // one path a value-derived id cannot survive.
  out = applySpans(out, scanSpans(out, lineRules(mark, effective), sentinelRanges(out, nonce)));

  return out.replace(new RegExp(`\\u0001${nonce}:(\\d+)\\u0001`, "g"), (match, index) => saved[Number(index)] || match);
}

/**
 * A key whose name names a credential. The assignment rules above need the
 * label and the value in one string; here the key and the value arrive as
 * separate fields of an object, so the name alone has to decide. Anchored at
 * the end: `max_tokens` is a number and `tokenize` is prose, neither should
 * mask, while `refresh_token`, `x-api-key` and `OPENAI_API_KEY` all must.
 */
const CREDENTIAL_KEY = /(?:api[_-]?key|apikey|secret|token|password|passwd|pwd|cookie|authorization|credential|session[_-]?id|sessionid|sid)$/i;

/** Redacts every string in a JSON-like request body. */
export function redactBody(body, { vault, personal = true, rules = DEFAULT_RULES, allowlist = [], custom = [], issued = null, source = "unknown", path = "" } = {}) {
  if (typeof body === "string") return redactText(body, { vault, personal, rules, allowlist, custom, issued, source, path });
  if (Array.isArray(body)) return body.map((item, index) => redactBody(item, {
    vault, personal, rules, allowlist, custom, issued, source, path: path ? `${path}[${index}]` : `[${index}]`
  }));
  if (body && typeof body === "object") {
    const effective = resolveRules(rules, { personal });
    const out = {};
    for (const [key, value] of Object.entries(body)) {
      const keyPath = path ? `${path}.${key}` : key;
      // A credential-shaped key masks its value whole — an opaque token has
      // no sk-/eyJ- shape the value rules could catch. The user's switches
      // still govern the header spellings; assignments have no off switch.
      if (typeof value === "string" && !PLACEHOLDER_EXACT.test(value) && CREDENTIAL_KEY.test(key)) {
        if (/cookie$/i.test(key) && effective.cookie === false) { out[key] = value; continue; }
        if (/authorization$/i.test(key) && effective.authHeader === false) { out[key] = value; continue; }
        out[key] = replacementFor(vault, issued, { source, path: keyPath })(value, "password");
        continue;
      }
      out[key] = redactBody(value, { vault, personal, rules, allowlist, custom, issued, source, path: keyPath });
    }
    return out;
  }
  return body;
}

function restoreJson(value, restore) {
  if (typeof value === "string") return restore(value);
  if (Array.isArray(value)) return value.map((item) => restoreJson(item, restore));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = restoreJson(item, restore);
    return out;
  }
  return value;
}

/**
 * Rewrites a JSON or SSE Response so placeholders become the original values
 * before the client reads them. SSE is processed one complete line at a time,
 * which is exactly the framing the stream uses; a placeholder split across
 * network chunks is reassembled before it is matched.
 */
export function restoreResponse(response, vault, issued = null, { source = "unknown" } = {}) {
  if (!vault || !response) return response;
  if (response.status === 204) return response;
  // Only markers this call actually sent may be expanded. Passing a set is
  // optional for callers doing a standalone restore (tests, legacy callers);
  // the provider chat path always supplies one.
  //
  // Each placeholder is recorded once per response even when it appears many
  // times (or across many SSE lines): the feed is a record of what was
  // restored, not a count of substitutions. Expansion itself still happens
  // at every occurrence.
  const recorded = new Set();
  const restore = (text) => {
    if (!text || !vault.byId.size) return text;
    return String(text).replace(PLACEHOLDER, (match, type, id) => {
      const stored = vault.byId.get(id);
      if (!stored || stored.type !== type) return match;
      if (issued && !issued.has(id)) return match;
      if (!recorded.has(id)) {
        recorded.add(id);
        redactionFeed.noteRestore({ value: stored.value, type, source, path: "" });
      }
      return stored.value;
    });
  };
  const contentType = String(response.headers?.get?.("content-type") || "");
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");

  if (/application\/json/i.test(contentType) && !/event-stream/i.test(contentType)) {
    return response.text().then((text) => {
      let body = text;
      try {
        body = JSON.stringify(restoreJson(JSON.parse(text), restore));
      } catch {
        body = restore(text);
      }
      return new Response(body, { status: response.status, statusText: response.statusText, headers });
    });
  }

  if (/text\/event-stream/i.test(contentType) && response.body) {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = "";
    const stream = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let at;
        while ((at = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, at + 1);
          buffer = buffer.slice(at + 1);
          controller.enqueue(encoder.encode(restore(line)));
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer) controller.enqueue(encoder.encode(restore(buffer)));
      }
    }));
    return new Response(stream, { status: response.status, statusText: response.statusText, headers });
  }
  return response;
}

/** A one-way mask for logs: no vault, so a secret can never be recovered. */
export function redactForLog(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return redactText(text, { vault: null, personal: true });
}

export const redactInternals = {
  WHOLE_MATCH_RULES: SEGMENT_MATCH_RULES,
  ASSIGNMENT,
  KEYED_ASSIGNMENT,
  CN_ASSIGNMENT,
  BEARER,
  CONNECTION,
  AUTH_HEADER,
  COOKIE_HEADER,
  QUERY_TOKEN,
  LABELLED_ADDRESS,
  PLACEHOLDER
};
