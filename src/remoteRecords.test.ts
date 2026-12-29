import { assert, test } from 'orca/testing'
import { parseProjection, remoteRecords } from './remoteRecords'
import type { PilotRun, PilotTarget } from './protocol'

const uid = (digit: string) => '00000000-0000-4000-8000-' + digit.repeat(12)
const target: PilotTarget = {name:'sample-host', environment:uid('1'), installation:uid('2'), runtime:uid('3'), revision:1}
const session = uid('4')
const repo = uid('5')
const workspace = repo + '::sample'
const row = {id:'same', title:'Remote case', project:repo, status:'in-progress', archived:false, health:'unverified',
  summary:{findingsPreview:'Synthetic finding', nextStepPreview:'Next', truncated:true},
  crossAgent:{unique:true, surface:'chat', agent:'codex', sessionId:session}}
const data = {contract:'issue-investigation.readonly.v1', interfaceVersion:2,
  metadata:{environment:'win32-local', installation:target.installation, runtime:target.runtime}, records:[row]}

function setup() {
  const calls: string[] = []
  const runs: PilotRun[] = []
  const state = { offline:false, moved:false, crossRepo:false, ownerCount:1, historySession:session, canOpen:true }
  const service = remoteRecords({
    pairing:async expected => {
      if (expected && state.moved) throw Error('changed')
      return target
    },
    remote:async (_, args) => {
      const action = args.slice(0,2).join(' ')
      calls.push(action)
      switch (action) {
        case 'repo list': return {repos:[{id:repo,displayName:'Remote project'}]}
        case 'agent show': return {orcaSessionId:session, kind:'chat', places:Array(state.ownerCount).fill({
          orcaSessionId:session,kind:'chat',agent:'codex',hostId:'local',worktreeId:workspace,title:'Mock chat'})}
        case 'worktree show': return {worktree:{id:workspace,repoId:state.crossRepo ? uid('9') : repo,hostId:'local',instanceId:uid('6')}}
        case 'agent read': return {orcaSessionId:state.historySession,kind:'chat',agent:'codex',source:'chat',entries:[
          {kind:'message',role:'user',text:'sample'}, {kind:'tool',role:'assistant',text:'private'},
          {kind:'message',role:'assistant',text:'answer'}]}
        case 'worktree activate':
          assert.equal(args[3], 'identity:wt2:local:' + uid('6'))
          return {activated:true,worktreeId:workspace,hostWindow:'requested'}
        default: throw Error('unexpected call')
      }
    },
    records:async () => runs,
    conversation:async () => { throw Error() }, openWorkspace:async () => { throw Error() }
  }, () => true, () => state.canOpen, async () => {
    if (state.offline) throw Error('do not expose transport output')
    return JSON.stringify(data)
  }, 'darwin')
  return {calls,runs,state,service}
}

test('V2 verifies both host identities, archive flags, fields and duplicate ids', () => {
  for (const input of [{...data,interfaceVersion:1},{...data,contract:'unknown'},{...data, error:'offline'},
    {...data,metadata:{...data.metadata,runtime:uid('9')}},{...data,metadata:{...data.metadata,installation:uid('8')}},
    {...data,records:[row,row]},{...data,records:[{...row,archived:true}]},{...data,records:[{...row,summary:null}]}]) {
    assert.throws(() => parseProjection(JSON.stringify(input),target))
  }
  const archived = {...row,id:'old',status:'archived',archived:true}
  const entries = parseProjection(JSON.stringify({...data,records:[archived,row]}),target)
  assert.equal(entries.length,1)
  assert.equal(entries[0].row.status,'in-progress')
  assert.equal(entries[0].row.canReadChat,false)
  assert.equal(parseProjection(JSON.stringify({...data,records:[{...row,crossAgent:null}]}),target)[0].row.canReadChat,false)
})

test('one row per Windows chat, excludes unsent requests and preserves saved chats on reader failure', async () => {
  const {service,runs,state} = setup()
  const run: PilotRun = {id:'pilot',target,repo,workspace,session,status:'done',agent:'codex',branch:'main',result:'',title:'test'}
  runs.push(run, {...run,id:'other',session:uid('7')}, {...run,id:'declined',session:'',workspace:''},
    {...run,id:'wrong',session:uid('8'),target:{...target,installation:uid('9')}})
  const result = await service.list('sample-host')
  assert.equal(result.rows.length,2)
  assert.equal(result.rows[0].project,'Remote project')
  assert.equal(result.rows[0].fromPilot,false)
  assert.equal(result.rows[1].fromPilot,true)
  assert.equal(JSON.stringify(result).includes(target.installation),false)
  state.offline = true
  const offline = await service.list('sample-host')
  assert.equal(offline.rows.length,2)
  assert.ok(offline.unavailable)
  assert.equal(JSON.stringify(offline).includes('transport output'),false)
  state.moved = true
  assert.ok((await service.list('sample-host')).unavailable)
})

test('only the unique original chat can be read, activation is separate and never sends a message', async () => {
  const {service,state,calls} = setup()
  const ref = {host:'sample-host',key:(await service.list('sample-host')).rows[0].key}
  assert.deepEqual(calls,['repo list'])
  const history = await service.chat(ref)
  assert.deepEqual(history.messages.map(m=>m.text),['sample','answer'])
  assert.equal(calls.includes('worktree activate'),false)
  await assert.rejects(service.open({...ref,key:'spoofed'}))
  state.ownerCount = 2
  await assert.rejects(service.open(ref))
  state.ownerCount = 1
  state.crossRepo = true
  await assert.rejects(service.open(ref))
  state.crossRepo = false
  state.historySession = uid('8')
  await assert.rejects(service.chat(ref))
  state.canOpen = false
  await assert.rejects(service.open(ref))
  state.canOpen = true
  assert.match(await service.open(ref),/Mock chat/)
  state.offline = true
  await assert.rejects(service.open(ref))
  assert.equal(calls.filter(action=>action==='worktree activate').length,1)
  assert.equal(calls.some(action=>/send|launch|create/.test(action)),false)
})
