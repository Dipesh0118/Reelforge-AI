#!/usr/bin/env node
/**
 * Verifies TypeScript parseStructuredScript against **Visual:**, (0-7 sec),
 * inline "End with text:", and ### Production Instructions, plus scene-by-scene post-edit.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const SUN_SCRIPT = fs.readFileSync(path.join(ROOT, "data/projects/proj-my4749z0.json"), "utf8");
const projRaw = JSON.parse(SUN_SCRIPT);

console.log("[1/2] Compiling and testing TypeScript script-parser.ts on real Sun script...");
fs.mkdirSync("/tmp/sp-check", { recursive: true });
fs.writeFileSync(
  "/tmp/sp-check/tsconfig.json",
  JSON.stringify({
    compilerOptions: {
      outDir: "/tmp/sp-check/out",
      module: "commonjs",
      target: "es2022",
      esModuleInterop: true,
      moduleResolution: "node",
      baseUrl: ROOT,
      paths: { "@/*": ["src/*"] },
      skipLibCheck: true,
    },
    files: [
      path.join(ROOT, "src/lib/script-parser.ts"),
      path.join(ROOT, "src/lib/script-fixer.ts"),
      path.join(ROOT, "src/lib/rl-engine.ts"),
    ],
  }),
  "utf8"
);
execFileSync("npx", ["tsc", "-p", "/tmp/sp-check/tsconfig.json"], { cwd: ROOT, stdio: "pipe" });

const sp = await import("/tmp/sp-check/out/lib/script-parser.js");
assert.equal(sp.isStructuredScript(projRaw.ideaOrScript), true);

const parsed = sp.parseStructuredScript(projRaw.ideaOrScript, "hook_story", [], []);
assert.equal(parsed.scenes.length, 6, "Expected 6 parsed scenes");
assert.equal(parsed.targetDurationSec, 60);
assert.deepEqual(
  parsed.scenes.map((s) => s.durationSec),
  [7, 8, 10, 11, 12, 12],
  "Expected inline header ranges (0-7 sec .. 48-60 sec) parsed cleanly"
);

for (const sc of parsed.scenes) {
  assert.ok(!/visual:/i.test(sc.voiceoverText), `Voiceover leaked Visual directive in S${sc.index + 1}`);
  assert.ok(!/end\s+with\s+text/i.test(sc.voiceoverText), `Voiceover leaked End with text in S${sc.index + 1}`);
  assert.ok(!/production\s+instructions/i.test(sc.voiceoverText), `Voiceover leaked Production Instructions in S${sc.index + 1}`);
  assert.ok(sc.animationNotes && sc.animationNotes.length >= 1, `Expected Visual shots in S${sc.index + 1}`);
}

assert.equal(
  parsed.scenes[5].headlineText,
  "WE ARE MORE DEPENDENT ON THE SUN THAN WE THINK."
);
assert.equal(
  parsed.scenes[5].endScreenText,
  "WE ARE MORE DEPENDENT ON THE SUN THAN WE THINK."
);
assert.ok(parsed.editingRules.length >= 5, "Expected Production Instructions parsed into editingRules");
assert.ok(
  parsed.scenes[5].searchKeywords.includes("space") ||
    parsed.scenes[5].searchKeywords.includes("star") ||
    parsed.scenes[5].searchKeywords.includes("earth"),
  `Expected Scene 6 keywords grounded in Visual prompt, got: ${parsed.scenes[5].searchKeywords}`
);

// Verify script-fixer on exact memory.json rule comment + exact leaked Scene 6 voiceover from proj-my4749z0
const sf = await import("/tmp/sp-check/out/lib/script-fixer.js");
const dirtyScene6 = projRaw.scenes[5];
const memRaw = JSON.parse(fs.readFileSync(path.join(ROOT, "data/memory.json"), "utf8"));
const targetRuleComment = memRaw.rules[0]?.sourceComment || "dont say end with text it was ainstruction not a part of script";
const fixRes = sf.applyVoiceoverFeedbackFix(dirtyScene6, targetRuleComment, ["does_not_match_narration"]);
assert.equal(fixRes.shouldFixVoiceover, true);
assert.equal(fixRes.changed, true);
assert.ok(!/visual:|end with text/i.test(fixRes.voiceoverText), `Fixed voiceover must strip Visual/End-with-text, got: ${fixRes.voiceoverText}`);
assert.equal(fixRes.extractedEndText, "WE ARE MORE DEPENDENT ON THE SUN THAN WE THINK.");

console.log("[2/2] TypeScript structured script-parser + feedback-fixer assertions PASSED cleanly.");
