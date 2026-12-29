import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createHash } from 'node:crypto'
import { pilotService, recoverVerified } from './pilot'
import { parseOrcaAgentLaunchJson, parseOrcaAgentReadJson } from './worker'

function fixture() {
  const repo = '11111111-2222-3333-4444-555555555555'
  const session = '66666666-2222-3333-4444-555555555555'
  const environment = { name: 'windows', hostPlatform: 'win32', id: '11111111-2222-3333-4444-555555555556',
    installationId: '11111111-2222-3333-4444-555555555557', runtimeId: '11111111-2222-3333-4444-555555555558', pairingRevision: 1 }
  const state = { offline: false, timeout: false, badRuntime: false, wrongOwner: false, missingReceipt: false, branch: '', turn: 'working',
    refusal: '', sent: false, taken: false, terminal: false, wrongLaunch: false, badInstance: false, dirty: false, lostSend: false,
    bridgeFault: '' }
  const handle = 'term_' + session
  let marker = ''
  const environments = [environment]
  const store = new Map()
  const calls: string[][] = []
  const workspace = repo + '::D:/worktrees/test'
  const caps = ['workspace:read','agent:read','workspace:create','workspace:write','agent:launch','storage:own','terminal:send','terminal:read']
  const host = {grantedCapabilities: caps, storage: {
    get: async (k: string) => structuredClone(store.get(k)),
    set: async (k: string,v: unknown) => { store.set(k,structuredClone(v)) }
  }} as unknown as OrcaWorkerApi
  function open() {
    return pilotService(host, async args => {
      calls.push([...args])
      const cmd = args.slice(0,2).join(' ')
      if (cmd === 'environment list') return JSON.stringify({ok:true,result:{environments}})
      assert.equal(args.at(-3), '--environment')
      assert.equal(args.at(-2), environment.id)
      if (state.offline) throw Error('offline')
      const worktree = () => ({id:workspace,repoId:repo,hostId:'local',branch:state.branch,instanceId:state.badInstance ? 'x; echo bad' : repo})
      const launch = {outcome:{kind:state.terminal ? 'terminal' : 'structured',sessionId:session},worktreeId:state.wrongLaunch ? 'wrong' : workspace}
      let result
      switch (cmd) {
        case 'project setups': result = {setups:[{kind:'git',id:repo,repoId:repo,hostId:'local',setupState:'ready',displayName:'项目'},
          {kind:'git',id:session,repoId:session,hostId:'ssh:other',setupState:'ready',displayName:'其他主机'}]}; break
        case 'agent installed': result = {agents:[{id:'codex'},{id:'antigravity'}]}; break
        case 'repo search-refs': result = {refs:args.includes('master') ? ['refs/heads/master'] : [],truncated:false}; break
        case 'worktree list': result = {worktrees:state.taken ? [worktree()] : [],truncated:false}; break
        case 'worktree create':
          assert.equal(args[args.indexOf('--project-host-setup')+1], repo)
          assert.equal(args[args.indexOf('--setup')+1], 'skip')
          assert.equal(args[args.indexOf('--base-branch')+1], 'refs/heads/master')
          assert.ok(args.includes('--no-parent'))
          state.branch = args[args.indexOf('--branch')+1]
          if (state.timeout) throw Error('timeout')
          if (state.refusal) {
            const raw = JSON.stringify({ok:false,error:{code:'agent_launch_surface_unavailable',
              ...(state.refusal === 'effects' ? {data:{launchOutcome:'unknown'}} : {})},
              _meta:{runtimeId:state.refusal === 'other' ? 'other' : environment.runtimeId}})
            if (state.refusal === 'json') return raw
            throw Object.assign(Error('CLI'),{[state.refusal === 'stderr' ? 'stderr' : 'stdout']:raw,
              killed:state.refusal === 'killed'})
          }
          result = { worktree:worktree(), ...(args.includes('--agent') ? {launch:state.missingReceipt ? {} : launch} : {}) }; break
        case 'worktree activate': result={worktreeId:workspace,activated:true,hostWindow:'requested'}; break
        case 'terminal create':
          marker = args[args.indexOf('--command')+1].match(/PILOT:[a-f0-9-]{36}:/)?.[0] ?? ''
          result = {terminal:{handle:state.bridgeFault==='handle' ? 'active' : handle,
            worktreeId:state.bridgeFault==='workspace' ? 'other' : workspace,hostPlatform:'win32',executionHostId:'local'}}; break
        case 'terminal read': {
          const prefix = state.bridgeFault==='marker' ? 'PILOT:other:' : marker
          const line = prefix + JSON.stringify({ok:true,result:launch,
            _meta:{runtimeId:state.bridgeFault==='runtime' ? 'wrong' : environment.runtimeId}}) + ':END'
          result = {terminal:{handle:state.bridgeFault==='read' ? 'other' : handle,status:'exited',
            tail:[line.slice(0,58),line.slice(58),state.bridgeFault==='duplicate' ? line : '']}}
          break
        }
        case 'terminal close': result = {close:{handle}}; break
        case 'agent show':
          result = {orcaSessionId:session,kind:'chat',places:!state.sent && !state.wrongOwner ? [] :
            [{kind:'chat',hostId:'local',agent:input.agent,orcaSessionId:session,worktreeId:state.wrongOwner ? 'wrong' : workspace}]}; break
        case 'worktree show': result = {worktree:worktree()}; break
        case 'agent read': result = {orcaSessionId:session,kind:'chat',agent:input.agent,source:'chat',limited:false,
          ...(state.sent || state.dirty ? {state:state.turn, entries:[{kind:'message',role:'assistant',text:'排查结论'}]} : {entries:[]})}; break
        case 'agent send':
          state.sent=true
          if (state.lostSend) throw Error('timeout')
          result={status:'accepted',receipt:{kind:'chat',orcaSessionId:session,chat:{sessionId:session},delivery:'admitted_submitted',requestId:session}}
          break
        default: throw Error('unexpected command ' + cmd)
      }
      return JSON.stringify({ok:true,result,_meta:{runtimeId:state.badRuntime ? 'other' : environment.runtimeId}})
    }, raw => { const parsed=parseOrcaAgentLaunchJson(raw);return parsed?.ok ? parsed.sessionId : null },
    raw => { const read=parseOrcaAgentReadJson(raw); return read?.ok ? read : null })
  }
  const input = { target:{environment:environment.id, runtime:environment.runtimeId, installation:environment.installationId, revision:1},
    repo, branch:'refs/heads/master',title:'回调超时',agent:'codex' }
  return {input,state,open,environment,environments,caps,calls,handle, writes:()=>calls.filter(a=>a[0]==='worktree' && a[1]==='create').length}
}

