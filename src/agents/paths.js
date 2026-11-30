import path from "node:path";
import { readdirSync, statSync } from "node:fs";
import { localAppData, userProfile } from "../winenv.js";

// LANE_CLAUDE_LOCALAPPDATA deliberately outranks LOCALAPPDATA: tests and
// portable/relocated installs need to point Claude discovery at a private
// folder without touching the process profile. It is resolved against the
// working directory like the other explicit path overrides below, so a
// relative value always names one stable place. This is intentional — an
// override that silently fell back to the real profile would write a user's
// Claude config from a sandboxed caller.
function claudeLocalAppData(env = process.env) {
  if (env.LANE_CLAUDE_LOCALAPPDATA) return path.resolve(env.LANE_CLAUDE_LOCALAPPDATA);
  return localAppData(env);
}

export function claudePaths(env = process.env) {
  const local = claudeLocalAppData(env);
  const paths = (base) => ({
    local: base,
    modeDir: path.join(base, "Claude"),
    threePDir: path.join(base, "Claude-3p"),
    modeConfig: path.join(base, "Claude", "claude_desktop_config.json"),
    threePConfig: path.join(base, "Claude-3p", "claude_desktop_config.json"),
    library: path.join(base, "Claude-3p", "configLibrary"),
    // Desktop's own settings live in its userData. In 3p mode it uses a
    // different one (Claude-3p), so the language the user picked in Claude
    // has to be carried across, as magpie's desktopCarryLocale does.
    appConfig: path.join(base, "Claude", "config.json"),
    app3pConfig: path.join(base, "Claude-3p", "config.json")
  });
  const real = paths(local);
  const packageRoot = path.join(local, "Packages");
  let packageDirs = [];
  try {
    // stat, not Dirent.isDirectory(): a package folder can itself be an NTFS
    // junction (a user who moved AppData, an image prepared by a tool). Node
    // reports that Dirent as a symlink, so filtering on isDirectory() silently
    // dropped the installation and Lane wrote nothing into it.
    for (const name of readdirSync(packageRoot)) {
      if (!/^Claude_/i.test(name)) continue;
      const dir = path.join(packageRoot, name);
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch {
        // A dangling junction is not an installation.
        continue;
      }
      packageDirs.push(path.join(dir, "LocalCache", "Local"));
    }
  } catch {}
  return { ...real, sets: [real, ...packageDirs.map(paths)] };
}

export function codexConfigPath(env = process.env) {
  if (env.LANE_CODEX_CONFIG) return path.resolve(env.LANE_CODEX_CONFIG);
  const home = env.CODEX_HOME
    ? path.resolve(env.CODEX_HOME)
    : path.join(userProfile(env), ".codex");
  return path.join(home, "config.toml");
}
