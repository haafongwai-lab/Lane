import { $ } from "./util.js";
import { esc } from "../format.js";
import { toast } from "./shared.js";

// ---- plugins ---------------------------------------------------------------

let pluginState = { plugins: [], checks: new Map(), previews: new Map() };

function pluginBadge(plugin, check) {
  // A failed check is a result too: reporting nothing left the user staring
  // at an unchanged row after pressing 检查更新.
  if (check?.error) return '<span class="plugin-badge error">检查失败</span>';
  // A package the registry does not carry has no release to compare with.
  // Saying "已是最新" would claim a check that never happened.
  if (check?.unpublished) return '<span class="plugin-badge">源码内置</span>';
  if (check?.updateAvailable) return '<span class="plugin-badge warn">可更新 v' + esc(check.latestVersion) + '</span>';
  if (check && check.latestVersion && !check.updateAvailable) return '<span class="plugin-badge good">已是最新</span>';
  if (plugin.installed) return '<span class="plugin-badge">已安装</span>';
  return '<span class="plugin-badge">内置</span>';
}

function renderPlugins() {
  const node = $("#plugin-list");
  if (!node) return;
  const plugins = pluginState.plugins || [];
  if (!plugins.length) {
    node.innerHTML = '<div class="empty">正在读取插件…</div>';
    return;
  }
  node.innerHTML = plugins.map((plugin) => {
    const check = pluginState.checks.get(plugin.key);
    const preview = pluginState.previews.get(plugin.key);
    const diff = preview && !preview.upToDate ? preview.diff : null;
    const diffText = diff
      ? renderPluginDiff(diff)
      : "";
    const canUpdate = Boolean(check?.updateAvailable) || Boolean(preview && !preview.upToDate);
    // A failed check names its cause under the row, so the panel never looks
    // as though the press did nothing.
    const checkLine = check?.error
      ? `<div class="plugin-check-error">检查更新失败：${esc(check.error)}</div>`
      : "";
    return `<div class="plugin-row${check?.error ? " failed" : ""}" data-plugin="${esc(plugin.key)}">
      <div>
        <div class="plugin-name"><b>${esc(plugin.title)}</b>${pluginBadge(plugin, check)}</div>
        <p class="plugin-desc">${esc(plugin.description)}</p>
        <div class="plugin-meta">${esc(plugin.packageName)} · 当前 ${esc(plugin.version || "—")}${check?.latestVersion ? ` · 最新 ${esc(check.latestVersion)}` : ""}${plugin.sha ? ` · SHA ${esc(plugin.sha.slice(0, 10))}…` : ""}</div>
      </div>
      <div class="plugin-actions">
        <button class="mini" data-plugin-check="${esc(plugin.key)}">检查更新</button>
        <button class="mini" data-plugin-update="${esc(plugin.key)}"${canUpdate ? "" : " disabled"}>更新</button>
        <button class="mini" data-plugin-rollback="${esc(plugin.key)}"${plugin.canRollback ? "" : " disabled"}>回滚</button>
      </div>
      ${checkLine}
      ${preview && !preview.upToDate ? `<div class="plugin-diff">
        <b>${esc(preview.fromVersion || plugin.version)} → ${esc(preview.toVersion || check?.latestVersion || "新版本")}</b>${previewPublished(preview)}
        ${diffText || "<br>新版没有可读出的域名、路径、接入端或协议变化。"}
        <div class="plugin-diff-actions">
          <button class="mini" data-plugin-apply="${esc(plugin.key)}">确认安装</button>
          <button class="mini" data-plugin-cancel="${esc(plugin.key)}">取消</button>
        </div>
      </div>` : ""}
    </div>`;
  }).join("");
}

// The release date beside the version arrow, when the registry gave one.
function previewPublished(preview) {
  if (!preview?.publishedAt) return "";
  const d = new Date(preview.publishedAt);
  if (Number.isNaN(d.getTime())) return "";
  return ` <span class="plugin-published">${esc(d.toLocaleDateString("zh-CN", { year: "numeric", month: "numeric", day: "numeric" }))} 发布</span>`;
}

