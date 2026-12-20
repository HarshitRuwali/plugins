import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, constants, copyFileSync, mkdirSync } from "node:fs";
import { once } from "node:events";
import path from "node:path";

export async function youngArdia(root: string, dataDir: string | null): Promise<ChildProcess> {
  const binary = process.platform === "darwin" ? path.join(root, "Ardia.app", "Contents", "MacOS", "Ardia") : path.join(root, "lib", "ardia", "chrome");
  mkdirSync(path.dirname(binary), { recursive: true });
  copyFileSync(process.execPath, binary, constants.COPYFILE_FICLONE);
  chmodSync(binary, 0o755);
  const named = dataDir === null ? [] : ["--", "--data-dir", dataDir];
  const browser = spawn(binary, ["-e", "setTimeout(() => {}, 60000)", ...named], { stdio: "ignore", env: { PATH: process.env.PATH } });
  await once(browser, "spawn");
  return browser;
}
