import { shield } from "../cdp/cancel.ts";
import type { State } from "../state/state.ts";
import * as temptabs from "../state/temptabs.ts";

export type Opening = { activate: boolean; created?: (targetId: string) => void; closed?: (targetId: string) => void };

export async function openingTab<T>(state: State, opening: Opening, open: (created: (targetId: string) => void) => Promise<T>): Promise<T> {
  await state.connect();
  let goBack = () => {};
  let made: string | null = null;
  try {
    const value = await open((targetId) => {
      made = targetId;
      goBack = wayBack(state, targetId);
      opening.created?.(targetId);
      state.tabOpening(targetId);
    });
    if (made !== null) state.tabOpened(made);
    return value;
  } catch (error) {
    const targetId = made as string | null;
    if (targetId === null) throw error;
    if (opening.activate) goBack();
    state.tabOpenFailed(targetId);
    await shield(async () => {
      const app = state.appTabs.get(targetId);
      const closed = await temptabs.closeReserved(state, targetId).then((outcome) => outcome.closed, () => false);
      if (closed) {
        state.dropRecorded(app);
        state.forgetTarget(targetId);
        opening.closed?.(targetId);
      } else {
        temptabs.mustClose(state, targetId, true);
      }
    });
    throw error;
  }
}

function wayBack(state: State, made: string): () => void {
  const { current, pinnedTarget, lostTab } = state;
  const lost = current === null ? null : state.asLost(current);
  return () => {
    const lostMeanwhile = state.lostTab !== null && state.lostTab !== lostTab && state.lostTab.target !== made;
    if (state.current !== made && (state.current !== null || lostMeanwhile)) return;
    const gone = current !== null && !state.pinTab && !state.targetInfos.has(current);
    state.backTo(gone ? null : current);
    state.lostTab = gone ? lost : lostTab;
    if (state.pinTab && (state.pinnedTarget === made || state.pinnedTarget === null)) state.pinnedTarget = pinnedTarget;
  };
}
