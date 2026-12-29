// Shared panel <-> worker protocol and domain types for 问题排查工作台 (local.issue-investigation).

export type FeatureStatus = 'in-progress' | 'testing' | 'merging' | 'archived'

export type AgentSurface = 'chat' | 'terminal'

export type MrLink = {
  id: string
  label: string
  url: string
}

export type FeatureBranchRef = {
  projectId: string
  branch: string
}

export type FeatureCrossAgent = {
  workspaceId: string
  terminalId: string | null
  agent: string
  launchedAt: number
  hostWorkspaceName: string
  contextFilePath?: string | null
  surface?: AgentSurface
  sessionId?: string | null
  knowledgeQuery?: boolean
  collection?: { state: 'waiting' | 'retrying' | 'failed' | 'collected'; error?: string }
}

export type FeatureGroup = {
  id: string
  name: string
  status: FeatureStatus
  notes: string
  mrLinks: MrLink[]
  workspaceIds: string[]
  branchRefs: FeatureBranchRef[]
  crossAgent?: FeatureCrossAgent | null
  createdAt: number
  updatedAt: number
  investigation?: {
    projectId: string
    workspaceId?: string | null
    findings: string
    nextStep: string
  }
}

export type FocusProjectSnapshot = {
  hostId?: string | null
  hidden: boolean
}

export type FocusState = {
  featureId: string
  snapshot: Record<string, FocusProjectSnapshot>
}

export type InvestigationState = {
  version: 1
  features: FeatureGroup[]
  focus: FocusState | null
}

export type GitRepoStatus = {
  dirtyCount: number
  ahead: number | null
  behind: number | null
  error: string | null
}

export type AgentState = 'working' | 'permission' | 'done' | 'active' | 'inactive'

export type AgentSummary = {
  state: AgentState
  unread: boolean
  terminalCount: number
  lastActivityAt: number | null
  activeAgentName: string | null
  activeAgentTitle: string | null
}

export type WorkspaceSnapshot = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  projectId: string | null
  projectName: string
  path: string
  branch: string | null
  hostId: string | null
  git: GitRepoStatus | null
  agent: AgentSummary
  isFocused: boolean
}

export type ProjectSnapshot = {
  id: string
  name: string
  kind: 'git' | 'folder'
  hostId: string | null
  path: string
  hidden: boolean
}

export type LocalBranchSnapshot = {
  key: string
  projectId: string
  projectName: string
  hostId: string | null
  repoPath: string
  branch: string
  lastCommitAt: number | null
  checkedOut: boolean
  workspaceId: string | null
  mainWorkspaceId: string | null
}

export type AutoGroupWorkspaceRef = {
  id: string
  projectId: string | null
  projectName: string
  branch: string
  path: string
  lastActivityAt: number | null
}

export type AutoGroupBranchRef = {
  projectId: string
  projectName: string
  branch: string
  repoPath: string
  lastCommitAt: number | null
}

export type AutoGroupCandidate = {
  key: string
  suggestedName: string
  branchDisplay: string
  repoCount: number
  latestActivityAt: number | null
  workspaceIds: string[]
  workspaces: AutoGroupWorkspaceRef[]
  branchRefs: FeatureBranchRef[]
  localBranches: AutoGroupBranchRef[]
  matchedFeatureId: string | null
  matchedFeatureName: string | null
}

export type FocusSummary = {
  featureId: string
  featureName: string
  hiddenCount: number
  totalGitProjects: number
}

export type DashboardSnapshot = {
  dataSource?: 'demo'
  features: FeatureGroup[]
  workspaces: Record<string, WorkspaceSnapshot>
  unassignedWorkspaces: WorkspaceSnapshot[]
  localBranches: LocalBranchSnapshot[]
  projects: ProjectSnapshot[]
  autoGroups: AutoGroupCandidate[]
  focus: FocusSummary | null
  focusedWorkspaceId: string | null
  updatedAt: number
}

