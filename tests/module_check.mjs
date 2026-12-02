// background.js runs as an ES module: one syntax error there silently disables
// the whole extension, so every script is checked under module rules.
import {spawnSync} from "node:child_process";
import {copyFileSync, mkdtempSync, readdirSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, relative} from "node:path";
import {fileURLToPath} from "node:url";

const root = fileURLToPath(new URL("../extension/", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "shiliu-check-"));
const scripts = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { if (name !== "vendor") walk(path); }
    else if (name.endsWith(".js")) scripts.push(path);
  }
})(root);
let failed = 0;
try {
  for (const script of scripts.sort()) {
    const copy = join(work, "check.mjs");
    copyFileSync(script, copy);
    const result = spawnSync(process.execPath, ["--check", copy], {encoding: "utf8"});
    const name = relative(root, script).replaceAll("\\", "/");
    if (result.status === 0) console.log("ok   " + name);
    else { failed++; console.log("FAIL " + name + "\n" + result.stderr); }
  }
} finally {
  rmSync(work, {recursive: true, force: true});
}
console.log(`${scripts.length - failed}/${scripts.length} scripts parse as modules`);
process.exit(failed ? 1 : 0);
