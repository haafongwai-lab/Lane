/**
 * The stall notice's preload.
 *
 * The notice is a tiny trusted local page, deliberately narrower than the
 * main window: it may receive one payload shape, ask to be closed, and ask
 * Lane to open the usage view. It gets no generic IPC and no Node API.
 */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("laneNotice", {
  onData: (callback) => {
    if (typeof callback !== "function") return;
    ipcRenderer.on("lane:notice-data", (_event, payload) => callback(payload));
  },
  ready: () => ipcRenderer.send("lane:notice-ready"),
  close: () => ipcRenderer.send("lane:notice-close"),
  open: () => ipcRenderer.send("lane:notice-open")
});