export type BatchCreateRepoResult = {
  projectId: string
  projectName: string
  ok: boolean
  workspaceId?: string
  error?: string
}

export type BatchCreateResult = {
  feature: FeatureGroup
  results: BatchCreateRepoResult[]
  snapshot: DashboardSnapshot
}

export type BranchCheckoutResult = {
  ok: boolean
  dirtyCount?: number
  openedWorkspaceId: string | null
  message: string
  snapshot: DashboardSnapshot
}

export type BranchCreateWorktreeResult = {
  workspaceId: string
  feature: FeatureGroup
  snapshot: DashboardSnapshot
}

export type LaunchAgentInput = {
  workspaceId: string
  agent: string
  prompt?: string
  surface?: AgentSurface
}

export type LaunchAgentResult = {
  surface: AgentSurface
  terminalId: string | null
  sessionId: string | null
  fellBackToTerminal: boolean
  message: string
}

export type CrossAgentTargetOption = {
  workspaceId: string
  label: string
  projectName: string
  branch: string | null
}

export type FeatureContextPreview = {
  featureId: string
  repoCount: number
  commitCount: number
  dirtyRepoCount: number
  conversationCount: number
  defaultTargetWorkspaceId: string | null
  availableTargets: CrossAgentTargetOption[]
  previewMarkdown: string
  contextFilePath: string | null
}

export type LaunchCrossAgentResult = {
  feature: FeatureGroup
  crossAgent: FeatureCrossAgent
  contextFilePath: string | null
  fellBackToTerminal: boolean
  message: string
  snapshot: DashboardSnapshot
}

export type FocusCrossAgentResult = {
  ok: boolean
  focusedTerminal: boolean
  fellBackToWorkspace: boolean
  message: string
}

export type ClearCrossAgentResult = {
  feature: FeatureGroup
  snapshot: DashboardSnapshot
}

export type PilotTarget = { name?: string; environment: string; installation: string; runtime: string; revision: number }
export type PilotCatalog = { target: PilotTarget; projects: { id: string; name: string }[]; agents: string[] }
export type PilotInput = { target: PilotTarget; repo: string; branch: string; agent: string; title: string }
export type PilotRun = PilotInput & {
  id: string; workspace: string; session: string; status: string; result: string
  attempt?: 1 | 2
  rejectedBeforeCreate?: boolean
  instance?: string
  requestId?: string
}
export type PilotConversation = {
  session: string; title: string; limited: boolean
  messages: { role: 'user' | 'assistant'; text: string }[]
}

// Only projected fields cross the panel boundary. Navigation is resolved again by the worker.
export type RemoteRecord = {
  key: string
  name: string
  project: string
  status: FeatureStatus
  findings: string
  nextStep: string
  truncated: boolean
  canReadChat: boolean
  fromPilot: boolean
}
export type RemoteBoard = { rows: RemoteRecord[]; unavailable?: string; localOnly?: boolean }
export type RemoteRef = { host: string; key: string }

