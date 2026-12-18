// Cross-repo context collector and handoff prompt builder for 问题排查工作台 (local.issue-investigation).
// Aggregates local Git commits/diffs/working-tree changes and recent Orca conversation summaries
// across all repositories in a Feature Group with graceful degradation and bounded concurrency.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix, resolve, win32 } from 'node:path'
import { defaultExecGit, isLocalHost, type GitExecFn } from './git'
import type { FeatureGroup, FeatureStatus } from './protocol'

export type OrcaCliExecOptions = {
  cwd?: string | null
}

export type OrcaCliExecFn = (
  args: readonly string[],
  timeoutMs: number,
  options?: OrcaCliExecOptions
) => Promise<string>

export type ResolveOrcaCliOptions = {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  cwd?: string
  execPath?: string
  existsSync?: (path: string) => boolean
}

export type OrcaCliInvocation = {
  command: string
  prefixArgs: string[]
}

export type OrcaCliExecFileOptions = {
  cwd: string
  env: NodeJS.ProcessEnv
  timeout: number
  windowsHide: boolean
  maxBuffer: number
}

export type OrcaCliExecFileFn = (
  file: string,
  args: readonly string[],
  options: OrcaCliExecFileOptions,
  callback: (error: OrcaCliError | null, stdout: string, stderr: string) => void
) => void

export type CreateOrcaCliExecutorOptions = ResolveOrcaCliOptions & {
  tmpdir?: () => string
  execFileImpl?: OrcaCliExecFileFn
}

export type ContextRepoTarget = {
  key: string
  projectId: string | null
  projectName: string
  workspaceId: string | null
  path: string
  branch: string
  checkedOut: boolean
  hostId: string | null
}

export type RepoGitContext = {
  baseRef: string | null
  commits: string[]
  diffStat: string[]
  uncommittedFiles: string[]
  error: string | null
}

export type RepoConversationSummary = {
  agentType: string
  title: string
  prompt: string
  lastAssistantMessage: string
  updatedAt: number | null
  state: string | null
}

export type RepoContextItem = {
  target: ContextRepoTarget
  git: RepoGitContext | null
  conversations: RepoConversationSummary[]
}

export type FeatureContextSummary = {
  feature: FeatureGroup
  repos: RepoContextItem[]
  repoCount: number
  commitCount: number
  dirtyRepoCount: number
  conversationCount: number
  collectedAt: number
}

export type CollectFeatureContextOptions = {
  includeGit?: boolean
  includeConversations?: boolean
  gitTimeoutMs?: number
  cliTimeoutMs?: number
  concurrency?: number
  execGit?: GitExecFn
  execOrcaCli?: OrcaCliExecFn
  pathExists?: (path: string) => boolean
}

export type BuildPromptOptions = {
  userPrompt?: string
  contextFilePath?: string | null
  maxInlineChars?: number
  includeGit?: boolean
  includeConversations?: boolean
}

export type BuiltCrossRepoPrompt = {
  fullMarkdown: string
  inlinePrompt: string
  truncated: boolean
}

const BASE_REF_CANDIDATES = [
  'origin/release',
  'release',
  'origin/main',
  'main',
  'origin/master',
  'master'
] as const

