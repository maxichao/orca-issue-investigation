import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { pilotService } from './pilot'
import { parseOrcaAgentReadJson } from './worker'

function fixture() {
  const repo = '11111111-2222-3333-4444-555555555555'
  const session = '66666666-2222-3333-4444-555555555555'
  const environment = { name: 'windows', hostPlatform: 'win32', id: '11111111-2222-3333-4444-555555555556',
    installationId: '11111111-2222-3333-4444-555555555557', runtimeId: '11111111-2222-3333-4444-555555555558', pairingRevision: 1 }
  const state = { offline: false, timeout: false, badRuntime: false, wrongOwner: false, missingReceipt: false, branch: '', turn: 'working' }
  const environments = [environment]
  const store = new Map()
  const calls: string[][] = []
  const workspace = repo + '::D:/worktrees/test'
  const caps = ['workspace:read','agent:read','workspace:create','workspace:write','agent:launch','storage:own']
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
      let result
      switch (cmd) {
        case 'project setups': result = {setups:[{kind:'git',id:repo,repoId:repo,hostId:'local',setupState:'ready',displayName:'项目'},
          {kind:'git',id:session,repoId:session,hostId:'ssh:other',setupState:'ready',displayName:'其他主机'}]}; break
        case 'agent installed': result = {agents:[{id:'codex'}]}; break
        case 'repo search-refs': result = {refs:['refs/heads/master']}; break
        case 'worktree create':
          assert.equal(args[args.indexOf('--project-host-setup')+1], repo)
          assert.equal(args[args.indexOf('--setup')+1], 'skip')
          assert.equal(args[args.indexOf('--base-branch')+1], 'refs/heads/master')
          assert.ok(args.includes('--no-parent'))
          state.branch = args[args.indexOf('--branch')+1]
          if (state.timeout) throw Error('timeout')
          result = { worktree:{id:workspace}, launch:state.missingReceipt ? {} : {orcaSessionId:session,prompt:{outcome:'journaled'}} }; break
        case 'agent show':
          result = {orcaSessionId:session,places:[{hostId:'local',agent:'codex',orcaSessionId:session,worktreeId:state.wrongOwner ? 'wrong' : workspace}]}; break
        case 'worktree show': result = {worktree:{id:workspace,repoId:repo,hostId:'local',branch:state.branch}}; break
        case 'agent read': result = {state:state.turn, entries:[{kind:'message',role:'assistant',text:'排查结论'}]}; break
        default: throw Error('unexpected command ' + cmd)
      }
      return JSON.stringify({ok:true,result,_meta:{runtimeId:state.badRuntime ? 'other' : environment.runtimeId}})
    }, () => null, raw => { const read=parseOrcaAgentReadJson(raw); return read?.ok ? read : null })
  }
  const input = { target:{environment:environment.id, runtime:environment.runtimeId, installation:environment.installationId, revision:1},
    repo, branch:'refs/heads/master',title:'回调超时',agent:'codex' }
  return {input,state,open,environment,environments,caps,calls, writes:()=>calls.filter(a=>a[0]==='worktree' && a[1]==='create').length}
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
  assert.equal(f.calls.filter(c=>c[1]==='read').length,1)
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
