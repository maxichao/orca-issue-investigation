import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, assert, describe, hostError, mockHost, mount, mountWorker, test } from 'orca/testing'
import * as workbenchPanel from './panel'
import {
  buildCliEnv,
  collectOrcaConversations,
  createOrcaCliExecutor,
  MAX_CHAT_CLI_PROMPT_CHARS,
  resolveOrcaCli,
  resolveOrcaCliInvocation,
  resolveSafeCliCwd,
  type ContextRepoTarget,
  type OrcaCliExecFileOptions
} from './context'
import {
  collectGitStatuses,
  collectLocalBranches,
  getWorkspaceGitStatus,
  parseAheadBehind,
  parseLocalBranches,
  parsePorcelainDirtyCount,
  safeCheckoutBranch
} from './git'
import type { DashboardSnapshot, InvestigationState } from './protocol'
import {
  deriveWorktreeName,
  deriveInvestigationWorktreeName,
  discoverAutoGroups,
  isMainlineBranch,
  normalizeBranchGroupKey,
  normalizeStoredState,
  STORAGE_KEY
} from './store'
import * as main from './worker'
import {
  buildWorktreeCliSelectors,
  capChatCliPrompt,
  launchAgentWithSurface,
  parseOrcaAgentLaunchJson,
  setOrcaCliExecutor
} from './worker'

