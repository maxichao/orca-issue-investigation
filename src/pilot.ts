import { createHash } from 'node:crypto'
import type { OrcaCliExecFn } from './context'
import type { OrcaWorkerApi } from 'orca/worker'
import type { PilotInput, PilotRun, PilotTarget } from './protocol'

const key = 'pilot.runs.v1'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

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
    const raw = await exec([...args, '--environment', target.environment, '--json'], timeout)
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
  async function records(): Promise<PilotRun[]> {
    requireAccess('storage:own')
    return (await orca.storage.get(key) ?? []) as PilotRun[]
  }
  async function save(run: PilotRun) {
    await orca.storage.set(key, [run, ...(await records()).filter(row => row.id !== run.id)])
    return run
  }
  function start(input: PilotInput) {
    return serial(async () => {
      requireAccess('workspace:create', 'workspace:write', 'agent:launch', 'storage:own')
      if (!input.target || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 400) throw Error('请填写 400 字以内的问题标题')
      const { target, projects, agents } = await catalog(input.target)
      const project = projects.find(p => p.id === input.repo)
      if (!project || !agents.includes(input.agent)) throw Error('远端项目或智能体已不可用')
      const refs = await branches({target, repo: input.repo, query: input.branch.replace(/^refs\/(heads|remotes)\//, '')})
      if (!refs.includes(input.branch)) throw Error('远端分支已不可用')
      const title = input.title.trim()
      const id = createHash('sha256').update(JSON.stringify([target.installation, input.repo, input.branch, title])).digest('hex')
      const previous = (await records()).find(r => r.id === id)
      if (previous) return previous
      const run: PilotRun = { id, target, repo: input.repo, title, branch: input.branch, agent: input.agent,
        workspace: '', session: '', result: '', status: '请求状态待核对，禁止重复发起' }
      await save(run)
      const name = 'investigation/' + id.slice(0, 16)
      try {
        const receipt = await remote(target, ['worktree', 'create', '--project-host-setup', project.setup, '--name', id.slice(0, 16),
          '--branch', name, '--base-branch', run.branch, '--setup', 'skip', '--no-parent', '--agent', run.agent,
          '--surface', 'chat', '--prompt', '只读排查以下问题，勿修改代码；在本会话给出证据、结论与下一步。\n' + title], 60000)
        if (!receipt.worktree?.id?.startsWith(run.repo + '::')) return run
        run.workspace = receipt.worktree.id
        const delivered = receipt.launch?.prompt?.outcome
        if (delivered !== 'journaled' && delivered !== 'handed-to-terminal') return save(run)
        const session = (receipt.launch?.orcaSessionId ?? sessionFromReceipt(JSON.stringify({ok: true, result: receipt})))?.replace(/^orca_session_id:/, '')
        if (session && uuid.test(session)) { run.session = session; run.status = '已发起，等待读取远端状态' }
      } catch { /* A lost or partial reply cannot authorize a second launch. */ }
      return save(run)
    })
  }
  function refresh(id: string) {
    return serial(async () => {
      requireAccess('agent:read')
      const run = (await records()).find(r => r.id === id)
      if (!run) throw Error('找不到远端排查记录')
      if (!run.session || run.status === '已完成') return run
      const target = await pairing(run.target)
      const sessionId = 'orca_session_id:' + run.session
      const info = await remote(target, ['agent', 'show', sessionId])
      const owner = info.places?.length === 1 ? info.places[0] : null
      if (info.orcaSessionId !== run.session || owner?.orcaSessionId !== run.session || owner.agent !== run.agent ||
          owner.hostId !== 'local' || owner.worktreeId !== run.workspace) throw Error('无法核对原会话所属的远端工作区')
      const { worktree } = await remote(target, ['worktree', 'show', '--worktree', 'id:' + owner.worktreeId])
      if (worktree.id !== owner.worktreeId || worktree.repoId !== run.repo || worktree.hostId !== 'local' ||
          worktree.branch?.replace(/^refs\/heads\//, '') !== 'investigation/' + run.id.slice(0, 16)) throw Error('原排查工作区或分支已变化')
      const history = await remote(target, ['agent', 'read', sessionId, '--limit', '20'])
      const reply = readReply(JSON.stringify({ ok: true, result: history }))
      if (reply?.state === 'done' && reply.lastAssistantMessage) {
        run.status = '已完成'; run.result = reply.lastAssistantMessage
      } else run.status = reply?.state === 'working' ? '排查中' : '远端状态待确认'
      return save(run)
    })
  }
  return { catalog, branches, records, start, refresh }
}
