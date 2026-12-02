import test from "node:test";
import assert from "node:assert/strict";
import {
  REMEMBERED_VALUES,
  ZCODE_DEFAULT_CONTEXT,
  ZCODE_KINDS,
  ZCODE_MAX_OUTPUT,
  keptLevel,
  keptOutput,
  mergeUserKept,
  onAnotherMachine,
  zcodeCatalog,
  zcodeContext,
  zcodeDefaultLevel,
  zcodeFormatFrom,
  zcodeInputs,
  zcodeLevels,
  zcodeModelRules,
  zcodeOutput
} from "../src/agents/zcode-model.js";

/**
 * What ZCode is told about a model is the difference between a model that
 * works and one that looks broken: with no rule, ZCode caps every reply at
 * 32000 tokens and offers thinking as a plain on/off switch. These are the
 * pure functions that build those rules.
 */

test("reasoning levels are renamed the way ZCode names them", () => {
  assert.deepEqual(zcodeLevels(["none", "low", "high"]), ["disabled", "low", "high"]);
  assert.deepEqual(zcodeLevels(["low", "low", "high"]), ["low", "high"], "duplicates collapse");
  // No reasoning at all is not the same as an empty list: the first must leave
  // the key out entirely, so ZCode keeps its own default.
  assert.equal(zcodeLevels(undefined), null);
  assert.equal(zcodeLevels([]), null);
  assert.deepEqual(zcodeLevels(["none"]), ["disabled"], "a model that can only be off still has a level");
});

test("the default level is medium where the model has it, else the middle thinking one", () => {
  assert.equal(zcodeDefaultLevel(["disabled", "low", "medium", "high"]), "medium");
  assert.equal(zcodeDefaultLevel(["disabled", "low", "high"]), "high", "middle of the two thinking levels");
  assert.equal(zcodeDefaultLevel(["disabled", "low", "medium", "high", "xhigh"]), "medium");
  // Only "disabled": nothing thinks, so the first level is the only answer.
  assert.equal(zcodeDefaultLevel(["disabled"]), "disabled");
  assert.equal(zcodeDefaultLevel([]), "");
});

test("a reply limit is capped so a context window reported as one cannot be offered", () => {
  // grok reports 500000 in the output slot; ZCode would offer a reply that long.
  assert.equal(zcodeOutput({ output: 500000 }), ZCODE_MAX_OUTPUT);
  assert.equal(zcodeOutput({ output: 64000 }), 64000);
  assert.equal(zcodeOutput({}), 0);
  assert.equal(zcodeOutput({ output: -1 }), 0);
  assert.equal(zcodeOutput({ output: "64000" }), 64000, "a numeric string is read as a number");
  assert.equal(zcodeOutput({ output: "not a number" }), 0);
});

test("a context window of zero is reported as unknown, not as zero", () => {
  assert.equal(zcodeContext({ context: 192000 }), 192000);
  assert.equal(zcodeContext({}), 0);
  assert.equal(zcodeContext({ context: 0 }), 0);
  assert.equal(zcodeContext({ context: "192000" }), 192000);
});

test("image input is the one boolean both ZCode files need", () => {
  assert.deepEqual(zcodeInputs({ image: true }), ["text", "image"]);
  assert.deepEqual(zcodeInputs({}), ["text"]);
  assert.deepEqual(zcodeInputs({ image: false }), ["text"]);
});

test("a model rule carries the window, the inputs and the levels", () => {
  const rules = zcodeModelRules([
    { id: "hy3", name: "Hy3", context: 192000, output: 64000, efforts: ["none", "low", "high"], image: true },
    { id: "plain", name: "Plain" }
  ]);
  assert.equal(rules.length, 2);
  assert.deepEqual(rules[0], {
    providerId: "lane",
    modelId: "hy3",
    config: {
      properties: { inputFormat: { supportsImage: true }, contextWindow: 192000 },
      optionSpecs: {
        maxOutputTokens: { max: 64000 },
        reasoningLevel: { values: ["disabled", "low", "high"] }
      }
    }
  });
  // A model Lane knows nothing about still gets a rule: the input set is what
  // stops ZCode guessing, and an absent key is better than a wrong value.
  assert.deepEqual(rules[1], {
    providerId: "lane",
    modelId: "plain",
    config: { properties: { inputFormat: { supportsImage: false } } }
  });
});

test("a model with no id is skipped rather than written as a nameless rule", () => {
  assert.deepEqual(zcodeModelRules([{ name: "no id" }, { id: "ok" }]).map((r) => r.modelId), ["ok"]);
  assert.deepEqual(zcodeModelRules(undefined), []);
});

