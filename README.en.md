# Issue Investigation for Orca

[中文](README.md) · [Community directory](https://www.onorca.dev/plugins/maxichao/orca-issue-investigation)

![Issue Investigation](assets/cover.png)

Track each issue in its own Git worktree with an agent session, findings and next steps. Search by title or project and switch between active and archived cases. The panel is in Chinese.

## Install

Use Orca 1.4.300 or later with Git, the Orca CLI and an installed agent.

```sh
orca plugin install maxichao/orca-issue-investigation@v0.1.6
```

Review the source, version and permissions before following Orca’s approval prompt. Plugin ID `issue-investigation` has its own storage and imports no records from other plugins.

## Browse both sources

On macOS the panel defaults to **全部** (All). Source badges distinguish local and Windows cases. Select **Mac** or **Windows** to scope the active list, archive and title or project search. Cases stay on their original host.

Reading Windows cases requires a paired desktop with a matching SSH alias, a verified host key, non-interactive authentication, PowerShell 7 and the existing read-only V2 reader. With multiple environments, enter the exact paired name in the Windows creation form and refresh the board. The trusted worker uses macOS SSH to run the existing `read-investigations.ps1` under `%APPDATA%\orca\plugins-data\local.issue-investigation`, falling back to the same file under `maxichao.issue-investigation` if absent. Only use a trusted reader that selects the enabled plugin and returns `issue-investigation.readonly.v1` with `interfaceVersion: 2`. The plugin never deploys the reader or writes to the Windows case store.

Select a Windows title for its read-only summary. **查看原对话** verifies the original session, agent and project before reading recent messages. **在 Windows 打开原工作区** asks the desktop to open that workspace and identifies the chat tab to select. If the reader fails, local records remain available. Select **重试读取 Windows** after reconnecting.

Paired requests with a bound chat also appear under Windows, once per session. Requests without a chat remain in the paired form. Browsing records never starts or resends a request.

## Workflow

Choose ＋ 发起排查 to expand the form. Choose 收起 at the top to collapse the form and keep your draft for this session. Choose 取消创建 to discard it. Creating a case closes the form and shows the new record. If creation fails, the form keeps your entries for retry.

1. Search by name or path in the project dropdown (排查项目) and select a local Git project. Enter a title, choose an agent and select Chat or CLI. Check your local `master` first. The plugin requires that branch and pins its commit when creating a dedicated `investigation/` worktree. It skips project setup.
2. Optionally enter an accessible Bot name without the prefix (1–64 letters, digits, dots, hyphens or underscores) and a question. This selects Chat and asks the agent to forward only the question. Leave the question blank to skip.
3. Return to the session, record findings or request a Git and conversation summary. Completed Chat answers are collected automatically. Retry failed knowledge collection from the panel. Record CLI results manually. The read-only instruction is a prompt and does not restrict agent permissions.
4. Save work before confirming completion. The plugin attempts to close the bound terminal, clean temporary context, remove the dedicated worktree when safe and archive the case. Dirty or shared worktrees are preserved. Check warnings because Chat may still be running.

If worktree creation fails, the panel shows the error from the Orca CLI. If the worktree was created but the agent failed to start, choose 重试启动智能体 (Retry agent launch) to reuse the original worktree. Starting with v0.1.1, the plugin also recognizes workspace identifiers from older records and distinguishes the original worktree from a replacement at the same path.

| Active cases | Archive details |
| --- | --- |
| ![Active](assets/panel-overview.png) | ![Archive](assets/panel-grouping.png) |

Offline renders of real components with fictional data.

## Permissions and privacy

The trusted worker runs with your OS account’s access and invokes Git and the Orca CLI. Install only versions you trust.

- `workspace:read`, `workspace:write`, `workspace:create` cover project paths, branch status, opening and creating worktrees.
- `agent:read`, `agent:launch`, `terminal:send` cover agent activity, launches, session navigation and closing the bound terminal.
- `terminal:read` lets the plugin read the launch receipt from its temporary Windows PowerShell window.
- `storage:own` keeps records, workspace and session identifiers, answers, Bot name and preferences. Previewing context can leave Markdown containing paths, Git data and conversations in the system temporary directory. Treat it as sensitive.

The plugin has no telemetry. Agents may send prompts, project content and findings to their providers. Bots have their own data policies. Actual forwarding depends on agent behavior. Keep credentials and unauthorized data out of prompts and verify external answers.

## Paired Windows investigations

Open the investigation form and select **配对 Windows**. With multiple paired Windows hosts, enter the exact Orca environment name and refresh the connection. Choose a project, starting branch and installed agent on that host. The worker creates a dedicated worktree with setup skipped. Local investigations continue to use the local master branch.

Orca 1.4.326 refuses direct paired Antigravity chat launches. A temporary PowerShell window in the new worktree runs Windows Orca's local `agent launch --surface chat` to create a blank chat. The worker checks the workspace, agent and native chat before sending the issue via paired `agent send`. **查看原对话** shows messages from the latest 100 entries. **在 Windows 打开原工作区** asks Windows to open the original workspace so you can select the named chat tab.

The worker saves each request before creation. Only a confirmed refusal before creation permits one manual retry. A timeout or partial receipt keeps the request locked. Inspect the named branch on the selected host before taking further action.

Older versions did not record refusal reasons. On macOS, a legacy retry requires an independently verified refusal digest in the private file `~/.local/state/orca-issue-investigation/verified-refusal-v1` matching the original request and pairing. A missing branch or session alone does not establish a refusal.

## Development

Orca loads TypeScript directly. Tests use a mock host and temporary Git repositories.

```sh
npm ci
orca plugin types .
npm run typecheck
orca plugin validate .
orca plugin test .
orca plugin check .
```

[MIT](LICENSE) © 2026 maxichao
