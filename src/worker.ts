import { remoteRecords } from './remoteRecords'
import { pilotService } from './pilot'
import type { Disposable, HostErrorCode, OrcaWorkerApi } from 'orca/worker'
import {
  buildCrossRepoPrompt,
  collectFeatureContext,
  defaultExecOrcaCli,
  MAX_CHAT_CLI_PROMPT_CHARS,
  normalizeContextPath,
  removeCrossRepoContextFile,
  writeCrossRepoContextFile,
  type ContextRepoTarget,
  type OrcaCliError,
  type OrcaCliExecFn
} from './context'
import {
  collectGitStatuses,
  collectLocalBranches,
  defaultExecGit,
  isLocalHost,
  type ScannedLocalBranch
} from './git'
import type {
  AgentState,
  AgentSummary,
  AgentSurface,
  CrossAgentTargetOption,
  DashboardSnapshot,
  FeatureCrossAgent,
  FeatureGroup,
  InvestigationState,
  LaunchAgentInput,
  FocusSummary,
  GitRepoStatus,
  LocalBranchSnapshot,
  ProjectSnapshot,
  WorkspaceSnapshot
} from './protocol'
import {
  attachItemsToFeature,
  branchRefKey,
  createFeature,
  deriveInvestigationWorktreeName,
  discoverAutoGroups,
  isMainlineBranch,
  loadState,
  removeWorkspaceFromAllFeatures,
  saveState,
  setFeatureCrossAgent,
  updateFeature,
  workspaceListId
} from './store'

const GIT_CACHE_TTL_MS = 5000
const BRANCH_CACHE_TTL_MS = 5000
const AGENT_CHAT_LAUNCH_TIMEOUT_MS = 15000

const activeDisposables: Disposable[] = []
let activeOrcaCliExec: OrcaCliExecFn = defaultExecOrcaCli

export function setOrcaCliExecutor(exec: OrcaCliExecFn | null): void {
  activeOrcaCliExec = exec ?? defaultExecOrcaCli
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeSurfaceParam(surface: unknown): AgentSurface {
  if (surface === undefined || surface === null) return 'chat'
  if (surface === 'chat' || surface === 'terminal') return surface
  throw workerError('invalid_params', 'surface 仅支持 chat 或 terminal')
}

export function buildWorktreeCliSelectors(
  workspaceId: string,
  workspacePath?: string | null
): string[] {
  const trimmedId = workspaceListId(workspaceId)
  // A replacement at the same path is a different instance.
  if (trimmedId.startsWith('identity:')) return [trimmedId]
  const trimmedPath = workspacePath?.trim() ?? ''
  const pathSelector = trimmedPath ? `path:${trimmedPath}` : null

  let idSelector: string | null = null
  let isStructuredId = false

  if (trimmedId) {
    if (
      trimmedId.startsWith('id:') ||
      trimmedId.startsWith('folder:') ||
      trimmedId.startsWith('path:')
    ) {
      idSelector = trimmedId
      isStructuredId = true
    } else if (trimmedId.startsWith('worktree:')) {
      const stripped = trimmedId.slice('worktree:'.length).trim()
      if (stripped) {
        idSelector = `id:${stripped}`
        isStructuredId = true
      } else {
        idSelector = `id:${trimmedId}`
      }
    } else if (trimmedId.includes('::')) {
      idSelector = `id:${trimmedId}`
      isStructuredId = true
    } else {
      idSelector = `id:${trimmedId}`
      isStructuredId = false
    }
  }

  const ordered = isStructuredId ? [idSelector, pathSelector] : [pathSelector, idSelector]
  const selectors: string[] = []
  const seen = new Set<string>()
  for (const candidate of ordered) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    selectors.push(candidate)
  }
  return selectors
}

export function capChatCliPrompt(
  prompt: string | undefined,
  maxChars = MAX_CHAT_CLI_PROMPT_CHARS
): string | undefined {
  const trimmed = prompt?.trim()
  if (!trimmed) return undefined
  if (trimmed.length <= maxChars) return trimmed
  const suffix = '\n…（已截断）'
  const keep = Math.max(0, maxChars - suffix.length)
  return `${trimmed.slice(0, keep).trimEnd()}${suffix}`
}

export type ParsedOrcaAgentLaunchJson =
  | {
      ok: false
      code: string | null
      message: string
    }
  | {
      ok: true
      outcomeKind: 'structured' | 'terminal' | null
      terminalId: string | null
      sessionId: string | null
      receiptDetail: string | null
    }

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : null
  } catch {
    const firstBrace = trimmed.indexOf('{')
    const lastBrace = trimmed.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const parsed: unknown = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
        return isRecord(parsed) ? parsed : null
      } catch {
        return null
      }
    }
    return null
  }
}

type ParsedOrcaAgentRead =
  | { ok: false; message: string }
  | { ok: true; state: string | null; lastAssistantMessage: string | null }