test("the legacy catalogue carries the same facts in OpenCode's shape", () => {
  const catalog = zcodeCatalog([
    { id: "hy3", name: "Hy3", context: 192000, output: 64000, efforts: ["none", "low", "high"], image: true },
    { id: "plain" }
  ]);
  assert.deepEqual(catalog.hy3, {
    // The name carries the provider, so two upstreams publishing one model
    // stay apart in ZCode's picker.
    name: "Hy3·workbuddy",
    limit: { context: 192000, output: 64000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: { enabled: true, levels: ["disabled", "low", "high"], defaultLevel: "high" }
  });
  // Without a context Lane still writes one: ZCode reads a missing window as
  // zero rather than as unknown, and would truncate everything.
  assert.deepEqual(catalog.plain, {
    name: "plain·workbuddy",
    limit: { context: ZCODE_DEFAULT_CONTEXT },
    modalities: { input: ["text"], output: ["text"] }
  });
});

test("the kept values are written back, and Lane's own old value is replaced", () => {
  // Nothing in the file yet: Lane's value goes in and is recorded.
  const first = keptOutput(64000, 0, []);
  assert.deepEqual(first, { value: 64000, was: [64000] });

  // Lane wrote 64000 before and wants 128000 now: the file's 64000 is Lane's
  // own old value, so it is replaced.
  const second = keptOutput(128000, 64000, [64000]);
  assert.deepEqual(second, { value: 128000, was: [64000, 128000] });

  // The user typed 40000 into ZCode, which is none of Lane's values: it stays.
  const user = keptOutput(128000, 40000, [64000, 128000]);
  assert.equal(user.value, 40000);
  assert.deepEqual(user.was, [64000, 128000], "the user's value is not recorded as Lane's");
});

test("the record of what Lane wrote stays bounded", () => {
  let was = [];
  for (let i = 1; i <= REMEMBERED_VALUES + 4; i += 1) {
    was = keptOutput(i * 1000, 0, was).was;
  }
  assert.equal(was.length, REMEMBERED_VALUES);
  assert.equal(was.at(-1), (REMEMBERED_VALUES + 4) * 1000, "the newest value survives");
  assert.ok(!was.includes(1000), "the oldest value is forgotten");
});

test("a default level the user set in ZCode survives a sync", () => {
  assert.deepEqual(keptLevel("high", "", []), { value: "high", was: ["high"] });
  assert.deepEqual(keptLevel("high", "high", ["high"]), { value: "high", was: ["high"] });
  assert.equal(keptLevel("high", "low", ["high"]).value, "low", "the user picked low");
});

test("the user's own provider keys survive a reconnect, Lane's four do not", () => {
  const previous = {
    providerId: "lane",
    providerName: "My Lane",
    enabled: false,
    config: {
      group: "standard-personal",
      personalModelIds: ["old"],
      modelOrder: ["old"],
      customHeader: { "x-trace": "1" },
      keyLink: "https://example.test/keys"
    }
  };
  const merged = mergeUserKept(previous, {
    providerId: "lane",
    providerName: "Lane",
    enabled: true,
    config: { group: "standard-personal", personalModelIds: ["new"], modelOrder: ["new"] }
  }, ["providerId"]);
  // The rule-level fields the user changed in ZCode come back as theirs.
  assert.equal(merged.providerName, "My Lane");
  assert.equal(merged.enabled, false);
  // The config the user added is kept...
  assert.equal(merged.config.customHeader["x-trace"], "1");
  assert.equal(merged.config.keyLink, "https://example.test/keys");
});

test("the format follows the file the user changed last", () => {
  assert.equal(zcodeFormatFrom("", "", true), "anthropic-messages", "nothing written yet");
  assert.equal(zcodeFormatFrom("openai-chat-completions", "", true), "openai-chat-completions");
  assert.equal(zcodeFormatFrom("", "openai", true), "openai-responses");
  assert.equal(zcodeFormatFrom("anthropic-messages", "anthropic", true), "anthropic-messages");
  // They disagree: the file written last carries the user's choice.
  assert.equal(zcodeFormatFrom("openai-responses", "anthropic", true), "openai-responses");
  assert.equal(zcodeFormatFrom("openai-responses", "anthropic", false), "anthropic-messages");
  // A format ZCode does not know is not a choice.
  assert.equal(zcodeFormatFrom("made-up", "", true), "anthropic-messages");
  assert.deepEqual(Object.keys(ZCODE_KINDS).sort(), [
    "anthropic-messages", "openai-chat-completions", "openai-responses"
  ]);
});

test("an address on another machine is told from this machine's loopback", () => {
  assert.equal(onAnotherMachine("http://192.168.1.9:3426"), true);
  assert.equal(onAnotherMachine("https://nas.example:3426"), true);
  assert.equal(onAnotherMachine("http://127.0.0.1:3426"), false);
  assert.equal(onAnotherMachine("http://127.0.1.1:3426"), false, "the whole 127/8 block is loopback");
  assert.equal(onAnotherMachine("http://localhost:3426"), false);
  assert.equal(onAnotherMachine("http://[::1]:3426"), false);
  assert.equal(onAnotherMachine("http://0.0.0.0:3426"), false, "an unspecified address is not another machine");
  assert.equal(onAnotherMachine("not a url"), false);
  assert.equal(onAnotherMachine("ftp://192.168.1.9"), false, "only http(s) is a gateway");
  assert.equal(onAnotherMachine(""), false);
});
