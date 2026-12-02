import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { modelLabel, providerOf, modelList, fallbackModels } from "../src/models.js";
import { ProviderRouter } from "../src/provider-router.js";

/**
 * One model id can come from several upstreams — GLM-5.3, MiniMax and Kimi are
 * published by both WorkBuddy and Trae — so a list of plain names offers two
 * identical rows and no way to tell which account a turn would spend. The name
 * a person reads therefore carries the provider that serves it
 * (`DeepSeek-V4.1-Flash·workbuddy`), while the id keeps its `trae:` namespace:
 * routing, the allowlist and every client's model field are untouched.
 */

async function tempEnv(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-label-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { LANE_DATA_DIR: root };
}

function fakeProvider(accounts, modelsByAccount) {
  return {
    init: async () => {},
    activeId: async () => accounts[0]?.id || "",
    accounts: async () => accounts,
    listModels: async (id) => modelsByAccount[id || accounts[0]?.id] || [],
    chat: async () => new Response(""),
    usage: async () => ({ plan: "Free plan" }),
    activate: async (id) => ({ id }),
    setEnabled: async (id, enabled) => ({ id, enabled }),
    setRoutable: async (id, routable) => ({ id, routable }),
    forget: async (id) => ({ removed: id })
  };
}

test("the label appends the provider that serves the model", () => {
  assert.equal(
    modelLabel({ name: "DeepSeek-V4.1-Flash", provider: "workbuddy" }),
    "DeepSeek-V4.1-Flash·workbuddy"
  );
  // A provider-level row carries `owned_by`; a catalogue row carries
  // `provider`. Both answer the same question, and the catalogue wins.
  assert.equal(modelLabel({ name: "GLM-5.3", owned_by: "trae" }), "GLM-5.3·trae");
  assert.equal(
    modelLabel({ name: "GLM-5.3", owned_by: "workbuddy", provider: "trae" }),
    "GLM-5.3·trae"
  );
  assert.equal(modelLabel({ id: "hy3" }), "hy3·workbuddy", "a row with no name is labelled by its id");
  assert.equal(providerOf({}), "workbuddy", "an untagged row is the default provider's");
});

test("a name that already carries its provider is not labelled twice", () => {
  const once = modelLabel({ name: "Hy3", owned_by: "trae" });
  assert.equal(modelLabel({ name: once, owned_by: "trae" }), once);
  // The guard is per provider: a name ending in another upstream's suffix is
  // still this provider's model and gets its own.
  assert.equal(modelLabel({ name: "Hy3·workbuddy", owned_by: "trae" }), "Hy3·workbuddy·trae");
});

test("the built-in fallback catalogue is labelled like a real one", () => {
  const models = fallbackModels();
  assert.ok(models.every((model) => model.name.endsWith("·workbuddy")));
  const listed = modelList(models);
  assert.equal(listed.data[0].display_name, models[0].name, "the list does not double the suffix");
});

test("two providers publishing one id are told apart by name, not by id alone", async (t) => {
  const env = await tempEnv(t);
  const workbuddy = fakeProvider(
    [{ id: "wb-1", label: "WB", provider: "workbuddy", enabled: true, routable: true }],
    { "wb-1": [{ id: "glm-5.3", name: "GLM-5.3" }] }
  );
  const trae = fakeProvider(
    [{ id: "tr-1", label: "Trae", provider: "trae", enabled: true, routable: true }],
    { "tr-1": [{ id: "glm-5.3", name: "GLM-5.3" }] }
  );
  const router = new ProviderRouter({ env, workbuddy, trae });
  const catalogue = await router.catalogue();
  const byId = Object.fromEntries(catalogue.map((model) => [model.id, model]));
  assert.equal(byId["glm-5.3"].name, "GLM-5.3·workbuddy", "the default provider keeps the plain id");
  assert.equal(byId["trae:glm-5.3"].name, "GLM-5.3·trae", "the namespaced id carries its own provider");
  assert.deepEqual(
    catalogue.map((model) => model.id).sort(),
    ["glm-5.3", "trae:glm-5.3"],
    "the ids are exactly what routing already used"
  );
});
