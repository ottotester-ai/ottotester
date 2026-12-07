/**
 * Reasons the server saves on a run (`errorReason`) that the run page
 * must tell apart from the rest.
 *
 * Most saved reasons belong to a run that stopped before its tests were
 * done, and the page leads them with "This run didn't finish." The
 * connection limit (`TEST_CONNECTIONS_PER_SECOND`) is different: its run
 * did finish, and was failed afterwards. Its reasons already say the run
 * failed, so the page shows them on their own. The server saves these
 * exact words and the page checks for them, so both read them from here.
 */

/** The reason saved on a run whose test code went over the limit. */
export const CONNECTION_LIMIT_REASON = "This run's test code opened new connections faster than this server allows (TEST_CONNECTIONS_PER_SECOND), so the run failed. The test results below are kept as they ran."

/** The reason saved when the run's count couldn't be read: the run may
 * have gone over, so it fails rather than pass unchecked. */
export const CONNECTION_LIMIT_UNCHECKED_REASON = "This server couldn't check whether this run's test code stayed within its connection limit (TEST_CONNECTIONS_PER_SECOND), so the run failed. The test results below are kept as they ran."

/** Whether a saved reason belongs to a run that finished its tests and
 * was failed afterwards. */
export function reasonIsForAFinishedRun(reason: string): boolean {
  return reason === CONNECTION_LIMIT_REASON || reason === CONNECTION_LIMIT_UNCHECKED_REASON
}
