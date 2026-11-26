import os from "node:os";
import { dataDir } from "./config.js";
import { redactForLog } from "./redact.js";

export function json(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...headers
  });
  res.end(body);
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Strips local filesystem roots and any credentials an upstream echoed back
 * from a message before it goes on the wire. Error text reaches loopback
 * clients only, but neither an absolute path nor an Authorization/cookie an
 * upstream chose to repeat belongs there. Paths are replaced first so the
 * `<lane-data>` / `<home>` markers survive; redaction is one-way and never
 * introduces a placeholder that could be restored by a later response.
 */
export function publicMessage(message) {
  let text = String(message ?? "");
  const roots = [
    [dataDir(), "<lane-data>"],
    [os.homedir?.() || "", "<home>"]
  ];
  for (const [root, label] of roots) {
    if (!root) continue;
    text = text.replace(new RegExp(escapeRegExp(root), "gi"), label);
  }
  return redactForLog(text);
}

export function errorJSON(res, status, message, type = "invalid_request_error") {
  json(res, status, { error: { message: publicMessage(message), type } });
}

// 64 MB: ZCode's Anthropic protocol resends the whole conversation every
// turn, so a long session's body grows past the old 8 MB floor and came
// back as 413 "Payload Too Large". Loopback-only, single user - a body this
// size in memory for the length of one request costs nothing.
export function readJSONBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    const rejectTooLarge = () => {
      if (!settled) {
        settled = true;
        reject(Object.assign(new Error("request body is too large"), { status: 413 }));
      }
      // Drain without retaining: the caller can still send its 413 response.
      req.resume();
    };
    // A declared oversized body can be refused before allocating its chunks.
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      rejectTooLarge();
      return;
    }
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        rejectTooLarge();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(Object.assign(new Error("invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    // A client that hangs up mid-body ends the stream without "end"; the
    // read would otherwise wait forever on a socket nobody is filling.
    req.on("close", () => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error("client hung up mid-body"), { status: 400 }));
    });
  });
}
