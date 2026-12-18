/** Shared child-process lifecycle helpers for the throwaway verification scripts. */
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'

export function killProcessTree(childOrPid) {
  const pid = typeof childOrPid === 'number' ? childOrPid : childOrPid?.pid
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true,
    })
    return
  }
  try { process.kill(-pid, 'SIGTERM') } catch { /* group may be gone */ }
  try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
}

function exited(child) {
  return child === undefined || child === null
    || child.exitCode !== null || child.signalCode !== null
}

export async function waitForExit(child, timeoutMs = 10_000) {
  if (exited(child)) return true
  let timer
  try {
    await Promise.race([
      once(child, 'exit'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`child ${child.pid} did not exit within ${timeoutMs}ms`)), timeoutMs)
        timer.unref?.()
      }),
    ])
    return true
  } catch {
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Terminate the child's process tree/group and wait for its exit event. Never
 * assume a fixed sleep is enough before reusing the same profile.
 */
export async function stopChild(child, options = {}) {
  if (exited(child)) return true
  const graceMs = options.graceMs ?? 1_500
  const killTimeoutMs = options.killTimeoutMs ?? 10_000
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true,
    })
    if (await waitForExit(child, killTimeoutMs)) return true
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true,
    })
    return waitForExit(child, killTimeoutMs)
  }
  try { process.kill(-child.pid, 'SIGTERM') } catch { /* group may not exist */ }
  try { child.kill('SIGTERM') } catch { /* already gone */ }
  if (await waitForExit(child, graceMs)) return true
  try { process.kill(-child.pid, 'SIGKILL') } catch { /* group may not exist */ }
  try { child.kill('SIGKILL') } catch { /* already gone */ }
  return waitForExit(child, killTimeoutMs)
}

/** Kill descendants left by a timed-out spawnSync call. */
export function killTimedOutSync(result) {
  if (result?.error?.code === 'ETIMEDOUT' && Number.isSafeInteger(result.pid)) {
    killProcessTree(result.pid)
  }
}
