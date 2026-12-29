# 问题排查工作台

[English](README.en.md) · [社区目录](https://www.onorca.dev/plugins/maxichao/orca-issue-investigation)

![问题排查工作台](assets/cover.png)

每个问题都有独立的 Git 工作区、智能体会话和排查记录。按项目或标题搜索，切换「当前排查」和「已归档」，随时查看发现和下一步。

## 安装

需要 Orca 1.4.300+、本机 Git、可用的 Orca CLI 和已安装的智能体。面板语言为中文。

```sh
orca plugin install maxichao/orca-issue-investigation@v0.1.6
```

核对来源、版本和权限，信任代码后按 Orca 提示批准。插件 ID 为 `issue-investigation`，使用独立存储，不导入其他插件的历史。

## 查看全部记录

在 Mac 上打开工作台，默认「全部」同时显示本机和配对 Windows 的排查。每条记录标注来源。选择「Mac」或「Windows」后，当前排查、已归档和标题或项目搜索都仅作用于选中的来源。切换来源不会移动或复制记录。

Windows 本机记录通过已有的只读 V2 接口加载。需要已配对的 Windows 桌面、同名且已验证主机密钥的 SSH 别名、非交互式认证和 Windows PowerShell 7（`pwsh.exe`）。多台主机时，在「发起排查 → 配对 Windows」填写配对环境全名，回到列表刷新。可信 Worker 使用 Mac 系统 SSH 调用 Windows 上已部署的 `%APPDATA%\orca\plugins-data\local.issue-investigation\read-investigations.ps1`，原入口不存在时使用 `maxichao.issue-investigation` 目录下的同名脚本。请核对脚本来源。该脚本应按启用的插件选择存储，返回 `issue-investigation.readonly.v1` 契约的 `interfaceVersion: 2`。插件不会部署脚本或修改远端存储。

点击 Windows 标题查看只读摘要。选择「查看原对话」会重新核对配对、会话、智能体与项目，再读取最近的消息。可按需点击「在 Windows 打开原工作区」，按提示选择原聊天标签。若 Windows 断开或校验失败，本机仍可使用。恢复连接后点「重试读取 Windows」。

已在 Mac 发起且绑定聊天的 Windows 请求也会列入 Windows 来源，同一聊天仅显示一次。尚未建立聊天的请求保留在配对表单中。打开列表或详情不会发起或重发排查。

## 在配对 Windows 主机上排查

打开「发起排查」，将「执行主机」切换为「配对 Windows」。选择项目、搜索起始分支、选择 Windows 已安装的智能体并填写标题。提交会把标题作为只读排查任务发给该 Windows 主机。重开面板后再次选择「配对 Windows」，即可查看保存的记录。点击「读取远端状态与结果」获取该会话的最新答复。

有多台 Windows 主机时，请输入配对环境全名并刷新连接。插件核对主机身份和已就绪的 Git 项目，在独立的 `investigation/` 分支创建工作区，跳过 setup。配对身份或版本变化时，插件会停止操作，保留原记录。

在 Orca 1.4.326 上，配对 CLI 直接启动 Antigravity 聊天会被拒绝。插件在新工作区中用临时 PowerShell 窗口调用 Windows 本机 `orca.exe agent launch --surface chat`。窗口只处理空白聊天的启动与回执。确认工作区、智能体和原生会话后，插件通过配对的 `agent send` 投递问题。选择「查看原对话」可只读查看最近 100 条记录中的消息。选择「在 Windows 打开原工作区」后，按提示选择聊天标签。

提交前插件先保存请求。同一安装、项目、分支和标题再次提交会返回原记录。只有确认创建前被拒绝，才可手动按原请求重试一次。超时或回执不完整时请核对原工作区，插件不会自动补发。

旧版没有保存拒绝原因。Mac 仅在本机私有文件 `~/.local/state/orca-issue-investigation/verified-refusal-v1` 中有独立核实的拒绝证明，且请求与配对身份完整匹配时，才提供旧记录的重试入口。请勿根据空会话或缺失的分支自行生成证明。

## 使用

点击「＋ 发起排查」展开表单。点击表单顶部的「收起」可保留草稿，再次展开即可继续填写。「取消创建」会清空本次草稿。创建成功后表单自动收起并显示新记录。创建失败时可在原表单修改或重试。

1. 在「排查项目」下拉框中按名称或路径搜索并选中本机 Git 项目，填写问题标题，选择智能体和 Chat 或 CLI。请先确认本地 `master` 是所需基线。发起排查时，工作台会从该提交创建 `investigation/` 分支和专属 Worktree，跳过 setup。缺少本地 `master` 时会停止。
2. 知识库可选。需要查询时填写可访问的 Bot 名称（不含前缀，支持字母、数字、点、横线和下划线，最多 64 字符）和问题。工作台会选择 Chat，并请智能体仅转发该问题。留空问题即可跳过。
3. 返回绑定会话，手动记录发现或按需读取 Git 与会话摘要。Chat 完成后自动收取最终答复，知识库收取失败可重试。CLI 结果需手动记录。只读诊断是提示词约定，智能体仍受其自身权限控制。
4. 结束前保存工作。确认结束会尝试关闭绑定终端、清理临时摘要、移除安全可清理的专属工作区并归档。脏工作区或共享工作区会保留。Chat 可能仍在运行，请检查提示。

如果创建工作区失败，工作台会显示 Orca CLI 返回的错误。若工作区已创建、智能体启动失败，点击「重试启动智能体」即可复用原工作区。自 v0.1.1 起，工作台也能识别旧记录中的工作区标识，避免把同一路径下新建的工作区当成原工作区。

| 当前排查 | 归档详情 |
| --- | --- |
| ![当前](assets/panel-overview.png) | ![归档](assets/panel-grouping.png) |

截图来自真实组件的离线渲染，仅使用虚构数据。

## 权限与隐私

可信 Worker 以本机用户权限运行，可调用 Git 和 Orca CLI。仅安装你信任的版本。

- `workspace:read`、`workspace:write`、`workspace:create` 用于列出、打开和建立工作区，读取路径和分支状态。
- `agent:read`、`agent:launch`、`terminal:send` 用于跟踪和启动智能体、定位会话及关闭绑定终端。
- `terminal:read` 用于读取插件在 Windows 新建的临时启动窗口中的 Orca 回执。
- `storage:own` 保存记录、工作区和会话标识、收取结果、Bot 名称与偏好。预览可能在系统临时目录留下含路径、Git 和会话内容的 Markdown。请按敏感资料管理。

插件没有遥测。智能体可能将提示词、项目内容、排查发现发送至其服务商，Bot 另受其自身数据政策约束。发送范围取决于智能体行为。请勿输入密钥或未经授权的资料。核对外部答复后再采取行动。

## 开发验证

Orca 直接加载 TypeScript，无需打包。测试使用模拟宿主和临时 Git 仓库。

```sh
npm ci
orca plugin types .
npm run typecheck
orca plugin validate .
orca plugin test .
orca plugin check .
```

[MIT](LICENSE) © 2026 maxichao
