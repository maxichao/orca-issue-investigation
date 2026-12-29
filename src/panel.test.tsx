// Unit tests for the components panel UI (src/panel.tsx) using Orca's real panel runtime.
import { assert, describe, mockHost, mount, test } from 'orca/testing'
import * as workbenchPanel from './panel'
import type { DashboardSnapshot, FeatureGroup } from './protocol'

function buildMockSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  const feat1: FeatureGroup = {
    id: 'feat-1',
    name: '订单支付改造',
    status: 'in-progress',
    notes: '先发支付服务再发订单服务',
    mrLinks: [
      {
        id: 'mr-1',
        label: 'order-service !42',
        url: 'https://git.example.com/team/order-service/-/merge_requests/42'
      }
    ],
    workspaceIds: ['ws-order', 'ws-pay'],
    branchRefs: [],
    createdAt: 1700000000000,
    updatedAt: 1700000000000
  }
  const featArchived: FeatureGroup = {
    id: 'feat-old',
    name: '历史归档需求',
    status: 'archived',
    notes: '已上线',
    mrLinks: [],
    workspaceIds: [],
    branchRefs: [],
    createdAt: 1690000000000,
    updatedAt: 1690000000000
  }

  return {
    features: [feat1, featArchived],
    workspaces: {
      'ws-order': {
        id: 'ws-order',
        kind: 'worktree',
        name: 'order-pay',
        projectId: 'p-order',
        projectName: 'order-service',
        path: '/repos/order-wt',
        branch: 'feature/order-pay',
        hostId: 'local',
        git: { dirtyCount: 3, ahead: 2, behind: 1, error: null },
        agent: {
          state: 'working',
          unread: false,
          terminalCount: 1,
          lastActivityAt: 1700000000000,
          activeAgentName: 'antigravity',
          activeAgentTitle: 'Antigravity'
        },
        isFocused: true
      },
      'ws-pay': {
        id: 'ws-pay',
        kind: 'worktree',
        name: 'order-pay',
        projectId: 'p-pay',
        projectName: 'payment-service',
        path: '/repos/pay-wt',
        branch: 'feature/order-pay',
        hostId: 'local',
        git: { dirtyCount: 0, ahead: 0, behind: 0, error: null },
        agent: {
          state: 'done',
          unread: false,
          terminalCount: 1,
          lastActivityAt: 1700000000000,
          activeAgentName: null,
          activeAgentTitle: null
        },
        isFocused: false
      }
    },
    unassignedWorkspaces: [],
    localBranches: [
      {
        key: 'p-gateway::feature_alice_国际支付优化',
        projectId: 'p-gateway',
        projectName: 'gateway-api',
        hostId: 'local',
        repoPath: '/repos/gateway-api',
        branch: 'feature_alice_国际支付优化',
        lastCommitAt: 1700002000000,
        checkedOut: false,
        workspaceId: null,
        mainWorkspaceId: 'ws-gateway-main'
      }
    ],
    projects: [
      { id: 'p-order', name: 'order-service', kind: 'git', hostId: 'local', path: '/repos/order', hidden: false },
      { id: 'p-pay', name: 'payment-service', kind: 'git', hostId: 'local', path: '/repos/pay', hidden: false },
      { id: 'p-web', name: 'user-web', kind: 'git', hostId: 'local', path: '/repos/web', hidden: false },
      { id: 'p-gateway', name: 'gateway-api', kind: 'git', hostId: 'local', path: '/repos/gateway-api', hidden: false },
      { id: 'p-bots', name: 'Bots', kind: 'folder', hostId: 'local', path: '/repos/bots', hidden: false }
    ],
    autoGroups: [
      {
        key: 'coupon-v2',
        suggestedName: 'coupon-v2',
        branchDisplay: 'feat/coupon-v2',
        repoCount: 2,
        latestActivityAt: 1700001000000,
        workspaceIds: ['ws-web-1', 'ws-mkt-1'],
        workspaces: [
          {
            id: 'ws-web-1',
            projectId: 'p-web',
            projectName: 'user-web',
            branch: 'feat/coupon-v2',
            path: '/repos/web-wt',
            lastActivityAt: 1700001000000
          },
          {
            id: 'ws-mkt-1',
            projectId: 'p-mkt',
            projectName: 'marketing-svc',
            branch: 'feat/coupon-v2',
            path: '/repos/mkt-wt',
            lastActivityAt: 1700000900000
          }
        ],
        branchRefs: [],
        localBranches: [],
        matchedFeatureId: null,
        matchedFeatureName: null
      }
    ],
    focus: null,
    focusedWorkspaceId: 'ws-order',
    updatedAt: 1700000000000,
    ...overrides
  }
}

