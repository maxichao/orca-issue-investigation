// Persistent state schema, feature CRUD helpers, and unified branch auto-grouping logic.
import type { JsonValue, StorageApi } from 'orca/host'
import type {
  AgentSurface,
  AutoGroupBranchRef,
  AutoGroupCandidate,
  AutoGroupWorkspaceRef,
  FeatureBranchRef,
  FeatureCrossAgent,
  FeatureGroup,
  InvestigationState,
  FeatureStatus,
  FocusProjectSnapshot,
  FocusState,
  MrLink
} from './protocol'

export const STORAGE_KEY = 'issueInvestigationState'
export const STORAGE_VERSION = 1 as const

const VALID_STATUSES: ReadonlySet<string> = new Set<FeatureStatus>([
  'in-progress',
  'testing',
  'merging',
  'archived'
])

export const DEFAULT_MAINLINE_BRANCHES: ReadonlySet<string> = new Set([
  'main',
  'master',
  'release',
  'prd',
  'prod',
  'dev',
  'develop',
  'head'
])

const BRANCH_TYPE_PREFIX_RE =
  /^(?:feature|feat|fix|bugfix|hotfix|chore|refactor|task|story|req)([/_-]+)(.+)$/i

// Pure ASCII username segment (e.g. `alice`, `bob`, `zhangsan`, `alice.smith`, `dev-1`).
const LEADING_ASCII_USER_SLASH_RE = /^[a-zA-Z][a-zA-Z0-9.-]*\/+(.+)$/
const LEADING_ASCII_USER_UNDERSCORE_RE = /^[a-zA-Z][a-zA-Z0-9.-]*_+(.+)$/

export function createEmptyState(): InvestigationState {
  return {
    version: STORAGE_VERSION,
    features: [],
    focus: null
  }
}

export function generateId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `${prefix}_${Date.now().toString(36)}_${rand}`
}

export function branchRefKey(projectId: string, branch: string): string {
  return `${projectId}::${branch}`
}

