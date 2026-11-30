import test from "node:test";
import assert from "node:assert/strict";
import {
  getTop,
  setTop,
  removeTop,
  getTable,
  setTable,
  tableStart,
  topLevelEnd
} from "../src/agents/toml.js";

/**
 * Codex's config.toml belongs to the user. These pin the two shapes a
 * line-oriented editor used to confuse: a table header spelled inside a
 * multiline string, and a real header followed by a comment.
 */

test("a table header inside a multiline string is not the top-level boundary", () => {
  const text = [
    'instructions = """',
    "[model_providers.lane]",
    "this is prose, not a table",
    '"""',
    'model_provider = "lane"',
    ""
  ].join("\n");
  const { lines } = { lines: text.split("\n") };
  assert.equal(topLevelEnd(lines), lines.length);
  assert.equal(getTop(text, "model_provider"), '"lane"');
});

test("a top-level key after a multiline string is replaced, not duplicated", () => {
  const text = [
    'notes = """',
    "[section]",
    '"""',
    'model_provider = "old"',
    ""
  ].join("\n");
  const next = setTop(text, "model_provider", '"lane"');
  assert.equal((next.match(/^model_provider\s*=/gm) || []).length, 1);
  assert.match(next, /^model_provider = "lane"$/m);
  assert.ok(next.startsWith('notes = """\n[section]\n"""'), "the prose survives");
});

test("removeTop leaves a key-shaped line inside a multiline string alone", () => {
  const text = [
    'notes = """',
    'model_provider = "inside prose"',
    '"""',
    'model_provider = "lane"',
    ""
  ].join("\n");
  const next = removeTop(text, ["model_provider"]);
  assert.match(next, /model_provider = "inside prose"/);
  assert.doesNotMatch(next, /^model_provider = "lane"$/m);
});

test("a table header with a trailing comment is the same table", () => {
  assert.equal(tableStart(["[model_providers.lane] # keep this"], "model_providers.lane"), 0);
  assert.equal(tableStart(['[model_providers."lane"]\t# quoted too'], "model_providers.lane"), 0);
});

test("setTable replaces a commented header instead of adding a second table", () => {
  const text = [
    "[model_providers.lane] # the old gateway",
    'base_url = "http://old"',
    "[model_providers.other]",
    'base_url = "http://other"',
    ""
  ].join("\n");
  const next = setTable(text, "model_providers.lane", [
    "[model_providers.lane]",
    'base_url = "http://new"',
    ""
  ].join("\n"));
  assert.equal((next.match(/\[model_providers\.lane\]/g) || []).length, 1);
  assert.match(next, /base_url = "http:\/\/new"/);
  assert.doesNotMatch(next, /http:\/\/old/);
  assert.match(next, /\[model_providers\.other\]/);
});

test("a table body does not end at a header-shaped line inside a multiline string", () => {
  const text = [
    "[model_providers.lane]",
    'base_url = "http://lane"',
    'notes = """',
    "[model_providers.other]",
    '"""',
    "[model_providers.other]",
    'base_url = "http://other"',
    ""
  ].join("\n");
  const table = getTable(text, "model_providers.lane");
  assert.match(table, /\[model_providers\.other\]\n"""$/m, "the prose line is part of Lane's table");
  assert.doesNotMatch(table, /http:\/\/other/);
});

test("a literal multiline string is skipped as well as a basic one", () => {
  const text = [
    "notes = '''",
    "[model_providers.lane]",
    "'''",
    'model_provider = "lane"',
    ""
  ].join("\n");
  assert.equal(getTop(text, "model_provider"), '"lane"');
});