function assertStrictJson(value: unknown, path = '$'): void {
  assert.notEqual(value, undefined, `unexpected undefined at ${path}`)
  if (value === null) return
  const t = typeof value
  if (t === 'string' || t === 'boolean') return
  if (t === 'number') {
    assert.ok(Number.isFinite(value), `non-finite number at ${path}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertStrictJson(item, `${path}[${idx}]`))
    return
  }
  if (t === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assert.notEqual(v, undefined, `unexpected undefined property ${path}.${k}`)
      assertStrictJson(v, `${path}.${k}`)
    }
    return
  }
  assert.fail(`non-JSON value type "${t}" at ${path}`)
}

type MockProject = {
  id: string
  name: string
  kind: 'git' | 'folder'
  hostId: string | null
  path: string
  hidden: boolean
}

type MockWorkspace = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project: string
  projectId: string
  path: string
  branch: string | null
  hostId: string | null
  status?: {
    state: 'working' | 'permission' | 'done' | 'active' | 'inactive'
    unread: boolean
    terminalCount: number
    lastActivityAt: number | null
  }
}

function runGitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  }).trim()
}

function initTempGitRepo(baseDir: string, folderName: string, defaultBranch = 'release'): string {
  const repoDir = join(baseDir, folderName)
  execFileSync('git', ['init', '-b', defaultBranch, repoDir], {
    encoding: 'utf8',
    windowsHide: true
  })
  runGitSync(repoDir, ['config', 'user.name', 'Test User'])
  runGitSync(repoDir, ['config', 'user.email', 'test@example.com'])
  writeFileSync(join(repoDir, 'README.md'), `# ${folderName}\n`, 'utf8')
  runGitSync(repoDir, ['add', 'README.md'])
  runGitSync(repoDir, ['commit', '-m', 'init'])
  return repoDir
}

const fixtureRepoRoot = mkdtempSync(join(tmpdir(), 'issue-investigation-fixture-repos-'))
const fixtureRepoPaths = new Map<string, string>()
function fixtureRepoPath(name: string): string {
  const existing = fixtureRepoPaths.get(name)
  if (existing) return existing
  const path = initTempGitRepo(fixtureRepoRoot, name, 'master')
  fixtureRepoPaths.set(name, path)
  return path
}

function createFixtureProjects(): MockProject[] {
  return [
    { id: 'p-order', name: 'order-service', kind: 'git', hostId: 'local', path: fixtureRepoPath('order'), hidden: false },
    { id: 'p-pay', name: 'payment-service', kind: 'git', hostId: 'local', path: fixtureRepoPath('pay'), hidden: false },
    { id: 'p-user', name: 'user-service', kind: 'git', hostId: 'local', path: fixtureRepoPath('user'), hidden: true },
    { id: 'p-web', name: 'user-web', kind: 'git', hostId: 'local', path: fixtureRepoPath('web'), hidden: false },
    { id: 'p-bots', name: 'Bots', kind: 'folder', hostId: 'local', path: '/fake/bots', hidden: false }
  ]
}

function createFixtureWorkspaces(): MockWorkspace[] {
  return [
    {
      id: 'ws-investigation',
      kind: 'worktree',
      name: 'investigation',
      project: 'order-service',
      projectId: 'p-order',
      path: '/fake/wt/investigation',
      branch: 'investigation/login-failure',
      hostId: 'local',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
    },
    {
      id: 'ws-order-sync',
      kind: 'worktree',
      name: 'order-sync',
      project: 'order-service',
      projectId: 'p-order',
      path: '/fake/wt/order-sync',
      branch: 'feature_alice_order-sync',
      hostId: 'local',
      status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: 1700000001000 }
    },
    {
      id: 'ws-pay-sync',
      kind: 'worktree',
      name: 'order-sync',
      project: 'payment-service',
      projectId: 'p-pay',
      path: '/fake/wt/pay-sync',
      branch: 'feature/order-sync',
      hostId: 'local',
      status: { state: 'done', unread: false, terminalCount: 1, lastActivityAt: 1700000002000 }
    },
    {
      id: 'ws-web-coupon',
      kind: 'worktree',
      name: 'coupon',
      project: 'user-web',
      projectId: 'p-web',
      path: '/fake/wt/web-coupon',
      branch: 'feat/coupon-v2',
      hostId: 'local',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
    },
    {
      id: 'ws-order-main',
      kind: 'worktree',
      name: 'main',
      project: 'order-service',
      projectId: 'p-order',
      path: '/fake/order',
      branch: 'main',
      hostId: 'local',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
    },
    {
      id: 'ws-bots-folder',
      kind: 'folder',
      name: 'Bots',
      project: 'Bots',
      projectId: 'p-bots',
      path: '/fake/bots',
      branch: null,
      hostId: 'local'
    }
  ]
}

describe('git helpers', () => {
  test('parses porcelain dirty count, ahead/behind, and local branch refs accurately', () => {
    assert.equal(parsePorcelainDirtyCount(''), 0)
    assert.equal(parsePorcelainDirtyCount(' M src/a.ts\n?? src/b.ts\r\nA  src/c.ts\n'), 3)

    // `git rev-list --left-right --count @{u}...HEAD` outputs `<behind>\t<ahead>`
    assert.deepEqual(parseAheadBehind('2\t5\n'), { ahead: 5, behind: 2 })
    assert.deepEqual(parseAheadBehind('0 0'), { ahead: 0, behind: 0 })
    assert.equal(parseAheadBehind(''), null)
    assert.equal(parseAheadBehind('not-a-number'), null)

    const parsedBranches = parseLocalBranches(
      'release\t1700000100\nfeature_alice_国际支付优化\t1700000900\r\nrefs/heads/feat/coupon\t1700000500\n'
    )
    assert.deepEqual(parsedBranches, [
      { branch: 'release', lastCommitAt: 1700000100000 },
      { branch: 'feature_alice_国际支付优化', lastCommitAt: 1700000900000 },
      { branch: 'feat/coupon', lastCommitAt: 1700000500000 }
    ])
  })

  test('returns null for missing paths and degrades gracefully when no upstream or git fails', async () => {
    const missing = await getWorkspaceGitStatus('/does/not/exist', {
      pathExists: () => false,
      execGit: async () => {
        throw new Error('should not execute git')
      }
    })
    assert.equal(missing, null)

    const noUpstream = await getWorkspaceGitStatus('/repo/ok', {
      pathExists: () => true,
      execGit: async (args) => {
        if (args[0] === 'status') return { stdout: ' M index.ts\n?? notes.md\n', stderr: '' }
        throw new Error('fatal: no upstream configured')
      }
    })
    assert.deepEqual(noUpstream, { dirtyCount: 2, ahead: null, behind: null, error: null })

    const gitError = await getWorkspaceGitStatus('/repo/broken', {
      pathExists: () => true,
      execGit: async () => {
        throw new Error('not a git repository')
      }
    })
    assert.deepEqual(gitError, {
      dirtyCount: 0,
      ahead: null,
      behind: null,
      error: 'not a git repository'
    })
  })

  test('collectGitStatuses and collectLocalBranches skip remote hosts, cap concurrency, and isolate errors', async () => {
    let active = 0
    let maxActive = 0
    const statuses = await collectGitStatuses(
      [
        { id: 'w1', path: '/r1', hostId: 'local' },
        { id: 'w2', path: '/r2', hostId: 'local' },
        { id: 'w3', path: '/r3', hostId: 'local' },
        { id: 'w4', path: '/r4', hostId: 'ssh:prod' }
      ],
      {
        concurrency: 2,
        pathExists: () => true,
        execGit: async (args, cwd) => {
          active += 1
          maxActive = Math.max(maxActive, active)
          await new Promise((r) => setTimeout(r, 10))
          active -= 1
          if (cwd === '/r2') throw new Error('timeout')
          if (args[0] === 'status') return { stdout: cwd === '/r1' ? ' M a.ts\n' : '', stderr: '' }
          return { stdout: '1\t3\n', stderr: '' }
        }
      }
    )

    assert.ok(maxActive <= 2, `expected concurrency <= 2, got ${maxActive}`)
    assert.deepEqual(statuses.w1, { dirtyCount: 1, ahead: 3, behind: 1, error: null })
    assert.equal(statuses.w2?.error, 'timeout')
    assert.deepEqual(statuses.w3, { dirtyCount: 0, ahead: 3, behind: 1, error: null })
    assert.equal(statuses.w4, null)

    const branches = await collectLocalBranches(
      [
        { id: 'p1', path: '/r1', hostId: 'local' },
        { id: 'p2', path: '/r2', hostId: 'local' },
        { id: 'p3', path: '/r3', hostId: 'ssh:remote' }
      ],
      {
        concurrency: 2,
        pathExists: () => true,
        execGit: async (args, cwd) => {
          assert.equal(args[0], 'for-each-ref')
          if (cwd === '/r2') throw new Error('corrupt repo')
          return { stdout: 'release\t1700000100\nfeature_alice_国际支付优化\t1700000200\n', stderr: '' }
        }
      }
    )
    assert.equal(branches.p1.length, 2)
    assert.equal(branches.p1[1].branch, 'feature_alice_国际支付优化')
    assert.deepEqual(branches.p2, [])
    assert.deepEqual(branches.p3, [])
  })

  test('safeCheckoutBranch refuses dirty repos and missing branches, and checks out clean local branches', async () => {
    const calls: string[][] = []

    const dirtyRes = await safeCheckoutBranch('/repo/api', 'feature_alice_国际支付优化', {
      pathExists: () => true,
      execGit: async (args) => {
        calls.push([...args])
        if (args[0] === 'status') return { stdout: ' M src/a.ts\n?? temp.txt\n', stderr: '' }
        return { stdout: '', stderr: '' }
      }
    })
    assert.equal(dirtyRes.ok, false)
    if (!dirtyRes.ok) {
      assert.equal(dirtyRes.reason, 'dirty')
      assert.equal(dirtyRes.dirtyCount, 2)
      assert.match(dirtyRes.message, /2 个未提交改动/)
    }
    assert.equal(calls.some((c) => c[0] === 'checkout'), false)

    const missingBranchRes = await safeCheckoutBranch('/repo/api', 'feature/missing', {
      pathExists: () => true,
      execGit: async (args) => {
        if (args[0] === 'status') return { stdout: '', stderr: '' }
        if (args[0] === 'show-ref') throw new Error('not found')
        return { stdout: '', stderr: '' }
      }
    })
    assert.equal(missingBranchRes.ok, false)
    if (!missingBranchRes.ok) {
      assert.equal(missingBranchRes.reason, 'branch_not_found')
    }

    const flagInjectionRes = await safeCheckoutBranch('/repo/api', '--force', {
      pathExists: () => true,
      execGit: async () => {
        throw new Error('should not execute git')
      }
    })
    assert.equal(flagInjectionRes.ok, false)

    const cleanCalls: string[][] = []
    const cleanRes = await safeCheckoutBranch('/repo/api', 'feature_alice_国际支付优化', {
      pathExists: () => true,
      execGit: async (args) => {
        cleanCalls.push([...args])
        return { stdout: '', stderr: '' }
      }
    })
    assert.deepEqual(cleanRes, { ok: true })
    assert.deepEqual(cleanCalls, [
      ['status', '--porcelain'],
      ['show-ref', '--verify', '--quiet', 'refs/heads/feature_alice_国际支付优化'],
      ['checkout', 'feature_alice_国际支付优化']
    ])
  })
})

describe('store and auto-grouping', () => {
  test('investigation names remain valid Git branches for punctuation and empty titles', () => {
    for (const title of ['a..b / 问题', '...@@{', '']) {
      const name = deriveInvestigationWorktreeName(title, 'feature-123')
      assert.ok(name.includes('-investigation-'))
      runGitSync(fixtureRepoPath('names'), ['check-ref-format', '--branch', `investigation/${name}`])
    }
  })
  test('normalizes branch keys, derives worktree names, and filters mainline branches', () => {
    assert.equal(isMainlineBranch('main'), true)
    assert.equal(isMainlineBranch('master'), true)
    assert.equal(isMainlineBranch('release'), true)
    assert.equal(isMainlineBranch('refs/heads/release'), true)
    assert.equal(isMainlineBranch('prd'), true)
    assert.equal(isMainlineBranch('prod'), true)
    assert.equal(isMainlineBranch('dev'), true)
    assert.equal(isMainlineBranch('develop'), true)
    assert.equal(isMainlineBranch('HEAD'), true)
    assert.equal(isMainlineBranch('origin/main'), true)
    assert.equal(isMainlineBranch('feature/order-sync'), false)
    assert.equal(isMainlineBranch('feature_alice_国际支付优化'), false)

    // <type>_<username>_<slug> (any ASCII username, ASCII & Chinese slugs)
    assert.equal(normalizeBranchGroupKey('feature_alice_payment-v2'), 'payment-v2')
    assert.equal(normalizeBranchGroupKey('feature_bob_payment-v2'), 'payment-v2')
    assert.equal(normalizeBranchGroupKey('feature_alice.smith_payment-v2'), 'payment-v2')
    assert.equal(normalizeBranchGroupKey('feature_dev-1_payment-v2'), 'payment-v2')
    assert.equal(normalizeBranchGroupKey('feat_alice_checkout'), 'checkout')
    assert.equal(normalizeBranchGroupKey('fix_bob_login-bug'), 'login-bug')
    assert.equal(normalizeBranchGroupKey('bugfix_alice_cart-total'), 'cart-total')
    assert.equal(normalizeBranchGroupKey('hotfix_bob_auth-timeout'), 'auth-timeout')
    assert.equal(normalizeBranchGroupKey('feature_zhangsan_国际支付优化'), '国际支付优化')
    assert.equal(normalizeBranchGroupKey('feature_alice_国际支付优化'), '国际支付优化')
    assert.equal(normalizeBranchGroupKey('refs/heads/feature_alice_国际支付优化'), '国际支付优化')
    assert.equal(normalizeBranchGroupKey('origin/feature_bob_payment-v2'), 'payment-v2')
    assert.equal(normalizeBranchGroupKey('FEATURE_ALICE_Payment-V2'), 'payment-v2')

    // <type>/<slug>, <type>/<username>/<slug>, <type>/<username>_<slug>, <username>/<slug>
    assert.equal(normalizeBranchGroupKey('feature/order-sync'), 'order-sync')
    assert.equal(normalizeBranchGroupKey('feat/order-sync'), 'order-sync')
    assert.equal(normalizeBranchGroupKey('fix/order-sync'), 'order-sync')
    assert.equal(normalizeBranchGroupKey('bugfix/order-sync'), 'order-sync')
    assert.equal(normalizeBranchGroupKey('hotfix/order-sync'), 'order-sync')
    assert.equal(normalizeBranchGroupKey('feature/alice/order-sync'), 'order-sync')
    assert.equal(normalizeBranchGroupKey('feature/alice_order-sync'), 'order-sync')
    assert.equal(normalizeBranchGroupKey('feature/alice_国际支付优化'), '国际支付优化')
    assert.equal(normalizeBranchGroupKey('alice/order-sync'), 'order-sync')
    assert.equal(normalizeBranchGroupKey('bob/order-sync'), 'order-sync')
    assert.equal(normalizeBranchGroupKey('alice/feature/order-sync'), 'order-sync')

    // <type>_<slug> without username segment and edge cases
    assert.equal(normalizeBranchGroupKey('feature_checkout'), 'checkout')
    assert.equal(normalizeBranchGroupKey('feat_checkout'), 'checkout')
    assert.equal(normalizeBranchGroupKey('fix_checkout'), 'checkout')
    assert.equal(normalizeBranchGroupKey('feature_国际支付优化'), '国际支付优化')
    assert.equal(normalizeBranchGroupKey('feature_国际支付_优化'), '国际支付_优化')
    assert.equal(normalizeBranchGroupKey('feature_2026_promo'), '2026_promo')
    // Single-pass username stripping: preserves multi-part slugs after username
    assert.equal(normalizeBranchGroupKey('feature_alice_checkout_flow'), 'checkout_flow')
    assert.equal(normalizeBranchGroupKey('feature/alice/checkout/v2'), 'checkout/v2')
    // `feature_checkout_flow` matches the same `<type>_<ascii>_<rest>` shape and stays non-empty & consistent
    assert.equal(normalizeBranchGroupKey('feature_checkout_flow'), 'flow')
    // Plain exact-match branches (no type prefix, no slash) are preserved as-is
    assert.equal(normalizeBranchGroupKey('checkout_flow'), 'checkout_flow')
    assert.equal(normalizeBranchGroupKey('payment-v2'), 'payment-v2')
    // Empty/degenerate remainders fall back safely without returning empty string
    assert.equal(normalizeBranchGroupKey('feature/'), 'feature/')
    assert.equal(normalizeBranchGroupKey('feature_alice_'), 'alice_')

    assert.equal(deriveWorktreeName('feature_alice_国际支付优化'), 'feature_alice_国际支付优化-wt')
    assert.equal(deriveWorktreeName('feature/order-sync'), 'feature-order-sync-wt')
  })

  test('groups checked-out worktrees + un-checked-out local branches across teammates, detects existing feature matches, and ranks by repo count + recency', () => {
    const groups = discoverAutoGroups(
      [
        {
          id: 'ws-billing',
          kind: 'worktree',
          projectId: 'p-billing',
          projectName: 'billing-service',
          branch: 'feature_alice_国际支付优化',
          path: '/repos/billing',
          lastActivityAt: 1700001000000
        },
        {
          id: 'ws-old-1',
          kind: 'worktree',
          projectId: 'p-old-1',
          projectName: 'old-svc-1',
          branch: 'feature/old-multi',
          path: '/repos/old-1',
          lastActivityAt: 1700000100000
        },
        {
          id: 'ws-old-2',
          kind: 'worktree',
          projectId: 'p-old-2',
          projectName: 'old-svc-2',
          branch: 'feat/old-multi',
          path: '/repos/old-2',
          lastActivityAt: 1700000200000
        },
        {
          id: 'ws-existing',
          kind: 'worktree',
          projectId: 'p-order',
          projectName: 'order-service',
          branch: 'feature/pay-v2',
          path: '/repos/order',
          lastActivityAt: 1700000500000
        }
      ],
      [
        {
          id: 'f-pay',
          name: '支付重构',
          status: 'in-progress',
          notes: '',
          mrLinks: [],
          workspaceIds: ['ws-existing'],
          branchRefs: [{ projectId: 'p-already', branch: 'feature/already-tracked' }],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      [
        {
          projectId: 'p-billing',
          projectName: 'billing-service',
          repoPath: '/repos/billing',
          branch: 'feature_alice_国际支付优化',
          lastCommitAt: 1700001000000,
          checkedOut: true,
          workspaceId: 'ws-billing'
        },
        {
          projectId: 'p-gateway',
          projectName: 'gateway-api',
          repoPath: '/repos/gateway-api',
          branch: 'feature_bob_国际支付优化',
          lastCommitAt: 1700002000000,
          checkedOut: false,
          workspaceId: null
        },
        {
          projectId: 'p-pay-extra',
          projectName: 'payment-gateway',
          repoPath: '/repos/pay-gw',
          branch: 'feature_bob_pay-v2',
          lastCommitAt: 1700003000000,
          checkedOut: false,
          workspaceId: null
        },
        {
          projectId: 'p-already',
          projectName: 'already-svc',
          repoPath: '/repos/already',
          branch: 'feature/already-tracked',
          lastCommitAt: 1700004000000,
          checkedOut: false,
          workspaceId: null
        },
        {
          projectId: 'p-gateway',
          projectName: 'gateway-api',
          repoPath: '/repos/gateway-api',
          branch: 'release',
          lastCommitAt: 1700005000000,
          checkedOut: false,
          workspaceId: null
        }
      ]
    )

    assert.equal(groups.length, 3)

    // 1st: 国际支付优化 (2 repos across alice & bob: 1 checked-out worktree + 1 un-checked-out local branch)
    assert.equal(groups[0].key, '国际支付优化')
    assert.equal(groups[0].repoCount, 2)
    assert.deepEqual(groups[0].workspaceIds, ['ws-billing'])
    assert.deepEqual(groups[0].branchRefs, [
      { projectId: 'p-gateway', branch: 'feature_bob_国际支付优化' }
    ])
    assert.equal(groups[0].matchedFeatureId, null)

    // 2nd: old-multi (2 repos, older timestamp)
    assert.equal(groups[1].key, 'old-multi')
    assert.equal(groups[1].repoCount, 2)

    // 3rd: pay-v2 (1 repo un-checked-out local branch, matches existing feature f-pay!)
    assert.equal(groups[2].key, 'pay-v2')
    assert.equal(groups[2].repoCount, 1)
    assert.equal(groups[2].matchedFeatureId, 'f-pay')
    assert.equal(groups[2].matchedFeatureName, '支付重构')
    assert.deepEqual(groups[2].branchRefs, [
      { projectId: 'p-pay-extra', branch: 'feature_bob_pay-v2' }
    ])
  })

  test('loads V1 persisted state cleanly without data loss and normalizes malformed data', () => {
    const v1State = {
      version: 1,
      features: [
        {
          id: 'feat-v1',
          name: 'V1旧需求',
          status: 'testing',
          notes: '兼容测试',
          mrLinks: [{ id: 'm1', label: 'MR 1', url: 'https://example.com/mr/1' }],
          workspaceIds: ['ws-1', 'ws-2'],
          createdAt: 1700000000000,
          updatedAt: 1700000005000
        }
      ],
      focus: null
    }
    const loaded = normalizeStoredState(v1State)
    assert.equal(loaded.version, 1)
    assert.equal(loaded.features.length, 1)
    assert.equal(loaded.features[0].id, 'feat-v1')
    assert.deepEqual(loaded.features[0].workspaceIds, ['ws-1', 'ws-2'])
    assert.deepEqual(loaded.features[0].branchRefs, [])
    assert.equal(loaded.features[0].crossAgent, null)
    assert.equal(loaded.features[0].mrLinks.length, 1)

    // V0.2.0 persisted crossAgent without surface/sessionId defaults safely to terminal
    const v020State = normalizeStoredState({
      version: 1,
      focus: null,
      features: [
        {
          id: 'feat-v020',
          name: 'V020旧跨仓会话',
          status: 'in-progress',
          notes: '',
          mrLinks: [],
          workspaceIds: ['ws-1'],
          branchRefs: [],
          crossAgent: {
            workspaceId: 'ws-1',
            terminalId: 'term-legacy',
            agent: 'antigravity',
            launchedAt: 1700000001000,
            hostWorkspaceName: 'order-service · feature/a'
          },
          createdAt: 1700000000000,
          updatedAt: 1700000001000
        }
      ]
    })
    assert.equal(v020State.features[0].crossAgent?.surface, 'terminal')
    assert.equal(v020State.features[0].crossAgent?.sessionId, null)
    assert.equal(v020State.features[0].crossAgent?.terminalId, 'term-legacy')
    assertStrictJson(v020State)

    const malformed = normalizeStoredState({
      version: 99,
      features: [
        {
          id: 'f1',
          name: 'Valid',
          status: 'bogus',
          workspaceIds: ['w1', 'w1', 123],
          branchRefs: [
            { projectId: 'p1', branch: 'refs/heads/feat/a' },
            { projectId: 'p1', branch: 'feat/a' },
            { projectId: '', branch: 'bad' }
          ]
        },
        { id: '', name: 'Missing id' },
        null
      ],
      focus: { featureId: 'f1', snapshot: { p1: { hostId: 'local', hidden: true }, bad: { hidden: 'yes' } } }
    })
    assert.equal(malformed.version, 1)
    assert.equal(malformed.features.length, 1)
    assert.equal(malformed.features[0].status, 'in-progress')
    assert.deepEqual(malformed.features[0].workspaceIds, ['w1'])
    assert.deepEqual(malformed.features[0].branchRefs, [{ projectId: 'p1', branch: 'feat/a' }])
    assert.deepEqual(malformed.focus, {
      featureId: 'f1',
      snapshot: { p1: { hostId: 'local', hidden: true } }
    })
  })
})

describe('worker integration', () => {
  beforeEach(() => setOrcaCliExecutor(async (args) => {
    if (args[0] === 'worktree' && args[1] === 'create') {
      return JSON.stringify({ ok: true, result: { worktree: { id: 'ws-investigation' } } })
    }
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
  }))
  afterEach(() => setOrcaCliExecutor(null))
  test('investigation CLI refusal or unconfirmed reply never falls back to feature HEAD or persists a record', async () => {
    const host = mockHost({ results: {
      'project.list': () => ({ projects: createFixtureProjects(), truncated: false }),
      'workspace.list': () => ({ workspaces: [], truncated: false }),
      'workspace.readContext': () => null,
      'agents.list': () => ({ agents: [] }),
      'statusBar.update': () => ({ ok: true })
    } })
    const worker = await mountWorker(main, { host })
    try {
      const refusal = JSON.stringify({
        id: 'local', ok: false,
        error: { code: 'invalid_argument', message: 'No ready setup found for --project example on any host.' }
      })
      for (const channel of ['stdout', 'stderr', 'reply']) {
        let attempts = 0
        setOrcaCliExecutor(async () => {
          attempts++
          if (channel === 'reply') return refusal
          throw Object.assign(new Error('Command failed: orca worktree create'), { [channel]: refusal })
        })
        await assert.rejects(() => worker.request('feature.create', {
          name: '失败的排查', investigation: { projectId: 'p-order', findings: '', nextStep: '' }
        }), /未保存排查记录：\[invalid_argument\] No ready setup found for --project example on any host/)
        assert.equal(attempts, 1)
      }
      for (const reply of [null, '{"ok":false}', '{"ok":true,"result":{}}']) {
        setOrcaCliExecutor(async () => {
          if (reply === null) throw new Error('CLI unavailable')
          return reply
        })
        await assert.rejects(() => worker.request('feature.create', {
          name: '失败的排查', investigation: { projectId: 'p-order', findings: '', nextStep: '' }
        }), /创建排查专属 Worktree 失败/)
      }
      assert.equal((await worker.request('hub.snapshot')).features.length, 0)
      assert.equal(host.callsOf('workspace.create').length, 0)
      assert.equal(host.callsOf('agent.launch').length, 0)
    } finally {
      await worker.deactivate()
    }
  })
  test('creation launches Cursor Chat in the new workspace without a second panel request', async () => {
    const key = 'wt2:local:11111111-2222-4333-8444-555555555555'
    const workspaceId = 'identity:' + key
    const project = createFixtureProjects()[0]
    const host = mockHost({ results: {
      'project.list': () => ({ projects: [project], truncated: false }),
      'workspace.list': () => ({ workspaces: [{ id: workspaceId, kind: 'worktree', name: 'sample',
        project: project.name, projectId: project.id, path: project.path, branch: 'investigation/sample', hostId: 'local' }], truncated: false }),
      'workspace.readContext': () => null,
      'agents.list': () => ({ agents: [] }),
      'statusBar.update': () => ({ ok: true })
    } })
    const calls: string[][] = []
    setOrcaCliExecutor(async (args) => {
      calls.push([...args])
      if (args[0] === 'worktree') {
        return JSON.stringify({ ok: true, result: { worktree: { id: project.id + '::' + project.path, identity: { key }, repoId: project.id, projectId: 'git:example.org/sample' } } })
      }
      return JSON.stringify({ ok: true, result: { outcome: {
        kind: 'structured', handle: 'chat-demo', sessionId: 'orca_session_id:demo' } } })
    })
    const worker = await mountWorker(main, { host })
    try {
      const result = await worker.request('feature.create', {
        name: '模拟问题', investigation: { projectId: project.id, findings: '', nextStep: '' },
        launch: { agent: 'cursor', surface: 'chat', prompt: 'sample' }
      })
      assert.equal(result.feature.crossAgent?.sessionId, 'orca_session_id:demo')
      assert.equal(result.feature.crossAgent?.workspaceId, workspaceId)
      assert.ok(!calls[0].includes('--activate'))
      assert.deepEqual(calls[1], ['agent', 'launch', '--agent', 'cursor', '--worktree', workspaceId,
        '--surface', 'chat', '--environment', 'local', '--prompt', 'sample', '--focus', '--json'])
      assert.equal(host.callsOf('workspace.open').length, 0)
      await assert.rejects(() => worker.request('investigation.launchAgent', {
        featureId: result.feature.id, workspaceId, agent: 'cursor', surface: 'chat'
      }), /已绑定智能体/)
      assert.equal(calls.length, 2)
    } finally {
      await worker.deactivate()
    }
  })
  test('legacy retry only launches the saved instance in its original repo', async () => {
    const key = 'wt2:local:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const id = 'identity:' + key
    const project = createFixtureProjects()[0]
    const original = { id, kind: 'worktree' as const, name: 'sample', projectId: project.id,
      project: project.name, path: project.path, branch: 'investigation/sample', hostId: 'local' }
    let workspaces: MockWorkspace[] = []
    const host = mockHost({ storage: { [STORAGE_KEY]: { version: 1, focus: null, features: [{
      id: 'issue', name: '模拟问题', status: 'in-progress', workspaceIds: [key], crossAgent: null,
      investigation: { projectId: project.id, workspaceId: key, findings: '', nextStep: '' }
    }] } }, results: {
      'project.list': () => ({ projects: createFixtureProjects(), truncated: false }),
      'workspace.list': () => ({ workspaces, truncated: false }),
      'workspace.readContext': () => null, 'agents.list': () => ({ agents: [] }),
      'statusBar.update': () => ({ ok: true })
    } })
    const calls: string[][] = []
    setOrcaCliExecutor(async (args) => {
      calls.push([...args])
      if (calls.length === 1) return JSON.stringify({ ok: false, error: {
        code: 'selector_not_found', message: 'Workspace no longer exists'
      } })
      return JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', sessionId: 'demo' } } })
    })
    const worker = await mountWorker(main, { host })
    const retry = () => worker.request('investigation.launchAgent', {
      featureId: 'issue', workspaceId: key, agent: 'cursor', surface: 'chat'
    })
    try {
      await assert.rejects(retry, /工作区已不可用/)
      workspaces = [{ ...original, id: 'identity:wt2:local:replacement' }]
      await assert.rejects(retry, /工作区已不可用/)
      workspaces = [{ ...original, projectId: 'p-pay' }]
      await assert.rejects(retry, /项目不匹配/)
      assert.equal(calls.length, 0)
      workspaces = [original]
      const snapshot = await worker.request('hub.snapshot')
      assert.deepEqual(snapshot.features[0].workspaceIds, [id])
      assert.equal(snapshot.features[0].investigation?.workspaceId, id)
      assert.equal(snapshot.workspaces[id].path, original.path)
      await assert.rejects(retry, /Workspace no longer exists/)
      assert.equal(calls.length, 1)
      assert.equal((await retry()).feature.crossAgent?.workspaceId, id)
      await assert.rejects(retry, /已绑定智能体/)
      assert.equal(calls.length, 2)
      for (const args of calls) {
        assert.deepEqual(args.slice(0, 8), ['agent', 'launch', '--agent', 'cursor', '--worktree', id, '--surface', 'chat'])
      }
    } finally {
      await worker.deactivate()
    }
  })
  test('form launches the selected installed agent in a new master worktree and retries without recreating the issue', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'issue-investigation-form-launch-'))
    const repoPath = initTempGitRepo(tempRoot, 'source', 'master')
    const workspaces: MockWorkspace[] = []
    const creates: { baseBranch: string; name: string }[] = []
    const launches: { workspaceId: string; agent: string; prompt: string }[] = []
    let failLaunch = true
    let worker: Awaited<ReturnType<typeof mountWorker>>
    setOrcaCliExecutor(async (args) => {
      if (args[0] === 'worktree' && args[1] === 'create') {
        const input = { name: args[args.indexOf('--name') + 1], baseBranch: args[args.indexOf('--base-branch') + 1] }
        creates.push(input)
        const path = join(tempRoot, `investigation-${creates.length}`)
        const branch = args[args.indexOf('--branch') + 1]
        runGitSync(repoPath, ['worktree', 'add', '-b', branch, path, input.baseBranch])
        workspaces.push({ id: `ws-new-${creates.length}`, kind: 'worktree', name: input.name,
          project: 'source', projectId: 'p-source', path, branch, hostId: 'local' })
        return JSON.stringify({ ok: true, result: { worktree: { id: `ws-new-${creates.length}` } } })
      }
      assert.deepEqual(args, ['agent', 'installed', '--json'])
      return JSON.stringify({ ok: true, result: { agents: [
        { id: 'codex', name: 'Codex', default: true }, { id: 'grok', name: 'Grok', default: false }
      ] } })
    })
    const host = mockHost({ results: {
      'project.list': () => ({ projects: [{ id: 'p-source', name: 'source', kind: 'git', hostId: 'local', path: repoPath, hidden: false }], truncated: false }),
      'workspace.list': () => ({ workspaces, truncated: false }),
      'workspace.readContext': () => null,
      'agents.list': () => ({ agents: [] }),
      'statusBar.update': () => ({ ok: true }),
      'workspace.open': () => ({ opened: true }),
      'agent.launch': (input: { workspaceId: string; agent: string; prompt: string }) => {
        launches.push(input)
        if (failLaunch) throw hostError('action_failed', '模拟启动失败')
        return { terminalId: `term-${launches.length}` }
      }
    } })
    try {
      worker = await mountWorker(main, { host })
      const view = await mount(workbenchPanel, { host })
      await view.press({ text: '＋ 发起排查' })
      assert.equal(view.valueOf({ label: '排查智能体' }), 'codex')
      await view.press({ text: '搜索并选择项目' })
      await view.press({ type: 'ListItem' })
      await view.type({ label: '问题标题' }, '缓存问题排查', { replace: true })
      await view.select({ label: '排查智能体' }, 'grok')
      await view.select({ label: '排查启动方式' }, 'terminal')
      await view.press({ text: '发起排查' })
      assert.ok(view.find({ text: '重试启动智能体' }))
      assert.ok(view.find({ text: '排查详情 · 缓存问题排查' }))
      assert.equal(creates.length, 1)
      assert.equal(creates[0].baseBranch, runGitSync(repoPath, ['rev-parse', 'master']))
      assert.equal(launches[0].agent, 'grok')
      assert.equal(launches[0].workspaceId, 'ws-new-1')
      assert.match(launches[0].prompt, /只读诊断.*证据.*建议.*不要修改代码/)
      const failedSnapshot = await worker.request('hub.snapshot')
      const issue = failedSnapshot.features[0]
      assert.equal(issue.crossAgent, null)
      assert.equal(issue.investigation?.workspaceId, 'ws-new-1')
      assert.equal(runGitSync(workspaces[0].path, ['rev-parse', 'HEAD']), runGitSync(repoPath, ['rev-parse', 'master']))
      const persisted = view.persisted
      await view.unmount()
      failLaunch = false
      const recovered = await mount(workbenchPanel, { host, persisted })
      assert.equal(recovered.find({ label: '问题标题' }), null)
      await recovered.press({ text: '重试启动智能体' })
      assert.equal(creates.length, 1)
      assert.deepEqual(launches[1], launches[0])
      assert.equal(recovered.find({ text: '重试启动智能体' }), null)
      await assert.rejects(() => worker.request('investigation.launchAgent', {
        featureId: issue.id, workspaceId: 'ws-new-1', agent: 'grok', surface: 'terminal'
      }), /已绑定智能体/)
      assert.equal(launches.length, 2)
      await recovered.press({ text: '＋ 发起排查' })
      assert.equal(recovered.valueOf({ label: '排查智能体' }), 'grok')
      await recovered.type({ label: '问题标题' }, '第二个问题', { replace: true })
      await recovered.press({ text: '搜索并选择项目' })
      await recovered.press({ type: 'ListItem' })
      await recovered.select({ label: '排查智能体' }, 'codex')
      await recovered.press({ text: '发起排查' })
      assert.equal(creates.length, 2)
      assert.notEqual(creates[0].name, creates[1].name)
      assert.equal(launches[2].agent, 'codex')
      assert.equal(launches[2].workspaceId, 'ws-new-2')
      assert.deepEqual(recovered.errors, [])
      await recovered.unmount()
      await worker.deactivate()
    } finally {
      setOrcaCliExecutor(null)
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('creates investigation worktrees from local master and fails clearly when master is absent', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'issue-investigation-investigation-baseline-'))
    const repoId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const repoPath = initTempGitRepo(tempRoot, 'feature-repo', 'feature/current')
    runGitSync(repoPath, ['branch', 'master'])
    runGitSync(repoPath, ['commit', '--allow-empty', '-m', 'feature-only change'])
    const featureHead = runGitSync(repoPath, ['rev-parse', 'HEAD'])
    runGitSync(repoPath, ['checkout', 'master'])
    runGitSync(repoPath, ['commit', '--allow-empty', '-m', 'latest local master'])
    const masterHead = runGitSync(repoPath, ['rev-parse', 'HEAD'])
    runGitSync(repoPath, ['checkout', 'feature/current'])
    const missingPath = initTempGitRepo(tempRoot, 'missing-master', 'feature/current')
    const calls: string[][] = []
    const workspaces: MockWorkspace[] = []
    setOrcaCliExecutor(async (args, _timeout, options) => {
      calls.push([...args])
      assert.equal(options?.cwd, repoPath)
      assert.deepEqual(args.slice(0, 6), ['worktree', 'create', '--repo', `id:${repoId}`, '--environment', 'local'])
      assert.ok(!args.includes('--host') && !args.includes('--project'))
      assert.equal(args[args.indexOf('--base-branch') + 1], masterHead)
      const name = args[args.indexOf('--name') + 1]
      const branch = args[args.indexOf('--branch') + 1]
      assert.match(name, /^支付回调-偶发超时-investigation-/)
      assert.equal(branch, `investigation/${name}`)
      assert.ok(args.includes('--no-parent'))
      assert.equal(args[args.indexOf('--setup') + 1], 'skip')
      const path = join(tempRoot, 'created')
      runGitSync(repoPath, ['worktree', 'add', '-b', branch, path, args[args.indexOf('--base-branch') + 1]])
      assert.equal(runGitSync(path, ['rev-parse', 'HEAD']), masterHead)
      assert.equal(runGitSync(path, ['branch', '--show-current']), branch)
      workspaces.push({ id: 'identity:wt2:local:baseline', kind: 'worktree', name, project: 'feature-repo',
        projectId: repoId, path, branch, hostId: 'local' })
      return JSON.stringify({ ok: true, result: { worktree: { id: 'ws-baseline', identity: { key: 'wt2:local:baseline' } } } })
    })
    const host = mockHost({ results: {
      'project.list': () => ({ projects: [
        { id: repoId, name: 'feature-repo', kind: 'git', hostId: 'local', path: repoPath, hidden: false },
        { id: 'p-missing', name: 'missing-master', kind: 'git', hostId: 'local', path: missingPath, hidden: false }
      ], truncated: false }),
      'workspace.list': () => ({ workspaces, truncated: false }),
      'workspace.readContext': () => null,
      'agents.list': () => ({ agents: [] }),
      'statusBar.update': () => ({ ok: true }),
      'workspace.open': () => ({ opened: true }),
      'agent.launch': () => ({ terminalId: 'term-legacy' })
    } })
    try {
      const worker = await mountWorker(main, { host })
      const created = await worker.request('feature.create', {
        name: '支付回调 / 偶发超时', investigation: { projectId: repoId, findings: '', nextStep: '' }
      })
      assert.equal(created.feature.investigation?.workspaceId, 'identity:wt2:local:baseline')
      assert.equal(runGitSync(repoPath, ['rev-parse', 'HEAD']), featureHead)
      assert.equal(runGitSync(repoPath, ['branch', '--show-current']), 'feature/current')
      await assert.rejects(() => worker.request('feature.create', {
        name: '缺少基线', investigation: { projectId: 'p-missing', findings: '', nextStep: '' }
      }), /缺少本地 master 基线/)
      assert.equal(calls.length, 1)
      assert.equal(host.callsOf('workspace.create').length, 0)
      // Simulate an already-created legacy workspace with active user work. Reusing
      // it must only open/launch there; no master resolution or checkout is allowed.
      const existingPath = workspaces[0].path
      runGitSync(existingPath, ['checkout', '-b', 'feature/legacy'])
      writeFileSync(join(existingPath, 'user-work.txt'), 'in progress')
      workspaces[0].branch = 'refs/heads/feature/legacy'
      runGitSync(repoPath, ['branch', '-D', 'master'])
      await worker.request('workspace.open', { workspaceId: 'identity:wt2:local:baseline' })
      await worker.request('investigation.launchAgent', {
        featureId: created.feature.id, workspaceId: 'identity:wt2:local:baseline', agent: 'codex', surface: 'terminal'
      })
      assert.equal(runGitSync(existingPath, ['branch', '--show-current']), 'feature/legacy')
      assert.equal(runGitSync(existingPath, ['rev-parse', 'HEAD']), masterHead)
      assert.equal(readFileSync(join(existingPath, 'user-work.txt'), 'utf8'), 'in progress')
      assert.equal(calls.length, 1)
      await worker.deactivate()
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('investigation metadata survives persistence and updates without changing its project or legacy features', async () => {
    const host = mockHost({ results: {
      'project.list': () => ({ projects: createFixtureProjects(), truncated: false }),
      'workspace.list': () => ({ workspaces: createFixtureWorkspaces(), truncated: false }),
      'workspace.readContext': () => null,
      'agents.list': () => ({ agents: [] }),
      'statusBar.update': () => ({ ok: true }),
      'workspace.create': () => ({ workspaceId: 'ws-investigation' })
    } })
    const worker = await mountWorker(main, { host })
    const legacy = await worker.request('feature.create', { name: '原有需求' })
    assert.equal(legacy.feature.investigation, undefined)
    const created = await worker.request('feature.create', {
      name: ' 登录失败 ', investigation: { projectId: 'p-order', findings: '', nextStep: '' }
    })
    assert.equal(created.feature.name, '登录失败')
    assert.deepEqual(created.feature.workspaceIds, ['ws-investigation'])
    assert.equal(created.feature.investigation?.workspaceId, 'ws-investigation')
    const updated = await worker.request('feature.update', {
      id: created.feature.id,
      investigation: { projectId: 'p-pay', findings: ' 证书过期 ', nextStep: ' 更新证书 ' }
    })
    assert.deepEqual(updated.feature.investigation, { projectId: 'p-order', workspaceId: 'ws-investigation', findings: '证书过期', nextStep: '更新证书' })
    const snapshot = await worker.request('hub.snapshot')
    assert.deepEqual(snapshot.features.find((feature) => feature.id === created.feature.id)?.investigation, updated.feature.investigation)
    assert.equal(snapshot.features.find((feature) => feature.id === legacy.feature.id)?.investigation, undefined)
    const normalized = normalizeStoredState({ version: 1, features: snapshot.features, focus: null })
    assert.deepEqual(normalized.features.find((feature) => feature.id === created.feature.id)?.investigation, updated.feature.investigation)
    await assert.rejects(() => worker.request('feature.create', {
      name: '失效项目', investigation: { projectId: 'removed', findings: '', nextStep: '' }
    }), /排查项目不存在/)
    await assert.rejects(() => worker.request('feature.create', {
      name: ' ', investigation: { projectId: 'p-order', findings: '', nextStep: '' }
    }), /名称不能为空/)
    assert.equal(host.callsOf('workspace.create').length, 0)
    assert.deepEqual(host.callsOf('agent.launch'), [])
    assertStrictJson(normalized)
  })

  test('launches a tracked agent only in an active investigation workspace from its project', async () => {
    const launches: unknown[] = []
    const closedTerminals: unknown[] = []
    let releaseLaunch!: () => void
    let launchStarted!: () => void
    const launchGate = new Promise<void>((resolve) => { releaseLaunch = resolve })
    const started = new Promise<void>((resolve) => { launchStarted = resolve })
    const host = mockHost({ results: {
      'project.list': () => ({ projects: createFixtureProjects(), truncated: false }),
      'workspace.list': () => ({ workspaces: createFixtureWorkspaces(), truncated: false }),
      'workspace.readContext': () => null,
      'agents.list': () => ({ agents: [] }),
      'statusBar.update': () => ({ ok: true }),
      'workspace.create': () => ({ workspaceId: 'ws-investigation' }),
      'agent.launch': async (input: { workspaceId: string; agent: string; prompt: string }) => {
        launches.push(input)
        launchStarted()
        await launchGate
        return { terminalId: 'term-investigation-1' }
      },
      'terminal.close': (input: { terminalId: string }) => { closedTerminals.push(input); return { closed: true } },
      'workspace.open': () => ({ opened: true })
    } })
    const worker = await mountWorker(main, { host })
    const created = await worker.request('feature.create', {
      name: '支付回调异常',
      investigation: { projectId: 'p-order', findings: '', nextStep: '' },
      workspaceIds: []
    })

    const launch = worker.request('investigation.launchAgent', {
      featureId: created.feature.id,
      workspaceId: 'ws-investigation',
      agent: 'codex',
      surface: 'terminal',
      prompt: '只读检查支付回调异常'
    })
    await started
    await assert.rejects(() => worker.request('investigation.launchAgent', {
      featureId: created.feature.id, workspaceId: 'ws-investigation', agent: 'claude', surface: 'terminal'
    }), /正在启动智能体/)
    await assert.rejects(() => worker.request('investigation.end', { featureId: created.feature.id }), /正在启动智能体/)
    releaseLaunch()
    const launched = await launch
    assert.equal(launched.surface, 'terminal')
    assert.equal(launched.terminalId, 'term-investigation-1')
    assert.equal(launched.feature.crossAgent?.agent, 'codex')
    assert.equal(launched.feature.crossAgent?.workspaceId, 'ws-investigation')
    assert.deepEqual(launches, [{ workspaceId: 'ws-investigation', agent: 'codex', prompt: '只读检查支付回调异常' }])

    await assert.rejects(() => worker.request('investigation.launchAgent', {
      featureId: created.feature.id, workspaceId: 'ws-pay-sync', agent: 'codex', surface: 'terminal'
    }), /只能使用该排查专属 Worktree/)
    const ended = await worker.request('investigation.end', { featureId: created.feature.id })
    assert.equal(ended.feature.status, 'archived')
    assert.equal(ended.feature.crossAgent, null)
    assert.deepEqual(closedTerminals, [{ terminalId: 'term-investigation-1' }])
    assert.equal(ended.cleanup.terminal, 'closed')
    assert.deepEqual(ended.cleanup.preservedWorkspaceIds, ['ws-investigation'])
    assert.match(ended.message, /排查终端已停止/)
    assert.match(ended.message, /无法检查该 Git Worktree 的改动状态，予以保留/)
    assert.equal(ended.feature.investigation?.findings, '')
    await assert.rejects(() => worker.request('investigation.end', { featureId: 'missing' }), /未找到可结束/)
    await assert.rejects(() => worker.request('investigation.launchAgent', {
      featureId: created.feature.id, workspaceId: 'ws-investigation', agent: 'codex', surface: 'terminal'
    }), /已归档的排查条目不能启动智能体/)
    assert.equal(launches.length, 1)
  })

  test('archives chat investigations while reporting unsupported chat stop and preserving results', async () => {
    const host = mockHost({ results: {
      'project.list': () => ({ projects: createFixtureProjects(), truncated: false }),
      'workspace.list': () => ({ workspaces: createFixtureWorkspaces(), truncated: false }),
      'workspace.readContext': () => null,
      'agents.list': () => ({ agents: [] }),
      'statusBar.update': () => ({ ok: true }),
      'workspace.create': () => ({ workspaceId: 'ws-investigation' }),
      'workspace.open': () => ({ opened: true })
    } })
    const worker = await mountWorker(main, { host })
    const created = await worker.request('feature.create', {
      name: '保留聊天结果', investigation: { projectId: 'p-order', findings: '已有结论', nextStep: '复核' },
      workspaceIds: []
    })
    const chatFeature = { ...created.feature, crossAgent: {
      workspaceId: 'ws-investigation', terminalId: null, agent: 'codex', launchedAt: Date.now(),
      hostWorkspaceName: 'order-sync', surface: 'chat' as const, sessionId: 'chat-session'
    } }
    // Seed persisted session metadata through the plugin-owned persistent storage.
    const stored = host.data().storage[STORAGE_KEY] as InvestigationState
    stored.features[0].crossAgent = chatFeature.crossAgent
    const ended = await worker.request('investigation.end', { featureId: created.feature.id })
    assert.equal(ended.cleanup.terminal, 'chat-unsupported')
    assert.match(ended.message, /没有单独停止聊天会话的方法/)
    assert.equal(ended.feature.crossAgent, null)
    assert.equal(ended.feature.investigation?.findings, '已有结论')
    assert.deepEqual(ended.cleanup.preservedWorkspaceIds, ['ws-investigation'])
    assert.deepEqual(host.callsOf('terminal.close'), [])
  })

  test('does not archive an investigation when its bound terminal cannot be closed', async () => {
    const host = mockHost({ results: {
      'project.list': () => ({ projects: createFixtureProjects(), truncated: false }),
      'workspace.list': () => ({ workspaces: createFixtureWorkspaces(), truncated: false }),
      'workspace.readContext': () => null,
      'agents.list': () => ({ agents: [] }),
      'statusBar.update': () => ({ ok: true }),
      'workspace.create': () => ({ workspaceId: 'ws-investigation' }),
      'agent.launch': () => ({ terminalId: 'term-fails-close' }),
      'terminal.close': () => { throw hostError('action_failed', 'terminal still active') }
    } })
    const worker = await mountWorker(main, { host })
    const created = await worker.request('feature.create', {
      name: '保留运行会话', investigation: { projectId: 'p-order', findings: '结果不丢', nextStep: '' },
      workspaceIds: []
    })
    await worker.request('investigation.launchAgent', {
      featureId: created.feature.id, workspaceId: 'ws-investigation', agent: 'codex', surface: 'terminal'
    })
    await assert.rejects(() => worker.request('investigation.end', { featureId: created.feature.id }), /排查尚未归档且会话绑定已保留/)
    const snapshot = await worker.request('hub.snapshot')
    const feature = snapshot.features.find((item) => item.id === created.feature.id)
    assert.equal(feature?.status, 'in-progress')
    assert.equal(feature?.crossAgent?.terminalId, 'term-fails-close')
    assert.equal(feature?.investigation?.findings, '结果不丢')
  })

  test('removes only clean exclusive local worktrees without force and reports unsafe workspaces', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'issue-investigation-end-worktrees-'))
    const repoPath = initTempGitRepo(tempRoot, 'source-project', 'main')
    runGitSync(repoPath, ['branch', 'master'])
    const cleanPath = join(tempRoot, 'clean-worktree')
    const refusedPath = join(tempRoot, 'refused-worktree')
    const dirtyPath = join(tempRoot, 'dirty-worktree')
    const sharedPath = join(tempRoot, 'shared-worktree')
    runGitSync(repoPath, ['worktree', 'add', '-b', 'feature/clean', cleanPath])
    runGitSync(repoPath, ['worktree', 'add', '-b', 'feature/refused', refusedPath])
    runGitSync(repoPath, ['worktree', 'add', '-b', 'feature/dirty', dirtyPath])
    runGitSync(repoPath, ['worktree', 'add', '-b', 'feature/shared', sharedPath])
    writeFileSync(join(dirtyPath, 'untracked.txt'), 'keep me', 'utf8')
    const workspaces: MockWorkspace[] = [
      { id: 'wt-clean', kind: 'worktree', name: 'clean', project: 'source-project', projectId: 'p-order', path: cleanPath,
        branch: 'feature/clean', hostId: 'local' },
      { id: 'wt-cli-refused', kind: 'worktree', name: 'refused', project: 'source-project', projectId: 'p-order', path: refusedPath,
        branch: 'feature/refused', hostId: 'local' },
      { id: 'wt-dirty', kind: 'worktree', name: 'dirty', project: 'source-project', projectId: 'p-order', path: dirtyPath,
        branch: 'feature/dirty', hostId: 'local' },
      { id: 'wt-shared', kind: 'worktree', name: 'shared', project: 'source-project', projectId: 'p-order', path: sharedPath,
        branch: 'feature/shared', hostId: 'local' },
      { id: 'wt-root', kind: 'worktree', name: 'main', project: 'source-project', projectId: 'p-order', path: repoPath,
        branch: 'main', hostId: 'local' }
    ]
    const cliCalls: string[][] = []
    setOrcaCliExecutor(async (args, _timeoutMs, options) => {
      if (args[0] === 'worktree' && args[1] === 'create') {
        return JSON.stringify({ ok: true, result: { worktree: { id: 'ws-investigation' } } })
      }
      cliCalls.push([...args])
      assert.equal(options?.cwd, repoPath)
      if (args.includes('id:wt-cli-refused')) throw new Error('工作区仍有活动会话')
      return JSON.stringify({ ok: true, result: { removed: true } })
    })
    try {
      const host = mockHost({ results: {
        'project.list': () => ({ projects: [
          { id: 'p-order', name: 'source-project', kind: 'git', hostId: 'local', path: repoPath, hidden: false }
        ], truncated: false }),
        'workspace.list': () => ({ workspaces, truncated: false }),
        'workspace.readContext': () => null,
        'agents.list': () => ({ agents: [] }),
        'statusBar.update': () => ({ ok: true }),
        'workspace.create': () => ({ workspaceId: 'ws-investigation' }),
        'terminal.close': () => ({ closed: true })
      } })
      const worker = await mountWorker(main, { host })
      const feature = await worker.request('feature.create', {
        name: '清理安全验证',
        investigation: { projectId: 'p-order', findings: '保留的调查结论', nextStep: '' },
        workspaceIds: workspaces.map((workspace) => workspace.id)
      })
      await worker.request('feature.create', {
        name: '另一个需求', workspaceIds: ['wt-shared']
      })
      const stored = host.data().storage[STORAGE_KEY] as InvestigationState
      const target = stored.features.find((item) => item.id === feature.feature.id)
      assert.ok(target)
      target.investigation!.workspaceId = 'wt-clean'
      target.workspaceIds = workspaces.map((workspace) => workspace.id)
      target.crossAgent = {
        workspaceId: 'wt-clean', terminalId: 'term-cleanup-agent', agent: 'codex', launchedAt: Date.now(),
        hostWorkspaceName: 'clean', surface: 'terminal', sessionId: null
      }
      const ended = await worker.request('investigation.end', { featureId: feature.feature.id })
      assert.deepEqual(cliCalls, [[
        'worktree', 'rm', '--worktree', 'id:wt-clean', '--json'
      ]])
      assert.ok(!cliCalls.flat().includes('--force'))
      assert.deepEqual(ended.cleanup.removedWorkspaceIds, ['wt-clean'])
      assert.deepEqual(ended.cleanup.preservedWorkspaceIds, [])
      assert.match(ended.message, /已移除 1 个安全的关联工作区/)
      assert.deepEqual(ended.feature.workspaceIds, ['wt-cli-refused', 'wt-dirty', 'wt-shared', 'wt-root'])
      assert.equal(ended.feature.status, 'archived')
      assert.equal(ended.feature.investigation?.findings, '保留的调查结论')
      await worker.deactivate()
    } finally {
      setOrcaCliExecutor(null)
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('automatically collects a completed Chat result into investigation findings and deduplicates retries', async () => {
    const cliCalls: string[][] = []
    let deactivateWorker: (() => Promise<void>) | undefined
    setOrcaCliExecutor(async (args) => {
      if (args[0] === 'worktree' && args[1] === 'create') {
        return JSON.stringify({ ok: true, result: { worktree: { id: 'ws-investigation' } } })
      }
      cliCalls.push([...args])
      if (args[0] === 'agent' && args[1] === 'launch') {
        return JSON.stringify({
          ok: true,
          result: { launch: { outcome: { kind: 'structured', handle: 'chat-investigation-1' }, orcaSessionId: 'orca_session_id:invest-chat-1' } }
        })
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        assert.equal(args[2], 'orca_session_id:invest-chat-1')
        return JSON.stringify({
          ok: true,
          result: {
            state: 'done',
            entries: [
              { kind: 'message', role: 'assistant', text: '项目代码核查：模板映射来自源码。' },
              { kind: 'message', role: 'assistant', text: '项目代码核查：模板映射来自源码。\n知识库答复：当前文档未收录该映射。' }
            ]
          }
        })
      }
      throw new Error(`unexpected Orca CLI call: ${args.join(' ')}`)
    })

    try {
      const host = mockHost({ results: {
        'project.list': () => ({ projects: createFixtureProjects(), truncated: false }),
        'workspace.list': () => ({ workspaces: createFixtureWorkspaces(), truncated: false }),
        'workspace.readContext': () => null,
        'agents.list': () => ({ agents: [] }),
        'statusBar.update': () => ({ ok: true }),
        'workspace.create': () => ({ workspaceId: 'ws-investigation' }),
        'workspace.open': () => ({ opened: true })
      } })
      const worker = await mountWorker(main, { host })
      deactivateWorker = () => worker.deactivate()
      const created = await worker.request('feature.create', {
        name: '页面缓存策略核查',
        investigation: { projectId: 'p-order', findings: '人工发现：已定位源码。', nextStep: '核对模板表。' },
        workspaceIds: []
      })
      const launched = await worker.request('investigation.launchAgent', {
        featureId: created.feature.id,
        workspaceId: 'ws-investigation',
        agent: 'codex',
        surface: 'chat',
        knowledgeQuery: true,
        prompt: '查询知识库并只读核查源码'
      })
      assert.equal(launched.sessionId, 'orca_session_id:invest-chat-1')
      assert.match(launched.message, /答复完成后会自动写回排查记录/)
      const view = await mount(workbenchPanel, { host })
      await view.press({ text: '页面缓存策略核查' })
      assert.ok(view.find({ text: '正在查询知识库' }))
      assert.ok(!view.find({ text: '手动重试收取' }))

      await new Promise<void>((resolve) => setTimeout(resolve, 10_100))
      // mountWorker records pushes; the test host does not wire them to mounted panels.
      const pushed = worker.posts.filter((post) => post.event === 'hub.updated').at(-1)
      assert.ok(pushed)
      assert.equal((pushed.payload as DashboardSnapshot).features.find((item) => item.id === created.feature.id)?.crossAgent?.collection?.state, 'collected')
      await view.post('hub.updated', pushed.payload as DashboardSnapshot)
      assert.ok(view.find({ text: '已收到知识库回复' }))
      assert.ok(view.find({ text: /知识库答复：当前文档未收录该映射。/ }))
      assert.ok(!view.find({ text: '手动重试收取' }))
      const autoSnapshot = await worker.request('hub.snapshot')
      const autoFeature = autoSnapshot.features.find((item) => item.id === created.feature.id)
      assert.match(autoFeature?.investigation?.findings ?? '', /项目代码核查：模板映射来自源码。/)
      assert.match(autoFeature?.investigation?.findings ?? '', /知识库答复：当前文档未收录该映射。/)
      assert.equal(autoFeature?.crossAgent?.collection?.state, 'collected')
      assert.equal(autoFeature?.crossAgent?.knowledgeQuery, true)

      const collected = await worker.request('investigation.collectAgentResult', { featureId: created.feature.id })
      assert.equal(collected.message, '此会话的结果已写入排查记录')
      assert.match(collected.feature.investigation?.findings ?? '', /人工发现：已定位源码。/)
      assert.match(collected.feature.investigation?.findings ?? '', /项目代码核查：模板映射来自源码。/)
      assert.match(collected.feature.investigation?.findings ?? '', /知识库答复：当前文档未收录该映射。/)

      const repeated = await worker.request('investigation.collectAgentResult', { featureId: created.feature.id })
      assert.equal(repeated.message, '此会话的结果已写入排查记录')
      const occurrences = repeated.feature.investigation?.findings.match(/\[Orca 智能体结果 orca_session_id:invest-chat-1\]/g) ?? []
      assert.equal(occurrences.length, 1)
      assert.deepEqual(cliCalls.filter((args) => args[1] === 'read').map((args) => args[2]), [
        'orca_session_id:invest-chat-1'
      ])
      await view.unmount()
      await worker.deactivate()
      deactivateWorker = undefined
    } finally {
      await deactivateWorker?.()
      setOrcaCliExecutor(null)
    }
  })

  test('collection persists failures, resumes after restart, and retries reads without launching another query', async () => {
    let response = 'failure'
    const calls: string[][] = []
    let release: (() => void) | undefined
    setOrcaCliExecutor(async (args) => {
      calls.push([...args])
      assert.deepEqual(args.slice(0, 3), ['agent', 'read', 'orca_session_id:recover-kb'])
      if (response === 'failure') throw new Error('会话暂不可读')
      if (response === 'invalid') return 'invalid json'
      if (response === 'refused') return JSON.stringify({ ok: false, error: { message: '会话不存在' } })
      if (response === 'gate') await new Promise<void>((resolve) => { release = resolve })
      return JSON.stringify({ ok: true, result: { state: response === 'working' ? 'working' : 'done',
        entries: response === 'empty' ? [] : [{ kind: 'message', role: 'assistant', text: '知识库答复：回填结果' }] } })
    })
    const host = mockHost({ storage: { [STORAGE_KEY]: { version: 1, focus: null, features: [{
      id: 'recover', name: '恢复收取', status: 'in-progress', notes: '', workspaceIds: [], branchRefs: [], mrLinks: [],
      createdAt: 1, updatedAt: 1,
      investigation: { projectId: 'p-order', findings: '原有发现', nextStep: '原有下一步' },
      crossAgent: { workspaceId: 'ws-order-sync', terminalId: null, agent: 'codex', launchedAt: Date.now(),
        hostWorkspaceName: 'order', surface: 'chat', sessionId: 'recover-kb', knowledgeQuery: true,
        collection: { state: 'waiting' } }
    }] } }, results: {
      'project.list': () => ({ projects: createFixtureProjects(), truncated: false }),
      'workspace.list': () => ({ workspaces: createFixtureWorkspaces(), truncated: false }),
      'workspace.readContext': () => null, 'agents.list': () => ({ agents: [] }),
      'statusBar.update': () => ({ ok: true })
    } })
    let worker = await mountWorker(main, { host })
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 10_100))
      let snapshot = await worker.request('hub.snapshot')
      // The async storage write can still be in flight when the poll timer fires.
      const deadline = Date.now() + 3000
      while (snapshot.features[0].crossAgent?.collection?.state !== 'failed' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 30))
        snapshot = await worker.request('hub.snapshot')
      }
      assert.equal(snapshot.features[0].crossAgent?.collection?.state, 'failed')
      assert.match(snapshot.features[0].crossAgent?.collection?.error ?? '', /会话暂不可读/)
      await worker.deactivate()
      response = 'working'
      worker = await mountWorker(main, { host })
      await new Promise<void>((resolve) => setTimeout(resolve, 10_100))
      snapshot = await worker.request('hub.snapshot')
      assert.equal(snapshot.features[0].crossAgent?.collection?.state, 'waiting')
      assert.equal(snapshot.features[0].crossAgent?.knowledgeQuery, true)
      for (const errorResponse of ['invalid', 'refused', 'empty']) {
        response = errorResponse
        await assert.rejects(() => worker.request('investigation.collectAgentResult', { featureId: 'recover' }))
        snapshot = await worker.request('hub.snapshot')
        assert.equal(snapshot.features[0].crossAgent?.collection?.state, 'failed')
        assert.ok(snapshot.features[0].crossAgent?.collection?.error)
      }
      response = 'gate'
      const first = worker.request('investigation.collectAgentResult', { featureId: 'recover' })
      while (!release) await new Promise<void>((resolve) => setTimeout(resolve, 5))
      snapshot = await worker.request('hub.snapshot')
      assert.equal(snapshot.features[0].crossAgent?.collection?.state, 'retrying')
      const second = worker.request('investigation.collectAgentResult', { featureId: 'recover' })
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
      release()
      const [collected, repeated] = await Promise.all([first, second])
      assert.equal(collected.feature.crossAgent?.collection?.state, 'collected')
      assert.equal(repeated.feature.investigation?.findings, collected.feature.investigation?.findings)
      assert.match(collected.feature.investigation?.findings ?? '', /原有发现/)
      assert.match(collected.feature.investigation?.findings ?? '', /回填结果/)
      assert.equal(collected.feature.investigation?.nextStep, '原有下一步')
      const readCount = calls.length
      await worker.deactivate()
      worker = await mountWorker(main, { host })
      await worker.request('investigation.collectAgentResult', { featureId: 'recover' })
      assert.equal(calls.length, readCount)
      await worker.request('feature.update', { id: 'recover', status: 'archived' })
      await assert.rejects(() => worker.request('investigation.collectAgentResult', { featureId: 'recover' }))
      assert.equal(calls.length, readCount)
    } finally {
      release?.()
      await worker.deactivate()
      setOrcaCliExecutor(null)
    }
  })

  test('launchAgentWithSurface: handles chat structured launch, terminal fallback, chat refusal, prompt capping, and JSON parsing', async () => {
    const opened: string[] = []
    const focused: string[] = []
    const hostCalls: unknown[] = []
    const fakeHost = {
      has: (method: string) => method === 'terminal.focus',
      call: (async (method: string, params?: Record<string, unknown>) => {
        hostCalls.push({ method, params })
        if (method === 'workspace.open') {
          opened.push(String(params?.workspaceId ?? ''))
          return { opened: true }
        }
        if (method === 'terminal.focus') {
          focused.push(String(params?.terminalId ?? ''))
          return { focused: true }
        }
        if (method === 'agent.launch') {
          return { terminalId: 'term-native-1' }
        }
        throw new Error(`unexpected host method ${method}`)
      }) as Parameters<typeof launchAgentWithSurface>[1]['host']['call']
    }

    // 1. Prompt cap keeps argv safely under 4500 chars
    const hugePrompt = 'A'.repeat(6000)
    const capped = capChatCliPrompt(hugePrompt)
    assert.ok(capped && capped.length <= MAX_CHAT_CLI_PROMPT_CHARS && capped.length < 4500)

    // 2. Chat mode with structured outcome records surface='chat', sessionId, terminalId=null
    let capturedArgs: string[] = []
    const structuredRes = await launchAgentWithSurface(
      {
        workspaceId: 'ws-1',
        workspacePath: '/repos/order',
        agent: 'codex',
        prompt: hugePrompt,
        surface: 'chat',
        focus: true
      },
      {
        host: fakeHost,
        execOrcaCli: async (args) => {
          capturedArgs = [...args]
          return JSON.stringify({
            ok: true,
            result: {
              launch: {
                outcome: { kind: 'structured', handle: 'handle-chat-9' },
                orcaSessionId: 'orca_session_id:chat-9'
              }
            }
          })
        }
      }
    )
    assertStrictJson(structuredRes)
    assert.equal(structuredRes.surface, 'chat')
    assert.equal(structuredRes.terminalId, null)
    assert.equal(structuredRes.sessionId, 'orca_session_id:chat-9')
    assert.equal(structuredRes.fellBackToTerminal, false)
    assert.equal(capturedArgs[0], 'agent')
    assert.equal(capturedArgs[1], 'launch')
    assert.ok(capturedArgs.includes('--surface'))
    assert.equal(capturedArgs[capturedArgs.indexOf('--surface') + 1], 'chat')
    assert.equal(capturedArgs[capturedArgs.indexOf('--worktree') + 1], 'path:/repos/order')
    assert.ok(capturedArgs.includes('--focus'))
    assert.ok(capturedArgs.includes('--json'))
    const promptArg = capturedArgs[capturedArgs.indexOf('--prompt') + 1]
    assert.ok(promptArg.length < 4500)
    assert.deepEqual(opened, [])

    // 3. Chat mode falling back to terminal records surface='terminal', terminalId, and helpful note
    const fallbackRes = await launchAgentWithSurface(
      {
        workspaceId: 'ws-2',
        agent: 'cursor',
        surface: 'chat',
        focus: true
      },
      {
        host: fakeHost,
        execOrcaCli: async () =>
          JSON.stringify({
            ok: true,
            result: {
              launch: {
                outcome: { kind: 'terminal', handle: 'term-fb-12' },
                receipt: { detail: 'chat unavailable on ssh host' }
              }
            }
          })
      }
    )
    assertStrictJson(fallbackRes)
    assert.equal(fallbackRes.surface, 'terminal')
    assert.equal(fallbackRes.terminalId, 'term-fb-12')
    assert.equal(fallbackRes.fellBackToTerminal, true)
    assert.match(fallbackRes.message, /CLI \(终端\) 模式/)
    assert.match(fallbackRes.message, /chat unavailable on ssh host/)
    assert.deepEqual(focused, ['term-fb-12'])

    // 4. Explicit refusal on non-zero CLI exit with JSON stdout gives clear Chinese guidance
    await assert.rejects(
      () =>
        launchAgentWithSurface(
          {
            workspaceId: 'ws-3',
            agent: 'cursor',
            surface: 'chat',
            focus: true
          },
          {
            host: fakeHost,
            execOrcaCli: async () => {
              const err = new Error('Command failed') as Error & { stdout?: string }
              err.stdout = JSON.stringify({
                ok: false,
                error: {
                  code: 'surface_unsupported',
                  message: 'Agent "cursor" cannot open as a chat on this host'
                }
              })
              throw err
            }
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.match(err.message, /不支持聊天 \(Chat\) 模式/)
        assert.match(err.message, /CLI \(终端\) 模式/)
        return true
      }
    )

    // 5. Explicit refusal returned with exit code 0 (`ok: false`) also gives clear Chinese guidance
    await assert.rejects(
      () =>
        launchAgentWithSurface(
          {
            workspaceId: 'ws-3',
            agent: 'codex',
            surface: 'chat',
            focus: false
          },
          {
            host: fakeHost,
            execOrcaCli: async () =>
              JSON.stringify({
                ok: false,
                error: {
                  code: 'action_failed',
                  message: 'Chat surface is not supported for this agent'
                }
              })
          }
        ),
      /不支持聊天 \(Chat\) 模式.*CLI \(终端\) 模式/
    )

    // 6. Parser handles malformed strings safely
    assert.equal(parseOrcaAgentLaunchJson('not json at all'), null)
  })

  test('buildWorktreeCliSelectors normalizes Orca workspace IDs, orders path fallback, and deduplicates cleanly', () => {
    // An instance must never fall back to a reused path.
    assert.deepEqual(
      buildWorktreeCliSelectors('wt2:local:order-sync-01', '/fixtures/order-service'),
      ['identity:wt2:local:order-sync-01']
    )
    assert.deepEqual(buildWorktreeCliSelectors('wt2:local:order-sync-01', null), [
      'identity:wt2:local:order-sync-01'
    ])

    // worktree:<repo>::<path> -> strip redundant worktree: prefix -> id:<repo>::<path>
    assert.deepEqual(
      buildWorktreeCliSelectors('worktree:repo-1::/Users/alice/order-service', '/Users/alice/order-service'),
      ['id:repo-1::/Users/alice/order-service', 'path:/Users/alice/order-service']
    )
    assert.deepEqual(
      buildWorktreeCliSelectors('worktree:repo-1::/fixtures/order-service'),
      ['id:repo-1::/fixtures/order-service']
    )

    // <repo>::<path> -> id:<repo>::<path>, then path:<workspacePath>
    assert.deepEqual(
      buildWorktreeCliSelectors('repo-1::/Users/alice/order-service', '/Users/alice/order-service'),
      ['id:repo-1::/Users/alice/order-service', 'path:/Users/alice/order-service']
    )

    // folder:<id> -> keep as-is, then path:<workspacePath>
    assert.deepEqual(buildWorktreeCliSelectors('folder:abc', '/Users/alice/notes'), [
      'folder:abc',
      'path:/Users/alice/notes'
    ])
    assert.deepEqual(buildWorktreeCliSelectors('folder:abc', null), ['folder:abc'])

    // Opaque UUID/id + workspacePath -> path:<workspacePath> FIRST, id:<uuid> fallback
    assert.deepEqual(buildWorktreeCliSelectors('abc-123', '/Users/alice/order-service'), [
      'path:/Users/alice/order-service',
      'id:abc-123'
    ])
    assert.deepEqual(buildWorktreeCliSelectors('abc-123', null), ['id:abc-123'])
    assert.deepEqual(buildWorktreeCliSelectors('abc-123', '   '), ['id:abc-123'])

    // Already-prefixed selectors keep their prefix and deduplicate identical path selectors
    assert.deepEqual(
      buildWorktreeCliSelectors('identity:wt2:local:xyz', '/fixtures/order-service'),
      ['identity:wt2:local:xyz']
    )
    assert.deepEqual(buildWorktreeCliSelectors('id:repo-1::/repos/a', '/repos/a'), [
      'id:repo-1::/repos/a',
      'path:/repos/a'
    ])
    assert.deepEqual(
      buildWorktreeCliSelectors('path:/Users/alice/order-service', '/Users/alice/order-service'),
      ['path:/Users/alice/order-service']
    )
  })

})

