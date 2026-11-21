import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodeArtsProvider } from "../src/codearts.js";
import { writeAccounts, loadAccounts, updateAccountDomain } from "../src/accounts.js";

/**
 * The route card's subtitle is the account's own host. A CodeArts account had
 * no `domain` recorded, so the card fell back to the snapshot's domain — the
 * ROUTE account's — and drew a Huawei Cloud account under www.workbuddy.ai.
 */

async function tempEnv(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-domain-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { LANE_DATA_DIR: dir };
}

// The provider keeps its own account store under providers/codearts, so a
// fixture has to be written where the provider actually reads.
async function providerEnv(t, accounts) {
  const env = await tempEnv(t);
  const provider = new CodeArtsProvider({ env });
  await writeAccounts({ version: 1, activeId: accounts[0].id, accounts }, provider.env);
  return provider;
}

const cred = (extra = {}) => ({
  type: "oauth",
  access: JSON.stringify({ access_key_id: "a", secret_access_key: "b", security_token: "c", ...extra }),
  accountId: "iam::d:user:u",
  uid: "iam::d:user:u"
});

test("an account signed in before domains were recorded gets its station's host", async (t) => {
  const provider = await providerEnv(t, [{
    id: "ca-1",
    label: "153****4794",
    site: "codearts",
    domain: "",
    enabled: true,
    auth: cred()
  }]);

  await provider.init();
  const [account] = await provider.accounts();
  assert.equal(account.domain, "codearts.huaweicloud.com",
    "the card has a host of its own instead of borrowing the route's");
  // It is written back, so the next read does not repeat the repair.
  const stored = await loadAccounts(provider.env);
  assert.equal(stored.accounts[0].domain, "codearts.huaweicloud.com");
});

test("an international station is recorded with its own host", async (t) => {
  const provider = await providerEnv(t, [{
    id: "ca-2",
    label: "intl",
    site: "codearts",
    domain: "",
    enabled: true,
    auth: cred({ station: "international" })
  }]);

  await provider.init();
  const [account] = await provider.accounts();
  assert.equal(account.domain, "codearts.ap-southeast-1.huaweicloud.com");
});

test("a domain already recorded is never overwritten", async (t) => {
  const provider = await providerEnv(t, [{
    id: "ca-3",
    label: "kept",
    site: "codearts",
    domain: "my.own.host",
    enabled: true,
    auth: cred()
  }]);
  await provider.init();
  const [account] = await provider.accounts();
  assert.equal(account.domain, "my.own.host");
});

test("the route card takes the shown account's host, not the snapshot's", async () => {
  const source = await fs.readFile(new URL("../desktop/app.js", import.meta.url), "utf8");
  // The regression: `view?.domain || state.snapshot.domain || …` printed the
  // route account's host under whichever account the card was describing.
  assert.match(source, /#account-plan"\)\.textContent = view\?\.domain \|\| upstreamName/);
  assert.doesNotMatch(source, /#account-plan"\)\.textContent = view\?\.domain \|\| state\.snapshot\.domain/);
});

test("recording a host leaves the sign-in and the routing key alone", async (t) => {
  const env = await tempEnv(t);
  await writeAccounts({
    version: 1,
    activeId: "ca-4",
    accounts: [{
      id: "ca-4",
      label: "phone",
      site: "codearts",
      domain: "",
      enabled: true,
      auth: cred()
    }]
  }, env);
  const before = await loadAccounts(env);
  await updateAccountDomain("ca-4", "codearts.huaweicloud.com", env);
  const after = await loadAccounts(env);
  assert.equal(after.accounts[0].domain, "codearts.huaweicloud.com");
  assert.equal(after.accounts[0].id, "ca-4", "the routing key is untouched");
  assert.deepEqual(after.accounts[0].auth, before.accounts[0].auth, "the credential is untouched");
});
