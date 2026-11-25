import test from "node:test";
import assert from "node:assert/strict";
import { LOCAL_TOOL_DEFS, WRITE_TOOL_DEFS, createLocalTools, executeWriteTool } from "../src/console-tools.js";

/**
 * Lane's own read tools, plus the write proposals.
 *
 * The read tools exist so the 问答 panel can answer what no other client can —
 * how much was spent, what is left, which plugins are current — and they do it
 * by reading local state only. Nothing here sends a request upstream, so adding
 * them changes no request shape the vendor sees.
 *
 * The write tools are proposals: the model can ask for them, but the panel
 * shows a card and nothing runs until the user confirms. The executor below is
 * the one place a confirmed proposal actually touches Lane.
 */

const EXPECTED = ["lane_usage", "lane_balance", "lane_plugins", "lane_models", "lane_mcp", "lane_skills", "lane_settings", "lane_accounts"];

function stubControl() {
  const calls = [];
  const control = {
    usage: async (range) => { calls.push(["usage", range]); return {
      range,
      spanDays: 1,
      totals: { requests: 12, credits: 34.5, unbilledRequests: 2 },
      models: [{ model: "hy4free", requests: 8, credits: 20 }],
      agents: [{ agent: "codex", requests: 5, credits: 10 }]
    }; },
    accounts: async () => { calls.push(["accounts"]); return {
      activeId: "a1",
      accounts: [
        { id: "a1", label: "主账号", site: "workbuddy", routable: true, credits: { left: 120, limit: 500, resetsAt: 1_700_000_000_000, plan: "Free" } },
        { id: "a2", label: "备用", site: "trae-cn", routable: false, credits: { left: 30, limit: 0, prepaid: true } }
      ]
    }; },
    plugins: async () => { calls.push(["plugins"]); return [
      { key: "workbuddy-auth", title: "WorkBuddy Auth", version: "0.2.27", installed: false, canRollback: false },
      { key: "qoder-auth", title: "Qoder Auth", version: "0.2.66", installed: true, canRollback: true }
    ]; },
    pluginCheck: async () => { calls.push(["pluginCheck"]); return [
      { key: "qoder-auth", title: "Qoder Auth", installedVersion: "0.2.66", latestVersion: "0.2.67", updateAvailable: true, error: "" }
    ]; },
    status: async () => { calls.push(["status"]); return {
      models: [
        { id: "hy4free", name: "Hy4", provider: "workbuddy", rate: 0, free: true, context: 960000 },
        { id: "qoder:qfmodel", name: "QF", provider: "qoder", rate: 0.4, rateUnit: "request", context: 1000000 }
      ],
      freeAllowance: { models: [{ model: "hy4free", left: 42 }] }
    }; },
    mcpServers: async () => { calls.push(["mcpServers"]); return [
      { name: "npm-registry", transport: "stdio", command: "node", args: ["x.mjs"], agents: [] },
      { name: "github", transport: "http", url: "https://example/mcp", agents: ["codex"], off: true }
    ]; },
    mcpTest: async (name) => { calls.push(["mcpTest", name]); return { ok: true, tools: ["a", "b"] }; },
    skillsList: async () => { calls.push(["skillsList"]); return [
      { name: "find-skills", description: "查找技能", builtin: true, installs: [{ agent: "codex", linked: true }] },
      { name: "demo", description: "示例", builtin: false, installs: [] }
    ]; },
    checkinOverview: async () => { calls.push(["checkinOverview"]); return { results: [
      { id: "a1", status: "done", reward: "100" }
    ] }; }
  };
  return { control, calls };
}

test("the six tools are declared with schemas", () => {
  assert.deepEqual(LOCAL_TOOL_DEFS.map((tool) => tool.function.name), EXPECTED);
  for (const tool of LOCAL_TOOL_DEFS) {
    assert.equal(tool.type, "function");
    assert.ok(tool.function.description);
    assert.equal(tool.function.parameters.type, "object");
  }
});

const SETTINGS = { port: 3426, hideDsh: true, egressMode: "enforce", redactSecrets: true };

