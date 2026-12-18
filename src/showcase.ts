import type { DashboardSnapshot, FeatureGroup } from './protocol'

function example(id: string, name: string, findings: string, archived = false): FeatureGroup {
  return {
    id, name, status: archived ? 'archived' : 'in-progress',
    notes: '示例数据', mrLinks: [], workspaceIds: ['demo-' + id], branchRefs: [],
    createdAt: 1781000000000, updatedAt: 1781100000000,
    investigation: { projectId: 'sample', workspaceId: 'demo-' + id, findings, nextStep: archived ? '已验证修复' : '补充回归测试' }
  }
}

export const showcaseSnapshot: DashboardSnapshot = {
  dataSource: 'demo',
  features: [
    example('a', '深色主题下图标对比度偏低', '复现于导航栏的禁用状态'),
    example('b', '搜索结果偶尔重复', '分页边界存在重叠'),
    example('c', '切换语言后日期格式未更新', '已修复缓存刷新逻辑', true)
  ],
  projects: [{ id: 'sample', name: 'sample-gallery', path: '/demo/gallery', kind: 'git', hostId: 'local', hidden: false }],
  workspaces: Object.fromEntries(['a', 'b', 'c'].map(id => ['demo-' + id, {
    id: 'demo-' + id, kind: 'worktree', name: 'gallery-' + id, projectId: 'sample',
    projectName: 'sample-gallery', path: '/demo/gallery-' + id, branch: 'investigation/gallery-' + id,
    hostId: 'local', git: null, agent: { state: 'working', unread: false, terminalCount: 0,
      lastActivityAt: null, activeAgentName: null, activeAgentTitle: null }, isFocused: false
  }])), unassignedWorkspaces: [], localBranches: [], autoGroups: [],
  focus: null, focusedWorkspaceId: null, updatedAt: 1781100000000
}

export const demoAgents = { agents: [{ id: 'codex', name: 'Codex', default: true }] }