test('paired create is serialized and reopen reads only the bound Windows session', async () => {
  const f=fixture(), service=f.open()
  const [a,b]=await Promise.all([service.start(f.input),service.start(f.input)])
  assert.equal(a.id,b.id)
  assert.equal(f.writes(),1)
  const reopened=f.open()
  assert.deepEqual(await reopened.records(),[a])
  assert.equal((await reopened.refresh(a.id)).status,'排查中')
  f.state.wrongOwner=true
  await assert.rejects(()=>reopened.refresh(a.id), /无法核对/)
  assert.equal(f.calls.filter(c=>c[1]==='read').length,2)
  f.state.wrongOwner=false
  f.state.turn='done'
  assert.equal((await reopened.refresh(a.id)).result,'排查结论')
  assert.equal((await f.open().records())[0].result,'排查结论')
  assert.equal(f.writes(),1)
})

test('timeout and partial receipts keep a durable operation fence after restart', async () => {
  for (const fault of ['timeout','missingReceipt'] as const) {
    const f=fixture()
    f.state[fault]=true
    const run=await f.open().start(f.input)
    assert.match(run.status,/待核对/)
    const restarted=f.open()
    assert.equal((await restarted.start(f.input)).id,run.id)
    assert.equal((await restarted.refresh(run.id)).session,'')
    assert.equal(f.writes(),1)
    assert.ok(!f.calls.some(c=>c[0]==='agent' && c[1]==='read'))
  }
})

