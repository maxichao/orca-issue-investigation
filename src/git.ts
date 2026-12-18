// Live local Git status inspection, local branch scanning, and safe branch checkout
// with timeout, concurrency limit, and graceful degradation.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { GitRepoStatus } from './protocol'

export type GitExecResult = {
  stdout: string
  stderr: string
}

export type GitExecFn = (
  args: readonly string[],
  cwd: string,
  timeoutMs: number
) => Promise<GitExecResult>

export type GitInspectOptions = {
  timeoutMs?: number
  concurrency?: number
  execGit?: GitExecFn
  pathExists?: (path: string) => boolean
}

export type GitTarget = {
  id: string
  path: string
  hostId: string | null
}

export type ScannedLocalBranch = {
  branch: string
  lastCommitAt: number | null
}

export type SafeCheckoutResult =
  | { ok: true }
  | {
      ok: false
      reason: 'invalid_branch' | 'missing_path' | 'branch_not_found' | 'dirty' | 'git_error'
      dirtyCount?: number
      message: string
    }

const DEFAULT_TIMEOUT_MS = 2500
const DEFAULT_CONCURRENCY = 6

export function defaultExecGit(
  args: readonly string[],
  cwd: string,
  timeoutMs: number
): Promise<GitExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error)
          return
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      }
    )
  })
}

/** Counts modified, staged, and untracked entries from `git status --porcelain`. */
export function parsePorcelainDirtyCount(stdout: string): number {
  if (!stdout) return 0
  let count = 0
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim().length > 0) {
      count += 1
    }
  }
  return count
}

/**
 * Parses `git rev-list --left-right --count @{u}...HEAD`.
 * Left count is commits in upstream not in HEAD (behind);
 * right count is commits in HEAD not in upstream (ahead).
 */
export function parseAheadBehind(stdout: string): { ahead: number; behind: number } | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  const parts = trimmed.split(/\s+/)
  if (parts.length < 2) return null
  const behind = Number.parseInt(parts[0], 10)
  const ahead = Number.parseInt(parts[1], 10)
  if (!Number.isFinite(behind) || !Number.isFinite(ahead) || behind < 0 || ahead < 0) {
    return null
  }
  return { ahead, behind }
}

/**
 * Parses `git for-each-ref --format=%(refname:short)%09%(committerdate:unix) refs/heads`.
 */
export function parseLocalBranches(stdout: string): ScannedLocalBranch[] {
  if (!stdout) return []
  const seen = new Set<string>()
  const branches: ScannedLocalBranch[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue
    const tabIdx = rawLine.lastIndexOf('\t')
    const rawBranch = (tabIdx >= 0 ? rawLine.slice(0, tabIdx) : rawLine)
      .trim()
      .replace(/^refs\/heads\//i, '')
    if (!rawBranch || seen.has(rawBranch)) continue
    seen.add(rawBranch)

    let lastCommitAt: number | null = null
    if (tabIdx >= 0) {
      const tsStr = rawLine.slice(tabIdx + 1).trim()
      const unixSec = Number.parseInt(tsStr, 10)
      if (Number.isFinite(unixSec) && unixSec > 0) {
        lastCommitAt = unixSec * 1000
      }
    }
    branches.push({ branch: rawBranch, lastCommitAt })
  }
  return branches
}

export function isLocalHost(hostId: string | null | undefined): boolean {
  return hostId === null || hostId === undefined || hostId === '' || hostId === 'local'
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.split(/\r?\n/)[0] || 'git error'
  }
  return String(error || 'git error')
}

async function runBoundedPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return
  const limit = Math.max(1, Math.min(concurrency, items.length))
  let nextIndex = 0

  async function loop(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex
      nextIndex += 1
      await worker(items[idx])
    }
  }

  const workers: Promise<void>[] = []
  for (let i = 0; i < limit; i += 1) {
    workers.push(loop())
  }
  await Promise.all(workers)
}

