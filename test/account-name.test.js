import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { friendlyLabel, looksLikeId, repairAccountLabel } from "../src/account-name.js";

/**
 * Two providers store an internal id where a display name belongs, and the
 * account list used to show it verbatim: Qoder CN's uid ("01a1d57b-…") and
 * CodeArts' IAM URN ("iam::<domain>:user:<name>"). Both credentials carry a
 * better name from the same sign-in, so the row can be named offline.
 */

function tempEnv(t) {
  return fs.mkdtemp(path.join(os.tmpdir(), "lane-names-")).then(async (dir) => {
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return { LANE_DATA_DIR: dir };
  });
}

test("a Qoder CN account is named by its own nickname", () => {
  const account = {
    id: "01a1d57b-3f7c-701a-8a4c-5e8085e6546d",
    label: "01a1d57b-3f7c-701a-8a4c-5e8085e6546d",
    auth: {
      accountId: "01a1d57b-3f7c-701a-8a4c-5e8085e6546d",
      name: "探索者-01",
      phoneLabel: "153****4794",
      cardName: "153****4794"
    }
  };
  assert.equal(friendlyLabel(account), "探索者-01");
});

test("a Qoder account without a nickname falls back to the masked phone", () => {
  const account = {
    id: "01a1d57b-3f7c-701a-8a4c-5e8085e6546d",
    auth: { accountId: "01a1d57b-3f7c-701a-8a4c-5e8085e6546d", name: "", phoneLabel: "153****4794" }
  };
  assert.equal(friendlyLabel(account), "153****4794");
});

test("a CodeArts account shows the masked phone, not the IAM URN", () => {
  const urn = "iam::6e407eb37f634a58af254b0521edb684:user:haafongwai";
  const account = {
    id: urn,
    label: urn,
    auth: {
      accountId: urn,
      uid: urn,
      access: JSON.stringify({ user_phone: "153****4794" })
    }
  };
  assert.equal(friendlyLabel(account), "153****4794");
});

test("a real name is preferred over an id even when it is the accountId", () => {
  // WorkBuddy and the international Qoder already name themselves well; the
  // rule must not demote them to something worse.
  const account = { id: "u-1", auth: { accountId: "haafongwai@gmail.com", name: "fangwei Xia" } };
  assert.equal(friendlyLabel(account), "fangwei Xia");
});

test("an id-shaped value is never mistaken for a name", () => {
  for (const value of [
    "iam::6e407eb37f634a58af254b0521edb684:user:haafongwai",
    "urn:iam::abc:user:x",
    "01a1d57b-3f7c-701a-8a4c-5e8085e6546d",
    "6e407eb37f634a58af254b0521edb684",
    "3577180686401435"
  ]) {
    assert.equal(looksLikeId(value), true, value);
  }
  for (const value of ["探索者-01", "fangwei Xia", "haafongwai@gmail.com", "153****4794", "DDmao"]) {
    assert.equal(looksLikeId(value), false, value);
  }
});

test("a broken credential leaves the label as it was", () => {
  const account = { id: "u-1", label: "u-1", auth: { access: "not json", accountId: "" } };
  assert.equal(friendlyLabel(account), "u-1");
});

test("repairing persists through the encrypted account store", async (t) => {
  const env = await tempEnv(t);
  const { upsertAccount, loadAccounts } = await import("../src/accounts.js");
  const urn = "iam::6e407eb37f634a58af254b0521edb684:user:haafongwai";
  await upsertAccount(
    {
      type: "oauth",
      accountId: urn,
      uid: urn,
      access: JSON.stringify({ user_phone: "153****4794" })
    },
    env,
    { site: "codearts" }
  );
  const before = await loadAccounts(env);
  const account = before.accounts[0];
  assert.equal(account.label, urn, "the sign-in wrote the URN as the label");

  const changed = await repairAccountLabel(account, env);
  assert.equal(changed, true);
  const after = await loadAccounts(env);
  assert.equal(after.accounts[0].label, "153****4794");
  assert.equal(after.accounts[0].id, urn, "the routing key is untouched");
  // The id is what the model catalogue and the billing journal hang off; only
  // the display name changes.
  assert.equal(after.accounts[0].auth.accountId, "153****4794");
});

test("repairing is idempotent and never replaces a good name", async (t) => {
  const env = await tempEnv(t);
  const { upsertAccount, loadAccounts } = await import("../src/accounts.js");
  await upsertAccount(
    { type: "oauth", accountId: "haafongwai@gmail.com", uid: "u-1", name: "fangwei Xia" },
    env,
    { site: "qoder" }
  );
  const account = (await loadAccounts(env)).accounts[0];
  assert.equal(account.label, "haafongwai@gmail.com");
  // A label that already reads as a name is left alone rather than replaced.
  const changed = await repairAccountLabel(account, env);
  assert.equal(changed, false);
  assert.equal((await loadAccounts(env)).accounts[0].label, "haafongwai@gmail.com");
});