describe('orca CLI resolution and child env', () => {
  test('buildCliEnv clones env and strips ELECTRON_RUN_AS_NODE without mutating source', () => {
    const sourceEnv: NodeJS.ProcessEnv = {
      PATH: 'C:\\Windows\\System32',
      ELECTRON_RUN_AS_NODE: '1',
      electron_run_as_node: '1',
      ORCA_TEST_FLAG: 'keep-me'
    }

    const cleaned = buildCliEnv(sourceEnv)
    assert.equal('ELECTRON_RUN_AS_NODE' in cleaned, false)
    assert.equal('electron_run_as_node' in cleaned, false)
    assert.equal(cleaned.ELECTRON_RUN_AS_NODE, undefined)
    assert.equal(cleaned.PATH, 'C:\\Windows\\System32')
    assert.equal(cleaned.ORCA_TEST_FLAG, 'keep-me')
    // Original object remains untouched
    assert.equal(sourceEnv.ELECTRON_RUN_AS_NODE, '1')
  })

  test('resolveOrcaCli resolves Windows resources\\bin\\orca.exe across cwd, execPath, LOCALAPPDATA, PATH, and ORCA_CLI_COMMAND', () => {
    const appRoot = 'C:\\Users\\demo\\AppData\\Local\\Programs\\orca'
    const expectedBin = `${appRoot}\\resources\\bin\\orca.exe`

    // 1. Windows cwd is Electron app root containing Orca.exe + resources\bin\orca.exe
    const existingInCwd = new Set([
      `${appRoot}\\Orca.exe`,
      `${appRoot}\\orca.exe`,
      expectedBin
    ])
    assert.equal(
      resolveOrcaCli({
        platform: 'win32',
        cwd: appRoot,
        execPath: 'C:\\Other\\node.exe',
        env: { PATH: appRoot },
        existsSync: (p) => existingInCwd.has(p)
      }),
      expectedBin
    )

    // 2. Falls back to execPath dirname resources\bin\orca.exe when cwd does not have it
    const execAppRoot = 'D:\\Apps\\Orca'
    const execBin = `${execAppRoot}\\resources\\bin\\orca.exe`
    assert.equal(
      resolveOrcaCli({
        platform: 'win32',
        cwd: 'D:\\fixtures\\repo',
        execPath: `${execAppRoot}\\Orca.exe`,
        env: { PATH: '' },
        existsSync: (p) => p === execBin
      }),
      execBin
    )

    // 3. Falls back to LOCALAPPDATA\Programs\orca\resources\bin\orca.exe
    assert.equal(
      resolveOrcaCli({
        platform: 'win32',
        cwd: 'D:\\fixtures\\repo',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local', PATH: '' },
        existsSync: (p) => p === expectedBin
      }),
      expectedBin
    )

    // 4. Scans PATH and skips any app root whose Orca.exe sits next to resources\bin\orca.exe
    const pathAppRoot = 'E:\\Portable\\Orca'
    const pathAppRootNestedBin = `${pathAppRoot}\\resources\\bin\\orca.exe`
    const standaloneBin = 'E:\\Tools\\bin\\orca.exe'
    const pathFiles = new Set([
      `${pathAppRoot}\\orca.exe`,
      pathAppRootNestedBin,
      standaloneBin
    ])
    assert.equal(
      resolveOrcaCli({
        platform: 'win32',
        cwd: 'D:\\fixtures\\repo',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        env: { PATH: `${pathAppRoot};E:\\Tools\\bin` },
        existsSync: (p) => pathFiles.has(p)
      }),
      standaloneBin
    )

    // 4b. When PATH only has the app root (no standalone bin), still picks nested resources\bin\orca.exe (never app-root Orca.exe)
    assert.equal(
      resolveOrcaCli({
        platform: 'win32',
        cwd: 'D:\\fixtures\\repo',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        env: { PATH: `${pathAppRoot};C:\\Windows\\System32` },
        existsSync: (p) => p === `${pathAppRoot}\\orca.exe` || p === pathAppRootNestedBin
      }),
      pathAppRootNestedBin
    )

    // 5. ORCA_CLI_COMMAND takes priority (both path with spaces on disk and multi-token command)
    const spacedBin = 'C:\\Program Files\\Orca CLI\\orca.exe'
    assert.deepEqual(
      resolveOrcaCliInvocation({
        platform: 'win32',
        cwd: appRoot,
        env: { ORCA_CLI_COMMAND: spacedBin },
        existsSync: (p) => p === spacedBin || p === expectedBin
      }),
      { command: spacedBin, prefixArgs: [] }
    )
    assert.deepEqual(
      resolveOrcaCliInvocation({
        platform: 'win32',
        cwd: appRoot,
        env: { ORCA_CLI_COMMAND: 'node "C:\\tools\\fake orca.js" --mode test' },
        existsSync: () => false
      }),
      { command: 'node', prefixArgs: ['C:\\tools\\fake orca.js', '--mode', 'test'] }
    )

    // 6. Falls back to bare 'orca' if nothing exists
    assert.equal(
      resolveOrcaCli({
        platform: 'win32',
        cwd: 'D:\\fixtures\\repo',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        env: { PATH: 'C:\\Windows\\System32' },
        existsSync: () => false
      }),
      'orca'
    )
  })

  test('resolveOrcaCli resolves macOS and Linux candidate paths cleanly', () => {
    // macOS precedence: ORCA_CLI_COMMAND > /Applications/... > /usr/local/bin/orca > /opt/homebrew/bin/orca > 'orca'
    assert.equal(
      resolveOrcaCli({
        platform: 'darwin',
        env: {},
        existsSync: (p) => p === '/Applications/Orca.app/Contents/Resources/bin/orca'
      }),
      '/Applications/Orca.app/Contents/Resources/bin/orca'
    )
    assert.equal(
      resolveOrcaCli({
        platform: 'darwin',
        env: {},
        existsSync: (p) => p === '/usr/local/bin/orca' || p === '/opt/homebrew/bin/orca'
      }),
      '/usr/local/bin/orca'
    )
    assert.equal(
      resolveOrcaCli({
        platform: 'darwin',
        env: {},
        existsSync: (p) => p === '/opt/homebrew/bin/orca'
      }),
      '/opt/homebrew/bin/orca'
    )
    assert.equal(
      resolveOrcaCli({
        platform: 'darwin',
        env: {},
        existsSync: () => false
      }),
      'orca'
    )

    // Linux precedence: ORCA_CLI_COMMAND > dirname(execPath)/resources/bin/orca > 'orca'
    assert.equal(
      resolveOrcaCli({
        platform: 'linux',
        execPath: '/opt/orca/orca-desktop',
        env: {},
        existsSync: (p) => p === '/opt/orca/resources/bin/orca'
      }),
      '/opt/orca/resources/bin/orca'
    )
    assert.equal(
      resolveOrcaCli({
        platform: 'linux',
        execPath: '/usr/bin/node',
        env: { ORCA_CLI_COMMAND: '/custom/bin/orca' },
        existsSync: () => false
      }),
      '/custom/bin/orca'
    )
    assert.equal(
      resolveOrcaCli({
        platform: 'linux',
        execPath: '/usr/bin/node',
        env: {},
        existsSync: () => false
      }),
      'orca'
    )
  })

  test('worktree ps and agent launch --surface chat both pass resolved CLI path, safe cwd, and cleaned env without ELECTRON_RUN_AS_NODE', async () => {
    const appRoot = 'C:\\Users\\demo\\AppData\\Local\\Programs\\orca'
    const expectedBin = `${appRoot}\\resources\\bin\\orca.exe`
    const fakeTmpDir = 'C:\\Users\\demo\\AppData\\Local\\Temp'
    const localRepoDir = 'D:\\worktree\\order-service'

    const existingPaths = new Set([
      `${appRoot}\\Orca.exe`,
      expectedBin,
      localRepoDir
    ])

    const spawned: {
      file: string
      args: string[]
      options: OrcaCliExecFileOptions
    }[] = []

    const execOrcaCli = createOrcaCliExecutor({
      platform: 'win32',
      cwd: appRoot,
      execPath: `${appRoot}\\Orca.exe`,
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
        PATH: `${appRoot};C:\\Windows\\System32`,
        CUSTOM_FLAG: 'ok'
      },
      existsSync: (p) => existingPaths.has(p),
      tmpdir: () => fakeTmpDir,
      execFileImpl: (file, args, options, callback) => {
        spawned.push({ file, args: [...args], options })
        if (args[0] === 'worktree' && args[1] === 'ps') {
          callback(
            null,
            JSON.stringify({
              ok: true,
              result: {
                worktrees: [
                  {
                    worktreeId: 'ws-win-1',
                    path: localRepoDir,
                    branch: 'feature/win-fix',
                    agents: [
                      {
                        agentType: 'antigravity',
                        conversationName: 'Windows CLI 修复',
                        prompt: '排查模块未找到错误',
                        lastAssistantMessage: '已定位到 Orca.exe 与 ELECTRON_RUN_AS_NODE',
                        updatedAt: 1700001000000
                      }
                    ]
                  }
                ]
              }
            }),
            ''
          )
          return
        }
        callback(
          null,
          JSON.stringify({
            ok: true,
            result: {
              launch: {
                outcome: { kind: 'structured', handle: 'chat-win-1' },
                orcaSessionId: 'orca_session_id:win-1'
              }
            }
          }),
          ''
        )
      }
    })

    // 1. worktree ps conversation collection
    const targets: ContextRepoTarget[] = [
      {
        key: 'ws:ws-win-1',
        projectId: 'p-order',
        projectName: 'order-service',
        workspaceId: 'ws-win-1',
        path: localRepoDir,
        branch: 'feature/win-fix',
        checkedOut: true,
        hostId: 'local'
      }
    ]
    const convMap = await collectOrcaConversations(targets, { execOrcaCli })
    assert.equal(convMap.get('ws:ws-win-1')?.length, 1)

    // 2. agent launch --surface chat with no workspacePath (falls back to safe tmpdir, NOT Electron appRoot)
    const fakeHost = {
      has: () => true,
      call: (async () => ({ opened: true })) as Parameters<typeof launchAgentWithSurface>[1]['host']['call']
    }
    const chatResNoCwd = await launchAgentWithSurface(
      {
        workspaceId: 'ws-win-1',
        workspacePath: null,
        agent: 'antigravity',
        surface: 'chat',
        focus: true
      },
      { host: fakeHost, execOrcaCli }
    )
    assert.equal(chatResNoCwd.surface, 'chat')
    assert.equal(chatResNoCwd.sessionId, 'orca_session_id:win-1')

    // 3. agent launch --surface chat with local existing workspacePath uses that workspacePath as cwd
    await launchAgentWithSurface(
      {
        workspaceId: 'ws-win-1',
        workspacePath: localRepoDir,
        agent: 'antigravity',
        surface: 'chat',
        focus: false
      },
      { host: fakeHost, execOrcaCli }
    )

    // 4. resolveSafeCliCwd refuses Electron appRoot even if passed explicitly
    assert.equal(
      resolveSafeCliCwd(appRoot, {
        platform: 'win32',
        existsSync: (p) => existingPaths.has(p),
        tmpdir: () => fakeTmpDir
      }),
      fakeTmpDir
    )

    assert.equal(spawned.length, 3)

    // Verify worktree ps call
    assert.equal(spawned[0].file, expectedBin)
    assert.equal(spawned[0].args[0], 'worktree')
    assert.equal(spawned[0].args[1], 'ps')
    assert.equal(spawned[0].options.cwd, fakeTmpDir)
    assert.notEqual(spawned[0].options.cwd, appRoot)
    assert.equal('ELECTRON_RUN_AS_NODE' in spawned[0].options.env, false)
    assert.equal(spawned[0].options.env.CUSTOM_FLAG, 'ok')

    // Verify agent launch --surface chat (without workspacePath)
    assert.equal(spawned[1].file, expectedBin)
    assert.equal(spawned[1].args[0], 'agent')
    assert.equal(spawned[1].args[1], 'launch')
    assert.equal(spawned[1].args[spawned[1].args.indexOf('--surface') + 1], 'chat')
    assert.equal(spawned[1].options.cwd, fakeTmpDir)
    assert.notEqual(spawned[1].options.cwd, appRoot)
    assert.equal('ELECTRON_RUN_AS_NODE' in spawned[1].options.env, false)
    assert.equal(spawned[1].options.env.CUSTOM_FLAG, 'ok')

    // Verify agent launch --surface chat (with existing local workspacePath)
    assert.equal(spawned[2].file, expectedBin)
    assert.equal(spawned[2].options.cwd, localRepoDir)
    assert.equal('ELECTRON_RUN_AS_NODE' in spawned[2].options.env, false)
  })
})