test("each tool returns readable text from local state", async () => {
  const { control } = stubControl();
  const { impl } = createLocalTools({ control, settings: async () => SETTINGS });

  const usage = await impl.lane_usage({ range: "7d" });
  assert.match(usage, /范围：7d/);
  assert.match(usage, /请求数：12/);
  assert.match(usage, /hy4free/);
  assert.match(usage, /codex/);

  const balance = await impl.lane_balance({});
  assert.match(balance, /主账号/);
  assert.match(balance, /剩余 120 \/ 500 积分/);

  const onlyOne = await impl.lane_balance({ account: "备用" });
  assert.match(onlyOne, /备用/);
  assert.equal(/主账号/.test(onlyOne), false, "the filter narrows the list");

  const plugins = await impl.lane_plugins({});
  assert.match(plugins, /Qoder Auth：0\.2\.66（外部安装，可回滚）/);
  assert.match(plugins, /WorkBuddy Auth：0\.2\.27（内置）/);

  const checked = await impl.lane_plugins({ check: true });
  assert.match(checked, /最新 0\.2\.67（可更新）/);

  const models = await impl.lane_models();
  assert.match(models, /免费/);
  assert.match(models, /×0\.4 每次请求/);

  const mcp = await impl.lane_mcp({});
  assert.match(mcp, /npm-registry/);
  assert.match(mcp, /github.*已停用/);

  const tested = await impl.lane_mcp({ test: "npm-registry" });
  assert.match(tested, /连通性测试 npm-registry：正常/);

  const skills = await impl.lane_skills();
  assert.match(skills, /find-skills（内置）：查找技能；装于 codex（已装）/);
  assert.match(skills, /demo：示例；未安装到任何客户端/);

  const settings = await impl.lane_settings();
  assert.match(settings, /端口：3426/);
  assert.match(settings, /出站拦截：拦截第三方/);
  assert.match(settings, /请求脱敏：开启/);

  // The MCP test now lists tool names, not just a count.
  assert.match(tested, /可用工具（2）：a、b/);

  const accounts = await impl.lane_accounts();
  assert.match(accounts, /主账号/);
  assert.match(accounts, /签到 已签 \+100/);
});

test("a bad account filter says so rather than returning everything", async () => {
  const { control } = stubControl();
  const { impl } = createLocalTools({ control });
  const text = await impl.lane_balance({ account: "不存在" });
  assert.match(text, /没有找到/);
});

test("the balance tool reads a credit meter the list did not attach", async () => {
  // The gateway's accounts() did not attach credits, so the tool answered
  // "额度不可用" for every account; only this file's stub supplied the figure.
  const control = {
    accounts: async () => ({ accounts: [{ id: "a1", label: "主账号", routable: true }], activeId: "a1" }),
    accountUsage: async () => ({ left: 120, limit: 500, plan: "Free" })
  };
  const { impl } = createLocalTools({ control });
  const text = await impl.lane_balance({});
  assert.match(text, /剩余 120 \/ 500 积分/);
  assert.doesNotMatch(text, /额度不可用/);
});

test("the tools only read; nothing that mutates Lane is reachable", async () => {
  const { control, calls } = stubControl();
  const { impl } = createLocalTools({ control });
  await impl.lane_usage({});
  await impl.lane_balance({});
  await impl.lane_plugins({});
  await impl.lane_models();
  await impl.lane_mcp({});
  await impl.lane_accounts({});
  const used = new Set(calls.map(([name]) => name));
  for (const forbidden of ["signIn", "setModelEnabled", "setEnabled", "setRoutable", "removeAccount", "pluginApply", "pluginRollback", "mcpRemove", "mcpToggle", "connect", "disconnect"]) {
    assert.equal(used.has(forbidden), false, `${forbidden} must never be called`);
  }
});

test("a missing control centre is reported, not crashed into", async () => {
  const { impl } = createLocalTools({});
  await assert.rejects(() => impl.lane_usage({}), /控制中心/);
});

test("the write table proposes seven low-risk, reversible actions", () => {
  assert.deepEqual(
    WRITE_TOOL_DEFS.map((t) => t.function.name),
    ["lane_switch_account", "lane_set_account", "lane_wire_agent", "lane_toggle_model",
      "lane_daily_checkin", "lane_export_document", "lane_make_poster"]
  );
  for (const t of WRITE_TOOL_DEFS) {
    assert.match(t.function.description, /提议|明确要求/, "each description says when the model may ask");
  }
});

