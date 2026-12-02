/**
 * The tools that make Lane's own 问答 panel worth opening.
 *
 * Every one of these reads local state — the journal, the account list, the
 * plugin registry, the model catalogue, the MCP registry. None of them sends
 * anything upstream, so none of them changes the request shape the vendor sees:
 * the model simply gets a tool result like it already does for MCP tools.
 *
 * They are deliberately read-only. The one exception is the write table at the
 * bottom of this file: five low-risk, reversible actions the model may PROPOSE
 * (switch account, wire an agent, toggle a model, run the daily check-in) —
 * a proposal never executes inside the tool loop; the panel shows a card and
 * the user confirms before lane:chat-execute runs it. Anything heavier (sign
 * in, plugin updates, autostart, the egress guard) stays on its page.
 */

const RANGES = new Set(["today", "7d", "30d", "all"]);

const num = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return n >= 10000 ? `${(n / 10000).toFixed(1)}万` : new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(n);
};

const date = (ts) => {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "—";
  const d = new Date(n);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

export const LOCAL_TOOL_DEFS = [
  {
    type: "function",
    function: {
      name: "lane_usage",
      description: "查询 Lane 记录的积分花费：总请求数、已计费积分、未计费请求数，以及按模型和按客户端的分布。用于回答「今天花了多少」「哪个模型最费」这类问题。",
      parameters: {
        type: "object",
        properties: {
          range: { type: "string", enum: ["today", "7d", "30d", "all"], description: "时间范围，默认 today" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_balance",
      description: "查询各账号的剩余积分/额度、总额度、重置或到期时间。用于回答「我还有多少额度」「什么时候重置」这类问题。",
      parameters: {
        type: "object",
        properties: {
          account: { type: "string", description: "账号名称或 id 的一部分；省略则列出全部账号" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_plugins",
      description: "查询 Lane 内置与已安装插件的版本、是否安装在外部、是否可回滚。可选联网检查最新版本。用于回答「插件什么版本」「有没有新版」。",
      parameters: {
        type: "object",
        properties: {
          check: { type: "boolean", description: "是否联网查询 npm 上的最新版本，默认 false（只读本地）" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_models",
      description: "查询当前可用的模型：所属供应商、积分倍率、上下文窗口，以及免费模型额度。用于回答「有哪些模型」「哪个最省」这类问题。",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_mcp",
      description: "查询 Lane 里注册的 MCP 服务器：传输方式、启用状态、归属客户端。可选对某一个做连通性测试。",
      parameters: {
        type: "object",
        properties: {
          test: { type: "string", description: "要测试连通性的 MCP 服务器名称；省略则只列清单" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_skills",
      description: "查询技能库：每个技能的名称、描述，以及安装在哪些客户端。用于回答「我装了哪些技能」「某个技能装到哪了」。",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_settings",
      description: "查询 Lane 的网关设置：端口、是否隐藏 DSH 名称、出站拦截模式、脱敏开关。用于回答「端口是多少」「脱敏开了吗」这类问题。",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_accounts",
      description: "查询已登录的上游账号：标签、站点、是否参与模型池、签到状态与今日签到积分。",
      parameters: { type: "object", properties: {} }
    }
  }
];

function formatUsage(report) {
  const totals = report?.totals || {};
  const lines = [
    `范围：${report?.range || "today"}${report?.spanDays ? `（${report.spanDays} 天）` : ""}`,
    `请求数：${num(totals.requests)}　已计费积分：${num(totals.credits)}　未计费请求：${num(totals.unbilledRequests)}`
  ];
  const models = Array.isArray(report?.models) ? report.models.slice(0, 8) : [];
  if (models.length) {
    lines.push("按模型：");
    for (const model of models) {
      lines.push(`- ${model.model || "?"}：${num(model.requests)} 次，${num(model.credits)} 积分`);
    }
  }
  const agents = Array.isArray(report?.agents) ? report.agents.slice(0, 8) : [];
  if (agents.length) {
    lines.push("按客户端：");
    for (const agent of agents) {
      lines.push(`- ${agent.agent || "?"}：${num(agent.requests)} 次，${num(agent.credits)} 积分`);
    }
  }
  if (!models.length && !agents.length) lines.push("这段时间没有记录到请求。");
  return lines.join("\n");
}

function formatCredits(credits) {
  if (!credits) return "额度不可用";
  if (credits.error) return `额度读取失败：${credits.error}`;
  const unit = credits.unit === "usd" ? "$" : "积分";
  const left = num(credits.left);
  const limit = num(credits.limit);
  const parts = [credits.prepaid || !(Number(credits.limit) > 0) ? `剩余 ${left} ${unit}` : `剩余 ${left} / ${limit} ${unit}`];
  if (credits.resetsAt) parts.push(`重置 ${date(credits.resetsAt)}`);
  if (credits.lapsesAt) parts.push(`到期 ${date(credits.lapsesAt)}`);
  if (credits.plan) parts.push(credits.plan);
  return parts.join("，");
}

/**
 * Builds the tool table. `control` is the gateway's control center, injected so
 * this module stays testable with a stub.
 */
export function createLocalTools({ control, settings = null } = {}) {
  const need = () => {
    if (!control) throw new Error("控制中心还不可用");
    return control;
  };

  const impl = {
    async lane_usage({ range } = {}) {
      const chosen = RANGES.has(String(range)) ? String(range) : "today";
      return formatUsage(await need().usage(chosen));
    },

    async lane_balance({ account } = {}) {
      const { accounts = [], activeId } = await need().accounts();
      if (!accounts.length) return "还没有登录任何账号。";
      // The list may be served by a path that does not attach the figures
      // (an injected control centre, an older caller). Fetch the missing
      // ones rather than reporting every account as unavailable. The map is
      // local: mutating the rows would write into state another caller holds.
      const creditsById = new Map();
      if (accounts.some((item) => !item.credits) && typeof need().accountUsage === "function") {
        await Promise.all(accounts.map(async (item) => {
          if (item.credits) return;
          creditsById.set(item.id, await need().accountUsage(item.id).catch(() => null));
        }));
      }
      const wanted = String(account || "").trim().toLowerCase();
      const matched = wanted
        ? accounts.filter((item) => String(item.label || "").toLowerCase().includes(wanted) || String(item.id || "").toLowerCase().includes(wanted))
        : accounts;
      if (!matched.length) return `没有找到名称或 id 匹配「${account}」的账号。`;
      const lines = [];
      for (const item of matched) {
        // The list normally carries each account's own credits figure.
        const credits = item.credits || creditsById.get(item.id) || null;
        const marks = [item.id === activeId ? "（当前路由）" : "", item.routable ? "" : "（未参与模型池）"].filter(Boolean).join("");
        lines.push(`- ${item.label || item.id}${marks}：${formatCredits(credits)}`);
      }
      return lines.join("\n");
    },

    async lane_plugins({ check } = {}) {
      const list = await need().plugins();
      const lines = list.map((item) => {
        const state = item.installed ? "外部安装" : "内置";
        return `- ${item.title || item.key}：${item.version || "?"}（${state}${item.canRollback ? "，可回滚" : ""}）`;
      });
      if (check === true) {
        const rows = await need().pluginCheck();
        lines.push("", "最新版本：");
        for (const row of rows) {
          if (row.error) lines.push(`- ${row.title || row.key}：检查失败（${row.error}）`);
          else lines.push(`- ${row.title || row.key}：当前 ${row.installedVersion || "?"}，最新 ${row.latestVersion || "?"}${row.updateAvailable ? "（可更新）" : "（已是最新）"}`);
        }
      }
      return lines.join("\n");
    },

    async lane_models() {
      const status = await need().status();
      const models = Array.isArray(status?.models) ? status.models : [];
      if (!models.length) return "还没有启用任何模型。";
      const lines = models.map((model) => {
        const rate = Number.isFinite(model.rate) ? (model.free ? "免费" : `×${num(model.rate)}${model.rateUnit === "request" ? " 每次请求" : ""}`) : "倍率未知";
        const window = model.context ? `，上下文 ${num(model.context)}` : "";
        // The name already ends in its provider (`Hy3·workbuddy`), so the row
        // does not repeat it in brackets.
        return `- ${model.name || model.id}：${rate}${window}`;
      });
      const free = status?.freeAllowance;
      if (free && Array.isArray(free.models) && free.models.length) {
        lines.push("", "免费模型：");
        for (const item of free.models.slice(0, 6)) {
          const left = Number.isFinite(item.left) ? `${num(item.left)} 次` : "未知";
          lines.push(`- ${item.model || "?"}：剩余 ${left}`);
        }
      }
      return lines.join("\n");
    },

    async lane_mcp({ test } = {}) {
      const servers = await need().mcpServers();
      if (!Array.isArray(servers) || !servers.length) return "还没有注册任何 MCP 服务器。";
      const lines = servers.map((server) => {
        const where = server.transport === "http" ? server.url || "HTTP" : [server.command, ...(server.args || [])].filter(Boolean).join(" ");
        const agents = Array.isArray(server.agents) && server.agents.length ? `，归属 ${server.agents.join("/")}` : "，仅问答使用";
        return `- ${server.name}（${server.transport}${server.off ? "，已停用" : ""}）：${where}${agents}`;
      });
      if (test) {
        const target = servers.find((server) => server.name === String(test));
        if (!target) return `${lines.join("\n")}\n\n没有名为「${test}」的服务器。`;
        const result = await need().mcpTest(target.name);
        lines.push("", `连通性测试 ${target.name}：${result?.ok ? "正常" : `失败（${result?.error || "未知原因"}）`}`);
        // The tool names are what the model can actually call, so they are
        // listed rather than only counted.
        if (Array.isArray(result?.tools) && result.tools.length) {
          lines.push(`可用工具（${result.tools.length}）：${result.tools.slice(0, 30).join("、")}`);
        }
      }
      return lines.join("\n");
    },

    async lane_skills() {
      const library = await need().skillsList();
      if (!Array.isArray(library) || !library.length) return "技能库是空的。";
      return library.map((skill) => {
        const targets = (skill.installs || []).map((item) => `${item.agent}${item.linked ? "（已装）" : "（占用）"}`);
        const where = targets.length ? `装于 ${targets.join("、")}` : "未安装到任何客户端";
        return `- ${skill.name}${skill.builtin ? "（内置）" : ""}：${skill.description || "无描述"}；${where}`;
      }).join("\n");
    },

    async lane_settings() {
      if (typeof settings !== "function") return "设置读取器不可用。";
      const current = (await settings()) || {};
      const egress = { off: "关闭", monitor: "只记录", enforce: "拦截第三方" }[current.egressMode] || current.egressMode || "?";
      return [
        `端口：${current.port ?? "?"}`,
        `隐藏 DSH 名称：${current.hideDsh === false ? "关闭" : "开启"}`,
        `出站拦截：${egress}`,
        `请求脱敏：${current.redactSecrets === false ? "关闭" : "开启"}`,
        `额度耗尽切换模型：${current.modelFallback === false ? "关闭" : "开启"}`
      ].join("\n");
    },

    async lane_accounts() {
      const { accounts = [], activeId } = await need().accounts();
      if (!accounts.length) return "还没有登录任何账号。";
      let checkins = {};
      try {
        const overview = await need().checkinOverview();
        for (const row of overview?.results || []) checkins[row.id] = row;
      } catch {}
      const lines = accounts.map((item) => {
        const marks = [item.id === activeId ? "当前路由" : "", item.routable ? "参与模型池" : "未参与"].filter(Boolean).join("、");
        const checkin = checkins[item.id];
        const signed = checkin ? `，签到 ${checkin.status === "done" ? `已签${checkin.reward ? ` +${checkin.reward}` : ""}` : checkin.status}` : "";
        return `- ${item.label || item.id}（${item.site || "?"}）：${marks || "—"}${signed}`;
      });
      return lines.join("\n");
    }
  };

  return { defs: LOCAL_TOOL_DEFS, impl };
}

// ---- write tools ----------------------------------------------------------
//
// The model may PROPOSE these; it may never run them. The panel shows a card
// with the action and arguments and the user confirms, so a pasted document
// tricking the model into "delete everything" ends at a card nobody clicked.

export const WRITE_TOOL_DEFS = [
  {
    type: "function",
    function: {
      name: "lane_switch_account",
      description: "把路由切换到指定账号（按账号名称或 id，支持模糊匹配）。只有用户要求切换账号时才提议。",
      parameters: {
        type: "object",
        properties: { account: { type: "string", description: "账号名称或 id 的一部分" } },
        required: ["account"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_set_account",
      description: "启用/停用一个账号，或让它加入/退出模型池。只有用户明确要求时才提议。",
      parameters: {
        type: "object",
        properties: {
          account: { type: "string", description: "账号名称或 id 的一部分" },
          enabled: { type: "boolean", description: "true 启用该账号，false 停用" },
          routable: { type: "boolean", description: "true 加入模型池，false 退出模型池" }
        },
        required: ["account"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_wire_agent",
      description: "接入或断开一个客户端（codex、claude-desktop、zcode、vscode、dsh）。只有用户明确要求时才提议。",
      parameters: {
        type: "object",
        properties: {
          agent: { type: "string", enum: ["codex", "claude-desktop", "zcode", "vscode", "dsh"] },
          wired: { type: "boolean", description: "true 接入，false 断开" }
        },
        required: ["agent", "wired"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_toggle_model",
      description: "在模型页的允许列表里启用或停用一个模型（按模型 id 或名称匹配）。只有用户明确要求时才提议。",
      parameters: {
        type: "object",
        properties: {
          model: { type: "string", description: "模型 id 或名称的一部分" },
          enabled: { type: "boolean", description: "true 启用，false 停用" }
        },
        required: ["model", "enabled"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_daily_checkin",
      description: "执行今日签到（全部账号）。只在用户明确要求签到时提议；一天一次，重复提议没有意义。",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_export_document",
      description: "把回答内容导出成文件（Markdown / PDF / Word / Excel / PPT）。只在用户要求生成或导出文档时提议。markdown 参数放要导出的完整 Markdown 正文（标题、列表、表格都会保留；Excel 会用正文里的表格）。",
      parameters: {
        type: "object",
        properties: {
          format: { type: "string", enum: ["markdown", "pdf", "docx", "xlsx", "pptx"], description: "文件格式；要演示文稿时用 pptx，正文按 # 标题 / ## 分页 / 列表 / 表格组织" },
          title: { type: "string", description: "文档标题，用作默认文件名" },
          markdown: { type: "string", description: "完整的 Markdown 正文" }
        },
        required: ["format", "markdown"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "lane_make_poster",
      description: "制作一张封面图 / 海报（PNG）。只排版文字与几何图形，不生成插画。只在你已经拟好文案时提议：标题要短、有力量，副标题一句话，要点最多 4 条。",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "主标题，尽量 6–14 字，最多 40 字" },
          subtitle: { type: "string", description: "一句副标题或说明，最多 60 字" },
          kicker: { type: "string", description: "标题上方的小标签，2–8 个字，例如「新品发布」" },
          bullets: { type: "array", items: { type: "string" }, description: "要点，最多 4 条，每条不超过 20 字" },
          footer: { type: "string", description: "页脚文字，例如日期或署名" },
          layout: { type: "string", enum: ["bold", "editorial", "gradient", "grid"], description: "版式：bold 大标题压底、editorial 居中编辑风、gradient 渐变背景、grid 网格技术风" },
          size: { type: "string", enum: ["square", "story", "wide", "poster"], description: "尺寸：square 1:1 社媒方图、story 9:16 竖屏、wide 16:9 横版、poster A4 海报" },
          motif: { type: "string", enum: ["none", "circles", "grid", "diagonal"], description: "装饰图形" },
          palette: {
            type: "object",
            description: "配色，全部用 #RRGGBB",
            properties: {
              bg: { type: "string", description: "背景色" },
              ink: { type: "string", description: "主文字色" },
              muted: { type: "string", description: "次要文字色" },
              accent: { type: "string", description: "主强调色" },
              accent2: { type: "string", description: "次强调色" }
            }
          }
        },
        required: ["title"]
      }
    }
  }
];

// The card title each proposal carries, computed from its arguments.
export const WRITE_TOOL_LABELS = {
  lane_switch_account: (args) => `切换路由账号到「${String(args?.account || "").trim()}」`,
  lane_set_account: (args) => {
    if (args?.routable !== undefined) return `让账号「${String(args.account || "").trim()}」${args.routable ? "加入" : "退出"}模型池`;
    return `${args?.enabled === false ? "停用" : "启用"}账号「${String(args.account || "").trim()}」`;
  },
  lane_wire_agent: (args) => `${args?.wired === false ? "断开" : "接入"} ${ARGS_NAME[args?.agent] || args?.agent || "客户端"}`,
  lane_toggle_model: (args) => `${args?.enabled === false ? "停用" : "启用"}模型「${String(args?.model || "").trim()}」`,
  lane_daily_checkin: () => "执行今日签到",
  lane_export_document: (args) => `导出为 ${({ markdown: "Markdown", pdf: "PDF", docx: "Word", xlsx: "Excel", pptx: "PPT" })[args?.format] || args?.format || "文档"}「${String(args?.title || "未命名").trim()}」`,
  lane_make_poster: (args) => `制作封面图「${String(args?.title || "未命名").trim()}」`
};

const ARGS_NAME = {
  codex: "Codex", "claude-desktop": "Claude Desktop", zcode: "ZCode",
  vscode: "VS Code", dsh: "DeepSeek Harness"
};

async function resolveAccount(control, wanted) {
  const key = String(wanted || "").trim().toLowerCase();
  if (!key) return null;
  const { accounts = [] } = await control.accounts();
  return accounts.find((a) => String(a.id || "").toLowerCase() === key)
    || accounts.find((a) => String(a.label || "").toLowerCase().includes(key))
    || accounts.find((a) => String(a.id || "").toLowerCase().includes(key))
    || null;
}

/**
 * Runs a confirmed write. Only names from WRITE_TOOL_DEFS get here, and every
 * argument passes the validations below — a proposal card can carry anything
 * the model typed, so the executor is the security boundary.
 */
export async function executeWriteTool(control, tool, args = {}, { exportDocument = null, exportPoster = null } = {}) {
  if (!control) throw new Error("控制中心还不可用");
  const spec = WRITE_TOOL_DEFS.find((t) => t.function.name === tool);
  if (!spec) throw new Error(`未知的写操作：${tool}`);
  const a = args || {};
  switch (tool) {
    case "lane_switch_account": {
      const account = await resolveAccount(control, a.account);
      if (!account) throw new Error(`找不到账号「${String(a.account || "")}」`);
      await control.activate(account.id);
      return `已切换路由账号到「${account.label || account.id}」`;
    }
    case "lane_set_account": {
      const account = await resolveAccount(control, a.account);
      if (!account) throw new Error(`找不到账号「${String(a.account || "")}」`);
      const parts = [];
      if (typeof a.enabled === "boolean") { await control.setEnabled(account.id, a.enabled); parts.push(a.enabled ? "已启用" : "已停用"); }
      if (typeof a.routable === "boolean") { await control.setRoutable(account.id, a.routable); parts.push(a.routable ? "已加入模型池" : "已退出模型池"); }
      if (!parts.length) throw new Error("没有指定要更改的项目（enabled / routable）");
      return `账号「${account.label || account.id}」：${parts.join("，")}`;
    }
    case "lane_wire_agent": {
      const name = ARGS_NAME[a.agent] || a.agent;
      if (!name || !Object.values(ARGS_NAME).includes(name) && !ARGS_NAME[a.agent]) throw new Error(`未知客户端：${a.agent}`);
      if (a.wired === false) { await control.disconnect(a.agent); return `已断开 ${name} 的接入`; }
      await control.connect(a.agent);
      return `已接入 ${name}`;
    }
    case "lane_toggle_model": {
      const wanted = String(a.model || "").trim().toLowerCase();
      if (!wanted) throw new Error("没有指定模型");
      const status = await control.status();
      const models = Array.isArray(status?.models) ? status.models : [];
      const model = models.find((m) => String(m.id || "").toLowerCase() === wanted)
        || models.find((m) => String(m.name || "").toLowerCase().includes(wanted));
      if (!model) throw new Error(`没有找到模型「${String(a.model || "")}」`);
      const enabled = a.enabled !== false;
      // The status row names the provider that serves the model; without it
      // the write targets the bare id and the provider-scoped entry the
      // desktop page saved stays in the allowlist.
      await control.setModelEnabled(model.id, enabled, model.provider || model.owned_by || "");
      return `已${enabled ? "启用" : "停用"}模型「${model.name || model.id}」`;
    }
    case "lane_daily_checkin": {
      const run = await control.checkin("");
      const rows = Array.isArray(run?.results) ? run.results : [];
      const done = rows.filter((row) => row.status === "done");
      const reward = done.reduce((sum, row) => sum + (Number(row.reward) || 0), 0);
      return `签到完成（${done.length}/${rows.length} 个账号）${reward ? `，共 +${reward} 积分` : ""}`;
    }
    case "lane_export_document": {
      // The file write itself lives in the main process (it owns the save
      // dialog), so this branch is a bridge: the panel asks it to run the
      // dialog, and the executor reports the outcome. `exportDocument` is
      // injected by the caller that can reach the dialog.
      const format = String(a.format || "").toLowerCase();
      const markdown = String(a.markdown || "");
      if (!["markdown", "pdf", "docx", "xlsx", "pptx"].includes(format)) throw new Error(`未知的导出格式：${format}`);
      if (!markdown.trim()) throw new Error("没有可导出的内容");
      if (typeof exportDocument !== "function") throw new Error("导出功能不可用");
      const result = await exportDocument({ format, markdown, title: String(a.title || "") });
      return result?.saved ? `已导出 ${result.format} 文件：${result.path}` : "已取消导出";
    }
    case "lane_make_poster": {
      // Same bridge as the document export: the dialog and the offscreen
      // renderer live in main, the spec validation there, the confirmation here.
      const spec = { ...a };
      delete spec.title;
      if (typeof exportPoster !== "function") throw new Error("封面渲染不可用");
      const result = await exportPoster({ spec, title: String(a.title || "") });
      return result?.saved
        ? `已生成封面图（${result.width}×${result.height}）：${result.path}`
        : "已取消封面制作";
    }
    default:
      throw new Error(`未知的写操作：${tool}`);
  }
}
