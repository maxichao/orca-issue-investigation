import { atom, Box, Button, Heading, Input, plugin, read, Select, set, Stack, Text } from 'orca'
import type { PilotCatalog, PilotConversation, PilotRun } from './protocol'

const catalog = atom<PilotCatalog | null>('pilot.catalog', null)
const runs = atom<PilotRun[]>('pilot.rows', [])
export const hostName = atom<string>('pilot.hostName', '', { persist: 'plugin' })
const project = atom<string>('pilot.project', '')
const refs = atom<string[]>('pilot.refs', [])
const branch = atom<string>('pilot.branch', '')
const query = atom<string>('pilot.query', 'master')
const agent = atom<string>('pilot.agent', '')
const title = atom<string>('pilot.title', '')
const feedback = atom<string>('pilot.message', '')
const opened = atom<PilotConversation | null>('pilot.conversation', null)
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
    set(opened, null)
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
  const chat = read(opened)
  return <Stack gap="xs">
    <Input label="Windows 配对主机名称" placeholder="仅有一台时可留空" value={read(hostName)} disabled={busy}
      onChange={v => { set(hostName,v); set(catalog,null); set(opened,null); set(branch,''); set(refs,[]) }}/>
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
      <Text size="xs" muted>在 Windows 创建专属工作区，跳过 setup。核对原生聊天后再投递问题。</Text>
      {read(agent) === 'antigravity' && <Text size="xs" muted>临时 PowerShell 窗口仅调用 Windows Orca 启动空白聊天并返回会话标识。问题只发给 Antigravity 聊天。</Text>}
      <Button tone="accent" disabled={busy || !read(branch) || !read(agent) || !read(title).trim()} onPress={() => perform(async () => {
        show(await plugin.request('pilot.start', {target:source.target, repo:read(project), branch:read(branch), title:read(title), agent:read(agent)}, {timeoutMs:120000}))
      })}>在 Windows 发起排查</Button>
    </Stack>}
    {read(feedback) && <Text tone="warning">{read(feedback)}</Text>}
    {read(runs).map(run => <Box key={run.id} border padding="xs" gap="xs">
      <Heading level={3}>{run.title}</Heading>
      <Text size="xs">{(run.target.name || 'Windows') + ' · ' + run.agent + ' · ' + run.branch + ' · ' + run.status}</Text>
      {run.rejectedBeforeCreate && run.attempt === 1 && !run.workspace && !run.session && <Stack gap="xs">
        <Text size="xs">将使用原主机、项目、分支和智能体重新创建并投递一次。请先确认原问题仍需排查。</Text>
        <Button size="xs" disabled={busy || source?.target.environment !== run.target.environment ||
          source?.target.installation !== run.target.installation || source?.target.runtime !== run.target.runtime ||
          source?.target.revision !== run.target.revision}
          onPress={() => perform(async () => {
            show(await plugin.request('pilot.retry',{id:run.id},{timeoutMs:120000}))
          })}>按原请求重试一次</Button>
      </Stack>}
      {run.result && <Text>{run.result}</Text>}
      {run.session && !run.result && <Button size="xs" disabled={busy} onPress={() => perform(async () => {
        show(await plugin.request('pilot.refresh',{id:run.id}))
      })}>读取远端状态与结果</Button>}
      {run.session && <Stack gap="xs">
        <Text size="xs" muted>{'investigation/' + run.id.slice(0,16) + ' · ' + run.session}</Text>
        <Button size="xs" disabled={busy} onPress={() => perform(async () => {
          set(opened, null)
          if (chat?.session !== run.session) set(opened, await plugin.request('pilot.conversation',{id:run.id},{timeoutMs:60000}))
        })}>{chat?.session === run.session ? '收起原对话' : '查看原对话'}</Button>
        {chat?.session === run.session && <Stack gap="xs">
          <Text size="xs" muted>{(chat.title || run.agent) + ' · 只读' + (chat.limited ? ' · 仅显示最近 100 条记录中的消息' : '')}</Text>
          <Button size="xs" disabled={busy} onPress={() => perform(async () => {
            set(feedback, await plugin.request('pilot.openWorkspace',{id:run.id},{timeoutMs:60000}))
          })}>在 Windows 打开原工作区</Button>
          {chat.messages.map((message, index) => <Box key={String(index)} gap="xs">
            <Text size="xs" muted>{message.role === 'user' ? '我' : run.agent}</Text>
            <Text>{message.text}</Text>
          </Box>)}
        </Stack>}
      </Stack>}
      {!run.session && !run.rejectedBeforeCreate && <Text size="xs">{'请在对应 Windows 主机核对 investigation/' + run.id.slice(0,16)}</Text>}
    </Box>)}
  </Stack>
}
