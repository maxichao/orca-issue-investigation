import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { pilotService } from './pilot'
import type { PilotConversation, PilotTarget, RemoteBoard, RemoteRecord, RemoteRef } from './protocol'

type Pilot = Pick<ReturnType<typeof pilotService>, 'pairing' | 'remote' | 'records' | 'conversation' | 'openWorkspace'>
type Binding = { session: string; agent: string; project: string }
type Entry = { row: RemoteRecord; binding?: Binding; pilotId?: string; session: string }
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const states = new Set(['in-progress', 'testing', 'merging', 'archived'])
const invalid = () => Error('Windows 身份或记录格式无法核验')
const stale = () => Error('原对话无法核验，请刷新 Windows 记录')
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
const keyFor = (target: PilotTarget, ...fields: string[]) => createHash('sha256')
  .update(JSON.stringify([target.environment, target.installation, target.runtime, target.revision, ...fields])).digest('hex')

// The installed V2 reader selects the one active plugin. Keep the historical entry point
// first, falling back to its Git location only when the original script is absent.
const command = [
  '$root = Join-Path $env:APPDATA "orca/plugins-data"',
  'foreach ($key in "local.issue-investigation","maxichao.issue-investigation") {',
  '  $path = Join-Path $root "$key/read-investigations.ps1"',
  '  if (Test-Path -LiteralPath $path -PathType Leaf) { & $path; exit $LASTEXITCODE }',
  '}',
  'exit 2'
].join('\n')

export function readProjection(target: PilotTarget): Promise<string> {
  const alias = target.name
  if (!alias || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(alias)) throw invalid()
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/ssh', [
      '-T', '-n', '-o', 'BatchMode=yes', '-o', 'UseKeychain=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'UpdateHostKeys=no', '-o', 'ConnectTimeout=6', '-o', 'ClearAllForwardings=yes',
      '-o', 'ForwardAgent=no', alias, 'pwsh.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(command, 'utf16le').toString('base64')
    ], { encoding: 'utf8', timeout: 15000, maxBuffer: 2 * 1024 * 1024 }, (err, out) => {
      if (err) reject(Error('Windows 离线或只读入口不可用'))
      else resolve(out)
    })
  })
}

export function parseProjection(raw: string, target: PilotTarget): Entry[] {
  const data = JSON.parse(raw.replace(/^\uFEFF/, ''))
  if (data?.contract !== 'issue-investigation.readonly.v1' || data.interfaceVersion !== 2 ||
      data.metadata?.environment !== 'win32-local' || data.metadata.installation !== target.installation ||
      data.metadata.runtime !== target.runtime || data.ok === false || data.error || !Array.isArray(data.records)) throw invalid()
  const ids = new Set<string>()
  const sessions = new Map<string, Entry>()
  const entries: Entry[] = []
  for (const item of data.records) {
    const summary = item?.summary
    if (!text(item?.id) || ids.has(item.id) || !text(item.title) || !states.has(item.status) ||
        (item.archived !== undefined && item.archived !== (item.status === 'archived')) ||
        (item.project !== null && typeof item.project !== 'string') ||
        typeof summary?.findingsPreview !== 'string' || typeof summary.nextStepPreview !== 'string' ||
        typeof summary.truncated !== 'boolean') throw invalid()
    ids.add(item.id)
    const agent = item.crossAgent
    const session = text(agent?.sessionId) && uuid.test(agent.sessionId) ? agent.sessionId.toLowerCase() : ''
    const project = item.project?.trim() || ''
    const binding = session && agent.unique === true && agent.surface === 'chat' && text(agent.agent) &&
      ['ready', 'unverified'].includes(item.health) && project && /^[a-z][a-z0-9-]{0,63}$/.test(agent.agent)
      ? { session, agent: agent.agent, project } : undefined
    const entry: Entry = { session, binding, row: {
      key: keyFor(target, 'native', item.id, session, project, item.status, agent?.agent ?? ''),
      name: item.title.trim(), project: project || '项目未关联', status: item.status,
      findings: summary.findingsPreview.trim().replace(/^\[Orca 智能体结果 [\da-f-]{36}\]\s*来源：[^；]+；收取时间：\S+\s+/i, ''),
      nextStep: summary.nextStepPreview.trim(), truncated: summary.truncated, canReadChat: !!binding, fromPilot: false
    } }
    const previous = session && sessions.get(session)
    if (previous) {
      // Prefer a current case over an archived duplicate. Ambiguous links never navigate.
      if (previous.row.status === 'archived' && item.status !== 'archived') previous.row = entry.row
      previous.row.canReadChat = false
      previous.binding = undefined
      continue
    }
    if (session) sessions.set(session, entry)
    entries.push(entry)
  }
  return entries
}

