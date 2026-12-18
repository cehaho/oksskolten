import cron, { type ScheduledTask } from 'node-cron'

/**
 * How late a due time may still run. node-cron allows about one second: a job
 * whose due second passes while the event loop is blocked is dropped. The
 * default schedules share second :00 and the score recalculation blocks the
 * loop, so the jobs due in the same second were skipped.
 */
export const MISSED_EXECUTION_TOLERANCE_MS = 60_000

/**
 * Schedules a job so that a due time is not dropped while the event loop is
 * busy. A due time later than the tolerance (a long block, a suspended host)
 * is still skipped, and of several due times missed in one block only the
 * latest runs, so a recovering process does not fire a burst.
 */
export function scheduleJob(
  expression: string,
  job: () => unknown,
  toleranceMs: number = MISSED_EXECUTION_TOLERANCE_MS,
): ScheduledTask {
  return cron.schedule(expression, () => job(), { missedExecutionTolerance: toleranceMs })
}
