import { atom, Box, Button, Heading, Input, plugin, read, Select, set, Stack, Text } from 'orca'
import type { PilotCatalog, PilotRun } from './protocol'

const catalog = atom<PilotCatalog | null>('pilot.catalog', null)
const runs = atom<PilotRun[]>('pilot.rows', [])
const hostName = atom<string>('pilot.hostName', '', { persist: 'plugin' })
const project = atom<string>('pilot.project', '')
const refs = atom<string[]>('pilot.refs', [])
const branch = atom<string>('pilot.branch', '')
const query = atom<string>('pilot.query', 'master')
const agent = atom<string>('pilot.agent', '')
const title = atom<string>('pilot.title', '')
const feedback = atom<string>('pilot.message', '')
export const pilotBusy = atom<boolean>('pilot.busy', false)
export const pilotSelected = atom<boolean>('pilot.selected', false)

async function perform(action: () => Promise<void>) {
  if (read(pilotBusy)) return
  set(pilotBusy, true)
  set(feedback, '')
  try { await action() }
  catch (e) { set(feedback, e instanceof Error ? e.message : String(e)) }
  finally { set(pilotBusy, false) }
}
async function loadBranches() {
  set(branch, '')
  set(refs, [])
  const source = read(catalog)
  if (!source || !read(project)) return
  const rows = await plugin.request('pilot.branches', {target: source.target, repo: read(project), query: read(query)})
  set(refs, rows)
  set(branch, rows.find(r => r === 'refs/heads/' + read(query)) ?? rows[0] ?? '')
}
export function connectPilot() {
  set(pilotSelected, true)
  return perform(async () => {
    set(catalog, null)
    set(refs, [])
    set(branch, '')
    set(runs, await plugin.request('pilot.records'))
    const source = await plugin.request('pilot.catalog', { name: read(hostName) })
    set(catalog, source)
    set(project, source.projects[0]?.id ?? '')
    set(agent, source.agents[0] ?? '')
    await loadBranches()
  })
}
function show(run: PilotRun) {
  set(runs, [run, ...read(runs).filter(r => r.id !== run.id)])
}
export function pilotForm() {
  const source = read(catalog)
  const busy = read(pilotBusy)
  return <Stack gap="xs">
    <Input label="Windows 配对主机名称" placeholder="仅有一台时可留空" value={read(hostName)} disabled={busy}
      onChange={v => { set(hostName,v); set(catalog,null); set(branch,''); set(refs,[]) }}/>
    <Text>{busy ? '正在联系 Windows 主机…' : source ? (source.target.name || 'Windows') + ' · 已连接' : '未连接'}</Text>
    <Button size="xs" disabled={busy} onPress={connectPilot}>刷新连接与记录</Button>
    {source && <Stack gap="xs">
      <Select label="Windows 项目" value={read(project)} disabled={busy} options={source.projects.map(p => ({value:p.id,label:p.name}))}
        onChange={v => perform(async () => { set(project,v); await loadBranches() })}/>
      <Input label="分支关键词" value={read(query)} disabled={busy} onChange={v => {set(query,v);set(branch,'');set(refs,[])}}/>
      <Button size="xs" disabled={busy || !read(query).trim()} onPress={() => perform(loadBranches)}>搜索远端分支</Button>
      <Select label="起始分支" value={read(branch)} disabled={busy} options={read(refs).map(v => ({value:v,label:v}))} onChange={v => set(branch,v)}/>
      <Input label="问题标题" value={read(title)} disabled={busy} onChange={v => set(title,v)}/>
      <Select label="Windows 智能体" value={read(agent)} disabled={busy} options={source.agents.map(v => ({value:v,label:v}))} onChange={v => set(agent,v)}/>
      <Text size="xs" muted>选定的 Windows 主机创建专属工作区、跳过 setup 并启动智能体。通过下方记录读取该会话的结果。</Text>
      <Button tone="accent" disabled={busy || !read(branch) || !read(agent) || !read(title).trim()} onPress={() => perform(async () => {
        show(await plugin.request('pilot.start', {target:source.target, repo:read(project), branch:read(branch), title:read(title), agent:read(agent)}, {timeoutMs:120000}))
      })}>在 Windows 发起排查</Button>
    </Stack>}
    {read(feedback) && <Text tone="warning">{read(feedback)}</Text>}
    {read(runs).map(run => <Box key={run.id} border padding="xs" gap="xs">
      <Heading level={3}>{run.title}</Heading>
      <Text size="xs">{(run.target.name || 'Windows') + ' · ' + run.branch + ' · ' + run.status}</Text>
      {run.result && <Text>{run.result}</Text>}
      {run.session && !run.result && <Button size="xs" disabled={busy} onPress={() => perform(async () => {
        show(await plugin.request('pilot.refresh',{id:run.id}))
      })}>读取远端状态与结果</Button>}
      {!run.session && <Text size="xs">{'请在对应 Windows 主机核对 investigation/' + run.id.slice(0,16)}</Text>}
    </Box>)}
  </Stack>
}