test('disconnection, changed pairing, unapproved launch, foreign repo and unexpected runtime fail before create', async () => {
  const f=fixture(), service=f.open()
  f.state.offline=true
  await assert.rejects(()=>service.start(f.input),/offline/)
  f.state.offline=false
  await assert.rejects(()=>service.start({...f.input,repo:'local-project'}),/远端项目/)
  f.state.badRuntime=true
  await assert.rejects(()=>service.start(f.input),/回执/)
  f.state.badRuntime=false
  f.environment.pairingRevision++
  await assert.rejects(()=>service.start(f.input),/身份已变化/)
  f.caps.splice(f.caps.indexOf('agent:launch'),1)
  await assert.rejects(()=>service.start(f.input),/缺少插件授权/)
  assert.equal(f.writes(),0)
})


test('multiple Windows pairings require an exact unambiguous name before discovery', async () => {
  const f = fixture()
  f.environments.push({ ...f.environment, name: 'second', id: f.input.repo })
  const service = f.open()
  await assert.rejects(() => service.catalog(), /指定名称/)
  await assert.rejects(() => service.catalog(undefined, 'missing'), /指定名称/)
  assert.equal((await service.catalog(undefined, f.environment.name)).target.environment, f.environment.id)
  assert.equal(f.writes(), 0)
})

test('Antigravity launches a blank native tab locally on Windows and sends only through the verified chat', async () => {
  const f=fixture()
  f.input.agent='antigravity'
  f.input.title='特殊标题 "a" $(echo 1) ; &'
  const run=await f.open().start(f.input)
  assert.match(run.status,/已投递/)
  const create=f.calls.find(c=>c[0]==='worktree' && c[1]==='create')!
  assert.ok(!create.includes('--agent') && !create.includes('--prompt'))
  const launcher=f.calls.find(c=>c[0]==='terminal' && c[1]==='create')!
  const command=launcher[launcher.indexOf('--command')+1]
  assert.match(command,/orca\.exe agent launch --environment local --surface chat --agent antigravity --worktree identity:wt2:local:/)
  assert.match(command,/PILOT:[a-f0-9-]{36}:/)
  assert.ok(!command.includes('--prompt'))
  assert.deepEqual(f.calls.filter(c=>c[0]==='terminal').map(c=>c[1]),['create','read','close'])
  assert.equal(f.calls.filter(c=>c.join(' ').includes(f.input.title)).length,1)
  const send=f.calls.find(c=>c[1]==='send')!
  assert.deepEqual(send.slice(0,3),['agent','send','orca_session_id:'+run.session])
  assert.ok(send[3].endsWith(f.input.title))
  f.state.turn='done'
  assert.equal((await f.open().refresh(run.id)).result,'排查结论')
  assert.deepEqual((await f.open().conversation(run.id)).messages,[{role:'assistant',text:'排查结论'}])
  assert.match(await f.open().openWorkspace(run.id), /已请求/)
  f.state.wrongOwner=true
  await assert.rejects(()=>f.open().conversation(run.id),/核对/)
  await assert.rejects(()=>f.open().openWorkspace(run.id),/核对/)
  assert.equal(f.calls.filter(c=>c[1]==='activate').length,1)
  await assert.rejects(()=>f.open().retry(run.id),/禁止/)
  assert.equal(f.writes(),1)
})

