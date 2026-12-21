import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, constants, copyFileSync, mkdirSync } from "node:fs";
import { once } from "node:events";
import path from "node:path";

export function ardiaBinary(root: string): string {
  const binary = process.platform === "darwin" ? path.join(root, "Ardia.app", "Contents", "MacOS", "Ardia") : path.join(root, "lib", "ardia", "ardia");
  mkdirSync(path.dirname(binary), { recursive: true });
  copyFileSync(process.execPath, binary, constants.COPYFILE_FICLONE);
  chmodSync(binary, 0o755);
  return binary;
}

export async function retitledArdia(root: string, lock: string | null, lockAfterMs: number, args: readonly string[] = []): Promise<ChildProcess> {
  const act = lock === null ? "process.exit(0)" : `require("node:fs").openSync(${JSON.stringify(lock)}, "w")`;
  const script = `setTimeout(() => ${act}, ${lockAfterMs}); setTimeout(() => {}, 60000)`;
  const browser = spawn(ardiaBinary(root), ["-e", script, "--", ...args], { stdio: "ignore", env: {} });
  await once(browser, "spawn");
  return browser;
}

export async function youngArdia(root: string, dataDir: string | null): Promise<ChildProcess> {
  const binary = ardiaBinary(root);
  const named = dataDir === null ? [] : ["--", "--data-dir", dataDir];
  const browser = spawn(binary, ["-e", "setTimeout(() => {}, 60000)", ...named], { stdio: "ignore", env: { PATH: process.env.PATH } });
  await once(browser, "spawn");
  return browser;
}
