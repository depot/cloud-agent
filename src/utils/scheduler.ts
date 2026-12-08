import {isPermanentFlyApiError, reportError} from './errors'

const inProgressTasks = new Set<string>()
const completedTasks = new Set<string>()

const FAILURE_BACKOFF_BASE_MS = 5 * 1000
const FAILURE_BACKOFF_MAX_MS = 5 * 60 * 1000
const REJECTED_RETRY_INTERVAL_MS = 60 * 60 * 1000
const failedTasks = new Map<string, {attempts: number; retryAt: number}>()

/**
 * Schedule an update to run, ensuring that only one update is running at a time.
 */
export async function scheduleTask(key: string, task: () => Promise<void>) {
  if (inProgressTasks.has(key) || completedTasks.has(key)) {
    console.log(`Skipping ${key} because it is already in progress or completed`)
    return
  }

  const failed = failedTasks.get(key)
  if (failed && failed.retryAt > Date.now()) {
    return
  }

  const start = new Date()

  try {
    inProgressTasks.add(key)
    console.log(`Accepted ${key}, starting task`)
    const result = await task()
    failedTasks.delete(key)
    return result
  } catch (err) {
    const attempts = (failed?.attempts ?? 0) + 1
    const rejected = isPermanentFlyApiError(err)
    const wait = rejected
      ? REJECTED_RETRY_INTERVAL_MS
      : Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_BASE_MS * 2 ** (attempts - 1))
    failedTasks.set(key, {attempts, retryAt: Date.now() + wait})
    console.log(`Retrying ${key} in ${Math.round(wait / 1000)}s after ${attempts} failed attempt(s)`)
    await reportError(err)
  } finally {
    inProgressTasks.delete(key)
    completedTasks.add(key)
    const duration = new Date().getTime() - start.getTime()
    console.log(`Task ${key} completed (${duration}ms)`)
  }
}

/**
 * Clear completed tasks, allowing them to be scheduled again.
 * This should be called at the beginning of each reconciliation loop.
 */
export function clearCompletedTasks() {
  const count = completedTasks.size
  if (count > 0) {
    console.log(`Clearing ${count} completed task(s)`)
    completedTasks.clear()
  }
}
