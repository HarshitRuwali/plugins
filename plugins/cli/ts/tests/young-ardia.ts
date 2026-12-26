import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, constants, copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { once } from "node:events";
import path from "node:path";
import { BUILT_LIBC } from "./libc-loaded.ts";

export function ardiaBinary(root: string): string {
  const binary = process.platform === "darwin" ? path.join(root, "Ardia.app", "Contents", "MacOS", "Ardia") : path.join(root, "lib", "ardia", "ardia");
  mkdirSync(path.dirname(binary), { recursive: true });
  copyFileSync(process.execPath, binary, constants.COPYFILE_FICLONE);
  chmodSync(binary, 0o755);
  return binary;
}

export async function retitledArdia(root: string, lock?: string, args: readonly string[] = []): Promise<ChildProcess> {
  const hold = lock === undefined ? "" : `while (!require("node:fs").existsSync(${JSON.stringify(`${lock}.go`)})) Bun.sleepSync(10); const libc = { exports: {} }; process.dlopen(libc, ${JSON.stringify(BUILT_LIBC)}); libc.exports.lock(require("node:fs").openSync(${JSON.stringify(lock)}, "w"), true, false);`;
  const script = `${hold} setTimeout(() => {}, 60000)`;
  const browser = spawn(ardiaBinary(root), ["-e", script, "--", ...args], { stdio: "ignore", env: {} });
  await once(browser, "spawn");
  while (readFileSync(`/proc/${browser.pid}/cmdline`, "utf8") === "") await new Promise((settle) => setTimeout(settle, 1));
  return browser;
}

export async function youngArdia(root: string, dataDir: string | null): Promise<ChildProcess> {
  const binary = ardiaBinary(root);
  const named = dataDir === null ? [] : ["--", "--data-dir", dataDir];
  const browser = spawn(binary, ["-e", "setTimeout(() => {}, 60000)", ...named], { stdio: "ignore", env: { PATH: process.env.PATH } });
  await once(browser, "spawn");
  return browser;
}
