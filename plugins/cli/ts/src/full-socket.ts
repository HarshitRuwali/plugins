import { codeOf } from "./paths.ts";

export const SOCKET_FULL = "Too many programs are connected to Ardia; close one, such as another agent's browse session, and try again";
export const FULL_RETRY_MS = 100;
export const FULL_WAIT_MS = 2000;
const HUNG_UP = new Set(["ECONNRESET", "EPIPE", "ENOTCONN"]);

export function hungUp(error: unknown): boolean {
  return HUNG_UP.has(codeOf(error) ?? "");
}

export function saysFull(text: string): boolean {
  return /^Too many programs/u.test(text);
}

export async function onceThereIsRoom<T>(attempt: () => Promise<T>, full: (error: unknown) => boolean): Promise<T> {
  const giveUp = performance.now() + FULL_WAIT_MS;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (!full(error) || performance.now() + FULL_RETRY_MS >= giveUp) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, FULL_RETRY_MS));
  }
}
