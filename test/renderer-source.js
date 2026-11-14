import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");

/**
 * The renderer's full source: app.js plus every panel module it loads, in a
 * stable order. The source-assertion tests read this instead of app.js alone,
 * so the renderer being split into panels cannot blind them — a pattern that
 * used to live in the one file still matches, wherever the split put it.
 */
export function rendererSource() {
  const dir = path.join(ROOT, "desktop", "app");
  const modules = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.endsWith(".js")).sort().map((f) => path.join("desktop", "app", f))
    : [];
  return ["desktop/app.js", ...modules]
    .map((rel) => fs.readFileSync(path.join(ROOT, rel), "utf8"))
    .join("\n");
}
