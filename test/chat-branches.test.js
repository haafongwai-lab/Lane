import test from "node:test";
import assert from "node:assert/strict";
import {
  createSession, normalizeSession, getVisiblePath, appendBranch,
  selectVersion, buildVersions, getMessage
} from "../desktop/app/chat-branches.js";

/**
 * The branch algebra is the chat's data spine: a flat message array with
 * parent pointers and one selected-child pointer per parent. These tests pin
 * the walk (rendering and request context share one visible path), the
 * append (siblings, not overwrites), and the property that switching a
 * version restores that branch's own continuation.
 */

test("a linear legacy list chains in order onto one visible path", () => {
  const session = normalizeSession({
    messages: [
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
      { role: "assistant", content: "a2" }
    ]
  });
  const path = getVisiblePath(session);
  assert.deepEqual(path.map((msg) => msg.content), ["q1", "a1", "q2", "a2"]);
  assert.equal(session.rootMessageId, path[0].id);
});

test("an empty session walks to nothing", () => {
  assert.deepEqual(getVisiblePath(createSession()), []);
});

test("a new turn appends a branch under the last answer", () => {
  const session = createSession();
  const [q, a] = appendBranch(session, null, [
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" }
  ]);
  const [q2, a2] = appendBranch(session, a.id, [
    { role: "user", content: "q2" },
    { role: "assistant", content: "a2" }
  ]);
  assert.equal(q2.parentId, a.id);
  assert.equal(getVisiblePath(session).map((m) => m.content).join("|"), "q1|a1|q2|a2");
  void q;
});

test("a regenerate is a sibling of the old answer, and the old one stays", () => {
  const session = createSession();
  const [q, a1] = appendBranch(session, null, [
    { role: "user", content: "q" },
    { role: "assistant", content: "first" }
  ]);
  const [a2] = appendBranch(session, q.id, [{ role: "assistant", content: "second" }]);
  // The visible path moved to the new answer.
  assert.deepEqual(getVisiblePath(session).map((m) => m.content), ["q", "second"]);
  // The old answer is a sibling, switchable.
  const versions = buildVersions(session).get(a1.id);
  assert.equal(versions.ids.length, 2);
  assert.equal(versions.index, 1, "the switcher shows the new answer as active");
  assert.ok(selectVersion(session, a1.id));
  assert.deepEqual(getVisiblePath(session).map((m) => m.content), ["q", "first"]);
  assert.equal(buildVersions(session).get(a1.id).index, 0);
});

test("switching a version restores that branch's own continuation", () => {
  const session = createSession();
  const [q, a1] = appendBranch(session, null, [
    { role: "user", content: "q" },
    { role: "assistant", content: "first" }
  ]);
  const [q2, a2] = appendBranch(session, a1.id, [
    { role: "user", content: "follow-up" },
    { role: "assistant", content: "followed" }
  ]);
  // Regenerate the first answer: the follow-up disappears from view...
  const [a1b] = appendBranch(session, q.id, [{ role: "assistant", content: "second" }]);
  assert.deepEqual(getVisiblePath(session).map((m) => m.content), ["q", "second"]);
  // ...and comes back intact when the first version is selected again, with
  // its own recorded continuation (selectedChildId lives on each message).
  assert.ok(selectVersion(session, a1.id));
  assert.deepEqual(getVisiblePath(session).map((m) => m.id), [q.id, a1.id, q2.id, a2.id]);
  void a1b;
});

test("editing the first question creates a sibling question with a fresh reply", () => {
  const session = createSession();
  const [q, a1] = appendBranch(session, null, [
    { role: "user", content: "original" },
    { role: "assistant", content: "answer" }
  ]);
  const [q2, a2] = appendBranch(session, null, [
    { role: "user", content: "edited" },
    { role: "assistant", content: "new answer" }
  ]);
  // Root-level siblings: rootMessageId is the visible root.
  assert.equal(session.rootMessageId, q2.id);
  const versions = buildVersions(session).get(q.id);
  assert.deepEqual(versions.ids, [q.id, q2.id]);
  // Context for the edited turn is everything before it: the original branch.
  assert.ok(getMessage(session, a2.id).parentId === q2.id);
  void a1;
});

test("selectVersion refuses an unknown message", () => {
  const session = createSession();
  appendBranch(session, null, [
    { role: "user", content: "q" },
    { role: "assistant", content: "a" }
  ]);
  assert.equal(selectVersion(session, "nope"), false);
});

test("a single-version message has no switcher entry", () => {
  const session = createSession();
  const [q] = appendBranch(session, null, [
    { role: "user", content: "q" },
    { role: "assistant", content: "a" }
  ]);
  assert.equal(buildVersions(session).get(q.id), undefined);
});

test("buildVersions reports the recorded selection, not array order", () => {
  const session = createSession();
  const [q, a1] = appendBranch(session, null, [
    { role: "user", content: "q" },
    { role: "assistant", content: "first" }
  ]);
  const [a2] = appendBranch(session, q.id, [{ role: "assistant", content: "second" }]);
  assert.ok(selectVersion(session, a1.id));
  const versions = buildVersions(session).get(a2.id);
  // All siblings share one entry whose index is the ACTIVE version's
  // position in creation order — after the switch that is the first answer.
  assert.deepEqual(versions, { ids: [a1.id, a2.id], index: 0 });
});
