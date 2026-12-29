import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaCliError, OrcaCliExecFn } from './context'
import type { OrcaWorkerApi } from 'orca/worker'
import type { PilotConversation, PilotInput, PilotRun, PilotTarget } from './protocol'

const key = 'pilot.runs.v1'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const uncertain = '请求状态待核对，禁止重复发起'
const refusal = 'agent_launch_surface_unavailable'
const rejected = '创建前已拒绝：当前环境无法打开该智能体的原生聊天（' + refusal + '）'
const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const fingerprint = (input: PilotInput) => digest([input.target.installation, input.repo, input.branch, input.title.trim()])
const investigation = (id: string) => 'investigation/' + id.slice(0, 16)

// A legacy request needs independent, machine-local evidence of pre-create refusal.
// Never infer non-delivery from a missing branch, empty session, or elapsed time.
function localRefusalProof(): string {
  if (process.platform !== 'darwin') return ''
  try {
    const file = join(homedir(), '.local', 'state', 'orca-issue-investigation', 'verified-refusal-v1')
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 65) return ''
    return readFileSync(file, 'utf8').trim()
  } catch { return '' }
}
export function recoverVerified(run: PilotRun, proof: string): PilotRun {
  if (run.attempt !== undefined || run.status !== uncertain || run.workspace !== '' || run.session !== '' ||
      run.result !== '' || run.requestId || run.instance || run.agent !== 'antigravity' ||
      typeof run.title !== 'string' || !run.target || run.id !== fingerprint(run)) return run
  return proof === digest([run.id, run.agent, run.target.environment, run.target.runtime, run.target.revision])
    ? { ...run, attempt: 1, rejectedBeforeCreate: true, status: rejected } : run
}

class BeforeCreate extends Error {}
class ChatUnavailable extends Error {}
function strictRefusal(raw: string, target: PilotTarget) {
  try {
    const reply = JSON.parse(raw)
    return reply.ok === false && reply._meta?.runtimeId === target.runtime && reply.result === undefined &&
      reply.error?.code === refusal && reply.error.data == null
  } catch { return false }
}