describe('panel UI', () => {
  test('creation shows installed agents before launch, remembers choice and sends the optional knowledge question in chat', async () => {
    let snap = buildMockSnapshot()
    const launches: { agent: string; workspaceId: string; surface?: string; prompt: string }[] = []
    const host = mockHost({ requests: {
      'hub.snapshot': () => snap,
      'investigation.agents': () => ({ agents: [
        { id: 'codex', name: 'Codex', default: true }, { id: 'grok', name: 'Grok', default: false }
      ] }),
      'feature.create': (input) => {
        const feature: FeatureGroup = { ...snap.features[0], id: 'new-issue', name: input.name,
          investigation: { ...input.investigation!, workspaceId: 'ws-order' } }
        assert.ok(input.launch)
        launches.push({ ...input.launch, workspaceId: 'ws-order', prompt: input.launch.prompt ?? '' })
        feature.crossAgent = { workspaceId: 'ws-order', agent: input.launch.agent,
          terminalId: null, surface: 'chat', launchedAt: Date.now(), hostWorkspaceName: 'order-service' }
        snap = { ...snap, features: [feature] }
        return { feature, snapshot: snap, launch: { surface: 'chat', terminalId: null, sessionId: null,
          fellBackToTerminal: false, message: '已启动所选智能体' } }
      }
    } })
    const view = await mount(workbenchPanel, { host, persisted: { plugin: { 'investigation.agent': 'grok' } } })
    await view.press({ text: '＋ 发起排查' })
    assert.equal(view.valueOf({ label: '排查智能体' }), 'grok')
    assert.ok(view.find({ text: '搜索并选择项目' }))
    await view.press({ text: '搜索并选择项目' })
    await view.press(view.findAll({ type: 'ListItem' })[0])
    await view.type({ label: '问题标题' }, '缓存问题排查', { replace: true })
    await view.select({ label: '排查启动方式' }, 'terminal')
    await view.type({ label: '发起时的知识库问题（可选）' }, '缓存流程有哪些已知限制？', { replace: true })
    await view.press({ text: '发起排查' })
    assert.equal(launches.length, 0)
    assert.ok(view.find({ text: /请填写有效/ }))
    await view.type({ label: '知识库 Bot 名称（可选）' }, 'DemoDocs', { replace: true })
    await view.press({ text: '收起' })
    assert.equal(launches.length, 0)
    assert.equal(view.find({ label: '问题标题' }), null)
    assert.ok(view.find({ label: '搜索排查问题或项目' }))
    await view.press({ text: '＋ 发起排查' })
    assert.ok(view.find({ type: 'Button', text: 'order-service' }))
    assert.equal(view.valueOf({ label: '问题标题' }), '缓存问题排查')
    assert.equal(view.valueOf({ label: '排查智能体' }), 'grok')
    assert.equal(view.valueOf({ label: '知识库 Bot 名称（可选）' }), 'DemoDocs')
    assert.equal(view.valueOf({ label: '发起时的知识库问题（可选）' }), '缓存流程有哪些已知限制？')
    assert.equal(view.valueOf({ label: '排查启动方式' }), 'chat')
    await view.press({ text: '发起排查' })
    assert.equal(launches.length, 1)
    assert.equal(view.find({ text: '收起', type: 'Button' }), null)
    assert.equal(launches[0].agent, 'grok')
    assert.equal(launches[0].surface, 'chat')
    assert.match(launches[0].prompt, /bot:DemoDocs/)
    assert.match(launches[0].prompt, /缓存流程有哪些已知限制？/)
    assert.match(launches[0].prompt, /只读诊断/)
    assert.equal(view.find({ text: '启动排查智能体', type: 'Button' })?.disabled, true)
    assert.equal(view.find({ label: '问题标题' }), null)
    assert.ok(view.find({ text: '排查详情 · 缓存问题排查' }))
    await view.press({ text: '＋ 发起排查' })
    assert.equal(view.valueOf({ label: '问题标题' }), '')
    assert.equal(view.valueOf({ label: '发起时的知识库问题（可选）' }), '')
    assert.equal(view.valueOf({ label: '排查启动方式' }), 'terminal')
    assert.ok(view.find({ text: '搜索并选择项目' }))
    assert.equal(view.valueOf({ label: '排查智能体' }), 'grok')
    assert.deepEqual(view.errors, [])
    await view.unmount()
  })

  test('cancel discards the draft while a failed create keeps it and leaves list search available', async () => {
    let attempts = 0
    const host = mockHost({ requests: {
      'hub.snapshot': () => buildMockSnapshot(),
      'investigation.agents': () => ({ agents: [{ id: 'codex', name: 'Codex', default: true }] }),
      'feature.create': () => { attempts++; throw new Error('模拟创建失败') }
    } })
    const view = await mount(workbenchPanel, { host })
    assert.equal(view.find({ label: '问题标题' }), null)
    await view.type({ label: '搜索排查问题或项目' }, '过滤', { replace: true })
    await view.press({ text: '＋ 发起排查' })
    await view.press({ text: '搜索并选择项目' })
    await view.press(view.findAll({ type: 'ListItem' })[0])
    await view.type({ label: '问题标题' }, '网络超时', { replace: true })
    await view.press({ text: '发起排查' })
    assert.equal(attempts, 1)
    assert.ok(view.find({ text: /模拟创建失败/ }))
    await view.press({ text: '收起' })
    assert.equal(view.valueOf({ label: '搜索排查问题或项目' }), '过滤')
    await view.press({ text: '＋ 发起排查' })
    assert.ok(view.find({ text: /模拟创建失败/ }))
    assert.equal(view.valueOf({ label: '问题标题' }), '网络超时')
    assert.ok(view.find({ text: 'order-service', type: 'Button' }))
    await view.press({ text: '取消创建' })
    assert.equal(attempts, 1)
    assert.equal(view.find({ text: '收起', type: 'Button' }), null)
    assert.equal(view.find({ label: '问题标题' }), null)
    assert.equal(view.valueOf({ label: '搜索排查问题或项目' }), '过滤')
    await view.press({ text: '＋ 发起排查' })
    assert.equal(view.valueOf({ label: '问题标题' }), '')
    assert.ok(view.find({ text: '搜索并选择项目' }))
    await view.unmount()
  })

  test('agent discovery failures stay visible and refresh restores the default without selecting a project', async () => {
    let fail = true
    const host = mockHost({ requests: {
      'hub.snapshot': () => buildMockSnapshot(),
      'investigation.agents': () => {
        if (fail) throw new Error('暂不可用')
        return { agents: [{ id: 'codex', name: 'Codex', default: true }] }
      }
    } })
    const view = await mount(workbenchPanel, { host })
    await view.press({ text: '＋ 发起排查' })
    assert.ok(view.find({ text: /读取已安装智能体失败/ }))
    assert.ok(view.find({ label: '排查智能体' }))
    fail = false
    await view.press({ text: '刷新智能体列表' })
    assert.equal(view.valueOf({ label: '排查智能体' }), 'codex')
    assert.ok(view.find({ text: '搜索并选择项目' }))
    assert.equal(view.find({ text: /读取已安装智能体失败/ }), null)
    assert.deepEqual(view.errors, [])
    await view.unmount()
  })

  test('investigation project search matches names and paths, retains selection and follows live projects', async () => {
    const snap = buildMockSnapshot()
    const host = mockHost({ requests: { 'hub.snapshot': () => snap } })
    const view = await mount(workbenchPanel, { host })
    await view.press({ text: '＋ 发起排查' })
    const paths = () => view.findAll({ type: 'ListItem' }).map((item) => item.props.description)
    await view.press({ text: '搜索并选择项目' })
    await view.type({ label: '搜索排查项目' }, '  ORDER-SERVICE  ', { replace: true, submit: true })
    assert.deepEqual(paths(), ['/repos/order'])
    assert.equal(view.find({ text: '发起排查' })?.disabled, true)
    await view.press({ type: 'ListItem' })
    assert.equal(view.find({ label: '搜索排查项目' }), null)
    await view.press({ type: 'Button', text: 'order-service' })
    assert.equal(view.valueOf({ label: '搜索排查项目' }), '')
    await view.type({ label: '搜索排查项目' }, '/REPOS/PAY', { replace: true })
    assert.deepEqual(paths(), ['/repos/pay'])
    await view.type({ label: '搜索排查项目' }, '没有这个项目', { replace: true })
    assert.deepEqual(paths(), [])
    assert.ok(view.find({ text: '没有匹配的项目，请修改搜索关键词。' }))
    await view.press({ text: '取消' })
    await view.press({ type: 'Button', text: 'order-service' })
    assert.equal(view.valueOf({ label: '搜索排查项目' }), '')
    await view.post('hub.updated', { ...snap, projects: [...snap.projects,
      { ...snap.projects[0], id: 'p-copy', path: '/copy/order' }] })
    await view.type({ label: '搜索排查项目' }, 'order-service', { replace: true })
    assert.deepEqual(paths(), ['/repos/order', '/copy/order'])
    await view.press(view.findAll({ type: 'ListItem' })[1])
    await view.post('hub.updated', snap)
    assert.ok(view.find({ text: '搜索并选择项目' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
    await view.unmount()
  })

  test('investigation project search handles an empty project list without issuing actions', async () => {
    const creates: unknown[] = []
    const host = mockHost({ requests: {
      'hub.snapshot': () => buildMockSnapshot({ projects: [] }),
      'feature.create': (input) => { creates.push(input); throw new Error('Unexpected creation without a project') }
    } })
    const view = await mount(workbenchPanel, { host })
    await view.press({ text: '＋ 发起排查' })
    await view.press({ text: '搜索并选择项目' })
    await view.type({ label: '搜索排查项目' }, 'missing', { replace: true })
    assert.ok(view.find({ text: '没有匹配的项目，请修改搜索关键词。' }))
    await view.press({ text: '取消' })
    await view.type({ label: '问题标题' }, '不能创建', { replace: true })
    await view.press({ text: '发起排查' })
    assert.deepEqual(creates, [])
    assert.ok(view.find({ label: '请选择项目并填写问题标题' }))
    assert.deepEqual(view.errors, [])
    await view.unmount()
  })

  test('investigation workbench starts a tracked agent and passes the opt-in knowledge Bot question', async () => {
    let snap = buildMockSnapshot()
    const creates: unknown[] = []
    const launches: unknown[] = []
    const opened: unknown[] = []
    const endings: unknown[] = []
    const host = mockHost({ requests: {
      'records.windows': () => ({ rows: [] }),
      'hub.snapshot': () => snap,
      'investigation.agents': () => ({ agents: [{ id: 'codex', name: 'Codex', default: true }] }),
      'feature.create': (input) => {
        creates.push({ name: input.name, investigation: input.investigation })
        const feature: FeatureGroup = { id: 'invest-1', name: input.name, status: 'in-progress', notes: '',
          workspaceIds: ['ws-order'], branchRefs: [], mrLinks: [], createdAt: 1700000000000,
          updatedAt: 1700000000000, investigation: { ...input.investigation!, workspaceId: 'ws-order' } }
        snap = { ...snap, features: [feature, ...snap.features] }
        return { feature, snapshot: snap, launchError: '暂时无法启动' }
      },
      'feature.update': (input) => {
        const feature = { ...snap.features[0], ...input,
          investigation: input.investigation
            ? { ...snap.features[0].investigation, ...input.investigation }
            : snap.features[0].investigation }
        snap = { ...snap, features: [feature, ...snap.features.slice(1)] }
        return { feature, snapshot: snap }
      },
      'investigation.end': (input) => {
        endings.push(input)
        const feature = { ...snap.features[0], status: 'archived' as const, crossAgent: null }
        snap = { ...snap, features: [feature, ...snap.features.slice(1)] }
        return { feature, snapshot: snap,
          message: '排查已结束并归档；记录已保留。工作区已保留',
          cleanup: { terminal: 'none' as const, preservedWorkspaceIds: ['ws-order'], removedWorkspaceIds: [], warnings: ['工作区已保留'] } }
      },
      'workspace.open': (input) => { opened.push(input); return { opened: true } },
      'feature.previewContext': ({ featureId }) => ({ featureId, repoCount: 1, commitCount: 0, dirtyRepoCount: 0,
        conversationCount: 0, defaultTargetWorkspaceId: 'ws-order', availableTargets: [],
        previewMarkdown: '实际读取的会话摘要：暂无历史对话', contextFilePath: '/tmp/context.md' }),
      'investigation.launchAgent': (input) => {
        launches.push(input)
        const feature = { ...snap.features[0], crossAgent: {
          workspaceId: input.workspaceId, terminalId: null, agent: input.agent, launchedAt: 1700000000000,
          hostWorkspaceName: 'order-service · feature/order-pay', surface: input.surface, sessionId: 'sess-invest-1'
        } }
        snap = { ...snap, features: [feature, ...snap.features.slice(1)] }
        return { surface: input.surface ?? 'chat', terminalId: null, sessionId: 'sess-invest-1', fellBackToTerminal: false,
          message: '已启动排查智能体，答复完成后会自动写回排查记录', feature, snapshot: snap }
      }
    } })
    const view = await mount(workbenchPanel, { host })
    assert.ok(view.find({ text: '问题排查工作台' }))
    assert.equal(view.find({ text: /真实项目与本地记录|试用版/ }), null)
    assert.ok(view.find({ label: '还没有排查问题' }))
    await view.press({ text: '已归档' })
    assert.ok(view.find({ label: '暂无已归档排查' }))
    await view.press({ text: '＋ 发起排查' })
    await view.type({ label: '搜索排查问题或项目' }, '旧问题', { replace: true })
    await view.press({ text: '发起排查' })
    assert.equal(creates.length, 0)
    await view.press({ text: '搜索并选择项目' })
    await view.press(view.findAll({ type: 'ListItem' })[0])
    await view.type({ label: '问题标题' }, '支付回调超时', { replace: true })
    await view.press({ text: '发起排查' })
    assert.deepEqual(creates, [{ name: '支付回调超时', investigation: { projectId: 'p-order', findings: '', nextStep: '' } }])
    assert.equal(launches.length, 0)
    assert.ok(view.find({ text: '暂时无法启动' }))
    assert.ok(view.find({ text: '重试启动智能体' }))
    assert.ok(view.find({ text: '排查详情 · 支付回调超时' }))
    assert.ok(view.find({ text: '/repos/order-wt' }))
    assert.ok(view.find({ text: /此排查工作区当前使用旧版或手动选择的分支.*无法仅凭名称确认其 master 基线/ }))
    assert.ok(view.find({ text: '暂无人工记录的发现' }))
    await view.press({ text: '打开工作区' })
    assert.deepEqual(opened, [{ workspaceId: 'ws-order' }])
    await view.press({ text: '记录发现与下一步' })
    await view.type({ label: '发现（排查记录）' }, '网关重试没有退避', { replace: true })
    await view.type({ label: '下一步计划' }, '检查重试配置', { replace: true })
    await view.press({ text: '保存排查记录' })
    assert.ok(view.find({ text: '网关重试没有退避' }))
    assert.ok(view.find({ text: '检查重试配置' }))
    await view.press({ text: '查看记录' })
    assert.ok(view.find({ text: '排查记录（当前快照）' }))
    await view.press({ text: '读取 Git 与会话摘要' })
    assert.ok(view.find({ text: '实际读取的会话摘要：暂无历史对话' }))
    await view.type({ label: '知识库 Bot 名称（可选）' }, 'DemoDocs', { replace: true })
    await view.type({ label: '知识库问题（可选）' }, '查询支付回调超时的已知排查结论', { replace: true })
    await view.press({ text: '启动排查智能体' })
    assert.ok(view.find({ text: '启动排查智能体 · order-service' }))
    assert.deepEqual(view.find({ label: '启动方式' })?.props.options, [
      { value: 'chat', label: '聊天 (Chat) · 用于接收 Bot 回复' }
    ])
    assert.ok(String(view.valueOf({ label: '初始提示词（可选）' })).includes('检查重试配置'))
    assert.ok(String(view.valueOf({ label: '初始提示词（可选）' })).includes('查询支付回调超时的已知排查结论'))
    assert.ok(String(view.valueOf({ label: '初始提示词（可选）' })).includes('bot:DemoDocs'))
    assert.equal(launches.length, 0)
    await view.select({ label: '选择智能体' }, 'codex')
    await view.press({ text: '启动排查' })
    assert.equal(launches.length, 1)
    assert.equal((launches[0] as { featureId: string }).featureId, 'invest-1')
    assert.equal((launches[0] as { workspaceId: string }).workspaceId, 'ws-order')
    assert.ok((launches[0] as { prompt: string }).prompt.includes('查询支付回调超时的已知排查结论'))
    assert.ok(!view.find({ text: '手动重试收取' }))
    assert.equal(view.find({ type: 'Button', text: '收起' }), null)
    await view.press({ text: '支付回调超时' })
    assert.ok(!view.find({ text: '排查详情 · 支付回调超时' }))
    await view.press({ text: '支付回调超时' })
    assert.ok(view.find({ text: '网关重试没有退避' }))
    assert.ok(view.find({ text: '检查重试配置' }))
    assert.ok(!view.find({ text: '手动重试收取' }))
    assert.ok(!view.find({ text: '排查记录（当前快照）' }))
    assert.equal(view.valueOf({ label: '知识库问题（可选）' }), '')
    assert.equal(launches.length, 1)
    await view.press({ text: '结束排查' })
    assert.equal(snap.workspaces['ws-order'].branch, 'feature/order-pay')
    assert.ok(view.find({ text: '确认结束' }))
    assert.ok(view.find({ text: /尝试安全移除未共享的关联工作区.*Git Worktree 必须干净/ }))
    await view.press({ text: '确认结束' })
    assert.deepEqual(endings, [{ featureId: 'invest-1' }])
    assert.ok(view.find({ text: /排查已结束并归档.*工作区已保留/ }))
    assert.ok(!view.find({ text: '排查详情 · 支付回调超时' }))
    assert.equal(snap.features[0].status, 'archived')
    assert.equal(snap.features[0].crossAgent, null)
    assert.ok(snap.features[0].investigation?.findings.includes('网关重试没有退避'))
    assert.ok(snap.features[0].investigation?.nextStep.includes('检查重试配置'))
    assert.ok(!view.find({ text: '支付回调超时' }))
    assert.ok(view.find({ label: '暂无当前排查' }))
    await view.press({ text: '已归档' })
    assert.ok(!view.find({ label: '排查状态' }))
    await view.type({ label: '搜索排查问题或项目' }, '无匹配', { replace: true })
    assert.ok(view.find({ label: '没有匹配的排查问题' }))
    await view.type({ label: '搜索排查问题或项目' }, 'order-service', { replace: true })
    await view.press({ text: '支付回调超时' })
    assert.ok(view.find({ text: '排查详情 · 支付回调超时' }))
    await view.select({ label: '排查状态' }, 'in-progress')
    assert.ok(!view.find({ label: '排查状态' }))
    await view.press({ text: '当前排查' })
    await view.press({ text: '支付回调超时' })
    await view.select({ label: '排查状态' }, 'archived')
    assert.ok(!view.find({ text: '支付回调超时' }))
    assert.ok(!view.find({ label: '排查状态' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
    await view.unmount()
  })

  test('workbench keeps its list across refresh and drops details when a record leaves it', async () => {
    const snap = buildMockSnapshot()
    const investigation = { projectId: 'p-order', findings: '历史发现', nextStep: '' }
    const current = { ...snap.features[0], investigation }
    const archived = { ...snap.features[1], investigation }
    snap.features = [current, archived, { ...snap.features[1], id: 'ordinary', name: '普通需求' }]
    const host = mockHost({ requests: {
      'records.windows': () => ({ rows: [] }),
      'hub.snapshot': () => snap,
      'investigation.agents': () => ({ agents: [] })
    } })
    const view = await mount(workbenchPanel, { host })
    assert.ok(!view.find({ text: archived.name }))
    await view.press({ text: current.name })
    await view.press({ text: '结束排查' })
    await view.press({ text: '已归档' })
    assert.ok(!view.find({ text: current.name }))
    assert.ok(!view.find({ text: '普通需求' }))
    assert.ok(!view.find({ label: '排查状态' }))
    await view.press({ text: archived.name })
    await view.post('hub.updated', snap)
    assert.ok(view.find({ text: '历史发现' }))
    await view.post('hub.updated', { ...snap, features: [current] })
    assert.ok(view.find({ label: '暂无已归档排查' }))
    await view.post('hub.updated', snap)
    assert.ok(view.find({ text: archived.name }))
    assert.ok(!view.find({ label: '排查状态' }))
    await view.press({ text: '当前排查' })
    await view.press({ text: current.name })
    assert.ok(!view.find({ text: '确认结束' }))
    await view.post('hub.updated', { ...snap, features: [{ ...current, status: 'archived' }, archived] })
    assert.ok(!view.find({ text: current.name }))
    assert.ok(!view.find({ label: '排查状态' }))
    assert.deepEqual(view.errors, [])
    await view.unmount()
  })

  test('knowledge collection UI follows current session updates and retries only a failed query', async () => {
    const snap = buildMockSnapshot()
    const feature: FeatureGroup = { ...snap.features[0], id: 'kb-state', name: '知识库状态回归',
      investigation: { projectId: 'p-order', workspaceId: 'ws-order', findings: '人工发现', nextStep: '保留下一步' },
      crossAgent: { workspaceId: 'ws-order', terminalId: null, agent: 'codex', launchedAt: 1,
        hostWorkspaceName: 'order', surface: 'chat', sessionId: 'kb-session' } }
    snap.features = [feature]
    const retries: unknown[] = []
    const host = mockHost({ requests: {
      'hub.snapshot': () => snap,
      'investigation.agents': () => ({ agents: [] }),
      'investigation.collectAgentResult': (input) => {
        retries.push(input)
        const next = { ...feature, crossAgent: { ...feature.crossAgent!, knowledgeQuery: true,
          collection: { state: 'waiting' as const } } }
        return { feature: next, snapshot: { ...snap, features: [next] }, message: '正在查询知识库' }
      }
    } })
    const view = await mount(workbenchPanel, { host })
    await view.press({ text: feature.name })
    assert.ok(!view.find({ text: '手动重试收取' }))
    assert.ok(!view.find({ text: '正在查询知识库' }))
    for (const state of ['waiting', 'retrying', 'collected', 'failed'] as const) {
      await view.post('hub.updated', { ...snap, features: [{ ...feature,
        crossAgent: { ...feature.crossAgent!, knowledgeQuery: true, collection: { state, error: '会话读取失败' } }
      }] })
      assert.equal(!!view.find({ text: '手动重试收取' }), state === 'failed')
      if (state === 'waiting' || state === 'retrying') assert.ok(view.find({ text: '正在查询知识库' }))
      if (state === 'collected') assert.ok(view.find({ text: '已收到知识库回复' }))
      if (state === 'failed') assert.ok(view.find({ text: '知识库回复收取失败：会话读取失败' }))
    }
    await view.press({ text: '手动重试收取' })
    assert.deepEqual(retries, [{ featureId: feature.id }])
    assert.ok(!view.find({ text: '手动重试收取' }))
    await view.post('hub.updated', { ...snap, features: [{ ...feature, investigation: {
      ...feature.investigation!, findings: '人工发现\n自动回填的知识库回复'
    }, crossAgent: { ...feature.crossAgent!, knowledgeQuery: true, collection: { state: 'collected' } } }] })
    assert.ok(view.find({ text: '人工发现\n自动回填的知识库回复' }))
    await view.post('hub.updated', { ...snap, features: [{ ...feature, status: 'archived',
      crossAgent: { ...feature.crossAgent!, knowledgeQuery: true, collection: { state: 'failed', error: '旧错误' } } }] })
    assert.ok(!view.find({ text: '手动重试收取' }))
    assert.ok(!view.find({ text: /知识库回复收取失败/ }))
    assert.deepEqual(view.errors, [])
    await view.unmount()
  })

  test('investigation workbench reports missing workspace, handles live updates and record-read failure without fabricated progress', async () => {
    const focuses: unknown[] = []
    const snap = buildMockSnapshot()
    const investigation: FeatureGroup = { ...snap.features[0], id: 'invest-empty', name: '无法登录', workspaceIds: ['removed'],
      investigation: { projectId: 'removed-project', workspaceId: 'removed', findings: '', nextStep: '' } }
    snap.features = [investigation]
    const host = mockHost({ requests: {
      'hub.snapshot': () => snap,
      'feature.focusCrossAgent': (input) => {
        focuses.push(input)
        return { ok: true, focusedTerminal: false, fellBackToWorkspace: true, message: '已返回会话所在工作区' }
      },
      'feature.previewContext': () => { throw new Error('历史记录不可用') }
    } })
    const view = await mount(workbenchPanel, { host })
    await view.press({ text: '无法登录' })
    assert.ok(view.find({ text: '工作区不可用：removed' }))
    assert.ok(view.find({ text: '暂无可读取的智能体活动' }))
    assert.ok(view.find({ text: '项目：项目已移除或不可用' }))
    assert.ok(view.find({ text: '专属工作区不可用' }))
    await view.press({ text: '查看记录' })
    await view.press({ text: '读取 Git 与会话摘要' })
    assert.ok(view.find({ text: '历史记录不可用' }))
    await view.post('hub.updated', { ...snap, features: [{ ...investigation, workspaceIds: ['ws-order'] }] })
    assert.ok(view.find({ text: '/repos/order-wt' }))
    assert.equal(view.find({ text: '工作区不可用：removed' }), null)
    await view.post('hub.updated', { ...snap, features: [{ ...investigation, workspaceIds: ['ws-order'],
      crossAgent: { workspaceId: 'ws-order', agent: 'codex', terminalId: null, surface: 'chat', launchedAt: 1700000000000, hostWorkspaceName: 'order-service' } }] })
    await view.press({ text: '返回已绑定智能体会话' })
    assert.deepEqual(focuses, [{ featureId: 'invest-empty' }])
    assert.ok(view.find({ text: /已返回会话所在工作区/ }))
    await view.post('hub.updated', { ...snap, features: [] })
    assert.equal(view.find({ text: '排查详情 · 无法登录' }), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    await view.unmount()
  })

  test('investigation demo is explicitly labelled and disables executable actions', async () => {
    const snap = buildMockSnapshot({ dataSource: 'demo' })
    snap.features = [{ ...snap.features[0], investigation: { projectId: 'p-order', workspaceId: 'ws-order', findings: '演示发现', nextStep: '演示计划' } }]
    const host = mockHost({ requests: { 'hub.snapshot': () => snap } })
    const view = await mount(workbenchPanel, { host })
    assert.ok(view.find({ text: '演示数据 · 不可执行' }))
    await view.press({ text: '订单支付改造' })
    assert.equal(view.find({ text: '＋ 发起排查' })?.props.disabled, true)
    assert.equal(view.find({ text: '搜索并选择项目' }), null)
    assert.equal(view.find({ text: '启动排查智能体' })?.props.disabled, true)
    assert.equal(view.find({ text: '关联工作区' })?.props.disabled, true)
    assert.equal(view.find({ text: '打开工作区' })?.props.disabled, true)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    await view.unmount()
  })
})

test('Windows form uses paired requests and restores the Mac project picker', async () => {
  const target = {environment:'paired',installation:'win',runtime:'server',revision:1}
  const sent: string[] = []
  const host=mockHost({requests:{
    'hub.snapshot':()=>buildMockSnapshot(),
    'investigation.agents':()=>({agents:[]}),
    'pilot.records':()=>[],
    'pilot.catalog':()=>({target,projects:[{id:'win-only',name:'远端项目'}],agents:['codex']}),
    'pilot.branches':input=>{assert.equal(input.repo,'win-only');return ['refs/heads/master']},
    'pilot.start':input=>{
      assert.deepEqual(input.target,target)
      sent.push(input.repo)
      return {...input,id:'operation',workspace:'',session:'',status:'状态待核对',result:''}
    }
  }})
  const view=await mount(workbenchPanel,{host})
  await view.press({text:'＋ 发起排查'})
  await view.select({label:'执行主机'},'windows')
  await view.type({label:'问题标题'},'故障排查',{replace:true})
  await view.press({text:'在 Windows 发起排查'})
  assert.deepEqual(sent,['win-only'])
  assert.ok(view.find({text:/状态待核对/}))
  await view.select({label:'执行主机'},'local')
  assert.ok(view.find({text:'搜索并选择项目'}))
  assert.equal(view.find({text:'在 Windows 发起排查'}),null)
  await view.unmount()
})

test('Windows retry needs a deliberate press and a completed chat can still show the bound conversation', async () => {
  const target = {environment:'paired',installation:'win',runtime:'server',revision:1}
  const run = {target,repo:'repo',branch:'refs/heads/master',agent:'antigravity',id:'original',title:'联通测试',
    workspace:'',session:'',result:'',status:'创建前已拒绝',attempt:1 as const,rejectedBeforeCreate:true}
  const calls: string[] = []
  const host = mockHost({requests:{
    'hub.snapshot':()=>buildMockSnapshot(),
    'investigation.agents':()=>({agents:[]}),
    'pilot.records':()=>[run,{...run,id:'pending',title:'未知',status:'待核对',rejectedBeforeCreate:false}],
    'pilot.catalog':()=>({target,projects:[{id:'repo',name:'项目'}],agents:['antigravity']}),
    'pilot.branches':()=>['refs/heads/master'],
    'pilot.retry':input=>{
      calls.push(input.id)
      return {...run,attempt:2 as const,rejectedBeforeCreate:false,session:'chat',workspace:'work',result:'结果',status:'已完成'}
    },
    'pilot.conversation':input=>{
      calls.push('read:'+input.id)
      return {session:'chat',title:'原聊天',limited:false,messages:[{role:'user' as const,text:'原始问题'}]}
    },
    'pilot.openWorkspace':input=>{calls.push('open:'+input.id);return '已请求 Windows 打开原工作区'}
  }})
  const view=await mount(workbenchPanel,{host})
  await view.press({text:'＋ 发起排查'})
  await view.select({label:'执行主机'},'windows')
  assert.deepEqual(calls,[])
  await view.press({text:'按原请求重试一次'})
  assert.equal(view.find({text:'按原请求重试一次'}),null)
  await view.press({text:'查看原对话'})
  assert.ok(view.find({text:'原始问题'}))
  await view.press({text:'在 Windows 打开原工作区'})
  assert.deepEqual(calls,['original','read:original','open:original'])
  await view.press({text:'收起原对话'})
  assert.equal(view.find({text:'原始问题'}),null)
  await view.unmount()
})
