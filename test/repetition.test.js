import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { repetitionLoop, withoutRepetitionLoop } from "../src/repetition.js";
import { fileURLToPath } from "node:url";

/**
 * The live repetition guard. A degenerate model can loop a short phrase until
 * the token cap — a real session burned its whole output budget on "重复了"
 * repeated hundreds of times. The detector is pure, so its thresholds are the
 * contract: real degeneration trips them, and the repetitions ordinary prose
 * and markup contain never do.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

test("the real-world loop is caught, and the cut lands where the loop began", () => {
  const prefix = "综合来看，这种组合在中国最典型的分布区就是甘肃中部到青海东部一带。";
  const answer = `${prefix}关于 DeepSeek 限额的截图与这张地貌图无关，那个图片问题已经回答过了。我重复了。${"重复了".repeat(20)}`;
  const found = repetitionLoop(answer);
  assert.ok(found, "a 20-fold 重复了 loop trips the guard");
  assert.equal(found.loop, "重复了");
  assert.equal(answer.slice(found.start), "重复了".repeat(20), "the tail is exactly the loop");
  const kept = withoutRepetitionLoop(answer, found);
  assert.match(kept, /我重复了。$/, "the cut keeps the sentence before the run");
  assert.ok(!kept.endsWith("重复了重复了"), "no repetition tail survives the cut");
});

test("short loops of single characters need a very long run", () => {
  assert.equal(repetitionLoop("他停顿了一下………………"), null, "an ellipsis run is normal typing");
  assert.ok(repetitionLoop("好".repeat(36)), "thirty-six identical characters are degenerate");
});

test("formatting runs are not mistaken for a degenerate loop", () => {
  assert.equal(repetitionLoop("-".repeat(40)), null, "a Markdown rule is not a loop");
  assert.equal(withoutRepetitionLoop("-".repeat(40)), "-".repeat(40), "the separator survives");
  assert.equal(repetitionLoop("=".repeat(60)), null, "a long code-block rule is not a loop");
});

test("ordinary prose and markup never trip the thresholds", () => {
  const texts = [
    "哈哈哈哈，这个说法有意思。",                                  // laughter run
    "| 方法 | 精度 |\n| 矩形法 | 低 |\n| 矩形法 | 低 |\n| 矩形法 | 低 |",  // repeated table rows
    "def f():\n    return x\n\ndef f():\n    return x\n\ndef f():\n    return x\n", // repeated code
    "第一，要快。第二，要稳。第三，要省。第四，要简单。第五，要可读。",  // enumerated structure
    "重要的事情说三遍：注意安全，注意安全，注意安全。",              // deliberate repetition
  ];
  for (const text of texts) {
    assert.equal(repetitionLoop(text), null, `not flagged: ${text.slice(0, 20)}…`);
  }
});

test("a long chunk loops at eight repeats, not twelve", () => {
  const chunk = "这个问题需要更多上下文信息，";
  const answer = `先给结论。${chunk.repeat(7)}结尾。`;
  assert.equal(repetitionLoop(answer), null, "seven repeats still pass");
  const looped = `先给结论。${chunk.repeat(8)}`;
  const found = repetitionLoop(looped);
  assert.ok(found, "eight repeats of a long chunk trip the guard");
  assert.equal(looped.slice(found.start), chunk.repeat(8));
});

test("the guard runs inside the streamed answer path", () => {
  const main = read("desktop/main.js");
  assert.match(main, /import \{ repetitionLoop, withoutRepetitionLoop \} from "\.\.\/src\/repetition\.js"/);
  assert.match(main, /watchRepetition/);
  assert.match(main, /pumpConsoleStream\(response\.body, emit, controller\.signal, watchRepetition\)/);
  assert.match(main, /stopped: "repetition"/);
  const chat = read("desktop/app/chat.js");
  assert.match(chat, /回答陷入重复，已自动停止/);
});
