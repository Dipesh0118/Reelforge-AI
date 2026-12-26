#!/usr/bin/env node
/**
 * Client Credential & Secret Generator
 * Usage:
 *   node scripts/generate-client-credentials.mjs --client-id=my_client [--client-token=<24+_char_secret>] [--write-env] [--rotate-service-secret]
 *
 * Interactive fallback: prompts for clientId (and optional custom token) on stdin when --client-id is omitted.
 * Registers hashed credentials into data/auth-clients.json (never storing plaintext tokens in the registry).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";

const ROOT = process.cwd();
const AUTH_CLIENTS_PATH = path.join(ROOT, "data", "auth-clients.json");
const ENV_LOCAL_PATH = path.join(ROOT, ".env.local");

function parseArgs(argv) {
  const out = {};
  for (const arg of argv.slice(2)) {
    if (arg.startsWith("--")) {
      const [k, ...rest] = arg.slice(2).split("=");
      out[k] = rest.length > 0 ? rest.join("=") : "true";
    }
  }
  return out;
}

function generateStrongSecret(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

function validateClientId(id) {
  const cleaned = String(id || "").trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/.test(cleaned)) {
    throw new Error(
      "Invalid client-id. Must be 3-64 characters using letters, numbers, '_' or '-' (starting with letter or digit)."
    );
  }
  return cleaned;
}

function validateToken(tok) {
  const cleaned = String(tok || "").trim();
  if (cleaned.length < 24) {
    throw new Error("Invalid client-token. Provided token must be at least 24 characters.");
  }
  return cleaned;
}

function upsertEnvVars(updates) {
  let content = fs.existsSync(ENV_LOCAL_PATH) ? fs.readFileSync(ENV_LOCAL_PATH, "utf-8") : "";
  const lines = content ? content.split(/\r?\n/) : [];
  const seen = new Set();
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !line.includes("=")) return line;
    const eqIdx = line.indexOf("=");
    const key = line.slice(0, eqIdx).trim();
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      seen.add(key);
      return `${key}=${updates[key]}`;
    }
    return line;
  });
  for (const [k, v] of Object.entries(updates)) {
    if (!seen.has(k)) nextLines.push(`${k}=${v}`);
  }
  fs.writeFileSync(ENV_LOCAL_PATH, `${nextLines.filter((l, i, a) => !(i === a.length - 1 && l === "")).join("\n")}\n`, "utf-8");
}

async function main() {
  const args = parseArgs(process.argv);
  let rawClientId = args["client-id"];
  let rawClientToken = args["client-token"];

  if (!rawClientId) {
    if (!process.stdin.isTTY) {
      throw new Error("Missing --client-id=<id> argument.");
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      rawClientId = await rl.question("Enter client ID (e.g. studio_operator_1): ");
      const maybeTok = await rl.question("Enter client token (leave blank to auto-generate strong 43-char secret): ");
      if (maybeTok.trim()) rawClientToken = maybeTok.trim();
    } finally {
      rl.close();
    }
  }

  const clientId = validateClientId(rawClientId);
  const clientToken = rawClientToken ? validateToken(rawClientToken) : generateStrongSecret(32);

  fs.mkdirSync(path.dirname(AUTH_CLIENTS_PATH), { recursive: true });
  let registry = { clients: [] };
  if (fs.existsSync(AUTH_CLIENTS_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(AUTH_CLIENTS_PATH, "utf-8"));
      if (Array.isArray(parsed.clients)) registry = parsed;
    } catch {
      registry = { clients: [] };
    }
  }

  const now = new Date().toISOString();
  const nextClient = {
    clientId,
    tokenHash: hashToken(clientToken),
    role: args.role === "admin" ? "admin" : "operator",
    active: true,
    createdAt: now,
    updatedAt: now,
  };
  registry.clients = [nextClient, ...registry.clients.filter((c) => c.clientId !== clientId)];
  fs.writeFileSync(AUTH_CLIENTS_PATH, JSON.stringify(registry, null, 2), "utf-8");

  const writeEnv = args["write-env"] === "true";
  const rotateService = args["rotate-service-secret"] === "true";
  const envUpdates = {};

  if (writeEnv || rotateService) {
    const existingEnv = fs.existsSync(ENV_LOCAL_PATH) ? fs.readFileSync(ENV_LOCAL_PATH, "utf-8") : "";
    const hasStrongServiceTok =
      /VIDEO_INTELLIGENCE_API_TOKEN=([^\n\r]+)/.test(existingEnv) &&
      !existingEnv.includes("reelforge-local-intel-secret");
    if (rotateService || !hasStrongServiceTok) {
      envUpdates.VIDEO_INTELLIGENCE_API_TOKEN = generateStrongSecret(36);
    }
    if (rotateService || !/STUDIO_AUTH_SECRET=/.test(existingEnv)) {
      envUpdates.STUDIO_AUTH_SECRET = generateStrongSecret(36);
    }
    if (writeEnv) {
      envUpdates.STUDIO_CLIENT_ID = clientId;
      envUpdates.STUDIO_CLIENT_TOKEN = clientToken;
    }
    upsertEnvVars(envUpdates);
  }

  const output = {
    clientId,
    clientToken,
    tokenHashPrefix: nextClient.tokenHash.slice(0, 12),
    registryPath: AUTH_CLIENTS_PATH,
    envUpdated: Object.keys(envUpdates),
  };
  console.log(JSON.stringify(output, null, 2));
}

main().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
