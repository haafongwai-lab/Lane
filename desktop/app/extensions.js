import { $ } from "./util.js";
import { esc, parseMcpJson } from "../format.js";
import { toast } from "./shared.js";

// ---- extensions: MCP + skills ---------------------------------------------

// ---- extensions: MCP + skills ---------------------------------------------

var extData = { servers: [], targets: [] };

// The short names the MCP lamps and skill pips draw. DeepSeek Harness is
// absent on purpose: it has no entry in either list, because it manages its
// own MCP servers and its own skills.
var AGENT_SHORT = { "claude-desktop": "Claude", codex: "Codex", zcode: "ZCode" };
var AGENT_INITIAL = { "claude-desktop": "C", codex: "X", zcode: "Z" };

function extError(id, message) {
  var node = document.getElementById(id);
  if (!node) return;
  node.hidden = !message;
  node.textContent = message || "";
}

export async function loadExtensions() {
  // Two panels, two reads: a failure in one must not blank the other, and
  // its error belongs in its own panel. The old single try put a skills
  // failure in the MCP card's error line and left this one silently empty.
  try {
    var mcp = await window.lane.mcpList();
    extData.servers = mcp.servers || [];
    extData.targets = mcp.targets || [];
    // Test results are tied to the registry row's content; a changed command
    // invalidates them, and a load re-render keeps whatever was already run.
    if (!extData.mcpTest) extData.mcpTest = {};
    renderMcp();
    extError("mcp-error", "");
  } catch (error) {
    extError("mcp-error", error.message || "读取失败");
  }
  try {
    var skills = await window.lane.skillsList();
    // The HTTP route wraps the list as { skills }, and so does the desktop
    // IPC handler now. Accept either shape so a bare array can never blank
    // the whole library again.
    var list = Array.isArray(skills) ? skills : skills.skills || [];
    renderSkills(list);
    extError("skill-error", "");
  } catch (error) {
    extError("skill-error", error.message || "读取失败");
  }
}

function transportLabel(server) {
  return server.transport === "http" ? "远程" : "stdio";
}

function commandLine(server) {
  if (server.transport === "http") return server.url || "";
  return [server.command].concat(server.args || []).join(" ");
}

export function renderMcp() {
  var node = document.getElementById("mcp-list");
  var legend = document.getElementById("mcp-legend");
  if (!extData.servers.length) {
    node.innerHTML = '<div class="empty">还没有登记 MCP 服务。<br>点右上角「添加」开始。</div>';
    legend.hidden = true;
    return;
  }
  legend.hidden = false;
  node.innerHTML = extData.servers.map(function (server) {
    // One lamp per client in a fixed order: on = written, off = not, blocked
    // = this client cannot take the transport at all.
    var lamps = extData.targets.map(function (target) {
      var on = server.agents.indexOf(target.agent) >= 0;
      var blocked = target.stdioOnly && server.transport === "http";
      var cls = blocked ? "mcp-lamp blocked" : on ? "mcp-lamp on" : "mcp-lamp";
      var tip = blocked
        ? AGENT_SHORT[target.agent] + " 不支持远程 MCP"
        : (on ? "已写入 " : "未写入 ") + AGENT_SHORT[target.agent];
      return '<span class="' + cls + '" data-lamp="' + esc(server.name) + '" data-agent="' + esc(target.agent) +
        '" data-tip="' + esc(tip) + '"><i></i>' + esc(AGENT_SHORT[target.agent]) + "</span>";
    }).join("");

    var testState = extData.mcpTest && extData.mcpTest[server.name];
    var testLine = "";
    if (testState) {
      if (testState.running) testLine = '<div class="mcp-test running">测试中…</div>';
      else if (testState.ok) {
        var tools = (testState.tools || []).map(esc).join("、") || "（该服务未提供工具）";
        testLine = '<div class="mcp-test ok">✓ ' + esc(testState.phases && testState.phases[0] || "连接成功") +
          ' — ' + (testState.tools || []).length + ' 个工具：' + tools + "</div>";
      } else {
        testLine = '<div class="mcp-test bad">✗ ' + esc(testState.error || "连接失败") + "</div>";
      }
    }

    // The verdict goes after the row's own three columns, not inside
    // .mcp-item-main: a long tool list wraps to several lines, and an inline
    // verdict would make the flex row's centred lamps and buttons drop to the
    // middle of that taller block. As a wrapped 100%-wide row it sits below
    // the row it belongs to, leaving the first line exactly as it was.
    return '<div class="mcp-item' + (server.off ? " paused" : "") + '" data-name="' + esc(server.name) + '">' +
      '<div class="mcp-item-main">' +
        '<div class="mcp-item-name"><b>' + esc(server.name) + "</b><code>" + transportLabel(server) + "</code></div>" +
        '<div class="mcp-item-cmd">' + esc(commandLine(server)) + "</div>" +
      "</div>" +
      '<div class="mcp-lamps">' + lamps + "</div>" +
      '<div class="mcp-item-actions">' +
        '<button class="mini quiet" data-mcp-test="' + esc(server.name) + '"' + (server.off ? " disabled" : "") + '>测试</button>' +
        '<button class="mini' + (server.off ? "" : " quiet") + '" data-mcp-toggle="' + esc(server.name) + '">' +
          (server.off ? "启用" : "停用") + "</button>" +
        '<button class="icon-mini" data-mcp-remove="' + esc(server.name) + '" data-tip="删除" aria-label="删除 ' +
          esc(server.name) + '">✕</button>' +
      "</div>" +
      testLine +
    "</div>";
  }).join("");
}