export function pilotService(orca: Pick<OrcaWorkerApi, 'storage' | 'grantedCapabilities'>, exec: OrcaCliExecFn,
  sessionFromReceipt: (raw: string) => string | null, readReply: (raw: string) => { state: string | null; lastAssistantMessage: string | null } | null) {
  let queue = Promise.resolve()
  function serial<T>(fn: () => Promise<T>) {
    const next = queue.then(fn)
    queue = next.then(() => {}, () => {})
    return next
  }
  function requireAccess(...caps: string[]) {
    for (const cap of caps) if (!orca.grantedCapabilities.includes(cap)) throw Error('缺少插件授权：' + cap)
  }
  async function pairing(expected?: PilotTarget, name = ''): Promise<PilotTarget> {
    requireAccess('workspace:read')
    const response = JSON.parse(await exec(['environment', 'list', '--json'], 8000))
    const matches = response.ok && response.result.environments.filter((e: { id: string; name: string; hostPlatform: string }) =>
      e.hostPlatform === 'win32' && (expected ? e.id === expected.environment : !name || e.name === name))
    if (!Array.isArray(matches) || matches.length !== 1) throw Error('请核对 Windows 配对主机名称；存在多个主机时请指定名称')
    const e = matches[0]
    const target = { name: e.name, environment: e.id, installation: e.installationId, runtime: e.runtimeId, revision: e.pairingRevision }
    if (![target.environment, target.installation, target.runtime].every(v => typeof v === 'string' && uuid.test(v)) ||
        !Number.isSafeInteger(target.revision)) throw Error('配对身份不完整')
    if (expected && (expected.environment !== target.environment || expected.runtime !== target.runtime ||
        expected.installation !== target.installation || expected.revision !== target.revision)) throw Error('配对身份已变化，请核对目标主机')
    return target
  }
  async function remote(target: PilotTarget, args: string[], timeout = 12000) {
    const launching = args[0] === 'worktree' && args[1] === 'create' && args.includes('--agent')
    let raw: string
    try {
      raw = await exec([...args, '--environment', target.environment, '--json'], timeout)
    } catch (error) {
      const cli = error as OrcaCliError
      const outputs = [cli?.stdout, cli?.stderr].filter((v): v is string => !!v?.trim())
      if (launching && !cli?.killed && !cli?.signal && outputs.length === 1 && strictRefusal(outputs[0], target)) {
        throw new BeforeCreate()
      }
      throw error
    }
    if (launching && strictRefusal(raw, target)) throw new BeforeCreate()
    const reply = JSON.parse(raw)
    if (reply.ok !== true || reply._meta?.runtimeId !== target.runtime || !reply.result) throw Error('未收到目标主机的有效回执')
    return reply.result
  }
  async function catalog(expected?: PilotTarget, name = '') {
    requireAccess('agent:read')
    const target = await pairing(expected, name)
    const [setups, agents] = await Promise.all([remote(target, ['project', 'setups']), remote(target, ['agent', 'installed'])])
    type Setup = { id: string; repoId: string; displayName: string; kind: string; hostId: string; setupState: string }
    const projects = (setups.setups as Setup[]).filter(s => s.hostId === 'local' && s.kind === 'git' &&
      s.setupState === 'ready' && uuid.test(s.repoId) && uuid.test(s.id))
      .map(s => ({ id: s.repoId, setup: s.id, name: s.displayName }))
    return { target, projects,
      agents: agents.agents.map((a: { id: string }) => a.id) as string[] }
  }
  async function branches(input: { target: PilotTarget; repo: string; query: string }): Promise<string[]> {
    if (!input.target || !uuid.test(input.repo) || !input.query?.trim() || input.query.length > 250 || input.query.startsWith('-')) throw Error('请选择项目并输入分支关键词')
    const target = await pairing(input.target)
    return (await remote(target, ['repo', 'search-refs', '--repo', 'id:' + input.repo, '--query', input.query, '--limit', '100'])).refs
      .filter((ref: string) => /^refs\/(heads|remotes)\//.test(ref))
  }
  async function stored(): Promise<PilotRun[]> {
    requireAccess('storage:own')
    return (await orca.storage.get(key) ?? []) as PilotRun[]
  }
  async function records() {
    const rows = await stored()
    const proof = rows.some(row => row.attempt === undefined && row.status === uncertain) ? localRefusalProof() : ''
    return proof ? rows.map(row => recoverVerified(row, proof)) : rows
  }
  async function save(run: PilotRun) {
    await orca.storage.set(key, [run, ...(await stored()).filter(row => row.id !== run.id)])
    return run
  }
  async function lookup(id: string) {
    const run = (await records()).find(r => r.id === id)
    if (!run) throw Error('找不到远端排查记录')
    return run
  }

  function checkWorkspace(run: PilotRun, worktree: { id: string; repoId: string; hostId: string; branch: string; instanceId?: string }) {
    if (worktree?.id !== run.workspace || !run.workspace.startsWith(run.repo + '::') ||
        worktree.repoId !== run.repo || worktree.hostId !== 'local' ||
        worktree.branch?.replace(/^refs\/heads\//, '') !== investigation(run.id) ||
        (run.instance && run.instance !== worktree.instanceId)) throw Error('原排查工作区或分支已变化')
  }

  // Paired 1.4.326 launch cannot present registered agents. Use Windows Orca's own
  // CLI to create an empty native tab. Only validated or generated UUIDs enter the command.
  // Neither the title, project path nor any agent input goes through PowerShell.
  async function launchAntigravity(run: PilotRun) {
    if (typeof run.instance !== 'string' || !uuid.test(run.instance)) throw Error('缺少 Windows 工作区实例标识')
    const selector = 'identity:wt2:local:' + run.instance
    const marker = 'PILOT:' + randomUUID() + ':'
    const command = '$r = orca.exe agent launch --environment local --surface chat --agent antigravity --worktree ' +
      selector + ' --json | ConvertFrom-Json; Write-Output ("' + marker + '" + ($r | ConvertTo-Json -Depth 8 -Compress) + ":END")'
    const { terminal } = await remote(run.target, ['terminal', 'create', '--worktree', selector,
      '--title', 'Orca · 启动原生聊天', '--shell', 'powershell.exe', '--command', command], 20000)
    const handle = terminal?.handle
    if (typeof handle !== 'string' || !handle.startsWith('term_') || !uuid.test(handle.slice(5)) ||
        terminal.worktreeId !== run.workspace || terminal.executionHostId !== 'local' ||
        terminal.hostPlatform !== 'win32') throw Error('无法确认启动窗口')
    try {
      const deadline = Date.now() + 30000
      while (Date.now() < deadline) {
        const output: { handle: string; tail: string[]; status: string } =
          (await remote(run.target, ['terminal', 'read', '--terminal', handle, '--limit', '100'])).terminal
        if (output?.handle !== handle || !Array.isArray(output.tail)) throw Error('无法确认启动回执')
        const frames = output.tail.join('').split(marker + '{')
        if (frames.length > 2) throw Error('启动回执重复')
        const end = frames[1]?.indexOf('}:END') ?? -1
        if (end >= 0) {
          const reply = JSON.parse('{' + frames[1].slice(0, end + 1))
          if (reply._meta?.runtimeId !== run.target.runtime) throw Error('启动主机不匹配')
          if (reply.ok === false && reply.error?.code === refusal) throw new ChatUnavailable()
          return reply.ok === true ? reply.result : null
        }
        if (output.status === 'exited') break
        await new Promise(resolve => setTimeout(resolve, 750))
      }
      throw Error('未收到 Windows 原生聊天回执')
    } finally {
      await remote(run.target, ['terminal', 'close', '--terminal', handle]).catch(() => {})
    }
  }

  async function verifySession(run: PilotRun, empty = false) {
    if (!uuid.test(run.session)) throw Error('缺少原聊天标识')
    const target = await pairing(run.target)
    const sessionId = 'orca_session_id:' + run.session
    const info = await remote(target, ['agent', 'show', sessionId])
    const owner = info.places?.length === 1 ? info.places[0] : null
    // A newly launched blank tab has no place until the first turn. Only a
    // verified structured launch for this workspace can enter this path.
    const blankTab = empty && Array.isArray(info.places) && info.places.length === 0
    const boundTab = owner?.orcaSessionId === run.session && owner.agent === run.agent && owner.kind === 'chat' &&
      owner.terminal == null && owner.hostId === 'local' && owner.worktreeId === run.workspace
    if (info.orcaSessionId !== run.session || info.kind !== 'chat' || !Array.isArray(info.places) || !(blankTab || boundTab)) {
      throw Error('无法核对原会话所属的远端工作区')
    }
    const { worktree } = await remote(target, ['worktree', 'show', '--worktree', 'id:' + run.workspace])
    checkWorkspace(run, worktree)
    const history = await remote(target, ['agent', 'read', sessionId, '--limit', empty ? '1' : '100'])
    if (history.orcaSessionId !== run.session || history.kind !== 'chat' || history.agent !== run.agent ||
        history.source !== 'chat' || !Array.isArray(history.entries) ||
        (empty && (history.limited !== false || history.entries.length || history.state))) throw Error('聊天记录与原会话不一致')
    return { history, title: owner?.title ?? '', target, sessionId }
  }

  async function launch(input: PilotInput, retry = false) {
    requireAccess('workspace:create', 'workspace:write', 'agent:launch', 'storage:own')
    if (!input.target || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 400) throw Error('请填写 400 字以内的问题标题')
    const id = fingerprint(input)
    const previous = (await records()).find(r => r.id === id)
    if (previous && !retry) return previous
    if (retry && (!previous?.rejectedBeforeCreate || previous.attempt !== 1 || previous.workspace ||
        previous.session || previous.requestId || previous.instance || previous.result)) throw Error('无法确认创建前拒绝，禁止重复发起')
    const localChat = input.agent === 'antigravity'
    if (localChat) requireAccess('terminal:send', 'terminal:read')
    const { target, projects, agents } = await catalog(input.target)
    const project = projects.find(p => p.id === input.repo)
    if (!project || !agents.includes(input.agent)) throw Error('远端项目或智能体已不可用')
    const refs = await branches({target, repo: input.repo, query: input.branch.replace(/^refs\/(heads|remotes)\//, '')})
    if (!refs.includes(input.branch)) throw Error('远端分支已不可用')
    const name = investigation(id)
    if (retry) {
      const existing = await remote(target, ['repo', 'search-refs', '--repo', 'id:' + input.repo, '--query', id.slice(0, 16), '--limit', '100'])
      const list = await remote(target, ['worktree', 'list', '--repo', 'id:' + input.repo, '--limit', '500'])
      if (existing.truncated !== false || !Array.isArray(existing.refs) || existing.refs.length ||
          list.truncated !== false || !Array.isArray(list.worktrees) ||
          list.worktrees.some((w: { branch: string; displayName: string }) =>
            w.branch?.includes(id.slice(0, 16)) || w.displayName === id.slice(0, 16))) throw Error('无法排除已有同名工作区或分支，禁止重试')
    }
    const run: PilotRun = { id, target, repo: input.repo, title: input.title.trim(), branch: input.branch,
      agent: input.agent, workspace: '', session: '', result: '', status: uncertain, attempt: retry ? 2 : 1 }
    await save(run)
    let sending = false
    try {
      const receipt = await remote(target, ['worktree', 'create', '--project-host-setup', project.setup, '--name', id.slice(0, 16),
        '--branch', name, '--base-branch', run.branch, '--setup', 'skip', '--no-parent',
        ...(localChat ? [] : ['--agent', run.agent, '--surface', 'chat'])], 60000)
      if (!receipt.worktree?.id?.startsWith(run.repo + '::')) return run
      run.workspace = receipt.worktree.id
      checkWorkspace(run, receipt.worktree)
      if (receipt.worktree.projectHostSetupId && receipt.worktree.projectHostSetupId !== project.setup) return save(run)
      if (uuid.test(receipt.worktree.instanceId)) run.instance = receipt.worktree.instanceId
      run.status = '工作区已创建，聊天启动待核对，禁止重复发起'
      await save(run)
      if (localChat && (receipt.launch || receipt.agentTerminalHandle)) return run
      const started = localChat ? await launchAntigravity(run) : receipt.launch
      const session = started && sessionFromReceipt(JSON.stringify({ok: true, result: started}))?.replace(/^orca_session_id:/, '')
      if (started?.outcome?.kind !== 'structured' || started.worktreeId !== run.workspace || !session ||
          started.outcome.sessionId !== session || !uuid.test(session) || started.prompt) {
        if (started?.outcome?.kind === 'terminal') run.status = '宿主未返回原生聊天，未投递问题，禁止重复发起'
        return save(run)
      }
      run.session = session
      run.status = '已创建聊天，投递状态待核对，禁止重复发起'
      await save(run)
      const { target: current, sessionId } = await verifySession(run, true)
      sending = true
      const sent = await remote(current, ['agent', 'send', sessionId,
        '只读排查以下问题，勿修改代码；在本会话给出证据、结论与下一步。\n' + run.title], 30000)
      const ack = sent.receipt
      if (sent.status === 'accepted' && ack?.kind === 'chat' && ack.orcaSessionId === session &&
          ack.chat?.sessionId === session && ack.delivery === 'admitted_submitted' && uuid.test(ack.requestId)) {
        run.requestId = ack.requestId
        run.status = '已投递到原生聊天，等待读取远端状态'
      }
    } catch (error) {
      if (error instanceof BeforeCreate && !run.workspace) {
        run.rejectedBeforeCreate = true
        run.status = rejected + (retry ? '，本次重试已用完' : '')
      } else if (error instanceof ChatUnavailable) {
        run.status = '工作区已创建，Windows 拒绝启动原生聊天（' + refusal + '），未投递问题，禁止重复发起'
      } else if (run.session && !sending) {
        run.status = '原聊天未通过核对，未投递问题，禁止重复发起'
      }
    }
    return save(run)
  }
  function start(input: PilotInput) {
    return serial(() => launch(input))
  }
  function retry(id: string) {
    return serial(async () => {
      const run = await lookup(id)
      if (run.id !== fingerprint(run)) throw Error('原请求已变化，禁止重试')
      return launch(run, true)
    })
  }
  async function conversation(id: string): Promise<PilotConversation> {
    requireAccess('agent:read')
    const run = await lookup(id)
    const { history, title } = await verifySession(run)
    const messages: PilotConversation['messages'] = []
    for (const entry of history.entries) {
      if (entry?.kind === 'message' && (entry.role === 'user' || entry.role === 'assistant') && typeof entry.text === 'string') {
        messages.push({role: entry.role, text: entry.text})
      }
    }
    return { session: run.session, title, limited: history.limited === true, messages }
  }
  async function openWorkspace(id: string) {
    requireAccess('workspace:write', 'agent:read')
    const run = await lookup(id)
    const { target, title } = await verifySession(run)
    const selector = run.instance ? 'identity:wt2:local:' + run.instance : 'id:' + run.workspace
    const opened = await remote(target, ['worktree', 'activate', '--worktree', selector])
    if (opened.worktreeId !== run.workspace || opened.activated !== true || opened.hostWindow !== 'requested') {
      throw Error('未确认 Windows 窗口收到打开请求，请在此查看原对话')
    }
    return '已请求 Windows 打开原工作区，请选择聊天标签「' + (title || run.agent) + '」'
  }
  function refresh(id: string) {
    return serial(async () => {
      requireAccess('agent:read')
      const run = await lookup(id)
      if (!run.session || run.status === '已完成') return run
      const { history } = await verifySession(run)
      const reply = readReply(JSON.stringify({ ok: true, result: history }))
      if (reply?.state === 'done' && reply.lastAssistantMessage) {
        run.status = '已完成'; run.result = reply.lastAssistantMessage
      } else run.status = reply?.state === 'working' ? '排查中' : '远端状态待确认'
      return save(run)
    })
  }
  return { catalog, branches, records, start, retry, refresh, conversation, openWorkspace, pairing, remote }
}
