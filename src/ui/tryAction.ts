import { alertDialog } from "../dialogs";

// Runs something the person just asked for (a save, a removal...) and tells them
// plainly if it didn't go through -- with weak signal at the courts, a tap that
// silently does nothing is worse than an error. `failed` says what didn't happen,
// e.g. "The score wasn't saved."; the reason is added after it. Returns whether it
// worked.
export async function tryAction(run: () => Promise<unknown>, failed: string): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (err) {
    await alertDialog(err instanceof Error && err.message ? `${failed} ${err.message}` : failed);
    return false;
  }
}