function renderPluginDiff(diff) {
  const lines = [];
  const hosts = diff.hosts || { added: [], removed: [] };
  const urls = diff.urls || { added: [], removed: [] };
  const paths = diff.paths || { added: [], removed: [] };
  if (hosts.added.length) lines.push(`<span class="bad">新增域名：${hosts.added.map(esc).join("、")}</span>`);
  if (hosts.removed.length) lines.push(`<span class="ok">移除域名：${hosts.removed.map(esc).join("、")}</span>`);
  // A full URL whose host stayed put but whose path moved is invisible in the
  // paths list above; this is the line that shows it.
  if (urls.added.length) lines.push(`<span class="bad">新增地址：${urls.added.map(esc).join("、")}</span>`);
  if (urls.removed.length) lines.push(`<span class="ok">移除地址：${urls.removed.map(esc).join("、")}</span>`);
  if (paths.added.length) lines.push(`<span class="bad">新增路径：${paths.added.map(esc).join("、")}</span>`);
  if (paths.removed.length) lines.push(`<span class="ok">移除路径：${paths.removed.map(esc).join("、")}</span>`);

  // The rest of what the upgrade carries. The vendor ships no changelog, so
  // this is read from the two source copies: a new factory is a new provider,
  // a moved protocol pin is a different upstream dialect, and the size delta
  // says how much code changed at all.
  const exports = diff.exports || { added: [], removed: [] };
  if (exports.added.length) lines.push(`<span class="bad">新增接入端：${exports.added.map(esc).join("、")}</span>`);
  if (exports.removed.length) lines.push(`<span class="ok">移除接入端：${exports.removed.map(esc).join("、")}</span>`);

  for (const v of diff.versions || []) {
    // A version pin that moved is the upstream client build the plugin now
    // imitates: the most likely cause of a chat that stops working.
    lines.push(`<span>协议版本 ${esc(v.name)}：${esc(v.from || "—")} → ${esc(v.to || "—")}</span>`);
  }

  const size = diff.size;
  if (size?.from && size?.to) {
    const dLines = size.to.lines - size.from.lines;
    if (dLines !== 0) {
      lines.push(`<span class="${dLines > 0 ? "bad" : "ok"}">代码 ${dLines > 0 ? "+" : ""}${dLines} 行（${size.from.lines} → ${size.to.lines}）</span>`);
    }
  }
  return lines.length ? `<br>${lines.join("<br>")}` : "";
}

export async function loadPlugins() {
  const status = $("#plugin-status");
  if (status) {
    status.hidden = true;
    status.textContent = "";
  }
  try {
    pluginState.plugins = await window.lane.plugins();
    renderPlugins();
  } catch (error) {
    $("#plugin-list").innerHTML = `<div class="empty">${esc(error.message || "读取插件失败")}</div>`;
  }
  // The toggle lives in settings.json, not in the plugin record.
  try {
    const settings = await window.lane.gatewaySettings();
    const box = $("#plugin-auto");
    if (box) box.checked = settings.pluginAutoUpdate === true;
  } catch {}
}

