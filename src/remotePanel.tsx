import { atom, Badge, Box, Button, Heading, plugin, read, Row, set, Stack, Text } from 'orca'
import { hostName } from './pilotPanel'
import type { PilotConversation, RemoteBoard, RemoteRecord } from './protocol'

export const source = atom<'all' | 'mac' | 'win'>('records.source', 'all')
export const board = atom<RemoteBoard | null>('records.board', null)
export const reading = atom<boolean>('records.reading', false)
const selected = atom<string>('records.selected', '')
const busy = atom<boolean>('records.chat.busy', false)
const notice = atom<string>('records.notice', '')
const chat = atom<PilotConversation | null>('records.chat', null)
const loadedHost = atom<string>('records.loadedHost', '')
export function currentBoard(): RemoteBoard | null {
  if (read(board)?.localOnly || read(loadedHost) === read(hostName).trim()) return read(board)
  return { rows: [], unavailable: '配对主机已变更，请重新读取 Windows 记录。' }
}
const labels = { 'in-progress': '排查中', testing: '测试中', merging: '合并中', archived: '已归档' }

export function clearRemote() {
  set(selected, '')
  set(chat, null)
  set(notice, '')
}

export async function refreshRemote() {
  if (read(reading)) return
  set(reading, true)
  clearRemote()
  const host = read(hostName).trim()
  set(loadedHost, host)
  set(board, null)
  try {
    const data = await plugin.request('records.windows', { host }, { timeoutMs: 40000 })
    if (!Array.isArray(data?.rows)) throw Error()
    set(board, data)
  } catch {
    set(board, { rows: [], unavailable: 'Windows 读取超时或服务不可用。' })
  } finally {
    set(reading, false)
  }
}

export function remoteStatus() {
  if (read(source) === 'mac' || read(board)?.localOnly) return null
  if (read(reading)) return <Text muted size="xs">正在读取 Windows 记录…</Text>
  const error = currentBoard()?.unavailable
  if (!error) return null
  return <Stack gap="xs">
    <Text tone="warning" size="xs">{error}</Text>
    <Row><Button size="xs" onPress={refreshRemote}>重试读取 Windows</Button></Row>
  </Stack>
}

async function navigate(row: RemoteRecord, open = false) {
  if (read(busy) || !row.canReadChat || read(selected) !== row.key || read(reading)) return
  const ref = { key: row.key, host: read(loadedHost) }
  const current = read(board)
  const stillSelected = () => current === currentBoard() && read(selected) === row.key
  set(busy, true)
  set(notice, '')
  try {
    if (open) {
      const message = await plugin.request('records.open', ref, {timeoutMs: 90000})
      if (stillSelected()) set(notice, message)
    } else {
      const result = await plugin.request('records.chat', ref, {timeoutMs: 90000})
      if (stillSelected()) set(chat, result)
    }
  } catch {
    if (stillSelected()) set(notice, '无法核对原对话或工作区，请刷新 Windows 记录后重试。')
  } finally { set(busy, false) }
}

export function remoteCards(rows: RemoteRecord[], deselectLocal: () => void) {
  const item = rows.find(row => row.key === read(selected))
  const history = read(chat)
  return <>
    {rows.map(row => <Box key={'win:' + row.key} border={item === row ? 'accent' : true} radius="sm" padding="xs" gap="xs">
      <Button size="xs" variant="ghost" disabled={read(reading)} onPress={() => {
        deselectLocal()
        if (row !== item) set(selected, row.key)
      }}>{row.name}</Button>
      <Row gap="xs" wrap>
        <Badge tone="accent">Windows</Badge>
        <Text size="xs">{row.project}</Text>
        <Badge>{labels[row.status]}</Badge>
        {row.fromPilot && <Text size="xs" muted>配对发起</Text>}
      </Row>
    </Box>)}
    {item && <Box border="accent" radius="sm" padding="sm" gap="xs">
      <Heading level={3}>{'排查详情 · ' + item.name}</Heading>
      <Text size="xs" muted>{'Windows · ' + item.project + ' · 只读'}</Text>
      <Text weight="semibold">排查发现</Text>
      <Text>{item.findings || '暂无发现记录'}</Text>
      <Text weight="semibold">{item.fromPilot ? '请求状态' : '下一步'}</Text>
      <Text>{item.nextStep || '暂无下一步记录'}</Text>
      {item.truncated && <Text size="xs" muted>仅显示 Windows 提供的摘要</Text>}
      {item.canReadChat ? <Button size="xs" disabled={read(busy)} onPress={() => {
        if (history) set(chat, null)
        else return navigate(item)
      }}>{history ? '收起原对话' : '查看原对话'}</Button> :
        <Text size="xs" muted>没有可核验的唯一原聊天，仅显示只读记录。</Text>}
      {read(busy) && <Text size="xs">正在核对原对话…</Text>}
      {read(notice) && <Text size="xs">{read(notice)}</Text>}
      {history && <Stack gap="xs">
        <Text size="xs" muted>{history.title + ' · 只读' + (history.limited ? ' · 部分消息已截取' : '')}</Text>
        <Button size="xs" disabled={read(busy)} onPress={() => navigate(item, true)}>在 Windows 打开原工作区</Button>
        {!history.messages.length && <Text size="xs">暂无对话消息</Text>}
        {history.messages.map((message, i) => <Box key={String(i)} gap="xs">
          <Text size="xs" muted>{message.role === 'user' ? '我' : '智能体'}</Text>
          <Text>{message.text}</Text>
        </Box>)}
      </Stack>}
    </Box>}
  </>
}
