import { ControlFailure, dataRoot, dataTarget, interrupted, untilInterrupted } from "./control.ts";
import { controlFilePath, ControlMissing, EndpointError, type ControlRecord, readControlFile } from "./browse/endpoint.ts";
import { dirname } from "node:path";
import { envSet, expandUser, LINUX, purePath } from "./paths.ts";
import { type SeenProbe, type StartupWatch, SYSTEM_WATCH, UNSEEN, whileStarting } from "./startup.ts";

export { controlFilePath, dataRoot, EndpointError };

export function chromiumDir(root: string, linux = LINUX, named = false): string {
  return dirname(controlFilePath(root, linux, named));
}

export function explicitDataRoot(dataDir: string | undefined): string | null {
  const root = dataDir || envSet("ARDIA_DATA_DIR");
  return root ? purePath(expandUser(root)) : null;
}

function readControl(root: string, named: boolean, seen: SeenProbe): ControlRecord {
  return readControlFile(controlFilePath(root, LINUX, named), undefined, true, named ? root : undefined, seen);
}

export function controlOpen(root: string, named = false): boolean {
  try {
    readControl(root, named, UNSEEN);
    return true;
  } catch (error) {
    if (error instanceof EndpointError) return false;
    throw error;
  }
}

export function requireControl(root: string, named = false, watch: StartupWatch = SYSTEM_WATCH): Promise<ControlRecord> {
  return untilInterrupted((signal) =>
    whileStarting(
      async (seen) => {
        if (interrupted()) throw new ControlFailure({ kind: "interrupted" });
        return readControl(root, named, seen);
      },
      (error) => error instanceof ControlMissing,
      watch,
      dataTarget(named ? root : undefined),
      signal,
    ),
  );
}