const DEFAULT_GIT_TIMEOUT_MS = 2500
const DEFAULT_CLI_TIMEOUT_MS = 4000
const DEFAULT_CONCURRENCY = 4
const MAX_COMMITS_WITH_BASE = 12
const MAX_COMMITS_FALLBACK = 5
const MAX_DIFF_STAT_LINES = 20
const MAX_STATUS_LINES = 20
const MAX_CONVERSATIONS_PER_REPO = 3
const MAX_TITLE_CHARS = 100
const MAX_PROMPT_CHARS = 240
const MAX_ASSISTANT_CHARS = 420
export const DEFAULT_MAX_INLINE_PROMPT_CHARS = 6500
export const MAX_CHAT_CLI_PROMPT_CHARS = 4200

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stripRefsHeads(branch: string): string {
  return branch.trim().replace(/^refs\/heads\//i, '')
}

export function normalizeContextPath(filePath: string): string {
  const normalized = filePath.trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  if (process.platform === 'win32' || /^[a-zA-Z]:\//.test(normalized)) {
    return normalized.toLowerCase()
  }
  return normalized
}

export function sanitizeFeatureIdForFile(featureId: string): string {
  const cleaned = featureId
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return cleaned || 'feature'
}

export function truncateText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  if (maxChars <= 1) return collapsed.slice(0, Math.max(0, maxChars))
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`
}

function capLines(stdout: string, maxLines: number): string[] {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
  if (lines.length <= maxLines) return lines
  const keep = Math.max(1, maxLines - 1)
  return [...lines.slice(0, keep), `...（已省略其余 ${lines.length - keep} 行）`]
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.split(/\r?\n/)[0] || 'unknown error'
  }
  return String(error || 'unknown error')
}

function formatFeatureStatus(status: FeatureStatus): string {
  switch (status) {
    case 'in-progress':
      return '进行中'
    case 'testing':
      return '测试中'
    case 'merging':
      return '待合并'
    case 'archived':
      return '已归档'
  }
}

function formatTimestamp(ms: number | null): string | null {
  if (!ms || !Number.isFinite(ms)) return null
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return null
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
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

function safeProcessCwd(): string {
  try {
    return process.cwd()
  } catch {
    return ''
  }
}

function getEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (typeof env[name] === 'string') return env[name]
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && typeof value === 'string') {
      return value
    }
  }
  return undefined
}

function stripWrappingQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1)
    }
  }
  return value
}

function tokenizeCommandString(raw: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }

  if (current.length > 0) {
    tokens.push(current)
  }
  return tokens
}

function parseOrcaCliCommandOverride(
  raw: string,
  fileExists: (path: string) => boolean
): OrcaCliInvocation | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const unquoted = stripWrappingQuotes(trimmed)
  if (unquoted && fileExists(unquoted)) {
    return { command: unquoted, prefixArgs: [] }
  }

  const tokens = tokenizeCommandString(trimmed)
  if (tokens.length === 0) return null
  if (tokens.length === 1) {
    return { command: tokens[0], prefixArgs: [] }
  }

  if (!/["']/.test(trimmed) && /\.(exe|cmd|bat)$/i.test(trimmed) && !fileExists(tokens[0])) {
    return { command: trimmed, prefixArgs: [] }
  }

  return {
    command: tokens[0],
    prefixArgs: tokens.slice(1)
  }
}

/** Clones process env and strips ELECTRON_RUN_AS_NODE so spawned Orca CLI processes never boot in Node mode. */
export function buildCliEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') {
      continue
    }
    env[key] = value
  }
  return env
}

/** Resolves the Orca CLI binary and any prefix args cleanly across Windows, macOS, and Linux. */
export function resolveOrcaCliInvocation(options: ResolveOrcaCliOptions = {}): OrcaCliInvocation {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const fileExists = options.existsSync ?? existsSync

  const rawOverride = getEnvValue(env, 'ORCA_CLI_COMMAND')
  if (rawOverride) {
    const parsedOverride = parseOrcaCliCommandOverride(rawOverride, fileExists)
    if (parsedOverride) {
      return parsedOverride
    }
  }

  if (platform === 'win32') {
    const cwd = options.cwd ?? safeProcessCwd()
    const execPath = options.execPath ?? process.execPath
    const localAppData = getEnvValue(env, 'LOCALAPPDATA')?.trim()

    const candidates: string[] = []
    if (cwd) {
      candidates.push(win32.join(cwd, 'resources', 'bin', 'orca.exe'))
    }
    if (execPath) {
      candidates.push(win32.join(win32.dirname(execPath), 'resources', 'bin', 'orca.exe'))
    }
    if (localAppData) {
      candidates.push(win32.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
    }

    for (const candidate of candidates) {
      if (fileExists(candidate)) {
        return { command: candidate, prefixArgs: [] }
      }
    }

    const pathEnv = getEnvValue(env, 'PATH') ?? ''
    let fallbackAppRootCli: string | null = null
    for (const rawEntry of pathEnv.split(';')) {
      const dir = stripWrappingQuotes(rawEntry.trim())
      if (!dir) continue

      const nestedCli = win32.join(dir, 'resources', 'bin', 'orca.exe')
      if (fileExists(nestedCli)) {
        // Never select Electron's Orca.exe sitting in the app root next to resources\bin\orca.exe.
        fallbackAppRootCli ??= nestedCli
        continue
      }

      const candidate = win32.join(dir, 'orca.exe')
      if (fileExists(candidate)) {
        return { command: candidate, prefixArgs: [] }
      }
    }

    if (fallbackAppRootCli) {
      return { command: fallbackAppRootCli, prefixArgs: [] }
    }

    return { command: 'orca', prefixArgs: [] }
  }

  if (platform === 'darwin') {
    const macCandidates = [
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      '/usr/local/bin/orca',
      '/opt/homebrew/bin/orca'
    ]
    for (const candidate of macCandidates) {
      if (fileExists(candidate)) {
        return { command: candidate, prefixArgs: [] }
      }
    }
    return { command: 'orca', prefixArgs: [] }
  }

  const execPath = options.execPath ?? process.execPath
  if (execPath) {
    const linuxCandidate = posix.join(posix.dirname(execPath), 'resources', 'bin', 'orca')
    if (fileExists(linuxCandidate)) {
      return { command: linuxCandidate, prefixArgs: [] }
    }
  }

  return { command: 'orca', prefixArgs: [] }
}

/** Resolves the Orca CLI executable path safely across platforms. */
export function resolveOrcaCli(options: ResolveOrcaCliOptions = {}): string {
  return resolveOrcaCliInvocation(options).command
}

/** Picks a safe working directory for spawning Orca CLI so Windows never resolves bare `orca` to app-root `Orca.exe`. */
export function resolveSafeCliCwd(
  preferredCwd: string | null | undefined,
  options: {
    existsSync?: (path: string) => boolean
    tmpdir?: () => string
    platform?: NodeJS.Platform
  } = {}
): string {
  const fileExists = options.existsSync ?? existsSync
  const getTmpDir = options.tmpdir ?? tmpdir
  const platform = options.platform ?? process.platform
  const candidate = preferredCwd?.trim()

  if (candidate && fileExists(candidate)) {
    if (platform !== 'win32' || !fileExists(win32.join(candidate, 'resources', 'bin', 'orca.exe'))) {
      return candidate
    }
  }

  return getTmpDir()
}

export type OrcaCliError = Error & {
  code?: string | number
  killed?: boolean
  signal?: string | null
  stdout?: string
  stderr?: string
}

/** Creates an Orca CLI executor using cross-platform binary resolution, safe cwd, and cleaned env. */
export function createOrcaCliExecutor(config: CreateOrcaCliExecutorOptions = {}): OrcaCliExecFn {
  const runExecFile: OrcaCliExecFileFn =
    config.execFileImpl ??
    ((file, args, options, callback) => {
      execFile(file, [...args], options, (error, stdout, stderr) => {
        callback(error as OrcaCliError | null, String(stdout ?? ''), String(stderr ?? ''))
      })
    })

  return (args: readonly string[], timeoutMs: number, execOptions?: OrcaCliExecOptions) => {
    const invocation = resolveOrcaCliInvocation(config)
    const env = buildCliEnv(config.env ?? process.env)
    const cwd = resolveSafeCliCwd(execOptions?.cwd, {
      existsSync: config.existsSync,
      tmpdir: config.tmpdir,
      platform: config.platform
    })
    const fullArgs = [...invocation.prefixArgs, ...args]

    return new Promise((resolve, reject) => {
      runExecFile(
        invocation.command,
        fullArgs,
        {
          cwd,
          env,
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024
        },
        (error, stdout, stderr) => {
          if (error) {
            const cliError = error as OrcaCliError
            cliError.stdout = String(stdout ?? '')
            cliError.stderr = String(stderr ?? '')
            reject(cliError)
            return
          }
          resolve(String(stdout ?? ''))
        }
      )
    })
  }
}

export function defaultExecOrcaCli(
  args: readonly string[],
  timeoutMs: number,
  options?: OrcaCliExecOptions
): Promise<string> {
  return createOrcaCliExecutor()(args, timeoutMs, options)
}

async function detectBaseRef(
  cwd: string,
  branchRef: string,
  execGit: GitExecFn,
  timeoutMs: number
): Promise<string | null> {
  const normalizedBranch = stripRefsHeads(branchRef)
  for (const candidate of BASE_REF_CANDIDATES) {
    if (
      candidate === normalizedBranch ||
      candidate === `origin/${normalizedBranch}` ||
      `origin/${candidate}` === normalizedBranch
    ) {
      continue
    }
    try {
      await execGit(['rev-parse', '--verify', '--quiet', candidate], cwd, timeoutMs)
      return candidate
    } catch {
      // Try next base candidate.
    }
  }
  return null
}

/** Collects Git commits, diff stat, and uncommitted files for a single repository target. */
export async function collectRepoGitContext(
  target: ContextRepoTarget,
  options: {
    gitTimeoutMs?: number
    execGit?: GitExecFn
    pathExists?: (path: string) => boolean
  } = {}
): Promise<RepoGitContext> {
  if (!isLocalHost(target.hostId)) {
    return {
      baseRef: null,
      commits: [],
      diffStat: [],
      uncommittedFiles: [],
      error: '远程工作区跳过本地 Git 扫描'
    }
  }

  const pathExists = options.pathExists ?? existsSync
  if (!target.path || !pathExists(target.path)) {
    return {
      baseRef: null,
      commits: [],
      diffStat: [],
      uncommittedFiles: [],
      error: '本地路径不存在'
    }
  }

  const timeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const execGit = options.execGit ?? defaultExecGit
  const cleanedBranch = stripRefsHeads(target.branch)
  if (cleanedBranch.startsWith('-')) {
    return {
      baseRef: null,
      commits: [],
      diffStat: [],
      uncommittedFiles: [],
      error: '无效的分支名称'
    }
  }

  const branchRef = cleanedBranch || (target.checkedOut ? 'HEAD' : '')
  if (!branchRef) {
    return {
      baseRef: null,
      commits: [],
      diffStat: [],
      uncommittedFiles: [],
      error: '未指定有效分支'
    }
  }

  // Verify branch ref exists (for checked-out repos, fall back to HEAD if needed).
  let effectiveBranch = branchRef
  try {
    await execGit(['rev-parse', '--verify', '--quiet', effectiveBranch], target.path, timeoutMs)
  } catch {
    if (target.checkedOut && effectiveBranch !== 'HEAD') {
      try {
        await execGit(['rev-parse', '--verify', '--quiet', 'HEAD'], target.path, timeoutMs)
        effectiveBranch = 'HEAD'
      } catch (error) {
        return {
          baseRef: null,
          commits: [],
          diffStat: [],
          uncommittedFiles: [],
          error: formatErrorMessage(error)
        }
      }
    } else {
      return {
        baseRef: null,
        commits: [],
        diffStat: [],
        uncommittedFiles: [],
        error: `本地分支 ${effectiveBranch} 不存在`
      }
    }
  }

  const baseRef = await detectBaseRef(target.path, effectiveBranch, execGit, timeoutMs)

  let commits: string[] = []
  try {
    const logArgs = baseRef
      ? ['log', `${baseRef}..${effectiveBranch}`, '--oneline', '-n', String(MAX_COMMITS_WITH_BASE)]
      : ['log', effectiveBranch, '--oneline', '-n', String(MAX_COMMITS_FALLBACK)]
    const logRes = await execGit(logArgs, target.path, timeoutMs)
    commits = logRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  } catch {
    // Fallback to recent commits on the branch itself if range log fails.
    if (baseRef) {
      try {
        const fallbackRes = await execGit(
          ['log', effectiveBranch, '--oneline', '-n', String(MAX_COMMITS_FALLBACK)],
          target.path,
          timeoutMs
        )
        commits = fallbackRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
      } catch {
        commits = []
      }
    }
  }

  let diffStat: string[] = []
  if (baseRef) {
    try {
      const diffRes = await execGit(
        ['diff', '--stat', `${baseRef}...${effectiveBranch}`],
        target.path,
        timeoutMs
      )
      diffStat = capLines(diffRes.stdout, MAX_DIFF_STAT_LINES)
    } catch {
      diffStat = []
    }
  }

  let uncommittedFiles: string[] = []
  if (target.checkedOut) {
    try {
      const statusRes = await execGit(['status', '--short'], target.path, timeoutMs)
      uncommittedFiles = capLines(statusRes.stdout, MAX_STATUS_LINES)
    } catch {
      uncommittedFiles = []
    }
  }

  return {
    baseRef,
    commits,
    diffStat,
    uncommittedFiles,
    error: null
  }
}

type ParsedWorktreePsEntry = {
  worktreeId: string | null
  path: string | null
  branch: string | null
  agents: RepoConversationSummary[]
}

/** Parses `orca worktree ps --json` output cleanly, returning `[]` on any malformed payload. */
export function parseOrcaWorktreePsJson(rawOutput: string): ParsedWorktreePsEntry[] {
  const trimmed = rawOutput.trim()
  if (!trimmed) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  if (!isRecord(parsed)) return []

  const worktreesRaw = isRecord(parsed.result)
    ? parsed.result.worktrees
    : parsed.worktrees
  if (!Array.isArray(worktreesRaw)) return []

  const entries: ParsedWorktreePsEntry[] = []
  for (const item of worktreesRaw) {
    if (!isRecord(item)) continue
    const worktreeId =
      typeof item.worktreeId === 'string' && item.worktreeId.trim() ? item.worktreeId.trim() : null
    const path = typeof item.path === 'string' && item.path.trim() ? item.path.trim() : null
    const branch =
      typeof item.branch === 'string' && item.branch.trim() ? stripRefsHeads(item.branch) : null

    const rawAgents = Array.isArray(item.agents) ? item.agents : []
    const agents: RepoConversationSummary[] = []
    for (const rawAgent of rawAgents) {
      if (!isRecord(rawAgent)) continue
      const rawPrompt = typeof rawAgent.prompt === 'string' ? rawAgent.prompt.trim() : ''
      const rawLastMsg =
        typeof rawAgent.lastAssistantMessage === 'string'
          ? rawAgent.lastAssistantMessage.trim()
          : ''
      if (!rawPrompt && !rawLastMsg) continue

      const agentType =
        typeof rawAgent.agentType === 'string' && rawAgent.agentType.trim()
          ? rawAgent.agentType.trim()
          : 'agent'
      const rawTitle =
        (typeof rawAgent.conversationName === 'string' && rawAgent.conversationName.trim()) ||
        (typeof rawAgent.taskTitle === 'string' && rawAgent.taskTitle.trim()) ||
        (typeof rawAgent.displayName === 'string' && rawAgent.displayName.trim()) ||
        ''
      const updatedAt =
        typeof rawAgent.updatedAt === 'number' && Number.isFinite(rawAgent.updatedAt)
          ? rawAgent.updatedAt
          : typeof rawAgent.stateStartedAt === 'number' && Number.isFinite(rawAgent.stateStartedAt)
            ? rawAgent.stateStartedAt
            : null
      const state =
        typeof rawAgent.state === 'string' && rawAgent.state.trim() ? rawAgent.state.trim() : null

      agents.push({
        agentType,
        title: rawTitle ? truncateText(rawTitle, MAX_TITLE_CHARS) : '',
        prompt: rawPrompt ? truncateText(rawPrompt, MAX_PROMPT_CHARS) : '',
        lastAssistantMessage: rawLastMsg ? truncateText(rawLastMsg, MAX_ASSISTANT_CHARS) : '',
        updatedAt,
        state
      })
    }

    agents.sort((a, b) => (b.updatedAt ?? -1) - (a.updatedAt ?? -1))

    entries.push({
      worktreeId,
      path,
      branch,
      agents
    })
  }
  return entries
}

/** Queries Orca CLI for recent worktree conversations and matches them to feature repo targets. */
export async function collectOrcaConversations(
  targets: readonly ContextRepoTarget[],
  options: {
    cliTimeoutMs?: number
    execOrcaCli?: OrcaCliExecFn
  } = {}
): Promise<Map<string, RepoConversationSummary[]>> {
  const result = new Map<string, RepoConversationSummary[]>()
  for (const target of targets) {
    result.set(target.key, [])
  }
  if (targets.length === 0) return result

  const execCli = options.execOrcaCli ?? defaultExecOrcaCli
  const timeoutMs = options.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS

  let entries: ParsedWorktreePsEntry[] = []
  try {
    const raw = await execCli(
      ['worktree', 'ps', '--since', '14d', '--limit', '200', '--json'],
      timeoutMs
    )
    entries = parseOrcaWorktreePsJson(raw)
  } catch {
    // Graceful degradation: never fail context collection when Orca CLI is unavailable.
    return result
  }

  if (entries.length === 0) return result

  for (const target of targets) {
    const targetPath = target.path ? normalizeContextPath(target.path) : ''
    const targetBranch = stripRefsHeads(target.branch)
    const matchedAgents: RepoConversationSummary[] = []
    const seenSignature = new Set<string>()

    for (const entry of entries) {
      const idMatch = Boolean(target.workspaceId && entry.worktreeId === target.workspaceId)
      const pathMatch = Boolean(
        targetPath && entry.path && normalizeContextPath(entry.path) === targetPath
      )
      if (!idMatch && !pathMatch) continue

      // For un-checked-out branch refs, avoid pulling conversations from a different branch
      // checked out in the main repository directory.
      if (!target.checkedOut && !idMatch && entry.branch && targetBranch && entry.branch !== targetBranch) {
        continue
      }

      for (const agent of entry.agents) {
        const sig = `${agent.agentType}|${agent.title}|${agent.updatedAt ?? ''}|${agent.prompt.slice(0, 40)}`
        if (seenSignature.has(sig)) continue
        seenSignature.add(sig)
        matchedAgents.push(agent)
      }
    }

    matchedAgents.sort((a, b) => (b.updatedAt ?? -1) - (a.updatedAt ?? -1))
    result.set(target.key, matchedAgents.slice(0, MAX_CONVERSATIONS_PER_REPO))
  }

  return result
}

/** Collects Git and Orca conversation context across all repositories in a feature. */
export async function collectFeatureContext(
  feature: FeatureGroup,
  targets: readonly ContextRepoTarget[],
  options: CollectFeatureContextOptions = {}
): Promise<FeatureContextSummary> {
  const includeGit = options.includeGit ?? true
  const includeConversations = options.includeConversations ?? true
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY)

  const gitByKey = new Map<string, RepoGitContext | null>()
  for (const target of targets) {
    gitByKey.set(target.key, null)
  }

  const [_, conversationsByKey] = await Promise.all([
    includeGit
      ? runBoundedPool(targets, concurrency, async (target) => {
          try {
            const git = await collectRepoGitContext(target, {
              gitTimeoutMs: options.gitTimeoutMs,
              execGit: options.execGit,
              pathExists: options.pathExists
            })
            gitByKey.set(target.key, git)
          } catch (error) {
            gitByKey.set(target.key, {
              baseRef: null,
              commits: [],
              diffStat: [],
              uncommittedFiles: [],
              error: formatErrorMessage(error)
            })
          }
        })
      : Promise.resolve(),
    includeConversations
      ? collectOrcaConversations(targets, {
          cliTimeoutMs: options.cliTimeoutMs,
          execOrcaCli: options.execOrcaCli
        })
      : Promise.resolve(new Map<string, RepoConversationSummary[]>())
  ])

  let commitCount = 0
  let dirtyRepoCount = 0
  let conversationCount = 0

  const repos: RepoContextItem[] = targets.map((target) => {
    const git = includeGit ? (gitByKey.get(target.key) ?? null) : null
    const conversations = includeConversations ? (conversationsByKey.get(target.key) ?? []) : []
    if (git) {
      commitCount += git.commits.length
      if (git.uncommittedFiles.length > 0) {
        dirtyRepoCount += 1
      }
    }
    conversationCount += conversations.length
    return { target, git, conversations }
  })

  return {
    feature,
    repos,
    repoCount: repos.length,
    commitCount,
    dirtyRepoCount,
    conversationCount,
    collectedAt: Date.now()
  }
}

/** Writes the full untruncated Markdown context snapshot to `os.tmpdir()/orca-issue-investigation/`. */
export async function writeCrossRepoContextFile(
  featureId: string,
  markdown: string,
  options: { baseDir?: string } = {}
): Promise<string | null> {
  try {
    const dir = options.baseDir ?? join(tmpdir(), 'orca-issue-investigation')
    await mkdir(dir, { recursive: true })
    const safeId = sanitizeFeatureIdForFile(featureId)
    const filePath = join(dir, `${safeId}-context.md`)
    await writeFile(filePath, markdown, 'utf8')
    return filePath
  } catch {
    return null
  }
}

/** Removes only the generated context file owned by the named feature; null selects its default path. */
export async function removeCrossRepoContextFile(
  filePath: string | null | undefined,
  featureId: string
): Promise<boolean> {
  const expected = resolve(tmpdir(), 'orca-issue-investigation', `${sanitizeFeatureIdForFile(featureId)}-context.md`)
  const requested = resolve(filePath ?? expected)
  const samePath = process.platform === 'win32'
    ? requested.toLowerCase() === expected.toLowerCase()
    : requested === expected
  if (!samePath) return false
  try {
    await unlink(expected)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Builds a concise Chinese Markdown handoff prompt and caps the inline version cleanly. */
export function buildCrossRepoPrompt(
  summary: FeatureContextSummary,
  options: BuildPromptOptions = {}
): BuiltCrossRepoPrompt {
  const { feature, repos } = summary
  const includeGit = options.includeGit ?? true
  const includeConversations = options.includeConversations ?? true
  const userPrompt = options.userPrompt?.trim() ?? ''
  const maxInlineChars = Math.max(500, options.maxInlineChars ?? DEFAULT_MAX_INLINE_PROMPT_CHARS)

  const headerLines: string[] = [
    `# 跨仓需求上下文：${feature.name}`,
    '',
    `- **需求状态**：${formatFeatureStatus(feature.status)}`,
    `- **涉及仓库**：${repos.length} 个`
  ]

  if (feature.notes.trim()) {
    headerLines.push(`- **需求备注**：${feature.notes.trim()}`)
  }
  if (feature.mrLinks.length > 0) {
    headerLines.push('- **MR / PR 链接**：')
    for (const link of feature.mrLinks) {
      headerLines.push(`  - ${link.label}: ${link.url}`)
    }
  }

  headerLines.push(
    '',
    '## 跨仓协作说明',
    `当前任务跨越以下 ${repos.length} 个仓库。请结合所有仓库的本地绝对路径、分支改动和近期上下文协同排查与修改，保持接口契约、类型定义与联调逻辑在各仓一致。`,
    '',
    '## 各仓库代码与对话上下文'
  )

  const repoSections: string[] = []
  if (repos.length === 0) {
    repoSections.push('\n（当前需求尚未关联任何仓库工作区或本地分支。）')
  } else {
    repos.forEach((item, index) => {
      const { target, git, conversations } = item
      const statusLabel = target.checkedOut ? '已检出 Worktree' : '本地分支 · 未检出'
      const lines: string[] = [
        '',
        `### ${index + 1}. ${target.projectName}（${statusLabel}）`,
        `- **本地路径**：\`${target.path}\``,
        `- **分支**：\`${target.branch}\`${git?.baseRef ? `（基线：\`${git.baseRef}\`）` : ''}`
      ]

      if (includeGit && git) {
        if (git.error) {
          lines.push(`- **Git 状态**：${git.error}`)
        } else {
          if (git.commits.length > 0) {
            lines.push(`- **最近提交（${git.commits.length}）**：`)
            for (const commit of git.commits) {
              lines.push(`  - \`${commit}\``)
            }
          } else {
            lines.push('- **最近提交**：无新增提交')
          }

          if (git.diffStat.length > 0) {
            lines.push('- **改动统计（Diff Stat）**：', '```text', ...git.diffStat, '```')
          }

          if (target.checkedOut) {
            if (git.uncommittedFiles.length > 0) {
              lines.push(
                `- **未提交改动（${git.uncommittedFiles.length}）**：`,
                '```text',
                ...git.uncommittedFiles,
                '```'
              )
            } else {
              lines.push('- **未提交改动**：工作区干净')
            }
          }
        }
      }

      if (includeConversations && conversations.length > 0) {
        lines.push(`- **近期 Orca 对话摘要（${conversations.length}）**：`)
        for (const conv of conversations) {
          const ts = formatTimestamp(conv.updatedAt)
          const titlePart = conv.title ? ` ${conv.title}` : ''
          const timePart = ts ? `（${ts}）` : ''
          lines.push(`  - **[${conv.agentType}]**${titlePart}${timePart}`)
          if (conv.prompt) {
            lines.push(`    - 提问：${conv.prompt}`)
          }
          if (conv.lastAssistantMessage) {
            lines.push(`    - 结论：${conv.lastAssistantMessage}`)
          }
        }
      }

      repoSections.push(lines.join('\n'))
    })
  }

  const bodyMarkdown = `${headerLines.join('\n')}\n${repoSections.join('\n')}`.trim()
  const taskSection = userPrompt ? `\n\n## 本次任务说明\n\n${userPrompt}` : ''
  const fullMarkdown = `${bodyMarkdown}${taskSection}`

  if (fullMarkdown.length <= maxInlineChars) {
    return {
      fullMarkdown,
      inlinePrompt: fullMarkdown,
      truncated: false
    }
  }

  const fileNote = options.contextFilePath
    ? `\n\n> 上下文内容较长，已自动截断；完整未截断跨仓上下文已写入：\`${options.contextFilePath}\`，请按需直接读取该文件。`
    : '\n\n> 上下文内容较长，已自动截断。'

  const suffix = `${fileNote}${taskSection}`
  const availableBodyChars = maxInlineChars - suffix.length

  if (availableBodyChars <= 80) {
    // Even suffix itself is close to or exceeds the budget; keep start + suffix capped strictly.
    const trimmedSuffix =
      suffix.length > maxInlineChars ? suffix.slice(0, maxInlineChars) : suffix
    const remaining = maxInlineChars - trimmedSuffix.length
    const prefix = remaining > 0 ? bodyMarkdown.slice(0, remaining).trimEnd() : ''
    return {
      fullMarkdown,
      inlinePrompt: `${prefix}${trimmedSuffix}`.slice(0, maxInlineChars),
      truncated: true
    }
  }

  const truncatedBody = bodyMarkdown.slice(0, availableBodyChars).trimEnd()
  return {
    fullMarkdown,
    inlinePrompt: `${truncatedBody}${suffix}`,
    truncated: true
  }
}
