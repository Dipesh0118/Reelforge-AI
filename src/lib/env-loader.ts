import fs from "fs";
import path from "path";

let cachedMtime = -1;
let cachedEnvMap: Record<string, string> = {};

function syncEnvLocalIfChanged() {
  const envPath = path.join(process.cwd(), ".env.local");
  try {
    const stat = fs.statSync(envPath);
    if (stat.mtimeMs === cachedMtime) return;
    cachedMtime = stat.mtimeMs;

    const nextMap: Record<string, string> = {};
    const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      nextMap[key] = val;
      process.env[key] = val;
    }
    cachedEnvMap = nextMap;
  } catch {
    // .env.local not present or unreadable — fall back to process.env
  }
}

/**
 * Dynamically reads .env.local whenever its mtime changes so newly added or updated API keys
 * (Openverse, Unsplash, Pexels, Pixabay, Gemini) take effect on the very next request with zero restart.
 */
export function getEnvVar(name: string): string | undefined {
  syncEnvLocalIfChanged();
  return cachedEnvMap[name] ?? process.env[name];
}

/**
 * Reads an external endpoint or base URL strictly from .env.local / process.env (trailing slash stripped).
 */
export function getEnvUrl(name: string): string {
  const val = (getEnvVar(name) || "").trim();
  return val.endsWith("/") ? val.slice(0, -1) : val;
}