export async function getWorkspaceGitStatus(
  cwd: string,
  options: GitInspectOptions = {}
): Promise<GitRepoStatus | null> {
  const pathExists = options.pathExists ?? existsSync
  if (!cwd || !pathExists(cwd)) {
    return null
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const execGit = options.execGit ?? defaultExecGit

  let dirtyCount = 0
  try {
    const statusResult = await execGit(['status', '--porcelain'], cwd, timeoutMs)
    dirtyCount = parsePorcelainDirtyCount(statusResult.stdout)
  } catch (error) {
    return {
      dirtyCount: 0,
      ahead: null,
      behind: null,
      error: formatErrorMessage(error)
    }
  }

  let ahead: number | null = null
  let behind: number | null = null
  try {
    const revResult = await execGit(
      ['rev-list', '--left-right', '--count', '@{u}...HEAD'],
      cwd,
      timeoutMs
    )
    const parsed = parseAheadBehind(revResult.stdout)
    if (parsed) {
      ahead = parsed.ahead
      behind = parsed.behind
    }
  } catch {
    // Gracefully leave ahead/behind as null when no upstream tracking branch is configured.
  }

  return {
    dirtyCount,
    ahead,
    behind,
    error: null
  }
}

/** Collects Git status across multiple local targets with bounded concurrency. */
export async function collectGitStatuses(
  targets: readonly GitTarget[],
  options: GitInspectOptions = {}
): Promise<Record<string, GitRepoStatus | null>> {
  const results: Record<string, GitRepoStatus | null> = {}
  const localTargets = targets.filter((t) => isLocalHost(t.hostId))
  for (const target of targets) {
    if (!isLocalHost(target.hostId)) {
      results[target.id] = null
    }
  }
  if (localTargets.length === 0) {
    return results
  }

  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY)
  await runBoundedPool(localTargets, concurrency, async (target) => {
    try {
      results[target.id] = await getWorkspaceGitStatus(target.path, options)
    } catch (error) {
      results[target.id] = {
        dirtyCount: 0,
        ahead: null,
        behind: null,
        error: formatErrorMessage(error)
      }
    }
  })
  return results
}

/** Lists local Git branches (`refs/heads`) in one repository, degrading gracefully on errors. */
export async function listLocalBranches(
  cwd: string,
  options: GitInspectOptions = {}
): Promise<ScannedLocalBranch[]> {
  const pathExists = options.pathExists ?? existsSync
  if (!cwd || !pathExists(cwd)) {
    return []
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const execGit = options.execGit ?? defaultExecGit

  try {
    const result = await execGit(
      ['for-each-ref', '--format=%(refname:short)%09%(committerdate:unix)', 'refs/heads'],
      cwd,
      timeoutMs
    )
    return parseLocalBranches(result.stdout)
  } catch {
    return []
  }
}

/** Scans local Git branches across multiple local repositories with bounded concurrency. */
export async function collectLocalBranches(
  targets: readonly GitTarget[],
  options: GitInspectOptions = {}
): Promise<Record<string, ScannedLocalBranch[]>> {
  const results: Record<string, ScannedLocalBranch[]> = {}
  const localTargets = targets.filter((t) => isLocalHost(t.hostId))
  for (const target of targets) {
    if (!isLocalHost(target.hostId)) {
      results[target.id] = []
    }
  }
  if (localTargets.length === 0) {
    return results
  }

  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY)
  await runBoundedPool(localTargets, concurrency, async (target) => {
    try {
      results[target.id] = await listLocalBranches(target.path, options)
    } catch {
      results[target.id] = []
    }
  })
  return results
}

/**
 * Safely checks out a verified local branch in `cwd` after ensuring the working tree is clean.
 * Uses strictly parameterized git arguments (no shell interpolation).
 */
export async function safeCheckoutBranch(
  cwd: string,
  rawBranch: string,
  options: GitInspectOptions = {}
): Promise<SafeCheckoutResult> {
  const branch = rawBranch.trim().replace(/^refs\/heads\//i, '')
  if (!branch || branch.startsWith('-')) {
    return {
      ok: false,
      reason: 'invalid_branch',
      message: '无效的本地分支名称'
    }
  }

  const pathExists = options.pathExists ?? existsSync
  if (!cwd || !pathExists(cwd)) {
    return {
      ok: false,
      reason: 'missing_path',
      message: '仓库主目录不存在，无法切换分支'
    }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const execGit = options.execGit ?? defaultExecGit

  // 1. Check working tree cleanliness first so we never disturb uncommitted work.
  let dirtyCount = 0
  try {
    const statusResult = await execGit(['status', '--porcelain'], cwd, timeoutMs)
    dirtyCount = parsePorcelainDirtyCount(statusResult.stdout)
  } catch (error) {
    return {
      ok: false,
      reason: 'git_error',
      message: `检查仓库状态失败：${formatErrorMessage(error)}`
    }
  }

  if (dirtyCount > 0) {
    return {
      ok: false,
      reason: 'dirty',
      dirtyCount,
      message: `仓库主目录有 ${dirtyCount} 个未提交改动，已取消切换以防冲突；请先提交/暂存，或改用「建 Worktree」`
    }
  }

  // 2. Verify branch exists in refs/heads before checking out.
  try {
    await execGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], cwd, timeoutMs)
  } catch {
    return {
      ok: false,
      reason: 'branch_not_found',
      message: `本地分支「${branch}」不存在或已被删除`
    }
  }

  // 3. Execute safe parameterized git checkout.
  try {
    await execGit(['checkout', branch], cwd, timeoutMs)
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      reason: 'git_error',
      message: `切换分支失败：${formatErrorMessage(error)}`
    }
  }
}