declare module 'orca' {
  interface PluginRequests {
    'records.windows': { input: { host: string }; output: RemoteBoard }
    'records.chat': { input: RemoteRef; output: PilotConversation }
    'records.open': { input: RemoteRef; output: string }
    'pilot.catalog': { input: { name: string }; output: PilotCatalog }
    'pilot.branches': { input: { target: PilotTarget; repo: string; query: string }; output: string[] }
    'pilot.start': { input: PilotInput; output: PilotRun }
    'pilot.retry': { input: { id: string }; output: PilotRun }
    'pilot.conversation': { input: { id: string }; output: PilotConversation }
    'pilot.openWorkspace': { input: { id: string }; output: string }
    'pilot.records': { input: void; output: PilotRun[] }
    'pilot.refresh': { input: { id: string }; output: PilotRun }
    'hub.snapshot': {
      input: { refreshGit?: boolean } | void
      output: DashboardSnapshot
    }
    'feature.create': {
      input: {
        name: string
        investigation?: FeatureGroup['investigation']
        launch?: Omit<LaunchAgentInput, 'workspaceId'> & { knowledgeQuery?: boolean }
        status?: FeatureStatus
        notes?: string
        workspaceIds?: string[]
        branchRefs?: FeatureBranchRef[]
        mrLinks?: { label: string; url: string }[]
      }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot; launch?: LaunchAgentResult; launchError?: string }
    }
    'feature.update': {
      input: {
        id: string
        investigation?: FeatureGroup['investigation']
        name?: string
        status?: FeatureStatus
        notes?: string
      }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'feature.delete': {
      input: { id: string }
      output: { deleted: boolean; snapshot: DashboardSnapshot }
    }
    'investigation.end': {
      input: { featureId: string }
      output: {
        feature: FeatureGroup
        snapshot: DashboardSnapshot
        message: string
        cleanup: {
          terminal: 'closed' | 'none' | 'chat-unsupported'
          preservedWorkspaceIds: string[]
          removedWorkspaceIds: string[]
          warnings: string[]
        }
      }
    }
    'feature.attachWorkspaces': {
      input: {
        featureId: string
        workspaceIds?: string[]
        branchRefs?: FeatureBranchRef[]
      }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'feature.detachWorkspace': {
      input: { featureId: string; workspaceId: string }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'feature.detachBranchRef': {
      input: { featureId: string; projectId: string; branch: string }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'feature.addMrLink': {
      input: { featureId: string; label: string; url: string }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'feature.removeMrLink': {
      input: { featureId: string; linkId: string }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'feature.applyAutoGroup': {
      input: {
        name: string
        workspaceIds?: string[]
        branchRefs?: FeatureBranchRef[]
        targetFeatureId?: string
      }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'branch.checkout': {
      input: { projectId: string; branch: string }
      output: BranchCheckoutResult
    }
    'branch.createWorktree': {
      input: {
        featureId: string
        projectId: string
        branch: string
        name?: string
      }
      output: BranchCreateWorktreeResult
    }
    'workspace.open': {
      input: { workspaceId: string }
      output: { opened: boolean }
    }
    'agent.launch': {
      input: LaunchAgentInput
      output: LaunchAgentResult
    }
    'investigation.agents': {
      input: void
      output: { agents: { id: string; name: string; default: boolean }[] }
    }
    'investigation.launchAgent': {
      input: LaunchAgentInput & { featureId: string; knowledgeQuery?: boolean }
      output: LaunchAgentResult & { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'investigation.collectAgentResult': {
      input: { featureId: string }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot; message: string }
    }
    'feature.batchCreateWorktrees': {
      input: {
        featureId?: string
        featureName?: string
        branchName: string
        baseBranch?: string
        projectIds: string[]
      }
      output: BatchCreateResult
    }
    'focus.enter': {
      input: { featureId: string }
      output: { focus: FocusSummary | null; snapshot: DashboardSnapshot }
    }
    'focus.exit': {
      output: { restoredCount: number; snapshot: DashboardSnapshot }
    }
    'feature.previewContext': {
      input: {
        featureId: string
        includeGit?: boolean
        includeConversations?: boolean
      }
      output: FeatureContextPreview
    }
    'feature.launchCrossAgent': {
      input: {
        featureId: string
        targetWorkspaceId?: string
        agent: string
        surface?: AgentSurface
        userPrompt?: string
        includeGit?: boolean
        includeConversations?: boolean
      }
      output: LaunchCrossAgentResult
    }
    'feature.focusCrossAgent': {
      input: { featureId: string }
      output: FocusCrossAgentResult
    }
    'feature.clearCrossAgent': {
      input: { featureId: string }
      output: ClearCrossAgentResult
    }
  }

  interface PluginPanelEvents {
    'hub.updated': DashboardSnapshot
  }
}