function renderSkills(list) {
  var node = document.getElementById("skills-list");
  if (!list.length) {
    node.innerHTML = '<div class="empty">技能库是空的。<br>点「导入」收进一个含 SKILL.md 的文件夹。</div>';
    return;
  }
  node.innerHTML = list.map(function (skill) {
    var installed = {};
    var occupied = {};
    // A pip is Lane's own install or nothing: a same-named folder another tool
    // put there is reported separately, not drawn as an install a click cannot
    // remove. Folding both into `installed` is what made 卸载 look broken — the
    // junction went away and the pip stayed lit on the foreign one.
    (skill.installs || []).forEach(function (item) {
      if (item.linked) installed[item.agent] = true;
      else if (item.foreign) occupied[item.agent] = true;
    });
    // A pip per client; filled means installed, clicking toggles it.
    var pips = ["codex", "zcode", "claude-desktop"].map(function (agent) {
      var on = Boolean(installed[agent]);
      var taken = Boolean(occupied[agent]);
      var tip = on
        ? "从 " + AGENT_SHORT[agent] + " 卸载"
        : taken
          ? AGENT_SHORT[agent] + " 的目标位置已有同名目录，不是 Lane 装的，不会覆盖也不会删除"
          : "安装到 " + AGENT_SHORT[agent];
      return '<button class="skill-pip' + (on ? " on" : "") + (taken ? " taken" : "") +
        '" data-pip="' + esc(skill.name) + '" data-agent="' + agent +
        '" data-tip="' + esc(tip) + '">' +
        AGENT_INITIAL[agent] + "</button>";
    }).join("");
    return '<div class="skill-card' + (skill.builtin ? " builtin" : "") + '">' +
      '<div class="skill-title"><b>' + esc(skill.name) + "</b>" +
        (skill.builtin ? '<em class="skill-builtin">内置</em>' : "") +
      "</div>" +
      // The description is a short label, clamped to one line. A hover popup
          // over body text is noise rather than help, so this one has none.
          "<p>" + esc(skill.description || "无描述") + "</p>" +
      '<div class="skill-foot">' + pips +
        '<span class="grow"></span>' +
        (skill.builtin ? "" : '<button class="mini quiet" data-skill-remove="' + esc(skill.name) + '">删除</button>') +
      "</div>" +
    "</div>";
  }).join("");
}

// -- editor -----------------------------------------------------------------

function showEditor(visible) {
  document.getElementById("mcp-form").hidden = !visible;
  if (visible) return;
  document.getElementById("mcp-editor-title").textContent = "新的 MCP 服务";
  ["mcp-name", "mcp-command", "mcp-args", "mcp-env", "mcp-url", "mcp-headers"].forEach(function (id) {
    document.getElementById(id).value = "";
  });
  document.getElementById("mcp-json-text").value = "";
  document.getElementById("mcp-json-area").hidden = true;
}

function setTransport(kind) {
  [...document.querySelectorAll("#mcp-transport button")].forEach(function (b) {
    b.classList.toggle("active", b.getAttribute("data-t") === kind);
  });
  document.getElementById("mcp-stdio-fields").hidden = kind === "http";
  document.getElementById("mcp-http-fields").hidden = kind !== "http";
}

function currentTransport() {
  var active = document.querySelector("#mcp-transport button.active");
  return active ? active.getAttribute("data-t") : "stdio";
}

function parsePairs(text) {
  var out = {};
  String(text || "").split(",").forEach(function (pair) {
    var i = pair.indexOf("=");
    if (i > 0) out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  });
  return out;
}

