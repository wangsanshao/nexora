/**
 * Waits for the first Turn of a session to finish.
 *
 * `view()` reads the Thread and throws while the actor is committing, so a
 * poll that calls it must tolerate that and look again. Before the Turn exists
 * the status is `idle`, which is not "finished", so a Turn that has been
 * requested but not yet created is not mistaken for a completed one.
 */
export async function waitForFirstTurn(
  session: { view(): { readonly running: boolean; readonly status: string } },
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const view = session.view();
      if (!view.running && view.status !== "idle") return view.status;
    } catch {
      // The actor is mid-commit; look again.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the Turn did not finish");
}
