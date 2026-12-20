import { type BrowserSeen } from "../src/browser-process.ts";
import { STARTUP_GRACE } from "../src/startup.ts";

export const SEEN_VARIANTS: readonly BrowserSeen[] = [{ running: false }, { running: true, uptime: null }, { running: true, uptime: 0 }, { running: true, uptime: STARTUP_GRACE }];