// HTTP headers are written the way the placeholder and "paste JSON" show
// them: `Authorization: Bearer …`, not `KEY=value`. The shared parsePairs()
// only split on "=", so a header typed exactly as prompted was silently
// dropped — and a remote server that needs a token (GitHub's, for one) was
// deployed with no Authorization at all. A comma inside a value, as in
// `X-MCP-Toolsets: repos,issues`, belongs to that value, not a new header.
function parseHeaders(text) {
  var out = {};
  var last = null;
  String(text || "").split(/[\r\n,]+/).forEach(function (piece) {
    var part = piece.trim();
    if (!part) return;
    var match = /^([A-Za-z0-9_-]+)\s*[:=]\s*([\s\S]*)$/.exec(part);
    if (match) {
      last = match[1];
      out[last] = match[2].trim();
    } else if (last) {
      out[last] += "," + part;
    }
  });
  return out;
}

$("#ext-refresh").addEventListener("click", loadExtensions);

$("#mcp-add").addEventListener("click", function () {
  var form = document.getElementById("mcp-form");
  if (form.hidden) {
    showEditor(true);
    document.getElementById("mcp-name").focus();
  } else {
    showEditor(false);
  }
});
$("#mcp-cancel").addEventListener("click", function () { showEditor(false); });

// -- paste-JSON entry --------------------------------------------------------
document.getElementById("mcp-json-toggle").addEventListener("click", function () {
  var area = document.getElementById("mcp-json-area");
  area.hidden = !area.hidden;
  if (!area.hidden) document.getElementById("mcp-json-text").focus();
});

document.getElementById("mcp-json-parse").addEventListener("click", function () {
  var result = parseMcpJson(document.getElementById("mcp-json-text").value);
  if (!result.ok) {
    toast(result.error, true);
    return;
  }
  var server = result.server;
  if (server.name && !document.getElementById("mcp-name").value.trim()) {
    document.getElementById("mcp-name").value = server.name;
  }
  setTransport(server.transport);
  if (server.transport === "stdio") {
    document.getElementById("mcp-command").value = server.command || "";
    document.getElementById("mcp-args").value = (server.args || []).join(" ");
    document.getElementById("mcp-env").value = Object.entries(server.env || {})
      .map(function (pair) { return pair[0] + "=" + pair[1]; }).join(", ");
  } else {
    document.getElementById("mcp-url").value = server.url || "";
    document.getElementById("mcp-headers").value = Object.entries(server.headers || {})
      .map(function (pair) { return pair[0] + ": " + pair[1]; }).join(", ");
  }
  document.getElementById("mcp-json-area").hidden = true;
  toast("已从 JSON 填充，确认后保存");
});

document.getElementById("mcp-transport").addEventListener("click", function (e) {
  var button = e.target.closest("button[data-t]");
  if (button) setTransport(button.getAttribute("data-t"));
});

$("#mcp-save").addEventListener("click", async function () {
  var button = this;
  button.disabled = true;
  try {
    var transport = currentTransport();
    var agents = [...document.querySelectorAll(".mcp-agent:checked")].map((c) => c.value);
    var server = {
      name: document.getElementById("mcp-name").value.trim(),
      transport: transport,
      agents: agents,
      off: false
    };
    if (transport === "http") {
      server.url = document.getElementById("mcp-url").value.trim();
      server.headers = parseHeaders(document.getElementById("mcp-headers").value);
    } else {
      server.command = document.getElementById("mcp-command").value.trim();
      server.args = document.getElementById("mcp-args").value.trim().split(/\s+/).filter(Boolean);
      server.env = parsePairs(document.getElementById("mcp-env").value);
    }
    var result = await window.lane.mcpUpsert(server);
    // The connectivity verdict belongs to the config that produced it: a
    // changed command or URL must not keep presenting the old test result as
    // current.
    if (extData.mcpTest) delete extData.mcpTest[server.name];
    var wrote = (result.report || []).filter((r) => r.written && r.written.length).length;
    var blocked = (result.report || []).reduce((n, r) => n + (r.unsupported ? r.unsupported.length : 0), 0);
    toast("已保存，写入 " + wrote + " 个客户端" + (blocked ? "；" + blocked + " 个不支持该类型" : ""));
    showEditor(false);
    await loadExtensions();
  } catch (error) {
    toast(error.message || "保存失败", true);
  } finally {
    button.disabled = false;
  }
});

// -- list interactions ------------------------------------------------------