export function deriveWorktreeName(branch: string): string {
  const cleaned = branch
    .trim()
    .replace(/^refs\/heads\//i, '')
    .replace(/[\\/\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  if (!cleaned) return 'worktree'
  if (cleaned.endsWith('-wt')) return `${cleaned}2`
  return `${cleaned}-wt`
}

export function deriveInvestigationWorktreeName(title: string, featureId: string): string {
  const safeTitle = title
    .trim()
    .replace(/[^a-zA-Z0-9\u3400-\u9fff._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 48) || 'investigation'
  const suffix = featureId.replace(/[^a-zA-Z0-9]/g, '').slice(-10) || 'issue'
  return `${safeTitle}-investigation-${suffix}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of values) {
    if (typeof item === 'string' && item.trim().length > 0 && !seen.has(item)) {
      seen.add(item)
      result.push(item)
    }
  }
  return result
}

export function dedupeBranchRefs(refs: readonly FeatureBranchRef[]): FeatureBranchRef[] {
  const seen = new Set<string>()
  const result: FeatureBranchRef[] = []
  for (const ref of refs) {
    if (!ref || typeof ref.projectId !== 'string' || typeof ref.branch !== 'string') continue
    const projectId = ref.projectId.trim()
    const branch = ref.branch.trim().replace(/^refs\/heads\//i, '')
    if (!projectId || !branch) continue
    const key = branchRefKey(projectId, branch)
    if (!seen.has(key)) {
      seen.add(key)
      result.push({ projectId, branch })
    }
  }
  return result
}

function normalizeBranchRefs(raw: unknown): FeatureBranchRef[] {
  if (!Array.isArray(raw)) return []
  const refs: FeatureBranchRef[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (typeof item.projectId !== 'string' || typeof item.branch !== 'string') continue
    refs.push({ projectId: item.projectId, branch: item.branch })
  }
  return dedupeBranchRefs(refs)
}

function normalizeMrLinks(raw: unknown): MrLink[] {
  if (!Array.isArray(raw)) return []
  const links: MrLink[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const url = typeof item.url === 'string' ? item.url.trim() : ''
    if (!url) continue
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : generateId('mr')
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : url
    links.push({ id, label, url })
  }
  return links
}

// CLI identity.key omits the selector prefix used by SDK workspace.list.
export function workspaceListId(value: string): string {
  const id = value.trim()
  return id.startsWith('wt2:') ? `identity:${id}` : id
}

function normalizeCrossAgent(raw: unknown): FeatureCrossAgent | null {
  if (!isRecord(raw)) return null
  const workspaceId = typeof raw.workspaceId === 'string' && raw.workspaceId.trim() ? workspaceListId(raw.workspaceId) : null
  const agent = typeof raw.agent === 'string' && raw.agent.trim() ? raw.agent.trim() : null
  if (!workspaceId || !agent) return null
  const terminalId =
    typeof raw.terminalId === 'string' && raw.terminalId.trim() ? raw.terminalId.trim() : null
  const launchedAt =
    typeof raw.launchedAt === 'number' && Number.isFinite(raw.launchedAt) ? raw.launchedAt : Date.now()
  const hostWorkspaceName =
    typeof raw.hostWorkspaceName === 'string' && raw.hostWorkspaceName.trim()
      ? raw.hostWorkspaceName.trim()
      : workspaceId
  const contextFilePath =
    typeof raw.contextFilePath === 'string' && raw.contextFilePath.trim()
      ? raw.contextFilePath.trim()
      : null
  const surface: AgentSurface =
    raw.surface === 'chat' || raw.surface === 'terminal' ? raw.surface : 'terminal'
  const sessionId =
    typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : null
  return {
    workspaceId,
    terminalId,
    agent,
    launchedAt,
    hostWorkspaceName,
    contextFilePath,
    surface,
    sessionId,
    ...(raw.knowledgeQuery === true ? { knowledgeQuery: true } : {}),
    ...(isRecord(raw.collection) && ['waiting', 'retrying', 'failed', 'collected'].includes(String(raw.collection.state))
      ? { collection: {
          state: raw.collection.state as NonNullable<FeatureCrossAgent['collection']>['state'],
          ...(raw.collection.state === 'failed' && typeof raw.collection.error === 'string'
            ? { error: raw.collection.error } : {})
        } } : {})
  }
}

function normalizeInvestigation(raw: unknown): FeatureGroup['investigation'] {
  if (!isRecord(raw) || typeof raw.projectId !== 'string' || !raw.projectId.trim()) return undefined
  return {
    projectId: raw.projectId.trim(),
    workspaceId:
      typeof raw.workspaceId === 'string' && raw.workspaceId.trim() ? workspaceListId(raw.workspaceId) : null,
    findings: typeof raw.findings === 'string' ? raw.findings.trim() : '',
    nextStep: typeof raw.nextStep === 'string' ? raw.nextStep.trim() : ''
  }
}

function normalizeFeature(raw: unknown): FeatureGroup | null {
  if (!isRecord(raw)) return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null
  if (!id || !name) return null
  const status: FeatureStatus =
    typeof raw.status === 'string' && VALID_STATUSES.has(raw.status)
      ? (raw.status as FeatureStatus)
      : 'in-progress'
  const notes = typeof raw.notes === 'string' ? raw.notes : ''
  const workspaceIds = Array.isArray(raw.workspaceIds)
    ? dedupeStrings(raw.workspaceIds.filter((x): x is string => typeof x === 'string').map(workspaceListId))
    : []
  const branchRefs = normalizeBranchRefs(raw.branchRefs)
  const mrLinks = normalizeMrLinks(raw.mrLinks)
  const crossAgent = normalizeCrossAgent(raw.crossAgent)
  const investigation = normalizeInvestigation(raw.investigation)
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt
  return {
    id,
    name,
    status,
    notes,
    mrLinks,
    workspaceIds,
    branchRefs,
    crossAgent,
    createdAt,
    updatedAt,
    ...(investigation ? { investigation } : {})
  }
}

function normalizeFocus(raw: unknown): FocusState | null {
  if (!isRecord(raw)) return null
  const featureId = typeof raw.featureId === 'string' && raw.featureId.trim() ? raw.featureId.trim() : null
  if (!featureId || !isRecord(raw.snapshot)) return null
  const snapshot: Record<string, FocusProjectSnapshot> = {}
  for (const [projectId, entry] of Object.entries(raw.snapshot)) {
    if (!projectId || !isRecord(entry)) continue
    if (typeof entry.hidden !== 'boolean') continue
    const hostId =
      typeof entry.hostId === 'string' ? entry.hostId : entry.hostId === null ? null : undefined
    snapshot[projectId] = hostId !== undefined ? { hostId, hidden: entry.hidden } : { hidden: entry.hidden }
  }
  return { featureId, snapshot }
}

export function normalizeStoredState(raw: unknown): InvestigationState {
  if (!isRecord(raw)) return createEmptyState()
  const features: FeatureGroup[] = []
  const seenIds = new Set<string>()
  if (Array.isArray(raw.features)) {
    for (const item of raw.features) {
      const normalized = normalizeFeature(item)
      if (normalized && !seenIds.has(normalized.id)) {
        seenIds.add(normalized.id)
        features.push(normalized)
      }
    }
  }
  const focus = normalizeFocus(raw.focus)
  return {
    version: STORAGE_VERSION,
    features,
    focus
  }
}

export async function loadState(storage: Pick<StorageApi, 'get'>): Promise<InvestigationState> {
  const raw = await storage.get(STORAGE_KEY)
  return normalizeStoredState(raw)
}

export async function saveState(
  storage: Pick<StorageApi, 'set'>,
  state: InvestigationState
): Promise<void> {
  await storage.set(STORAGE_KEY, state as unknown as JsonValue)
}

export function validateExternalUrl(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) {
    throw new Error('链接地址不能为空')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('请输入有效的 http:// 或 https:// 链接地址')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http:// 或 https:// 链接地址')
  }
  return trimmed
}

export function createFeature(
  state: InvestigationState,
  input: {
    name: string
    investigation?: FeatureGroup['investigation']
    status?: FeatureStatus
    notes?: string
    workspaceIds?: string[]
    branchRefs?: FeatureBranchRef[]
    mrLinks?: { label: string; url: string }[]
  },
  now = Date.now()
): { state: InvestigationState; feature: FeatureGroup } {
  const name = input.name.trim()
  if (!name) {
    throw new Error('需求名称不能为空')
  }
  const status: FeatureStatus =
    input.status && VALID_STATUSES.has(input.status) ? input.status : 'in-progress'
  const mrLinks: MrLink[] = (input.mrLinks ?? []).map((item) => {
    const url = validateExternalUrl(item.url)
    return {
      id: generateId('mr'),
      label: item.label.trim() || url,
      url
    }
  })
  const investigation = normalizeInvestigation(input.investigation)
  const feature: FeatureGroup = {
    id: generateId('feat'),
    name,
    status,
    notes: (input.notes ?? '').trim(),
    mrLinks,
    workspaceIds: dedupeStrings(input.workspaceIds ?? []),
    branchRefs: dedupeBranchRefs(input.branchRefs ?? []),
    crossAgent: null,
    createdAt: now,
    updatedAt: now,
    ...(investigation ? { investigation } : {})
  }
  return {
    state: {
      ...state,
      features: [feature, ...state.features]
    },
    feature
  }
}

export function updateFeature(
  state: InvestigationState,
  input: {
    id: string
    investigation?: FeatureGroup['investigation']
    name?: string
    status?: FeatureStatus
    notes?: string
  },
  now = Date.now()
): { state: InvestigationState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === input.id)
  if (idx === -1) {
    throw new Error(`未找到需求: ${input.id}`)
  }
  const prev = state.features[idx]
  const nextName = input.name !== undefined ? input.name.trim() : prev.name
  if (!nextName) {
    throw new Error('需求名称不能为空')
  }
  const nextStatus: FeatureStatus =
    input.status !== undefined && VALID_STATUSES.has(input.status) ? input.status : prev.status
  const nextNotes = input.notes !== undefined ? input.notes.trim() : prev.notes
  const updated: FeatureGroup = {
    ...prev,
    name: nextName,
    status: nextStatus,
    notes: nextNotes,
    updatedAt: now,
    ...(prev.investigation && input.investigation ? { investigation: {
      ...prev.investigation,
      workspaceId: input.investigation.workspaceId ?? prev.investigation.workspaceId ?? null,
      findings: input.investigation.findings.trim(),
      nextStep: input.investigation.nextStep.trim()
    } } : {})
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}

export function deleteFeature(
  state: InvestigationState,
  id: string
): { state: InvestigationState; deleted: boolean } {
  const features = state.features.filter((f) => f.id !== id)
  if (features.length === state.features.length) {
    return { state, deleted: false }
  }
  return {
    state: { ...state, features },
    deleted: true
  }
}

export function attachItemsToFeature(
  state: InvestigationState,
  featureId: string,
  items: { workspaceIds?: readonly string[]; branchRefs?: readonly FeatureBranchRef[] },
  now = Date.now()
): { state: InvestigationState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === featureId)
  if (idx === -1) {
    throw new Error(`未找到需求: ${featureId}`)
  }
  const prev = state.features[idx]
  const mergedWorkspaces = dedupeStrings([...prev.workspaceIds, ...(items.workspaceIds ?? [])])
  const mergedBranchRefs = dedupeBranchRefs([...prev.branchRefs, ...(items.branchRefs ?? [])])
  const updated: FeatureGroup = {
    ...prev,
    workspaceIds: mergedWorkspaces,
    branchRefs: mergedBranchRefs,
    updatedAt: now
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}

export function attachWorkspacesToFeature(
  state: InvestigationState,
  featureId: string,
  workspaceIds: readonly string[],
  now = Date.now()
): { state: InvestigationState; feature: FeatureGroup } {
  return attachItemsToFeature(state, featureId, { workspaceIds }, now)
}

export function detachWorkspaceFromFeature(
  state: InvestigationState,
  featureId: string,
  workspaceId: string,
  now = Date.now()
): { state: InvestigationState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === featureId)
  if (idx === -1) {
    throw new Error(`未找到需求: ${featureId}`)
  }
  const prev = state.features[idx]
  const nextIds = prev.workspaceIds.filter((id) => id !== workspaceId)
  const updated: FeatureGroup = {
    ...prev,
    workspaceIds: nextIds,
    updatedAt: now
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}

export function detachBranchRefFromFeature(
  state: InvestigationState,
  featureId: string,
  ref: FeatureBranchRef,
  now = Date.now()
): { state: InvestigationState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === featureId)
  if (idx === -1) {
    throw new Error(`未找到需求: ${featureId}`)
  }
  const targetKey = branchRefKey(ref.projectId.trim(), ref.branch.trim().replace(/^refs\/heads\//i, ''))
  const prev = state.features[idx]
  const nextRefs = prev.branchRefs.filter((r) => branchRefKey(r.projectId, r.branch) !== targetKey)
  const updated: FeatureGroup = {
    ...prev,
    branchRefs: nextRefs,
    updatedAt: now
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}

export function removeWorkspaceFromAllFeatures(
  state: InvestigationState,
  workspaceIdsToRemove: ReadonlySet<string>,
  now = Date.now()
): { state: InvestigationState; changed: boolean } {
  let changed = false
  const features = state.features.map((feature) => {
    const filtered = feature.workspaceIds.filter((id) => !workspaceIdsToRemove.has(id))
    if (filtered.length !== feature.workspaceIds.length) {
      changed = true
      return { ...feature, workspaceIds: filtered, updatedAt: now }
    }
    return feature
  })
  return changed ? { state: { ...state, features }, changed: true } : { state, changed: false }
}

export function addMrLinkToFeature(
  state: InvestigationState,
  featureId: string,
  label: string,
  url: string,
  now = Date.now()
): { state: InvestigationState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === featureId)
  if (idx === -1) {
    throw new Error(`未找到需求: ${featureId}`)
  }
  const validUrl = validateExternalUrl(url)
  const prev = state.features[idx]
  const link: MrLink = {
    id: generateId('mr'),
    label: label.trim() || validUrl,
    url: validUrl
  }
  const updated: FeatureGroup = {
    ...prev,
    mrLinks: [...prev.mrLinks, link],
    updatedAt: now
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}

export function removeMrLinkFromFeature(
  state: InvestigationState,
  featureId: string,
  linkId: string,
  now = Date.now()
): { state: InvestigationState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === featureId)
  if (idx === -1) {
    throw new Error(`未找到需求: ${featureId}`)
  }
  const prev = state.features[idx]
  const updated: FeatureGroup = {
    ...prev,
    mrLinks: prev.mrLinks.filter((l) => l.id !== linkId),
    updatedAt: now
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}

export function setFeatureCrossAgent(
  state: InvestigationState,
  featureId: string,
  crossAgent: FeatureCrossAgent | null,
  now = Date.now()
): { state: InvestigationState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === featureId)
  if (idx === -1) {
    throw new Error(`未找到需求: ${featureId}`)
  }
  const prev = state.features[idx]
  const updated: FeatureGroup = {
    ...prev,
    crossAgent,
    updatedAt: now
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}

export function isMainlineBranch(branch: string | null | undefined): boolean {
  if (!branch) return true
  const cleaned = branch
    .trim()
    .replace(/^refs\/heads\//i, '')
    .replace(/^origin\//i, '')
    .toLowerCase()
  if (!cleaned) return true
  return DEFAULT_MAINLINE_BRANCHES.has(cleaned)
}

/**
 * Strips common team branch prefixes and returns a normalized grouping key
 * so matching feature branches across repos cluster together.
 *
 * Supported conventions:
 * - Type + ASCII username + slug:
 *   - `feature_<user>_<slug>`, `feat_<user>_<slug>`, `fix_<user>_<slug>`,
 *     `bugfix_<user>_<slug>`, `hotfix_<user>_<slug>`
 *     (e.g. `feature_alice_payment-v2` & `feature_bob_payment-v2` -> `payment-v2`,
 *     `feature_zhangsan_国际支付优化` -> `国际支付优化`)
 *   - `feature/<user>/<slug>`, `feature/<user>_<slug>`
 * - Type + slug (no username segment):
 *   - `feature/<slug>`, `feat/<slug>`, `fix/<slug>`, `bugfix/<slug>`, `hotfix/<slug>`
 *   - `feature_<slug>`, `feat_<slug>`, `fix_<slug>`
 *     (e.g. `feature_checkout` -> `checkout`, `feature_国际支付优化` -> `国际支付优化`)
 * - Username + optional type + slug:
 *   - `<user>/<slug>`, `<user>/feature/<slug>` (e.g. `alice/payment-v2` -> `payment-v2`)
 *
 * Username stripping runs at most once and only when `<user>` is pure ASCII
 * (`[a-zA-Z][a-zA-Z0-9.-]*`) followed by a non-empty remainder. Underscore-separated
 * `<user>_<rest>` is only stripped after a recognized type prefix with `_` or `/`,
 * so plain branch names like `checkout_flow` or `feature_国际支付_优化` are not over-stripped.
 * Note that `feature_checkout_flow` shares the syntactic shape of `feature_<user>_<slug>` and
 * normalizes consistently to `flow`, whereas `feature_alice_checkout_flow` strips only `alice_`
 * to `checkout_flow` and `feature_checkout` preserves `checkout`.
 */
export function normalizeBranchGroupKey(branch: string): string {
  const original = branch
    .trim()
    .replace(/^refs\/heads\//i, '')
    .replace(/^origin\//i, '')
  if (!original) return ''

  let current = original
  let strippedType = false
  let typeSep = ''

  // 1. Strip one leading type prefix if followed by a non-empty remainder.
  const typeMatch = current.match(BRANCH_TYPE_PREFIX_RE)
  if (typeMatch && typeMatch[2].trim().length > 0) {
    typeSep = typeMatch[1]
    current = typeMatch[2].trim()
    strippedType = true
  }

  // 2. Strip at most one leading pure-ASCII username segment.
  const userSlashMatch = current.match(LEADING_ASCII_USER_SLASH_RE)
  if (userSlashMatch && userSlashMatch[1].trim().length > 0) {
    current = userSlashMatch[1].trim()
    // Support `<user>/<type>/<slug>` (e.g. `alice/feature/payment-v2` -> `payment-v2`).
    if (!strippedType) {
      const nestedTypeMatch = current.match(BRANCH_TYPE_PREFIX_RE)
      if (nestedTypeMatch && nestedTypeMatch[2].trim().length > 0) {
        current = nestedTypeMatch[2].trim()
      }
    }
  } else if (strippedType && (typeSep.includes('_') || typeSep.includes('/'))) {
    const userUnderscoreMatch = current.match(LEADING_ASCII_USER_UNDERSCORE_RE)
    if (userUnderscoreMatch && userUnderscoreMatch[1].trim().length > 0) {
      current = userUnderscoreMatch[1].trim()
    }
  }

  const normalized = current.toLowerCase()
  return normalized.length > 0 ? normalized : original.toLowerCase()
}

export type AutoGroupSourceWorkspace = {
  id: string
  kind: 'worktree' | 'folder'
  projectId?: string | null
  projectName: string
  branch: string | null
  path: string
  lastActivityAt?: number | null
}

export type AutoGroupSourceBranch = {
  projectId: string
  projectName: string
  repoPath: string
  branch: string
  lastCommitAt: number | null
  checkedOut: boolean
  workspaceId: string | null
}

function maxTimestamp(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return Math.max(a, b)
}

/**
 * Discovers unassigned feature worktrees AND un-checked-out local feature branches,
 * grouped by normalized branch key.
 * Also detects matching existing non-archived Feature Groups so new branches can be merged in 1 click.
 * Multi-repo groups are ranked first (by repo count desc, then most recent commit/activity desc),
 * followed by single-repo groups.
 */
export function discoverAutoGroups(
  workspaces: readonly AutoGroupSourceWorkspace[],
  features: readonly FeatureGroup[],
  localBranches: readonly AutoGroupSourceBranch[] = []
): AutoGroupCandidate[] {
  const wsById = new Map<string, AutoGroupSourceWorkspace>()
  for (const ws of workspaces) {
    wsById.set(ws.id, ws)
  }

  // Index commit times from scanned local branches so checked-out worktrees can also use commit recency.
  const branchCommitAt = new Map<string, number | null>()
  for (const lb of localBranches) {
    branchCommitAt.set(branchRefKey(lb.projectId, lb.branch), lb.lastCommitAt)
  }

  const assignedWorkspaceIds = new Set<string>()
  const assignedBranchKeys = new Set<string>()
  const existingFeatureByKey = new Map<string, { id: string; name: string }>()

  const registerFeatureMatch = (rawKey: string, feature: FeatureGroup): void => {
    const key = rawKey.trim().toLowerCase()
    if (!key || existingFeatureByKey.has(key)) return
    existingFeatureByKey.set(key, { id: feature.id, name: feature.name })
  }

  for (const feature of features) {
    if (feature.status === 'archived') continue

    registerFeatureMatch(feature.name, feature)
    registerFeatureMatch(normalizeBranchGroupKey(feature.name), feature)

    for (const wsId of feature.workspaceIds) {
      assignedWorkspaceIds.add(wsId)
      const ws = wsById.get(wsId)
      if (ws?.branch && !isMainlineBranch(ws.branch)) {
        if (ws.projectId) {
          assignedBranchKeys.add(branchRefKey(ws.projectId, ws.branch))
        }
        registerFeatureMatch(normalizeBranchGroupKey(ws.branch), feature)
      }
    }

    for (const ref of feature.branchRefs ?? []) {
      assignedBranchKeys.add(branchRefKey(ref.projectId, ref.branch))
      if (!isMainlineBranch(ref.branch)) {
        registerFeatureMatch(normalizeBranchGroupKey(ref.branch), feature)
      }
    }
  }

  const buckets = new Map<
    string,
    {
      branches: Set<string>
      repoKeys: Set<string>
      seenBranchKeys: Set<string>
      latestActivityAt: number | null
      workspaces: AutoGroupWorkspaceRef[]
      localBranches: AutoGroupBranchRef[]
    }
  >()

  const getOrCreateBucket = (key: string) => {
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = {
        branches: new Set(),
        repoKeys: new Set(),
        seenBranchKeys: new Set(),
        latestActivityAt: null,
        workspaces: [],
        localBranches: []
      }
      buckets.set(key, bucket)
    }
    return bucket
  }

  // 1. Checked-out feature worktrees
  for (const ws of workspaces) {
    if (ws.kind !== 'worktree') continue
    if (!ws.branch || isMainlineBranch(ws.branch)) continue
    if (assignedWorkspaceIds.has(ws.id)) continue
    const bKey = ws.projectId ? branchRefKey(ws.projectId, ws.branch) : null
    if (bKey && assignedBranchKeys.has(bKey)) continue

    const key = normalizeBranchGroupKey(ws.branch)
    if (!key) continue

    const commitAt = bKey ? (branchCommitAt.get(bKey) ?? null) : null
    const activityAt = maxTimestamp(ws.lastActivityAt ?? null, commitAt)

    const bucket = getOrCreateBucket(key)
    bucket.branches.add(ws.branch)
    bucket.repoKeys.add(ws.projectId ?? ws.projectName)
    if (bKey) bucket.seenBranchKeys.add(bKey)
    bucket.latestActivityAt = maxTimestamp(bucket.latestActivityAt, activityAt)
    bucket.workspaces.push({
      id: ws.id,
      projectId: ws.projectId ?? null,
      projectName: ws.projectName,
      branch: ws.branch,
      path: ws.path,
      lastActivityAt: activityAt
    })
  }

  // 2. Un-checked-out local feature branches
  for (const lb of localBranches) {
    if (lb.checkedOut) continue
    if (!lb.branch || isMainlineBranch(lb.branch)) continue
    const bKey = branchRefKey(lb.projectId, lb.branch)
    if (assignedBranchKeys.has(bKey)) continue

    const key = normalizeBranchGroupKey(lb.branch)
    if (!key) continue

    const bucket = getOrCreateBucket(key)
    if (bucket.seenBranchKeys.has(bKey)) continue

    bucket.branches.add(lb.branch)
    bucket.repoKeys.add(lb.projectId)
    bucket.seenBranchKeys.add(bKey)
    bucket.latestActivityAt = maxTimestamp(bucket.latestActivityAt, lb.lastCommitAt)
    bucket.localBranches.push({
      projectId: lb.projectId,
      projectName: lb.projectName,
      branch: lb.branch,
      repoPath: lb.repoPath,
      lastCommitAt: lb.lastCommitAt
    })
  }

  const candidates: AutoGroupCandidate[] = []
  for (const [key, bucket] of buckets.entries()) {
    bucket.workspaces.sort((a, b) => a.projectName.localeCompare(b.projectName))
    bucket.localBranches.sort(
      (a, b) => a.projectName.localeCompare(b.projectName) || a.branch.localeCompare(b.branch)
    )
    const uniqueBranches = [...bucket.branches].sort((a, b) => a.localeCompare(b))
    const matched = existingFeatureByKey.get(key) ?? null
    candidates.push({
      key,
      suggestedName: key,
      branchDisplay:
        uniqueBranches.length === 1
          ? uniqueBranches[0]
          : `${uniqueBranches[0]} 等 ${uniqueBranches.length} 个变体`,
      repoCount: bucket.repoKeys.size,
      latestActivityAt: bucket.latestActivityAt,
      workspaceIds: bucket.workspaces.map((w) => w.id),
      workspaces: bucket.workspaces,
      branchRefs: bucket.localBranches.map((b) => ({
        projectId: b.projectId,
        branch: b.branch
      })),
      localBranches: bucket.localBranches,
      matchedFeatureId: matched?.id ?? null,
      matchedFeatureName: matched?.name ?? null
    })
  }

  candidates.sort((a, b) => {
    const aMulti = a.repoCount >= 2 ? 1 : 0
    const bMulti = b.repoCount >= 2 ? 1 : 0
    if (aMulti !== bMulti) return bMulti - aMulti
    if (a.repoCount !== b.repoCount) {
      return b.repoCount - a.repoCount
    }
    const aActivity = a.latestActivityAt ?? -1
    const bActivity = b.latestActivityAt ?? -1
    if (aActivity !== bActivity) {
      return bActivity - aActivity
    }
    return a.key.localeCompare(b.key)
  })

  return candidates
}