test("a confirmed proposal runs through the validated executor", async (t) => {
  const calls = [];
  const control = {
    accounts: async () => ({ accounts: [
      { id: "a1", label: "海外账号", enabled: true, routable: true },
      { id: "a2", label: "国内账号", enabled: true, routable: false }
    ] }),
    activate: async (id) => { calls.push(["activate", id]); return { id }; },
    setEnabled: async (id, enabled) => { calls.push(["setEnabled", id, enabled]); },
    setRoutable: async (id, routable) => { calls.push(["setRoutable", id, routable]); },
    connect: async (agent) => { calls.push(["connect", agent]); },
    disconnect: async (agent) => { calls.push(["disconnect", agent]); },
    status: async () => ({ models: [{ id: "hy3", name: "Hy3" }, { id: "kimi", name: "Kimi" }] }),
    setModelEnabled: async (id, enabled) => { calls.push(["setModelEnabled", id, enabled]); },
    checkin: async () => ({ results: [{ status: "done", reward: 100 }, { status: "done", reward: 100 }] })
  };

  const switched = await executeWriteTool(control, "lane_switch_account", { account: "海外" });
  assert.match(switched, /已切换路由账号到「海外账号」/);
  await executeWriteTool(control, "lane_set_account", { account: "国内", enabled: false, routable: false });
  await executeWriteTool(control, "lane_wire_agent", { agent: "zcode", wired: true });
  await executeWriteTool(control, "lane_toggle_model", { model: "kimi", enabled: false });
  const checkin = await executeWriteTool(control, "lane_daily_checkin", {});
  assert.match(checkin, /签到完成（2\/2 个账号），共 \+200 积分/);
  assert.deepEqual(calls, [
    ["activate", "a1"],
    ["setEnabled", "a2", false],
    ["setRoutable", "a2", false],
    ["connect", "zcode"],
    ["setModelEnabled", "kimi", false]
  ]);
});

test("the executor refuses unknown tools, clients, accounts and empty edits", async (t) => {
  const control = {
    accounts: async () => ({ accounts: [{ id: "a1", label: "海外账号" }] }),
    activate: async () => {},
    connect: async () => {},
    status: async () => ({ models: [] }),
    setModelEnabled: async () => {}
  };
  await assert.rejects(() => executeWriteTool(control, "lane_delete_everything", {}), /未知的写操作/);
  await assert.rejects(() => executeWriteTool(control, "lane_switch_account", { account: "不存在" }), /找不到账号/);
  await assert.rejects(() => executeWriteTool(control, "lane_wire_agent", { agent: "cursor", wired: true }), /未知客户端/);
  await assert.rejects(() => executeWriteTool(control, "lane_toggle_model", { model: "nope", enabled: true }), /没有找到模型/);
  await assert.rejects(() => executeWriteTool(control, "lane_set_account", { account: "a1" }), /没有指定要更改的项目/);
});

test("an export proposal is validated and bridged to the writer", async (t) => {
  const calls = [];
  const control = {};
  const exportDocument = async (request) => {
    calls.push(request);
    return { saved: true, format: "Word", path: "C:/tmp/报告.docx" };
  };
  const doc = ["# 季度报告", "", "正文"].join("\n");
  const done = await executeWriteTool(
    control,
    "lane_export_document",
    { format: "docx", title: "季度报告", markdown: doc },
    { exportDocument }
  );
  assert.match(done, /已导出 Word 文件/);
  assert.deepEqual(calls, [{ format: "docx", title: "季度报告", markdown: doc }]);

  await assert.rejects(
    () => executeWriteTool(control, "lane_export_document", { format: "pages", markdown: "x" }, { exportDocument }),
    /未知的导出格式/
  );
  await assert.rejects(
    () => executeWriteTool(control, "lane_export_document", { format: "pdf", markdown: "   " }, { exportDocument }),
    /没有可导出的内容/
  );
  await assert.rejects(
    () => executeWriteTool(control, "lane_export_document", { format: "pdf", markdown: "x" }, {}),
    /导出功能不可用/
  );
});

test("a poster proposal is bridged as a design spec, not as prose", async () => {
  const calls = [];
  const exportPoster = async (request) => {
    calls.push(request);
    return { saved: true, width: 1080, height: 1080, path: "C:/tmp/封面.png" };
  };
  const done = await executeWriteTool(
    {},
    "lane_make_poster",
    {
      title: "把模型接进任何编辑器", subtitle: "一个本地网关。", kicker: "Lane 0.3",
      bullets: ["一次接入"], layout: "bold", size: "square", motif: "diagonal",
      palette: { bg: "#0B0F14" }
    },
    { exportPoster }
  );
  assert.match(done, /已生成封面图（1080×1080）/);
  // The title travels beside the spec, so the save-name and the drawing agree
  // on it; everything else is the design.
  assert.deepEqual(calls, [{
    spec: {
      subtitle: "一个本地网关。", kicker: "Lane 0.3", bullets: ["一次接入"],
      layout: "bold", size: "square", motif: "diagonal", palette: { bg: "#0B0F14" }
    },
    title: "把模型接进任何编辑器"
  }]);

  // A cancelled dialog is an outcome, not an error.
  const cancelled = await executeWriteTool({}, "lane_make_poster", { title: "T" }, {
    exportPoster: async () => ({ saved: false })
  });
  assert.match(cancelled, /已取消/);

  await assert.rejects(
    () => executeWriteTool({}, "lane_make_poster", { title: "T" }, {}),
    /封面渲染不可用/
  );
});