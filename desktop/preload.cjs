const { contextBridge, ipcRenderer } = require("electron");

// At most one sign-in listener per renderer: onSignIn used to stack a new
// ipcRenderer.on on every call, so one "lane:signin" event fired every
// registered callback (duplicate toasts and duplicate status refreshes).
let signInListener = null;

contextBridge.exposeInMainWorld("lane", {
  status: () => ipcRenderer.invoke("lane:status"),
  clearHistory: (ids) => ipcRenderer.invoke("lane:clear-history", { ids }),
  clearModel: (model, range) => ipcRenderer.invoke("lane:clear-model", { model, range }),
  command: (command, options = {}) => ipcRenderer.invoke("lane:command", { command, ...options }),
  signIn: (options) => ipcRenderer.invoke("lane:signin", options),
  account: (action, id, options = {}) => ipcRenderer.invoke("lane:account", { action, id, ...options }),
  checkin: (id) => ipcRenderer.invoke("lane:checkin", { id }),
  usage: (range, accountId) => ipcRenderer.invoke("lane:usage", { range, accountId }),
  checkinSettings: (patch) => ipcRenderer.invoke("lane:checkin-settings", patch),
  mcpList: () => ipcRenderer.invoke("lane:mcp"),
  mcpUpsert: (server) => ipcRenderer.invoke("lane:mcp", { server }),
  mcpRemove: (name) => ipcRenderer.invoke("lane:mcp-remove", { name }),
  mcpToggle: (name, off) => ipcRenderer.invoke("lane:mcp-toggle", { name, off }),
  mcpSetAgents: (name, agents) => ipcRenderer.invoke("lane:mcp-agents", { name, agents }),
  mcpTest: (name) => ipcRenderer.invoke("lane:mcp-test", { name }),
  skillsList: () => ipcRenderer.invoke("lane:skills"),
  skillsImport: (dir) => ipcRenderer.invoke("lane:skills-import", { dir }),
  skillsPickFolder: () => ipcRenderer.invoke("lane:skills-pick-folder"),
  skillsRemove: (name) => ipcRenderer.invoke("lane:skills-remove", { name }),
  skillsInstall: (name, agent) => ipcRenderer.invoke("lane:skills-install", { name, agent }),
  skillsUninstall: (name, agent) => ipcRenderer.invoke("lane:skills-uninstall", { name, agent }),
  setModel: (id, enabled, provider) => ipcRenderer.invoke("lane:set-model", { id, enabled, provider }),
  plugins: () => ipcRenderer.invoke("lane:plugins"),
  pluginCheck: () => ipcRenderer.invoke("lane:plugin-check"),
  pluginStage: (key) => ipcRenderer.invoke("lane:plugin-stage", { key }),
  pluginApply: (key) => ipcRenderer.invoke("lane:plugin-apply", { key }),
  pluginRollback: (key) => ipcRenderer.invoke("lane:plugin-rollback", { key }),
  consoleChat: (request) => ipcRenderer.invoke("lane:console-chat", request),
  consoleCancel: (id) => ipcRenderer.invoke("lane:console-cancel", { id }),
  consolePrefs: (patch) => ipcRenderer.invoke("lane:console-prefs", patch === undefined ? {} : { patch }),
  // AGENT 接入页的客户端拖拽顺序：不传参数读取，传数组写回并取回归一化后的顺序。
  agentOrder: (order) => ipcRenderer.invoke("lane:agent-order", Array.isArray(order) ? { order } : {}),
  // The chat panel's session store and archive: one payload carrying the op.
  chatStore: (payload) => ipcRenderer.invoke("lane:chat-store", payload),
  chatTitle: (payload) => ipcRenderer.invoke("lane:chat-title", payload),
  chatExport: () => ipcRenderer.invoke("lane:chat-export"),
  chatImport: () => ipcRenderer.invoke("lane:chat-import"),
  chatExecute: (payload) => ipcRenderer.invoke("lane:chat-execute", payload),
  // The camera page's 待机唤醒: idle time and lock state decide when the
  // trigger arms, and the wake action nudges the display back on.
  systemState: () => ipcRenderer.invoke("lane:system-state"),
  wakeDisplay: () => ipcRenderer.invoke("lane:wake-display"),
  // The frameless titlebar's three buttons.
  windowAction: (action) => ipcRenderer.invoke("lane:window-action", action),
  windowState: () => ipcRenderer.invoke("lane:window-state"),
  onConsoleDelta: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on("lane:console-delta", listener);
    return () => ipcRenderer.removeListener("lane:console-delta", listener);
  },
  gatewaySettings: () => ipcRenderer.invoke("lane:gateway-settings"),
  hideDsh: (hideDsh) => ipcRenderer.invoke("lane:hide-dsh", { hideDsh }),
  redactSettings: (patch) => ipcRenderer.invoke("lane:redact-settings", patch),
  // The 脱敏 page: a masked snapshot, an on-demand reveal (local process
  // only), and the push channel that appends rows as they happen.
  redactionFeed: () => ipcRenderer.invoke("lane:redaction-feed"),
  redactionReveal: (id) => ipcRenderer.invoke("lane:redaction-reveal", { id }),
  onRedaction: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on("lane:redaction", listener);
    return () => ipcRenderer.removeListener("lane:redaction", listener);
  },
  saveGatewaySettings: (patch) => ipcRenderer.invoke("lane:save-gateway-settings", patch),
  setTheme: (mode) => ipcRenderer.invoke("lane:set-theme", { mode }),
  test: () => ipcRenderer.invoke("lane:test"),
  open: (target) => ipcRenderer.invoke("lane:open", target),
  openURL: (url) => ipcRenderer.invoke("lane:open-url", url),
  quit: () => ipcRenderer.invoke("lane:quit"),
  onSignIn: (callback) => {
    if (signInListener) ipcRenderer.removeListener("lane:signin", signInListener);
    signInListener = (_event, value) => callback(value);
    ipcRenderer.on("lane:signin", signInListener);
  },
  offSignIn: () => {
    if (!signInListener) return;
    ipcRenderer.removeListener("lane:signin", signInListener);
    signInListener = null;
  }
});