$("#plugin-list").addEventListener("click", async (event) => {
  const check = event.target.closest("[data-plugin-check]");
  const update = event.target.closest("[data-plugin-update]");
  const apply = event.target.closest("[data-plugin-apply]");
  const cancel = event.target.closest("[data-plugin-cancel]");
  const rollback = event.target.closest("[data-plugin-rollback]");
  if (check) {
    const key = check.dataset.pluginCheck;
    const label = check.textContent;
    check.disabled = true;
    check.textContent = "检查中…";
    try {
      const rows = await window.lane.pluginCheck();
      for (const row of rows) pluginState.checks.set(row.key, row);
      renderPlugins();
      // The rows now show the detail; the toast says the shape of the answer
      // so a fully failed check cannot pass for a quiet success.
      const failed = rows.filter((row) => row.error);
      const behind = rows.filter((row) => row.updateAvailable);
      const unpublished = rows.filter((row) => row.unpublished);
      if (failed.length === rows.length) {
        toast(`检查更新失败：${failed[0].error}`, true);
      } else if (failed.length) {
        toast(`${rows.length - failed.length} 个插件已查询，${failed.length} 个失败`, true);
      } else if (behind.length) {
        toast(`${behind.length} 个插件有新版本`);
      } else if (unpublished.length) {
        // Naming them keeps "全部已是最新版本" from reading as a claim about a
        // package that was never checked.
        toast(`${rows.length - unpublished.length} 个插件已是最新版本，${unpublished.length} 个源码内置、不在 npm`);
      } else {
        toast("全部已是最新版本");
      }
    } catch (error) {
      toast(`检查更新失败：${error.message}`, true);
    } finally {
      check.disabled = false;
      check.textContent = label;
    }
    return;
  }

  if (update) {
    const key = update.dataset.pluginUpdate;
    update.disabled = true;
    try {
      const preview = await window.lane.pluginStage(key);
      if (preview.upToDate) {
        toast("已经是最新版本");
      } else {
        pluginState.previews.set(key, preview);
        renderPlugins();
      }
    } catch (error) {
      toast(`准备更新失败：${error.message}`, true);
    } finally {
      update.disabled = false;
    }
    return;
  }
  if (apply) {
    const key = apply.dataset.pluginApply;
    const preview = pluginState.previews.get(key);
    const d = preview?.diff || {};
    const newEndpoints = (d.hosts?.added?.length || 0) + (d.paths?.added?.length || 0);
    const newUrls = d.urls?.added?.length || 0;
    const newExports = d.exports?.added?.length || 0;
    const pinsMoved = d.versions?.length || 0;
    // Say what is worth trusting in plain terms: new endpoints are reach, a
    // new factory is a whole new provider, and a moved protocol pin is the
    // upstream client the plugin now imitates.
    const notable = [
      newEndpoints ? `${newEndpoints} 个新域名/路径` : "",
      newUrls ? `${newUrls} 个新地址` : "",
      newExports ? `${newExports} 个新接入端` : "",
      pinsMoved ? `${pinsMoved} 项协议版本变化` : ""
    ].filter(Boolean);
    if (!confirm(notable.length
      ? `新版包含 ${notable.join("、")}，确认安装并信任这些变化吗？`
      : "确认安装这个版本吗？旧版本会保留，可回滚。")) return;
    apply.disabled = true;
    try {
      const info = await window.lane.pluginApply(key);
      pluginState.previews.delete(key);
      pluginState.checks.delete(key);
      toast(`插件已更新到 ${info.version || "新版本"}`);
      await loadPlugins();
    } catch (error) {
      toast(`安装失败：${error.message}`, true);
    } finally {
      apply.disabled = false;
    }
    return;
  }
  if (cancel) {
    pluginState.previews.delete(cancel.dataset.pluginCancel);
    renderPlugins();
    return;
  }
  if (rollback) {
    const key = rollback.dataset.pluginRollback;
    if (!confirm("回滚到上一个版本？当前插件会被替换。")) return;
    rollback.disabled = true;
    try {
      const info = await window.lane.pluginRollback(key);
      toast(`已回滚到 ${info.version || "内置版本"}`);
      await loadPlugins();
      // A rollback changes the installed version, so the row's cached check is
      // now about the version that was just replaced: the badge would read
      // "installed" and 更新 stayed disabled until 检查更新 was pressed again,
      // which read as the update check having stopped working. Re-check so the
      // row reflects where it now stands.
      try {
        const rows = await window.lane.pluginCheck();
        for (const row of rows) pluginState.checks.set(row.key, row);
        renderPlugins();
      } catch {
        // The rollback itself succeeded; a registry hiccup here must not be
        // reported as a failed rollback. 检查更新 is still one click away.
        pluginState.checks.delete(key);
        renderPlugins();
      }
    } catch (error) {
      toast(`回滚失败：${error.message}`, true);
    } finally {
      rollback.disabled = false;
    }
  }
});

$("#plugin-refresh").addEventListener("click", loadPlugins);
$("#plugin-auto").addEventListener("change", async (event) => {
  try {
    await window.lane.redactSettings({ pluginAutoUpdate: event.target.checked });
    toast(event.target.checked ? "已开启自动更新：只安装没有新增域名/路径的版本" : "已关闭自动更新");
  } catch (error) {
    event.target.checked = !event.target.checked;
    toast(`保存失败：${error.message}`, true);
  }
});