export function remoteRecords(pilot: Pilot, canRead: () => boolean, canOpen: () => boolean,
  read = readProjection, platform = process.platform) {
  async function project(host: string) {
    if (!canRead() || typeof host !== 'string') throw invalid()
    const target = await pilot.pairing(undefined, host.trim())
    const [projection, repos, runs] = await Promise.all([
      read(target).then(raw => parseProjection(raw, target)).catch(() => null),
      pilot.remote(target, ['repo', 'list'], 5000).catch(() => null),
      pilot.records()
    ])
    await pilot.pairing(target)
    const entries: Entry[] = projection ?? []
    const seen = new Set(entries.map(e => e.session))
    for (const run of runs) {
      // A refused or pending request without a chat is only a request, not an investigation.
      if (!uuid.test(run.session) || !run.workspace || run.target.environment !== target.environment ||
          run.target.installation !== target.installation || seen.has(run.session.toLowerCase())) continue
      const session = run.session.toLowerCase()
      seen.add(session)
      entries.push({ session, pilotId: run.id, row: {
        key: keyFor(target, 'pilot', run.id, session, run.repo, run.workspace, run.agent),
        name: run.title, project: run.repo, status: 'in-progress', findings: run.result.slice(0, 2000), nextStep: run.status,
        truncated: run.result.length > 2000, fromPilot: true, canReadChat: run.target.revision === target.revision && run.target.runtime === target.runtime
      } })
    }
    const names = new Map<string, string>()
    if (Array.isArray(repos?.repos)) for (const repo of repos.repos) {
      if (text(repo?.id) && text(repo.displayName)) names.set(repo.id, repo.displayName)
    }
    for (const { row } of entries) row.project = names.get(row.project) ?? row.project
    return { target, entries, failed: !projection }
  }

  async function list(host: string): Promise<RemoteBoard> {
    if (platform !== 'darwin') return { localOnly: true, rows: [] }
    try {
      const { entries, failed } = await project(host)
      const rows = entries.map(e => e.row)
      if (Buffer.byteLength(JSON.stringify(rows)) > 320 * 1024 || rows.length > 350) {
        return { rows: [], unavailable: 'Windows 记录过多，超出面板显示限制，请在原工作台查看。' }
      }
      return failed ? { rows, unavailable: 'Windows 本机记录读取失败，请检查 SSH、V2 入口和配对身份。' } : { rows }
    } catch {
      return { rows: [], unavailable: 'Windows 记录无法核验。请检查配对连接，多台主机时在「配对 Windows」填写主机名称。' }
    }
  }

  async function resolve(ref: RemoteRef) {
    if (platform !== 'darwin' || !text(ref?.key)) throw stale()
    const { target, entries } = await project(ref.host)
    const entry = entries.find(e => e.row.key === ref.key)
    if (!entry?.row.canReadChat) throw stale()
    if (entry.pilotId) return { pilotId: entry.pilotId }
    const binding = entry.binding
    if (!binding) throw stale()
    const id = 'orca_session_id:' + binding.session
    const info = await pilot.remote(target, ['agent', 'show', id])
    const owner = Array.isArray(info.places) && info.places.length === 1 ? info.places[0] : null
    if (info.orcaSessionId !== binding.session || info.kind !== 'chat' || owner?.kind !== 'chat' ||
        owner.orcaSessionId !== binding.session || owner.agent !== binding.agent || owner.terminal != null ||
        owner.hostId !== 'local' || !text(owner.worktreeId) || !owner.worktreeId.startsWith(binding.project + '::')) throw stale()
    const { worktree } = await pilot.remote(target, ['worktree', 'show', '--worktree', 'id:' + owner.worktreeId])
    if (worktree?.id !== owner.worktreeId || worktree.repoId !== binding.project ||
        worktree.hostId !== 'local' || !uuid.test(worktree.instanceId)) throw stale()
    await pilot.pairing(target)
    return { target, binding, id, worktree, title: text(owner.title) ? owner.title : binding.agent }
  }

  async function chat(ref: RemoteRef): Promise<PilotConversation> {
    try {
      const link = await resolve(ref)
      if ('pilotId' in link && link.pilotId) return await pilot.conversation(link.pilotId)
      if (!link.binding) throw stale()
      const history = await pilot.remote(link.target, ['agent', 'read', link.id, '--limit', '100'])
      if (history.orcaSessionId !== link.binding.session || history.agent !== link.binding.agent ||
          history.kind !== 'chat' || history.source !== 'chat' || !Array.isArray(history.entries)) throw stale()
      const messages: PilotConversation['messages'] = []
      let size = 0, limited = history.limited === true
      for (const item of history.entries.slice(-100).reverse()) {
        if (item?.kind !== 'message' || !['user', 'assistant'].includes(item.role) || !text(item.text)) continue
        if (size >= 48000) { limited = true; break }
        const body = item.text.slice(0, Math.min(7000, 48000 - size))
        limited ||= body.length < item.text.length
        size += body.length
        messages.unshift({ role: item.role, text: body })
      }
      return { session: link.binding.session, title: link.title, limited, messages }
    } catch { throw stale() }
  }

  async function open(ref: RemoteRef) {
    if (!canOpen()) throw stale()
    try {
      const link = await resolve(ref)
      if ('pilotId' in link && link.pilotId) return await pilot.openWorkspace(link.pilotId)
      if (!link.binding) throw stale()
      const result = await pilot.remote(link.target, ['worktree', 'activate', '--worktree', 'identity:wt2:local:' + link.worktree.instanceId])
      if (result.activated !== true || result.hostWindow !== 'requested' || result.worktreeId !== link.worktree.id) throw stale()
      return '已请求 Windows 打开原工作区，请选择聊天标签「' + link.title + '」'
    } catch { throw stale() }
  }
  return { list, chat, open }
}
