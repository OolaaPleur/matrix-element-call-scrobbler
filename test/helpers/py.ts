// Runs snippets with the Python bot's own interpreter and modules (read only: no bytecode, no data/),
// to prove the TypeScript port gives the same answers. Tests skip when the Python checkout isn't there.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PY_DIR = process.env["SCROBBLER_PY_DIR"] ?? join(homedir(), "scripts", "e2ee-element-bots", "matrix-element-call-scrobbler");
export const PY_BIN = join(PY_DIR, ".venv", "bin", "python");
export const HAVE_PY = existsSync(PY_BIN);

/** Run `code` (with PY_DIR on sys.path) and parse its stdout as JSON. */
export function py(code: string, stdin = ""): unknown {
  const r = spawnSync(PY_BIN, ["-c", `import sys, json\nsys.path.insert(0, ${JSON.stringify(PY_DIR)})\n${code}`], {
    input: stdin, encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: "" },
  });
  if (r.status !== 0) throw new Error(`python failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

export const FIXTURES = process.env["SCROBBLER_FIXTURES"] ?? join(homedir(), "foss-prep", "navi-ts", "fixtures", "scrobbler");
