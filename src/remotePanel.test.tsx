import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { showcaseSnapshot } from './showcase'
import type { RemoteRecord } from './protocol'

const { dataSource: _demo, ...local } = showcaseSnapshot
const remote: RemoteRecord = {
  key: local.features[0].id, name: '远端列表', status: 'in-progress', project: 'Sample Web',
  findings: '示例摘要', nextStep: '核对结果', truncated: true, canReadChat: true, fromPilot: false
}
const archived: RemoteRecord = { ...remote, key: 'past', name: '远端历史', status: 'archived', canReadChat: false }

test('combined list defaults to all, separates equal IDs and filters current and archived by project and title', async () => {
  const calls: string[] = []
  const host = mockHost({requests:{
    'hub.snapshot': () => local,
    'investigation.agents': () => ({agents:[]}),
    'records.windows': input => {
      assert.equal(input.host, 'sample-host')
      return {rows:[remote, archived]}
    },
    'records.chat': ref => {
      calls.push(ref.key)
      return {session:'mock',title:'Mock',limited:false,messages:[{role:'assistant',text:'模拟聊天内容'}]}
    },
    'records.open': () => { calls.push('open'); return '已请求打开' }
  }})
  const view = await mount(panel,{host,persisted:{plugin:{'pilot.hostName':'sample-host'}}})
  assert.equal(view.valueOf({label:'记录来源'}),'all')
  assert.ok(view.find({text:'3 条'}))
  assert.ok(view.find({text:local.features[0].name}))
  assert.ok(view.find({text:remote.name}))
  await view.press({text:local.features[0].name})
  assert.ok(view.find({label:'排查状态'}))
  await view.press({text:remote.name})
  assert.equal(view.find({label:'排查状态'}),null)
  assert.ok(view.find({text:remote.findings}))
  assert.deepEqual(calls,[])
  await view.press({text:'查看原对话'})
  assert.ok(view.find({text:'模拟聊天内容'}))
  assert.deepEqual(calls,[remote.key])
  await view.press({text:'在 Windows 打开原工作区'})
  assert.deepEqual(calls,[remote.key,'open'])
  await view.select({label:'记录来源'},'mac')
  assert.equal(view.find({text:remote.name}),null)
  assert.equal(view.find({text:'模拟聊天内容'}),null)
  await view.press({text:'已归档'})
  assert.ok(view.find({text:local.features[2].name}))
  assert.equal(view.find({text:archived.name}),null)
  await view.select({label:'记录来源'},'win')
  assert.equal(view.find({text:local.features[2].name}),null)
  await view.press({text:archived.name})
  assert.equal(view.find({text:'查看原对话'}),null)
  await view.type({label:'搜索排查问题或项目'},'WEB',{replace:true})
  assert.ok(view.find({text:archived.name}))
  await view.press({text:'当前排查'})
  assert.ok(view.find({text:remote.name}))
  await view.select({label:'记录来源'},'all')
  assert.equal(view.find({text:local.features[0].name}),null)
  await view.type({label:'搜索排查问题或项目'},'列表',{replace:true})
  assert.ok(view.find({text:remote.name}))
  await view.type({label:'搜索排查问题或项目'},'找不到',{replace:true})
  assert.ok(view.find({label:'没有匹配的排查问题'}))
  assert.deepEqual(view.errors,[])
  await view.unmount()
})

test('offline is distinct from empty and retries do not reload or disable local records', async () => {
  let reads = 0, snapshots = 0
  const host = mockHost({requests:{
    'hub.snapshot': () => { snapshots++; return local },
    'investigation.agents': () => ({agents:[]}),
    'records.windows': () => ++reads === 1 ? {rows:[],unavailable:'连接不可用'} : {rows:[remote]}
  }})
  const view = await mount(panel,{host})
  assert.ok(view.find({text:'连接不可用'}))
  await view.press({text:local.features[0].name})
  assert.ok(view.find({label:'排查状态'}))
  await view.select({label:'记录来源'},'win')
  assert.equal(view.find({label:'暂无当前排查'}),null)
  await view.press({text:'重试读取 Windows'})
  assert.equal(snapshots,1)
  assert.ok(view.find({text:remote.name}))
  assert.equal(view.find({text:'连接不可用'}),null)
  await view.press({text:'已归档'})
  assert.ok(view.find({label:'暂无已归档排查'}))
  assert.deepEqual(view.errors,[])
  await view.unmount()
})