test('a refused create permits just one explicit retry, persisted before a new write', async () => {
  for (const refusal of ['json','stdout','stderr']) {
    const f=fixture()
    f.state.refusal=refusal
    const run=await f.open().start(f.input)
    assert.match(run.status,/agent_launch_surface_unavailable/)
    assert.equal(run.rejectedBeforeCreate,true)
    await f.open().start(f.input)
    f.state.taken=true
    await assert.rejects(()=>f.open().retry(run.id),/已有/)
    f.state.taken=false
    f.environment.pairingRevision++
    await assert.rejects(()=>f.open().retry(run.id),/身份已变化/)
    f.environment.pairingRevision--
    assert.equal(f.writes(),1)
    f.state.refusal=refusal==='json' ? '' : refusal
    const service=f.open()
    const [once,twice]=await Promise.allSettled([service.retry(run.id),service.retry(run.id)])
    assert.equal(once.status,'fulfilled')
    assert.equal(twice.status,'rejected')
    assert.equal((await f.open().records())[0].attempt,2)
    await assert.rejects(()=>f.open().retry(run.id),/禁止/)
    assert.equal(f.writes(),2)
    assert.equal(f.state.sent,refusal==='json')
  }
})

test('unverified errors, wrong or nonempty tabs, terminal fallback and lost sends never authorize another write',async()=>{
  for (const fault of ['other','effects','killed','terminal','wrongOwner','wrongLaunch','badInstance','dirty','lostSend'] as const) {
    const f=fixture()
    if (fault==='other' || fault==='effects' || fault==='killed') f.state.refusal=fault
    else { f.input.agent='antigravity'; f.state[fault]=true }
    const run=await f.open().start(f.input)
    assert.ok(!run.rejectedBeforeCreate && !run.requestId)
    await f.open().start(f.input)
    await assert.rejects(()=>f.open().retry(run.id),/禁止/)
    assert.equal(f.writes(),1)
    assert.equal(f.calls.filter(c=>c[1]==='send').length,fault==='lostSend' ? 1 : 0)
    if (fault==='badInstance') assert.ok(!f.calls.some(c=>c[0]==='terminal'))
  }
  const f=fixture()
  f.input.agent='antigravity'
  f.caps.pop()
  await assert.rejects(()=>f.open().start(f.input),/terminal:read/)
  assert.equal(f.writes(),0)
})

test('unbound or stale launcher output never delivers, and only the owned window can be read or closed', async () => {
  for (const fault of ['handle','workspace','read','marker','duplicate','runtime']) {
    const f=fixture()
    f.state.bridgeFault=fault
    f.input.agent='antigravity'
    const run=await f.open().start(f.input)
    assert.equal(f.state.sent,false)
    const actions=f.calls.filter(c=>c[0]==='terminal' && c[1]!=='create')
    assert.deepEqual(actions.map(c=>c[1]),['handle','workspace'].includes(fault) ? [] : ['read','close'])
    for (const action of actions) assert.deepEqual(action.slice(2,4),['--terminal',f.handle])
    await assert.rejects(()=>f.open().retry(run.id),/禁止/)
    await f.open().start(f.input)
    assert.equal(f.writes(),1)
  }
})

test('legacy recovery requires independent proof bound to every request and pairing field', () => {
  const input=fixture().input
  const digest=(fields:unknown[])=>createHash('sha256').update(JSON.stringify(fields)).digest('hex')
  const {target,repo,branch,title}=input
  const id=digest([target.installation,repo,branch,title])
  const row={...input,id,agent:'antigravity',status:'请求状态待核对，禁止重复发起',workspace:'',session:'',result:''}
  const proof=digest([id,row.agent,target.environment,target.runtime,target.revision])
  assert.equal(recoverVerified(row,proof).rejectedBeforeCreate,true)
  assert.equal(recoverVerified(row,''),row)
  for (const change of [{title:'other'},{target:{...target,revision:2}},{agent:'codex'},{attempt:2 as const},
    {requestId:'present'},{workspace:'present'},{session:'present'},{status:'other'}]) {
    assert.ok(!recoverVerified({...row,...change},proof).rejectedBeforeCreate)
  }
})