export function parseOrcaAgentReadJson(rawOutput: string): ParsedOrcaAgentRead | null {
  const parsed = tryParseJsonObject(rawOutput)
  if (!parsed) return null
  if (parsed.ok === false) {
    const error = isRecord(parsed.error) ? parsed.error : null
    return {
      ok: false,
      message:
        nonEmptyString(error?.message) ??
        nonEmptyString(parsed.message) ??
        nonEmptyString(error?.code) ??
        '读取 Orca 智能体会话失败'
    }
  }

  const result = isRecord(parsed.result) ? parsed.result : parsed
  const entries = Array.isArray(result.entries) ? result.entries : []
  const assistantMessages = entries
    .filter((entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.kind === 'message' && entry.role === 'assistant'
    )
    .map((entry) => nonEmptyString(entry.text))
    .filter((message): message is string => Boolean(message) && message !== 'NO_REPLY')
  return {
    ok: true,
    state: nonEmptyString(result.state)?.toLowerCase() ?? null,
    lastAssistantMessage: assistantMessages.at(-1) ?? null
  }
}

export function parseOrcaAgentLaunchJson(rawOutput: string): ParsedOrcaAgentLaunchJson | null {
  const parsed = tryParseJsonObject(rawOutput)
  if (!parsed) return null

  if (parsed.ok === false) {
    const errObj = isRecord(parsed.error) ? parsed.error : null
    const errStr = nonEmptyString(parsed.error)
    const code =
      nonEmptyString(errObj?.code) ??
      nonEmptyString(parsed.code) ??
      (errStr && /^[a-z0-9_.-]+$/i.test(errStr) ? errStr : null)
    const message =
      nonEmptyString(errObj?.message) ??
      nonEmptyString(errObj?.detail) ??
      nonEmptyString(parsed.message) ??
      errStr ??
      code ??
      'orca agent launch refused'
    return { ok: false, code, message }
  }

  const container = isRecord(parsed.result) ? parsed.result : parsed
  const launch = isRecord(container.launch) ? container.launch : container
  const outcome = isRecord(launch.outcome)
    ? launch.outcome
    : isRecord(container.outcome)
      ? container.outcome
      : null
  const receipt = isRecord(launch.receipt)
    ? launch.receipt
    : isRecord(container.receipt)
      ? container.receipt
      : null

  const rawKind = nonEmptyString(outcome?.kind)?.toLowerCase() ?? null
  const outcomeKind: 'structured' | 'terminal' | null =
    rawKind === 'structured' || rawKind === 'chat'
      ? 'structured'
      : rawKind === 'terminal'
        ? 'terminal'
        : null

  const handle = outcome?.handle
  const handleObj = isRecord(handle) ? handle : null
  const handleStr = nonEmptyString(handle)

  const terminalId =
    nonEmptyString(launch.terminalId) ??
    nonEmptyString(outcome?.terminalId) ??
    nonEmptyString(handleObj?.terminalId) ??
    nonEmptyString(container.terminalId) ??
    (outcomeKind === 'terminal' ? handleStr : null)

  const sessionId =
    nonEmptyString(launch.sessionId) ??
    nonEmptyString(launch.orcaSessionId) ??
    nonEmptyString(outcome?.sessionId) ??
    nonEmptyString(outcome?.orcaSessionId) ??
    nonEmptyString(handleObj?.sessionId) ??
    nonEmptyString(handleObj?.orcaSessionId) ??
    nonEmptyString(handleObj?.id) ??
    nonEmptyString(container.sessionId) ??
    nonEmptyString(container.orcaSessionId) ??
    (outcomeKind === 'structured' ? handleStr : null)

  const receiptDetail =
    nonEmptyString(receipt?.detail) ??
    nonEmptyString(receipt?.message) ??
    nonEmptyString(outcome?.detail)

  return {
    ok: true,
    outcomeKind,
    terminalId,
    sessionId,
    receiptDetail
  }
}

function isChatUnsupportedError(code: string | null, message: string): boolean {
  const combined = `${code ?? ''} ${message}`.toLowerCase()
  if (/(surface_unsupported|chat_unsupported|unsupported_surface)/.test(combined)) {
    return true
  }
  return (
    /(chat|surface|structured)/.test(combined) &&
    /(not support|unsupported|cannot|refus|unavailable|not available|only|不支持|无法)/.test(combined)
  )
}

function isSelectorNotFoundError(code: string | null, message?: string | null): boolean {
  if (code?.trim().toLowerCase() === 'selector_not_found') {
    return true
  }
  return typeof message === 'string' && /\bselector_not_found\b/i.test(message)
}

function formatChatRefusalMessage(agent: string, code: string | null, message: string): string {
  if (isChatUnsupportedError(code, message)) {
    return `智能体 ${agent} 当前不支持聊天 (Chat) 模式，请切换为 CLI (终端) 模式后重试。（${message}）`
  }
  const detail =
    code && !message.toLowerCase().includes(code.toLowerCase()) ? `${message} (${code})` : message
  return `以聊天 (Chat) 模式启动 ${agent} 失败：${detail}。可尝试切换为 CLI (终端) 模式`
}

function extractChatCliErrorInfo(error: unknown): {
  code: string | null
  message: string
  fromJson: boolean
} {
  const cliErr = error as OrcaCliError
  const parsedFromOut =
    (typeof cliErr?.stdout === 'string' ? parseOrcaAgentLaunchJson(cliErr.stdout) : null) ??
    (typeof cliErr?.stderr === 'string' ? parseOrcaAgentLaunchJson(cliErr.stderr) : null)

  if (parsedFromOut && !parsedFromOut.ok) {
    return {
      code: parsedFromOut.code,
      message: parsedFromOut.message,
      fromJson: true
    }
  }

  const rawDetail =
    nonEmptyString(cliErr?.stderr) ??
    nonEmptyString(cliErr?.stdout) ??
    normalizeErrorMessage(error)

  return {
    code: nonEmptyString(cliErr?.code),
    message: rawDetail,
    fromJson: false
  }
}

function formatChatCliExecError(agent: string, error: unknown): string {
  const cliErr = error as OrcaCliError
  const info = extractChatCliErrorInfo(error)

  if (info.fromJson) {
    return formatChatRefusalMessage(agent, info.code, info.message)
  }

  if (cliErr?.code === 'ENOENT') {
    return `未找到 orca CLI，无法以聊天 (Chat) 模式启动 ${agent}，请确认 orca 命令可用或切换为 CLI (终端) 模式`
  }
  if (cliErr?.killed || cliErr?.signal === 'SIGTERM' || /timed?\s*out/i.test(info.message)) {
    return `以聊天 (Chat) 模式启动 ${agent} 超时，请重试或切换为 CLI (终端) 模式`
  }
  return formatChatRefusalMessage(agent, info.code, info.message)
}

export type LaunchAgentWithSurfaceParams = {
  workspaceId: string
  workspacePath?: string | null
  agent: string
  prompt?: string
  surface?: AgentSurface
  focus?: boolean
}

export type LaunchAgentWithSurfaceDeps = {
  host: Pick<OrcaWorkerApi['host'], 'call' | 'has'>
  log?: (message: string) => void
  execOrcaCli?: OrcaCliExecFn
}

export type LaunchAgentWithSurfaceResult = {
  surface: AgentSurface
  terminalId: string | null
  sessionId: string | null
  fellBackToTerminal: boolean
  message: string
}

export async function launchAgentWithSurface(
  params: LaunchAgentWithSurfaceParams,
  deps: LaunchAgentWithSurfaceDeps
): Promise<LaunchAgentWithSurfaceResult> {
  const workspaceId = params.workspaceId.trim()
  const agent = params.agent.trim()
  if (!workspaceId || !agent) {
    throw workerError('invalid_params', 'workspaceId 和 agent 均不能为空')
  }

  const surface = normalizeSurfaceParam(params.surface)
  const focus = params.focus ?? true
  const log = deps.log ?? (() => undefined)

  if (surface === 'terminal') {
    const launchParams: { workspaceId: string; agent: string; prompt?: string } = {
      workspaceId,
      agent
    }
    const trimmedPrompt = params.prompt?.trim()
    if (trimmedPrompt) {
      launchParams.prompt = trimmedPrompt
    }

    const launched = await deps.host.call('agent.launch', launchParams)
    const terminalId = nonEmptyString(launched?.terminalId)

    if (focus) {
      let focused = false
      if (terminalId && deps.host.has('terminal.focus')) {
        try {
          const focusRes = await deps.host.call('terminal.focus', { terminalId })
          focused = Boolean(focusRes?.focused)
        } catch (error) {
          log(`launchAgentWithSurface: terminal.focus failed: ${normalizeErrorMessage(error)}`)
        }
      }
      if (!focused) {
        try {
          await deps.host.call('workspace.open', { workspaceId })
        } catch (error) {
          log(`launchAgentWithSurface: workspace.open fallback failed: ${normalizeErrorMessage(error)}`)
        }
      }
    }

    return {
      surface: 'terminal',
      terminalId,
      sessionId: null,
      fellBackToTerminal: false,
      message: `已以 CLI (终端) 模式启动 ${agent}`
    }
  }

  const safePrompt = capChatCliPrompt(params.prompt)
  const selectors = buildWorktreeCliSelectors(workspaceId, params.workspacePath)
  const execCli = deps.execOrcaCli ?? activeOrcaCliExec
  let parsed: Extract<ParsedOrcaAgentLaunchJson, { ok: true }> | null = null

  for (let i = 0; i < selectors.length; i += 1) {
    const selector = selectors[i]
    const hasNextSelector = i < selectors.length - 1
    const args: string[] = [
      'agent',
      'launch',
      '--agent',
      agent,
      '--worktree',
      selector,
      '--surface',
      'chat',
      ...(params.workspacePath ? ['--environment', 'local'] : []),
      ...(safePrompt ? ['--prompt', safePrompt] : []),
      ...(focus ? ['--focus'] : []),
      '--json'
    ]

    let rawOutput: string
    try {
      rawOutput = await execCli(args, AGENT_CHAT_LAUNCH_TIMEOUT_MS, {
        cwd: params.workspacePath ?? undefined
      })
    } catch (error) {
      const errInfo = extractChatCliErrorInfo(error)
      if (hasNextSelector && isSelectorNotFoundError(errInfo.code, errInfo.message)) {
        log(
          `launchAgentWithSurface: selector "${selector}" returned selector_not_found, retrying with "${selectors[i + 1]}"`
        )
        continue
      }
      throw workerError('action_failed', formatChatCliExecError(agent, error))
    }

    const attemptParsed = parseOrcaAgentLaunchJson(rawOutput)
    if (!attemptParsed) {
      throw workerError(
        'action_failed',
        'orca agent launch 返回了无法解析的响应，请重试或切换为 CLI (终端) 模式'
      )
    }
    if (!attemptParsed.ok) {
      if (hasNextSelector && isSelectorNotFoundError(attemptParsed.code, attemptParsed.message)) {
        log(
          `launchAgentWithSurface: selector "${selector}" returned selector_not_found, retrying with "${selectors[i + 1]}"`
        )
        continue
      }
      throw workerError(
        'action_failed',
        formatChatRefusalMessage(agent, attemptParsed.code, attemptParsed.message)
      )
    }

    parsed = attemptParsed
    break
  }

  if (!parsed) {
    throw workerError(
      'action_failed',
      `以聊天 (Chat) 模式启动 ${agent} 失败：未能解析有效的工作区选择器。可尝试切换为 CLI (终端) 模式`
    )
  }

  const fellBackToTerminal =
    parsed.outcomeKind === 'terminal' ||
    (parsed.outcomeKind === null && parsed.terminalId !== null && parsed.sessionId === null)

  if (fellBackToTerminal) {
    if (focus) {
      let focused = false
      if (parsed.terminalId && deps.host.has('terminal.focus')) {
        try {
          const focusRes = await deps.host.call('terminal.focus', {
            terminalId: parsed.terminalId
          })
          focused = Boolean(focusRes?.focused)
        } catch (error) {
          log(
            `launchAgentWithSurface: fallback terminal.focus failed: ${normalizeErrorMessage(error)}`
          )
        }
      }
      if (!focused) {
        try {
          await deps.host.call('workspace.open', { workspaceId })
        } catch (error) {
          log(
            `launchAgentWithSurface: fallback workspace.open failed: ${normalizeErrorMessage(error)}`
          )
        }
      }
    }

    const detail = parsed.receiptDetail
    return {
      surface: 'terminal',
      terminalId: parsed.terminalId,
      sessionId: parsed.sessionId,
      fellBackToTerminal: true,
      message: detail
        ? `当前环境暂不支持 ${agent} 聊天模式，已自动回退为 CLI (终端) 模式（${detail}）`
        : `当前环境暂不支持 ${agent} 聊天模式，已自动回退为 CLI (终端) 模式`
    }
  }

  // --focus selects the Chat tab. Opening the workspace again can select its shell.
  return {
    surface: 'chat',
    terminalId: null,
    sessionId: parsed.sessionId,
    fellBackToTerminal: false,
    message: `已以聊天 (Chat) 模式启动 ${agent}`
  }
}

function workerError(code: HostErrorCode, message: string): Error & { code: HostErrorCode } {
  const err = new Error(message) as Error & { code: HostErrorCode }
  err.code = code
  return err
}

function normalizePathForCompare(p: string): string {
  const normalized = p.replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function normalizeBranchName(branch: string | null | undefined): string | null {
  if (!branch) return null
  const cleaned = branch.trim().replace(/^refs\/heads\//i, '')
  return cleaned.length > 0 ? cleaned : null
}

function worktreeCliError(raw: string): string | null {
  const reply = tryParseJsonObject(raw)
  if (!isRecord(reply?.error)) return null
  const message = nonEmptyString(reply.error.message)
  const code = nonEmptyString(reply.error.code)
  return code && message ? `[${code}] ${message}` : message ?? code
}

function describeWorktreeFailure(error: unknown): string {
  const cli = error as OrcaCliError
  return worktreeCliError(cli?.stdout ?? '') ??
    worktreeCliError(cli?.stderr ?? '') ??
    nonEmptyString(cli?.stderr) ??
    normalizeErrorMessage(error)
}

function normalizeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}

function defaultAgentSummary(): AgentSummary {
  return {
    state: 'inactive',
    unread: false,
    terminalCount: 0,
    lastActivityAt: null,
    activeAgentName: null,
    activeAgentTitle: null
  }
}

function findMainWorkspaceId(
  project: Pick<ProjectSnapshot, 'id' | 'path'>,
  workspaces: readonly Pick<WorkspaceSnapshot, 'id' | 'kind' | 'projectId' | 'path'>[]
): string | null {
  if (!project.path) return null
  const targetPath = normalizePathForCompare(project.path)
  for (const ws of workspaces) {
    if (ws.kind !== 'worktree') continue
    if (ws.projectId !== project.id) continue
    if (normalizePathForCompare(ws.path) === targetPath) {
      return ws.id
    }
  }
  return null
}

export default function activate(orca: OrcaWorkerApi): void {
  const disposables: Disposable[] = []
  const pilot = pilotService(orca, (...args) => activeOrcaCliExec(...args), raw => {
    const parsed = parseOrcaAgentLaunchJson(raw)
    return parsed?.ok ? parsed.sessionId : null
  }, raw => {
    const parsed = parseOrcaAgentReadJson(raw)
    return parsed?.ok ? parsed : null
  })
  const board = remoteRecords(pilot, () => orca.grantedCapabilities.includes('agent:read'),
    () => orca.grantedCapabilities.includes('workspace:write'))
  disposables.push(
    orca.panels.handle('records.windows', input => board.list(input.host)),
    orca.panels.handle('records.chat', input => board.chat(input)),
    orca.panels.handle('records.open', input => board.open(input))
  )
  disposables.push(
    orca.panels.handle('pilot.catalog', input => pilot.catalog(undefined, input.name.trim())),
    orca.panels.handle('pilot.branches', input => pilot.branches(input)),
    orca.panels.handle('pilot.start', input => pilot.start(input)),
    orca.panels.handle('pilot.retry', input => pilot.retry(input.id)),
    orca.panels.handle('pilot.conversation', input => pilot.conversation(input.id)),
    orca.panels.handle('pilot.openWorkspace', input => pilot.openWorkspace(input.id)),
    orca.panels.handle('pilot.records', () => pilot.records()),
    orca.panels.handle('pilot.refresh', input => pilot.refresh(input.id))
  )
  type InvestigationCollectionResult =
    | { kind: 'pending'; message: string }
    | { kind: 'collected' | 'already-collected'; feature: FeatureGroup; snapshot: DashboardSnapshot; message: string }
    | { kind: 'stale' }

  const investigationResultPollTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const investigationCollectionsInFlight = new Map<string, Promise<InvestigationCollectionResult>>()
  const endingInvestigations = new Set<string>()
  const launchingInvestigations = new Set<string>()
  const stoppedInvestigationPolls = new Set<string>()
  let workspaceCleanupCount = 0
  let workerActive = true
  const investigationResultPollIntervalMs = 10_000
  const investigationResultPollMaxMs = 60 * 60 * 1000

  function assertWorkspaceCleanupIdle(): void {
    if (workspaceCleanupCount > 0) {
      throw workerError('action_failed', '正在安全移除排查工作区，请稍后重试关联操作')
    }
  }

  async function setInvestigationCollection(
    featureId: string,
    sessionId: string,
    collection: NonNullable<FeatureCrossAgent['collection']>
  ): Promise<void> {
    if (!workerActive || endingInvestigations.has(featureId)) return
    const current = await loadState(orca.storage)
    const feature = current.features.find((item) => item.id === featureId)
    if (!feature?.investigation || feature.status === 'archived' || feature.crossAgent?.sessionId !== sessionId) return
    const { state } = setFeatureCrossAgent(current, featureId, { ...feature.crossAgent, collection })
    await saveState(orca.storage, state)
    await publishSnapshot({ refreshGit: false, stateOverride: state })
  }

  async function collectInvestigationResultOnce(
    featureId: string,
    expectedSessionId: string
  ): Promise<InvestigationCollectionResult> {
    const initial = await loadState(orca.storage)
    const initialFeature = initial.features.find((item) => item.id === featureId)
    const initialSession = initialFeature?.crossAgent
    if (
      endingInvestigations.has(featureId) ||
      !initialFeature?.investigation ||
      initialFeature.status === 'archived' ||
      !workerActive ||
      !initialSession?.sessionId ||
      initialSession.sessionId !== expectedSessionId ||
      initialSession.surface !== 'chat'
    ) return { kind: 'stale' }

    const marker = `[Orca 智能体结果 ${expectedSessionId}]`
    if (initialFeature.investigation.findings.includes(marker)) {
      await setInvestigationCollection(featureId, expectedSessionId, { state: 'collected' })
      const state = await loadState(orca.storage)
      return { kind: 'already-collected', feature: state.features.find((item) => item.id === featureId)!,
        snapshot: await buildSnapshot({ refreshGit: false, stateOverride: state }), message: '此会话的结果已写入排查记录' }
    }

    let raw: string
    try {
      raw = await activeOrcaCliExec(
        ['agent', 'read', expectedSessionId.startsWith('orca_session_id:')
          ? expectedSessionId
          : `orca_session_id:${expectedSessionId}`, '--limit', '100', '--json'],
        30_000
      )
    } catch (error) {
      throw workerError('action_failed', `读取智能体会话失败：${normalizeErrorMessage(error)}`)
    }
    const transcript = parseOrcaAgentReadJson(raw)
    if (!transcript) {
      throw workerError('action_failed', 'Orca CLI 返回了无法识别的会话记录，请稍后重试')
    }
    if (!transcript.ok) throw workerError('action_failed', transcript.message)
    if (transcript.state !== 'done') {
      return {
        kind: 'pending',
        message: transcript.state === 'working'
          ? '智能体还在排查或等待知识库回复'
          : 'Orca 尚未确认智能体会话已完成'
      }
    }
    const answer = transcript.lastAssistantMessage?.trim()
    if (!answer) {
      throw workerError('action_failed', '会话已结束，但没有可回填的最终答复')
    }

    // Reload after the external read so simultaneous automatic/manual collection stays idempotent.
    const current = await loadState(orca.storage)
    const feature = current.features.find((item) => item.id === featureId)
    const session = feature?.crossAgent
    if (
      endingInvestigations.has(featureId) ||
      !feature?.investigation ||
      feature.status === 'archived' ||
      !workerActive ||
      !session?.sessionId ||
      session.sessionId !== expectedSessionId ||
      session.surface !== 'chat'
    ) return { kind: 'stale' }

    if (feature.investigation.findings.includes(marker)) {
      return {
        kind: 'already-collected',
        feature,
        snapshot: await buildSnapshot({ refreshGit: false, stateOverride: current }),
        message: '此会话的结果已写入排查记录'
      }
    }
    const maxAnswerChars = 16_000
    const storedAnswer = answer.length > maxAnswerChars
      ? `${answer.slice(0, maxAnswerChars)}\n\n（结果较长，已截短；完整答复保留在 Orca 智能体会话中。）`
      : answer
    const findings = [
      feature.investigation.findings.trim(),
      marker,
      `来源：Orca ${session.agent} 聊天会话；收取时间：${new Date().toISOString()}`,
      storedAnswer
    ].filter(Boolean).join('\n\n')
    const { state: findingsState } = updateFeature(current, {
      id: featureId,
      investigation: {
        projectId: feature.investigation.projectId,
        findings,
        nextStep: feature.investigation.nextStep
      }
    })
    const { state: nextState, feature: updatedFeature } = setFeatureCrossAgent(findingsState, featureId, {
      ...session, collection: { state: 'collected' }
    })
    await saveState(orca.storage, nextState)
    const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
    return { kind: 'collected', feature: updatedFeature, snapshot, message: '已自动收取智能体答复并写回排查发现' }
  }

  function collectInvestigationResult(
    featureId: string,
    sessionId: string
  ): Promise<InvestigationCollectionResult> {
    const collectionKey = `${featureId}\u0000${sessionId}`
    const current = investigationCollectionsInFlight.get(collectionKey)
    if (current) return current
    const pending = (async () => {
      await setInvestigationCollection(featureId, sessionId, { state: 'retrying' })
      try {
        const result = await collectInvestigationResultOnce(featureId, sessionId)
        if (result.kind === 'pending') await setInvestigationCollection(featureId, sessionId, { state: 'waiting' })
        return result
      } catch (error) {
        await setInvestigationCollection(featureId, sessionId, { state: 'failed', error: normalizeErrorMessage(error) })
        throw error
      }
    })()
    investigationCollectionsInFlight.set(collectionKey, pending)
    const clearPending = () => {
      if (investigationCollectionsInFlight.get(collectionKey) === pending) {
        investigationCollectionsInFlight.delete(collectionKey)
      }
    }
    void pending.then(clearPending, clearPending)
    return pending
  }

  function scheduleInvestigationResultPoll(featureId: string, sessionId: string, startedAt = Date.now()): void {
    if (!workerActive) return
    const pollKey = `${featureId}\u0000${sessionId}`
    if (stoppedInvestigationPolls.has(pollKey) || endingInvestigations.has(featureId)) return
    if (investigationResultPollTimers.has(pollKey)) return
    const elapsed = Date.now() - startedAt
    if (elapsed >= investigationResultPollMaxMs) {
      orca.log(`问题排查结果自动收取已停止，已超过等待时限：${featureId}`)
      void setInvestigationCollection(featureId, sessionId, { state: 'failed', error: '自动收取已超过一小时等待时限，请重试收取' })
      return
    }
    const timer = setTimeout(() => {
      investigationResultPollTimers.delete(pollKey)
      if (!workerActive) return
      void collectInvestigationResult(featureId, sessionId)
        .then((result) => {
          if (result.kind === 'pending') {
            scheduleInvestigationResultPoll(featureId, sessionId, startedAt)
          } else {
            stopInvestigationResultPoll(featureId, sessionId)
          }
        })
        .catch((error) => {
          orca.log(`问题排查结果自动收取失败：${normalizeErrorMessage(error)}`)
        })
    }, Math.min(investigationResultPollIntervalMs, investigationResultPollMaxMs - elapsed))
    timer.unref?.()
    investigationResultPollTimers.set(pollKey, timer)
  }

  function stopInvestigationResultPoll(featureId: string, sessionId: string): void {
    const pollKey = `${featureId}\u0000${sessionId}`
    stoppedInvestigationPolls.add(pollKey)
    const timer = investigationResultPollTimers.get(pollKey)
    if (!timer) return
    clearTimeout(timer)
    investigationResultPollTimers.delete(pollKey)
  }

  disposables.push({
    dispose: () => {
      workerActive = false
      for (const timer of investigationResultPollTimers.values()) clearTimeout(timer)
      investigationResultPollTimers.clear()
    }
  })
  const gitCache = new Map<string, { status: GitRepoStatus | null; checkedAt: number }>()
  const branchCache = new Map<string, { branches: ScannedLocalBranch[]; checkedAt: number }>()
  let inFlightRefresh: Promise<DashboardSnapshot> | null = null

  async function fetchProjects(): Promise<ProjectSnapshot[]> {
    const res = await orca.host.call('project.list')
    return (res.projects ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      kind: p.kind,
      hostId: p.hostId ?? null,
      path: p.path,
      hidden: Boolean(p.hidden)
    }))
  }

  async function fetchFocusedWorkspaceId(): Promise<string | null> {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      return ctx?.workspaceId ?? null
    } catch {
      return null
    }
  }

  async function enrichActiveAgents(
    workspaces: Record<string, WorkspaceSnapshot>,
    targetIds: readonly string[]
  ): Promise<void> {
    if (!orca.host.has('agents.list') || orca.api.minor < 10) {
      return
    }
    const candidates = targetIds.filter((id) => {
      const ws = workspaces[id]
      return ws && (ws.agent.state === 'working' || ws.agent.state === 'permission')
    })
    if (candidates.length === 0) return

    await Promise.all(
      candidates.map(async (workspaceId) => {
        try {
          const res = await orca.host.call('agents.list', { workspaceId })
          const agents = res.agents ?? []
          const active =
            agents.find((a) => a.state === 'blocked' || a.state === 'waiting') ??
            agents.find((a) => a.state === 'working') ??
            agents[0]
          if (active) {
            const ws = workspaces[workspaceId]
            if (ws) {
              ws.agent.activeAgentName = active.agent ?? null
              ws.agent.activeAgentTitle = active.title ?? null
            }
          }
        } catch {
          // Graceful degradation: keep status from workspace.list
        }
      })
    )
  }

  async function buildSnapshot(
    options: { refreshGit?: boolean; stateOverride?: InvestigationState } = {}
  ): Promise<DashboardSnapshot> {
    const refreshGit = options.refreshGit ?? false
    const [state, projects, wsRes, focusedWorkspaceId] = await Promise.all([
      options.stateOverride ? Promise.resolve(options.stateOverride) : loadState(orca.storage),
      fetchProjects(),
      orca.host.call('workspace.list', { includeStatus: true }),
      fetchFocusedWorkspaceId()
    ])

    const projectById = new Map<string, ProjectSnapshot>()
    for (const project of projects) {
      projectById.set(project.id, project)
    }

    const workspaces: Record<string, WorkspaceSnapshot> = {}
    const workspaceList: WorkspaceSnapshot[] = []
    const worktreeByProjectBranch = new Map<string, WorkspaceSnapshot>()

    for (const raw of wsRes.workspaces ?? []) {
      const project = raw.projectId ? projectById.get(raw.projectId) : undefined
      const projectName = raw.project || project?.name || raw.name
      const agentState: AgentState = raw.status?.state ?? 'inactive'
      const agent: AgentSummary = raw.status
        ? {
            state: agentState,
            unread: Boolean(raw.status.unread),
            terminalCount: raw.status.terminalCount ?? 0,
            lastActivityAt: raw.status.lastActivityAt ?? null,
            activeAgentName: null,
            activeAgentTitle: null
          }
        : defaultAgentSummary()

      const normalizedBranch = normalizeBranchName(raw.branch)
      const ws: WorkspaceSnapshot = {
        id: raw.id,
        kind: raw.kind,
        name: raw.name,
        projectId: raw.projectId ?? null,
        projectName,
        path: raw.path,
        branch: normalizedBranch,
        hostId: raw.hostId ?? project?.hostId ?? null,
        git: null,
        agent,
        isFocused: focusedWorkspaceId !== null && raw.id === focusedWorkspaceId
      }
      workspaces[ws.id] = ws
      workspaceList.push(ws)

      if (ws.kind === 'worktree' && ws.projectId && ws.branch) {
        const key = branchRefKey(ws.projectId, ws.branch)
        if (!worktreeByProjectBranch.has(key)) {
          worktreeByProjectBranch.set(key, ws)
        }
      }
    }

    // Track workspaces referenced directly by workspaceIds OR indirectly via checked-out branchRefs.
    const assignedActiveIds = new Set<string>()
    for (const feature of state.features) {
      if (feature.status === 'archived') continue
      for (const wsId of feature.workspaceIds) {
        assignedActiveIds.add(wsId)
      }
      for (const ref of feature.branchRefs ?? []) {
        const matched = worktreeByProjectBranch.get(branchRefKey(ref.projectId, ref.branch))
        if (matched) {
          assignedActiveIds.add(matched.id)
        }
      }
    }

    // Scan local git branches across all local git projects with caching and bounded concurrency.
    const now = Date.now()
    const branchScanTargets: { id: string; path: string; hostId: string | null }[] = []
    const scannedByProject = new Map<string, ScannedLocalBranch[]>()

    for (const project of projects) {
      if (project.kind !== 'git') continue
      if (!isLocalHost(project.hostId)) continue
      const cached = branchCache.get(project.id)
      if (!refreshGit && cached && now - cached.checkedAt < BRANCH_CACHE_TTL_MS) {
        scannedByProject.set(project.id, cached.branches)
      } else {
        branchScanTargets.push({ id: project.id, path: project.path, hostId: project.hostId })
      }
    }

    const gitTargets: { id: string; path: string; hostId: string | null }[] = []
    for (const wsId of assignedActiveIds) {
      const ws = workspaces[wsId]
      if (!ws || ws.kind !== 'worktree') continue
      const cached = gitCache.get(ws.id)
      if (!refreshGit && cached && now - cached.checkedAt < GIT_CACHE_TTL_MS) {
        ws.git = cached.status
      } else {
        gitTargets.push({ id: ws.id, path: ws.path, hostId: ws.hostId })
      }
    }

    const [freshGit, freshBranches] = await Promise.all([
      gitTargets.length > 0 ? collectGitStatuses(gitTargets) : Promise.resolve<Record<string, GitRepoStatus | null>>({}),
      branchScanTargets.length > 0 ? collectLocalBranches(branchScanTargets) : Promise.resolve<Record<string, ScannedLocalBranch[]>>({})
    ])

    const checkedAt = Date.now()
    for (const [id, status] of Object.entries(freshGit)) {
      gitCache.set(id, { status, checkedAt })
      if (workspaces[id]) {
        workspaces[id].git = status
      }
    }
    for (const [projectId, branches] of Object.entries(freshBranches)) {
      branchCache.set(projectId, { branches, checkedAt })
      scannedByProject.set(projectId, branches)
    }

    await enrichActiveAgents(workspaces, [...assignedActiveIds])

    // Cross-reference scanned local branches with active worktrees and main repo worktrees.
    const mainWorkspaceByProject = new Map<string, string | null>()
    for (const project of projects) {
      if (project.kind === 'git') {
        mainWorkspaceByProject.set(project.id, findMainWorkspaceId(project, workspaceList))
      }
    }

    const localBranches: LocalBranchSnapshot[] = []
    for (const project of projects) {
      if (project.kind !== 'git') continue
      const scanned = scannedByProject.get(project.id) ?? []
      const mainWorkspaceId = mainWorkspaceByProject.get(project.id) ?? null
      for (const item of scanned) {
        if (isMainlineBranch(item.branch)) continue
        const key = branchRefKey(project.id, item.branch)
        const matchedWs = worktreeByProjectBranch.get(key)
        localBranches.push({
          key,
          projectId: project.id,
          projectName: project.name,
          hostId: project.hostId,
          repoPath: project.path,
          branch: item.branch,
          lastCommitAt: item.lastCommitAt,
          checkedOut: Boolean(matchedWs),
          workspaceId: matchedWs ? matchedWs.id : null,
          mainWorkspaceId
        })
      }
    }

    localBranches.sort((a, b) => {
      const aTime = a.lastCommitAt ?? -1
      const bTime = b.lastCommitAt ?? -1
      if (aTime !== bTime) return bTime - aTime
      return a.projectName.localeCompare(b.projectName) || a.branch.localeCompare(b.branch)
    })

    const autoGroups = discoverAutoGroups(
      workspaceList.map((ws) => ({
        id: ws.id,
        kind: ws.kind,
        projectId: ws.projectId,
        projectName: ws.projectName,
        branch: ws.branch,
        path: ws.path,
        lastActivityAt: ws.agent.lastActivityAt
      })),
      state.features,
      localBranches.map((lb) => ({
        projectId: lb.projectId,
        projectName: lb.projectName,
        repoPath: lb.repoPath,
        branch: lb.branch,
        lastCommitAt: lb.lastCommitAt,
        checkedOut: lb.checkedOut,
        workspaceId: lb.workspaceId
      }))
    )

    const unassignedWorkspaces = workspaceList
      .filter((ws) => ws.kind === 'worktree' && !assignedActiveIds.has(ws.id))
      .sort((a, b) => a.projectName.localeCompare(b.projectName))

    let focus: FocusSummary | null = null
    if (state.focus) {
      const focusedFeature = state.features.find((f) => f.id === state.focus?.featureId)
      if (focusedFeature) {
        const gitProjects = projects.filter((p) => p.kind === 'git')
        const hiddenCount = gitProjects.filter((p) => p.hidden).length
        focus = {
          featureId: focusedFeature.id,
          featureName: focusedFeature.name,
          hiddenCount,
          totalGitProjects: gitProjects.length
        }
      }
    }

    return {
      features: state.features,
      workspaces,
      unassignedWorkspaces,
      localBranches,
      projects,
      autoGroups,
      focus,
      focusedWorkspaceId,
      updatedAt: Date.now()
    }
  }

  async function publishSnapshot(
    options: { refreshGit?: boolean; stateOverride?: InvestigationState } = {}
  ): Promise<DashboardSnapshot> {
    const snapshot = await buildSnapshot(options)
    orca.panels.post('hub.updated', snapshot)
    return snapshot
  }

  async function resolveFeatureContextTargets(feature: FeatureGroup): Promise<{
    targets: ContextRepoTarget[]
    checkedOutTargets: CrossAgentTargetOption[]
    fallbackTargets: CrossAgentTargetOption[]
    availableTargets: CrossAgentTargetOption[]
    defaultTargetWorkspaceId: string | null
    wsById: Map<string, WorkspaceSnapshot>
  }> {
    const [projects, wsRes, focusedWorkspaceId] = await Promise.all([
      fetchProjects(),
      orca.host.call('workspace.list', { includeStatus: false }),
      fetchFocusedWorkspaceId()
    ])

    const projectById = new Map<string, ProjectSnapshot>()
    for (const project of projects) {
      projectById.set(project.id, project)
    }

    const wsById = new Map<string, WorkspaceSnapshot>()
    const workspaceList: WorkspaceSnapshot[] = []
    const worktreeByProjectBranch = new Map<string, WorkspaceSnapshot>()

    for (const raw of wsRes.workspaces ?? []) {
      const project = raw.projectId ? projectById.get(raw.projectId) : undefined
      const projectName = raw.project || project?.name || raw.name
      const normalizedBranch = normalizeBranchName(raw.branch)
      const ws: WorkspaceSnapshot = {
        id: raw.id,
        kind: raw.kind,
        name: raw.name,
        projectId: raw.projectId ?? null,
        projectName,
        path: raw.path,
        branch: normalizedBranch,
        hostId: raw.hostId ?? project?.hostId ?? null,
        git: null,
        agent: defaultAgentSummary(),
        isFocused: focusedWorkspaceId !== null && raw.id === focusedWorkspaceId
      }
      wsById.set(ws.id, ws)
      workspaceList.push(ws)
      if (ws.kind === 'worktree' && ws.projectId && ws.branch) {
        const key = branchRefKey(ws.projectId, ws.branch)
        if (!worktreeByProjectBranch.has(key)) {
          worktreeByProjectBranch.set(key, ws)
        }
      }
    }

    const targets: ContextRepoTarget[] = []
    const checkedOutTargets: CrossAgentTargetOption[] = []
    const fallbackTargets: CrossAgentTargetOption[] = []
    const seenWorkspaceIds = new Set<string>()
    const seenTargetOptionIds = new Set<string>()
    const seenBranchKeys = new Set<string>()

    const addCheckedOutWorkspace = (ws: WorkspaceSnapshot): void => {
      if (seenWorkspaceIds.has(ws.id)) return
      seenWorkspaceIds.add(ws.id)
      const branch = ws.branch || ws.name
      if (ws.projectId && ws.branch) {
        seenBranchKeys.add(branchRefKey(ws.projectId, ws.branch))
      }
      targets.push({
        key: `ws:${ws.id}`,
        projectId: ws.projectId,
        projectName: ws.projectName,
        workspaceId: ws.id,
        path: ws.path,
        branch,
        checkedOut: true,
        hostId: ws.hostId
      })
      if (!seenTargetOptionIds.has(ws.id)) {
        seenTargetOptionIds.add(ws.id)
        checkedOutTargets.push({
          workspaceId: ws.id,
          label: `${ws.projectName} · ${branch}`,
          projectName: ws.projectName,
          branch: ws.branch
        })
      }
    }

    for (const wsId of feature.workspaceIds) {
      const ws = wsById.get(wsId)
      if (ws) {
        addCheckedOutWorkspace(ws)
      }
    }

    for (const ref of feature.branchRefs ?? []) {
      const bKey = branchRefKey(ref.projectId, ref.branch)
      if (seenBranchKeys.has(bKey)) continue

      const matchedWs = worktreeByProjectBranch.get(bKey)
      if (matchedWs) {
        addCheckedOutWorkspace(matchedWs)
        continue
      }

      const project = projectById.get(ref.projectId)
      if (!project) continue
      seenBranchKeys.add(bKey)
      targets.push({
        key: `ref:${bKey}`,
        projectId: project.id,
        projectName: project.name,
        workspaceId: null,
        path: project.path,
        branch: ref.branch,
        checkedOut: false,
        hostId: project.hostId
      })

      const mainWsId =
        findMainWorkspaceId(project, workspaceList) ??
        workspaceList.find((w) => w.kind === 'worktree' && w.projectId === project.id)?.id ??
        null
      if (mainWsId && !seenTargetOptionIds.has(mainWsId)) {
        const mainWs = wsById.get(mainWsId)
        if (mainWs) {
          seenTargetOptionIds.add(mainWsId)
          fallbackTargets.push({
            workspaceId: mainWs.id,
            label: `${project.name}（主工作区 · ${mainWs.branch || mainWs.name}）`,
            projectName: project.name,
            branch: mainWs.branch
          })
        }
      }
    }

    const availableTargets = [...checkedOutTargets, ...fallbackTargets]
    const focusedCheckedOut =
      focusedWorkspaceId && checkedOutTargets.some((t) => t.workspaceId === focusedWorkspaceId)
        ? focusedWorkspaceId
        : null
    const defaultTargetWorkspaceId =
      focusedCheckedOut ??
      checkedOutTargets[0]?.workspaceId ??
      fallbackTargets[0]?.workspaceId ??
      null

    return {
      targets,
      checkedOutTargets,
      fallbackTargets,
      availableTargets,
      defaultTargetWorkspaceId,
      wsById
    }
  }

  // --- Request Handlers ---

  disposables.push(
    orca.panels.handle('hub.snapshot', async (input) => {
      const snapshot = await buildSnapshot({ refreshGit: Boolean(input?.refreshGit) })
      return snapshot
    })
  )

  disposables.push(
    orca.panels.handle('feature.create', async (input) => {
      if (input.investigation) {
        const projects = await fetchProjects()
        const investigationProject = projects.find((project) => project.id === input.investigation?.projectId)
        if (!investigationProject) {
          throw workerError('invalid_params', '排查项目不存在，请刷新后重新选择')
        }
        if (investigationProject.kind !== 'git') {
          throw workerError('invalid_params', '问题排查必须基于 Git 项目，无法创建独立 Worktree')
        }
      }
      const current = await loadState(orca.storage)
      let nextState: InvestigationState
      let feature: FeatureGroup
      try {
        ;({ state: nextState, feature } = createFeature(
          current,
          input.investigation ? { ...input, workspaceIds: [] } : input
        ))
      } catch (error) {
        throw workerError('invalid_params', normalizeErrorMessage(error))
      }
      assertWorkspaceCleanupIdle()
      if (feature.investigation) {
        const projects = await fetchProjects()
        const project = projects.find((item) => item.id === feature.investigation?.projectId)
        if (!project || project.kind !== 'git') {
          throw workerError('invalid_params', '排查项目不是可用的 Git 项目')
        }
        if (!isLocalHost(project.hostId) || !project.path) {
          throw workerError('action_failed', '无法确认项目本机 master 基线；请选择本机 Git 项目并创建或更新 refs/heads/master 后重试')
        }
        let masterCommit: string
        try {
          const resolved = await defaultExecGit(['rev-parse', '--verify', 'refs/heads/master^{commit}'], project.path, 5000)
          masterCommit = resolved.stdout.trim()
          if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(masterCommit)) throw new Error('Invalid master commit')
        } catch {
          throw workerError('action_failed', '项目缺少本地 master 基线，未创建排查工作区；请先在项目中创建或更新 refs/heads/master 后重试')
        }
        const name = deriveInvestigationWorktreeName(feature.name, feature.id)
        // workspace.create cannot set branchNameOverride. Its baseBranch is only the
        // starting ref, so a configured branch naming rule can reuse a feature branch.
        // The CLI forwards --branch separately; pin the base to the resolved local
        // master OID so repo defaults, remote refreshes and current HEAD cannot win.
        let created: { workspaceId: string }
        try {
          // Plugin project.list exposes repo IDs. CLI --project resolves logical projects.
          const raw = await activeOrcaCliExec([
            'worktree', 'create', '--repo', `id:${project.id}`,
            '--environment', 'local',
            '--name', name, '--branch', `investigation/${name}`,
            '--base-branch', masterCommit, '--no-parent', '--setup', 'skip', '--json'
          ], 30_000, { cwd: project.path })
          const reply = tryParseJsonObject(raw)
          if (reply?.ok === false) throw new Error(worktreeCliError(raw) ?? 'Orca CLI 拒绝创建工作区')
          const worktree = isRecord(reply?.result) && isRecord(reply.result.worktree) ? reply.result.worktree : null
          const id = worktree && nonEmptyString(worktree.id)
          if (reply?.ok !== true || !id) throw new Error('Orca CLI 未确认排查工作区已创建；请检查工作区列表后重试，勿重复创建')
          const key = isRecord(worktree.identity) && nonEmptyString(worktree.identity.key)
          if (worktree.repoId && worktree.repoId !== project.id) throw new Error('Orca 返回的工作区与排查项目不匹配')
          created = { workspaceId: workspaceListId(key || id) }
        } catch (error) {
          throw workerError('action_failed', `创建排查专属 Worktree 失败，未保存排查记录：${describeWorktreeFailure(error)}`)
        }
        const investigation = { ...feature.investigation, workspaceId: created.workspaceId }
        const attached = updateFeature(nextState, { id: feature.id, investigation })
        nextState = attached.state
        feature = attached.feature
        // Keep the dedicated id in both the feature linkage and investigation metadata.
        nextState = attachItemsToFeature(nextState, feature.id, { workspaceIds: [created.workspaceId] }).state
        feature = nextState.features.find((item) => item.id === feature.id) ?? feature
      }
      await saveState(orca.storage, nextState)
      // The panel may unmount while Orca switches workspaces. Complete the launch
      // in this worker request, after the dedicated workspace has been saved.
      if (input.launch && feature.investigation?.workspaceId) {
        try {
          const launched = await launchInvestigation({
            ...input.launch, featureId: feature.id, workspaceId: feature.investigation.workspaceId
          })
          const { feature: bound, snapshot, ...launch } = launched
          return { feature: bound, snapshot, launch }
        } catch (error) {
          const launchError = normalizeErrorMessage(error)
          const snapshot = await publishSnapshot({ refreshGit: false })
          const saved = snapshot.features.find((item) => item.id === feature.id) ?? feature
          return { feature: saved, snapshot, launchError }
        }
      }
      const snapshot = await publishSnapshot({ refreshGit: true, stateOverride: nextState })
      return { feature, snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('feature.update', async (input) => {
      const current = await loadState(orca.storage)
      let nextState: InvestigationState
      let feature
      try {
        ;({ state: nextState, feature } = updateFeature(current, input))
      } catch (error) {
        throw workerError('invalid_params', normalizeErrorMessage(error))
      }
      await saveState(orca.storage, nextState)
      const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      return { feature, snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('investigation.end', async (input) => {
      let current = await loadState(orca.storage)
      const feature = current.features.find((item) => item.id === input.featureId)
      if (!feature?.investigation) {
        throw workerError('invalid_params', '未找到可结束的问题排查记录')
      }
      if (endingInvestigations.has(feature.id)) {
        throw workerError('action_failed', '此排查正在结束，请稍后刷新')
      }
      if (launchingInvestigations.has(feature.id)) {
        throw workerError('action_failed', '此排查正在启动智能体，请稍后再结束')
      }
      endingInvestigations.add(feature.id)
      let holdsWorkspaceCleanupLock = false
      try {
      const session = feature.crossAgent
      const cleanup: {
        terminal: 'closed' | 'none' | 'chat-unsupported'
        preservedWorkspaceIds: string[]
        removedWorkspaceIds: string[]
        warnings: string[]
      } = { terminal: 'none', preservedWorkspaceIds: [], removedWorkspaceIds: [], warnings: [] }
      if (session?.terminalId && session.surface !== 'chat') {
        try {
          const result = await orca.host.call('terminal.close', { terminalId: session.terminalId })
          if (!result?.closed) throw new Error('Orca 未确认终端已关闭')
          cleanup.terminal = 'closed'
        } catch (error) {
          throw workerError('action_failed', `无法停止排查终端，排查尚未归档且会话绑定已保留：${normalizeErrorMessage(error)}`)
        }
      } else if (session?.surface === 'chat') {
        cleanup.terminal = 'chat-unsupported'
        cleanup.warnings.push('当前 Host API 没有单独停止聊天会话的方法；若关联工作区未能安全移除，Chat 可能仍在运行。')
      }
      if (session?.sessionId) {
        stopInvestigationResultPoll(feature.id, session.sessionId)
        await investigationCollectionsInFlight.get(`${feature.id}\u0000${session.sessionId}`)?.catch(() => undefined)
      }
      // The preview writes this deterministic file even without a bound session.
      // Never follow an arbitrary stored path outside the plugin-owned location.
      try {
        await removeCrossRepoContextFile(null, feature.id)
        if (session?.contextFilePath) {
          const removed = await removeCrossRepoContextFile(session.contextFilePath, feature.id)
          if (!removed) cleanup.warnings.push('会话上下文路径未作额外删除；仅清理本插件为此排查生成的默认临时文件。')
        }
      } catch (error) {
        throw workerError('action_failed', `无法清理排查临时上下文，排查尚未结束：${normalizeErrorMessage(error)}`)
      }
      // Resolve workspace ownership and safety from fresh Orca state after closing the agent terminal.
      const [workspaceResult, projects] = await Promise.all([
        orca.host.call('workspace.list', { includeStatus: false }),
        fetchProjects()
      ])
      const workspaceById = new Map((workspaceResult.workspaces ?? []).map((workspace) => [workspace.id, workspace]))
      const projectById = new Map(projects.map((project) => [project.id, project]))
      const removedSet = new Set<string>()
      const retained = new Map<string, string>()
      let workspaceIdsToRemove: string[] = []
      workspaceCleanupCount += 1
      holdsWorkspaceCleanupLock = true
      current = await loadState(orca.storage)
      const latestFeature = current.features.find((item) => item.id === feature.id)
      if (!latestFeature?.investigation) {
        throw workerError('action_failed', '排查记录在清理期间已发生变化，请刷新后重试')
      }
      // Only the persisted investigation-owned Worktree is eligible for cleanup.
      // Manually associated and shared workspaces remain untouched.
      workspaceIdsToRemove = latestFeature.investigation.workspaceId
        ? [latestFeature.investigation.workspaceId]
        : []
      for (const workspaceId of workspaceIdsToRemove) {
        const workspace = workspaceById.get(workspaceId)
        if (!workspace || workspace.projectId !== latestFeature.investigation.projectId) {
          retained.set(workspaceId, 'Orca 未能确认该工作区仍存在。')
          continue
        }
        const project = workspace.projectId ? projectById.get(workspace.projectId) : undefined
        if (!isLocalHost(workspace.hostId) || !isLocalHost(project?.hostId)) {
          retained.set(workspaceId, '该工作区位于远程主机，当前本机 CLI 无法验证其安全状态。')
          continue
        }
        if (!project || normalizeContextPath(workspace.path) === normalizeContextPath(project.path)) {
          retained.set(workspaceId, '该工作区是项目根目录或无法确认项目根目录，因此予以保留。')
          continue
        }
        const isShared = current.features.some((other) => {
          if (other.id === feature.id) return false
          if (other.workspaceIds.includes(workspaceId)) return true
          return other.branchRefs.some((ref) =>
            ref.projectId === workspace.projectId &&
            normalizeBranchName(ref.branch) === normalizeBranchName(workspace.branch)
          )
        })
        if (isShared) {
          retained.set(workspaceId, '该工作区也关联到其他需求，予以保留。')
          continue
        }
        if (workspace.kind === 'worktree') {
          try {
            const status = await defaultExecGit(
              ['status', '--porcelain', '--untracked-files=all'], workspace.path, 5000
            )
            if (status.stdout.trim()) {
              retained.set(workspaceId, '该 Git Worktree 含有未提交或未跟踪改动，予以保留。')
              continue
            }
          } catch {
            retained.set(workspaceId, '无法检查该 Git Worktree 的改动状态，予以保留。')
            continue
          }
        }
        const selector = workspace.id.startsWith('identity:') ? workspace.id : `id:${workspace.id}`
        try {
          const raw = await activeOrcaCliExec(
            ['worktree', 'rm', '--worktree', selector, '--json'], 30_000, { cwd: project.path }
          )
          const result = tryParseJsonObject(raw)
          if (result?.ok !== true || !isRecord(result.result)) {
            throw new Error('Orca CLI 未确认工作区已移除')
          }
          removedSet.add(workspaceId)
        } catch (error) {
          retained.set(workspaceId, `Orca 未能安全移除该工作区：${normalizeErrorMessage(error)}`)
        }
      }
      cleanup.removedWorkspaceIds = [...removedSet]
      cleanup.preservedWorkspaceIds = workspaceIdsToRemove.filter((id) => !removedSet.has(id))
      for (const [workspaceId, reason] of retained) {
        cleanup.warnings.push(`工作区 ${workspaceId} 已保留：${reason}`)
      }
      // Host calls and collection can yield; preserve the latest records and other features.
      current = await loadState(orca.storage)
      for (const workspaceId of removedSet) {
        current = removeWorkspaceFromAllFeatures(current, new Set([workspaceId])).state
      }
      let nextState = current
      let updatedFeature = feature
      if (feature.crossAgent) {
        ;({ state: nextState, feature: updatedFeature } = setFeatureCrossAgent(nextState, feature.id, null))
      }
      ;({ state: nextState, feature: updatedFeature } = updateFeature(nextState, {
        id: feature.id,
        status: 'archived'
      }))
      await saveState(orca.storage, nextState)
      const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      const message = [
        '排查已结束并归档；记录已保留。',
        cleanup.terminal === 'closed' ? '排查终端已停止。' : '',
        '已清理本插件生成的临时上下文并解除会话绑定。',
        cleanup.removedWorkspaceIds.length
          ? `已移除 ${cleanup.removedWorkspaceIds.length} 个安全的关联工作区。`
          : '',
        ...cleanup.warnings
      ].filter(Boolean).join(' ')
      return { feature: updatedFeature, snapshot, message, cleanup }
      } finally {
        if (holdsWorkspaceCleanupLock) workspaceCleanupCount -= 1
        endingInvestigations.delete(feature.id)
      }
    })
  )

  disposables.push(
    orca.panels.handle('feature.attachWorkspaces', async (input) => {
      const workspaceIds = input.workspaceIds ?? []
      const branchRefs = input.branchRefs ?? []
      if (workspaceIds.length === 0 && branchRefs.length === 0) {
        throw workerError('invalid_params', '请选择至少一个工作区或本地分支')
      }
      const current = await loadState(orca.storage)
      let nextState: InvestigationState
      let feature
      try {
        ;({ state: nextState, feature } = attachItemsToFeature(current, input.featureId, {
          workspaceIds,
          branchRefs
        }))
      } catch (error) {
        throw workerError('invalid_params', normalizeErrorMessage(error))
      }
      assertWorkspaceCleanupIdle()
      await saveState(orca.storage, nextState)
      const snapshot = await publishSnapshot({ refreshGit: true, stateOverride: nextState })
      return { feature, snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('workspace.open', async (input) => {
      if (!input.workspaceId?.trim()) {
        throw workerError('invalid_params', 'workspaceId 不能为空')
      }
      const res = await orca.host.call('workspace.open', { workspaceId: input.workspaceId })
      return { opened: Boolean(res.opened) }
    })
  )

  disposables.push(
    orca.panels.handle('investigation.agents', async () => {
      const raw = JSON.parse(await activeOrcaCliExec(['agent', 'installed', '--json'], 10000))
      if (!raw.ok || !Array.isArray(raw.result?.agents)) {
        throw workerError('action_failed', '无法读取已安装智能体，请刷新列表后重试')
      }
      return { agents: raw.result.agents.filter((agent: unknown) =>
        isRecord(agent) && nonEmptyString(agent.id) && nonEmptyString(agent.name)
      ).map((agent: { id: string; name: string; default?: boolean }) => ({
        id: agent.id, name: agent.name, default: agent.default === true
      })) }
    })
  )

  disposables.push(orca.panels.handle('investigation.launchAgent', launchInvestigation))

  async function launchInvestigation(input: LaunchAgentInput & { featureId: string; knowledgeQuery?: boolean }) {
    const featureId = input.featureId?.trim()
    const workspaceId = workspaceListId(input.workspaceId ?? '')
    const agent = input.agent?.trim()
    if (!featureId || !workspaceId || !agent) {
      throw workerError('invalid_params', '排查条目、工作区和智能体均不能为空')
    }
    if (launchingInvestigations.has(featureId)) {
      throw workerError('action_failed', '此排查正在启动智能体，请勿重复启动')
    }
    launchingInvestigations.add(featureId)
    try {
      const current = await loadState(orca.storage)
      const feature = current.features.find((item) => item.id === featureId)
      if (!feature?.investigation) {
        throw workerError('invalid_params', '未找到对应的问题排查条目')
      }
      if (feature.status === 'archived') {
        throw workerError('invalid_params', '已归档的排查条目不能启动智能体')
      }
      if (endingInvestigations.has(featureId)) {
        throw workerError('action_failed', '此排查正在结束，不能启动智能体')
      }
      if (feature.investigation.workspaceId !== workspaceId) {
        throw workerError('invalid_params', '排查智能体只能使用该排查专属 Worktree')
      }
      if (feature.crossAgent) {
        throw workerError('action_failed', '此排查已绑定智能体，请返回已绑定智能体会话，避免重复启动')
      }

      const snapshot = await buildSnapshot({ refreshGit: false, stateOverride: current })
      const workspace = snapshot.workspaces[workspaceId]
      if (!workspace || workspace.kind !== 'worktree' || workspace.projectId !== feature.investigation.projectId) {
        throw workerError('invalid_params', '工作区已不可用或与此排查项目不匹配，请刷新后重试')
      }

      const launched = await launchAgentWithSurface(
        {
          workspaceId,
          workspacePath: isLocalHost(workspace.hostId) ? workspace.path : null,
          agent,
          prompt: input.prompt?.trim() || `只读诊断问题「${feature.name}」：检查代码并提供证据、未确认项和建议，不要修改代码。`,
          surface: normalizeSurfaceParam(input.surface),
          focus: true
        },
        { host: orca.host, log: orca.log }
      )

      const crossAgent: FeatureCrossAgent = {
        workspaceId,
        terminalId: launched.terminalId,
        agent,
        launchedAt: Date.now(),
        hostWorkspaceName: workspace.branch
          ? `${workspace.projectName} · ${workspace.branch}`
          : workspace.projectName,
        contextFilePath: null,
        surface: launched.surface,
        sessionId: launched.sessionId,
        knowledgeQuery: input.knowledgeQuery === true,
        ...(launched.surface === 'chat' && launched.sessionId ? { collection: { state: 'waiting' as const } } : {})
      }
      const { state: nextState, feature: updatedFeature } = setFeatureCrossAgent(
        current,
        featureId,
        crossAgent
      )
      await saveState(orca.storage, nextState)
      if (launched.surface === 'chat' && launched.sessionId) {
        scheduleInvestigationResultPoll(featureId, launched.sessionId)
      }
      const updatedSnapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      return {
        ...launched,
        message: launched.surface === 'chat'
          ? `${launched.message}，答复完成后会自动写回排查记录`
          : launched.message,
        feature: updatedFeature,
        snapshot: updatedSnapshot
      }
    } finally {
      launchingInvestigations.delete(featureId)
    }
  }

  disposables.push(
    orca.panels.handle('investigation.collectAgentResult', async (input) => {
      const featureId = input.featureId?.trim()
      if (!featureId) throw workerError('invalid_params', '排查条目不能为空')
      const current = await loadState(orca.storage)
      const feature = current.features.find((item) => item.id === featureId)
      const session = feature?.crossAgent
      if (!feature?.investigation || feature.status === 'archived' || !session?.sessionId || session.surface !== 'chat') {
        throw workerError('action_failed', '此排查条目没有可收取的聊天智能体会话')
      }
      const result = await collectInvestigationResult(featureId, session.sessionId)
      if (result.kind === 'pending') {
        stoppedInvestigationPolls.delete(`${featureId}\u0000${session.sessionId}`)
        scheduleInvestigationResultPoll(featureId, session.sessionId)
        const state = await loadState(orca.storage)
        return { feature: state.features.find((item) => item.id === featureId)!,
          snapshot: await buildSnapshot({ refreshGit: false, stateOverride: state }), message: '正在查询知识库' }
      }
      stopInvestigationResultPoll(featureId, session.sessionId)
      if (result.kind === 'stale') {
        throw workerError('conflict', '当前排查记录已切换智能体会话，请刷新后重试')
      }
      return {
        feature: result.feature,
        snapshot: result.snapshot,
        message: result.message
      }
    })
  )

  disposables.push(
    orca.panels.handle('feature.previewContext', async (input) => {
      const featureId = input.featureId?.trim()
      if (!featureId) {
        throw workerError('invalid_params', 'featureId 不能为空')
      }
      const current = await loadState(orca.storage)
      const feature = current.features.find((f) => f.id === featureId)
      if (!feature) {
        throw workerError('invalid_params', `未找到需求: ${featureId}`)
      }

      const includeGit = input.includeGit ?? true
      const includeConversations = input.includeConversations ?? true
      const { targets, availableTargets, defaultTargetWorkspaceId } =
        await resolveFeatureContextTargets(feature)

      const summary = await collectFeatureContext(feature, targets, {
        includeGit,
        includeConversations,
        execOrcaCli: activeOrcaCliExec
      })
      const initialBuilt = buildCrossRepoPrompt(summary, {
        includeGit,
        includeConversations
      })
      const contextFilePath = await writeCrossRepoContextFile(feature.id, initialBuilt.fullMarkdown)

      return {
        featureId: feature.id,
        repoCount: summary.repoCount,
        commitCount: summary.commitCount,
        dirtyRepoCount: summary.dirtyRepoCount,
        conversationCount: summary.conversationCount,
        defaultTargetWorkspaceId,
        availableTargets,
        previewMarkdown: initialBuilt.fullMarkdown,
        contextFilePath
      }
    })
  )

  disposables.push(
    orca.panels.handle('feature.focusCrossAgent', async (input) => {
      const featureId = input.featureId?.trim()
      if (!featureId) {
        throw workerError('invalid_params', 'featureId 不能为空')
      }
      const current = await loadState(orca.storage)
      const feature = current.features.find((f) => f.id === featureId)
      if (!feature) {
        throw workerError('invalid_params', `未找到需求: ${featureId}`)
      }
      const crossAgent = feature.crossAgent
      if (!crossAgent) {
        throw workerError('action_failed', '该需求尚未绑定跨仓智能体会话')
      }

      if (crossAgent.surface === 'chat' || !crossAgent.terminalId) {
        await orca.host.call('workspace.open', { workspaceId: crossAgent.workspaceId })
        return {
          ok: true,
          focusedTerminal: false,
          fellBackToWorkspace: false,
          message: '已切换到跨仓聊天所在工作区'
        }
      }

      if (orca.host.has('terminal.focus')) {
        try {
          const res = await orca.host.call('terminal.focus', {
            terminalId: crossAgent.terminalId
          })
          if (res?.focused) {
            return {
              ok: true,
              focusedTerminal: true,
              fellBackToWorkspace: false,
              message: `已切回跨仓会话（${crossAgent.agent} · ${crossAgent.hostWorkspaceName}）`
            }
          }
        } catch (error) {
          orca.log(`feature.focusCrossAgent: terminal.focus failed: ${normalizeErrorMessage(error)}`)
        }
      }

      await orca.host.call('workspace.open', { workspaceId: crossAgent.workspaceId })
      return {
        ok: true,
        focusedTerminal: false,
        fellBackToWorkspace: true,
        message: `原会话终端已关闭或不可聚焦，已切回宿主工作区「${crossAgent.hostWorkspaceName}」`
      }
    })
  )

  // --- Event Subscriptions ---

  async function handleEventRefresh(refreshGit: boolean): Promise<void> {
    if (inFlightRefresh) {
      await inFlightRefresh.catch(() => undefined)
    }
    const run = publishSnapshot({ refreshGit }).finally(() => {
      if (inFlightRefresh === run) {
        inFlightRefresh = null
      }
    })
    inFlightRefresh = run
    await run
  }

  disposables.push(
    orca.events.on('workspace.created', async () => {
      branchCache.clear()
      await handleEventRefresh(true)
    })
  )

  disposables.push(
    orca.events.on('workspace.removed', async (payload) => {
      const idsToRemove = new Set<string>([payload.workspaceId])
      if (payload.workspaceListId) {
        idsToRemove.add(payload.workspaceListId)
      }
      for (const id of idsToRemove) {
        gitCache.delete(id)
      }
      branchCache.clear()
      const current = await loadState(orca.storage)
      const { state: nextState, changed } = removeWorkspaceFromAllFeatures(current, idsToRemove)
      if (changed) {
        await saveState(orca.storage, nextState)
      }
      await handleEventRefresh(false)
    })
  )

  disposables.push(
    orca.events.on('workspace.changed', async () => {
      await handleEventRefresh(false)
    })
  )

  disposables.push(
    orca.events.on('agent.status.changed', async () => {
      await handleEventRefresh(false)
    })
  )

  void loadState(orca.storage)
    .then(async (state) => {
      for (const feature of state.features) {
        const session = feature.crossAgent
        if (feature.investigation && feature.status !== 'archived' && session?.surface === 'chat' && session.sessionId &&
          session.collection?.state !== 'collected' && !feature.investigation.findings.includes(`[Orca 智能体结果 ${session.sessionId}]`)) {
          scheduleInvestigationResultPoll(feature.id, session.sessionId)
        }
      }
    })
    .catch(() => undefined)

  activeDisposables.push(...disposables)
}

export function deactivate(): void {
  while (activeDisposables.length > 0) {
    const disposable = activeDisposables.pop()
    try {
      disposable?.dispose()
    } catch {
      // Ignore cleanup errors on shutdown.
    }
  }
}