$("#mcp-list").addEventListener("click", async function (event) {
  var lamp = event.target.closest("[data-lamp]");
  if (lamp && !lamp.classList.contains("blocked")) {
    var name = lamp.getAttribute("data-lamp");
    var agent = lamp.getAttribute("data-agent");
    var server = extData.servers.find((s) => s.name === name);
    if (!server) return;
    var next = server.agents.slice();
    var at = next.indexOf(agent);
    if (at >= 0) next.splice(at, 1);
    else next.push(agent);
    try {
      await window.lane.mcpSetAgents(name, next);
      await loadExtensions();
    } catch (error) { toast(error.message || "操作失败", true); }
    return;
  }

  var toggle = event.target.closest("[data-mcp-toggle]");
  if (toggle) {
    var row = extData.servers.find((s) => s.name === toggle.getAttribute("data-mcp-toggle"));
    if (!row) return;
    try {
      await window.lane.mcpToggle(row.name, !row.off);
      await loadExtensions();
    } catch (error) { toast(error.message || "操作失败", true); }
    return;
  }

  var test = event.target.closest("[data-mcp-test]");
  if (test) {
    var name = test.getAttribute("data-mcp-test");
    extData.mcpTest = extData.mcpTest || {};
    extData.mcpTest[name] = { running: true };
    renderMcp();
    try {
      var result = await window.lane.mcpTest(name);
      extData.mcpTest[name] = { running: false, ok: Boolean(result.ok), error: result.error, tools: result.tools, phases: result.phases };
    } catch (error) {
      extData.mcpTest[name] = { running: false, ok: false, error: error.message || "测试失败" };
    }
    renderMcp();
    return;
  }

  var remove = event.target.closest("[data-mcp-remove]");
  if (remove) {
    var doomed = remove.getAttribute("data-mcp-remove");
    if (!confirm("删除 MCP 服务「" + doomed + "」？会同时从各客户端配置里摘除。")) return;
    try {
      await window.lane.mcpRemove(doomed);
      if (extData.mcpTest) delete extData.mcpTest[doomed];
      toast("已删除");
      await loadExtensions();
    } catch (error) { toast(error.message || "删除失败", true); }
  }
});

$("#skill-import").addEventListener("click", async function () {
  var dir = await window.lane.skillsPickFolder();
  if (!dir) return;
  try {
    var result = await window.lane.skillsImport(dir);
    toast("已导入技能「" + result.name + "」");
    await loadExtensions();
  } catch (error) {
    toast(error.message || "导入失败", true);
  }
});

var skillsBusy = false;

$("#skills-list").addEventListener("click", async function (event) {
  var pip = event.target.closest("[data-pip]");
  if (pip) {
    // A dashed slot means the name belongs to something Lane did not create:
    // installing would refuse it and uninstalling would remove nothing, so the
    // click says why instead of appearing to do nothing.
    if (pip.classList.contains("taken") && !pip.classList.contains("on")) {
      toast(pip.getAttribute("data-tip") || "该位置已有同名目录，不是 Lane 装的", true);
      return;
    }
    // The list is re-rendered by loadExtensions(), so a pip left enabled can
    // be clicked twice against the same stale state before it is replaced.
    if (skillsBusy) return;
    skillsBusy = true;
    var name = pip.getAttribute("data-pip");
    var agent = pip.getAttribute("data-agent");
    var on = pip.classList.contains("on");
    try {
      if (on) {
        var result = await window.lane.skillsUninstall(name, agent);
        // The junction may have gone while a foreign folder of the same name
        // stayed: say what actually happened rather than "卸载" either way.
        toast(result && result.removed
          ? "已从 " + AGENT_SHORT[agent] + " 卸载"
          : AGENT_SHORT[agent] + " 没有 Lane 安装的链接可卸载");
      } else {
        var result = await window.lane.skillsInstall(name, agent);
        var occupied = (result && result.occupied) || [];
        if (result && result.linked === false) {
          toast("未安装：" + AGENT_SHORT[agent] + " 的目标位置已有同名目录，Lane 不会覆盖", true);
        } else if (occupied.length) {
          toast("已安装到 " + AGENT_SHORT[agent] + "；" + occupied.length + " 处已有同名目录，未覆盖");
        } else {
          toast("已安装到 " + AGENT_SHORT[agent]);
        }
      }
      await loadExtensions();
    } catch (error) { toast(error.message || "操作失败", true); }
    finally { skillsBusy = false; }
    return;
  }

  var remove = event.target.closest("[data-skill-remove]");
  if (remove) {
    var doomed = remove.getAttribute("data-skill-remove");
    if (!confirm("删除技能「" + doomed + "」？会同时从各客户端卸载。")) return;
    try {
      await window.lane.skillsRemove(doomed);
      toast("已删除");
      await loadExtensions();
    } catch (error) { toast(error.message || "删除失败", true); }
  }
});
