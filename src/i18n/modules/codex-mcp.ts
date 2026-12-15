/** 设置窗口的入站授权与应用内 AI 使用的外部 MCP 工具分开说明。 */
export const en: Record<string, string> = {
  'Codex MCP': 'Codex MCP',
  '管理 Codex 对 SSH 文件和数据库表的访问权限。':
    'Manage Codex access to SSH files and database tables.',
  会话授权: 'Session access',
  '已授权 {count} 个目标': 'Active targets: {count}',
  全部停用: 'Disable all',
  '仅开放勾选的操作。断开连接或重启 MiraiHub 后，需要重新授权并复制新配置。':
    'Only checked actions are allowed. After disconnecting or restarting MiraiHub, grant access again and copy the new configuration.',
  '请在 MiraiHub 桌面应用中管理 Codex 授权。':
    'Manage Codex access in the MiraiHub desktop app.',
  无法读取会话和授权: 'Could not load sessions and grants',
  'SSH 文件': 'SSH files',
  数据库表: 'Database table',
  授权类型: 'Target type',
  'SSH 会话': 'SSH session',
  数据库会话: 'Database session',
  选择在线会话: 'Select a connected session',
  '请先在主窗口连接 SSH 服务器，然后刷新。':
    'Connect to an SSH server in the main window, then refresh.',
  '请先在主窗口连接并打开数据库，然后刷新。':
    'Open a database connection in the main window, then refresh.',
  远端目录: 'Remote directory',
  文件范围: 'File access',
  全部路径: 'All paths',
  仅指定目录: 'One directory',
  '覆盖此 SSH 账号可访问的普通文件，可能包含敏感配置。/proc、/sys 和 /dev 除外。':
    'Access includes regular files available to this SSH account, potentially including sensitive configuration. Paths under /proc, /sys and /dev are excluded.',
  '请输入子目录的绝对路径，不能位于 /proc、/sys 或 /dev 下。':
    'Enter an absolute subdirectory path outside /proc, /sys and /dev.',
  '需 Linux 和 Python 3.7+。仅支持 256 KiB 以内的 UTF-8 文本，不支持符号链接和硬链接。':
    'Requires Linux and Python 3.7+ on the server. UTF-8 text files up to 256 KiB only. Symbolic and hard links are excluded.',
  选择数据表: 'Select a table',
  '修改和删除数据行需要表有主键。':
    'Updating or deleting rows requires a primary key.',
  '此连接为只读，只能授权查询。':
    'This connection is read-only. Only queries can be granted.',
  '此目标已授权，请在下方修改权限。':
    'This target already has access. Change its permissions below.',
  允许的操作: 'Allowed operations',
  读取文件: 'Read files',
  修改文件: 'Edit files',
  删除文件: 'Delete files',
  查询行: 'Read rows',
  修改行: 'Update rows',
  开通授权: 'Grant access',
  保存权限: 'Save permissions',
  已授权目标: 'Active grants',
  复制配置: 'Copy config',
  复制提示词: 'Copy prompt',
  '配置含访问令牌，仅用于本机配置文件':
    'Contains an access token. Use only in your local config file.',
  '复制不含令牌的提示词，粘贴到 Codex 后补充任务':
    'Copy a prompt without a token, then add your task in Codex.',
  '请只使用 MiraiHub 的 MCP 服务 {server}（已授权{actions}）。请帮我':
    'Use only the MiraiHub MCP server {server} (allowed actions include {actions}). Please ',
  '提示词已复制，粘贴到 Codex 后补充具体任务':
    'Prompt copied. Paste it into Codex and add your task.',
  撤销授权: 'Revoke',
  '将配置添加到 ~/.codex/config.toml 并重新加载 MCP。配置含令牌，聊天时请用「复制提示词」。':
    'Add the config to ~/.codex/config.toml and reload MCP. It contains a token. Use “Copy prompt” for chat.',
  '修改权限会同步影响已复制的配置。撤销或停用只阻止新操作，已发出的请求不会回滚。':
    'Permission changes also apply to copied configurations. Revoking or disabling access blocks new operations. Requests already sent are not rolled back.',
  已开通授权: 'Access granted',
  权限已更新: 'Permissions updated',
  授权已撤销: 'Access revoked',
  '已停用 Codex MCP': 'Codex MCP disabled',
  'Codex 配置已复制': 'Codex configuration copied',
  'MCP 授权已失效，请重新选择目标':
    'This MCP grant has expired. Select the target again.',
  '请至少选择一项 MCP 权限': 'Select at least one MCP permission.',
  '无法生成 MCP 访问令牌': 'Could not generate the MCP access token.',
  '无法启动本机 MCP 服务': 'Could not start the local MCP server.',
  '请在设置窗口管理 Codex MCP': 'Manage Codex MCP in the Settings window.',
  数据库会话已关闭或已切换数据库:
    'The session ended or its active database changed.',
  '数据库连接为只读，无法授权写入':
    'This connection is read-only. Write access is unavailable.',
  请选择当前数据库中的普通表: 'Choose a regular table in the active database.',
  更新或删除需要表具有主键: 'Updates and deletions require a primary key.',
  '仅支持可回滚事务的 MySQL 数据表写入':
    'MySQL writes require a table engine with transaction support.',
  '数据库操作失败，请检查连接和表权限':
    'Database operation failed. Check your connection and table permissions.',
  数据库操作参数无效: 'Invalid database operation arguments.',
  必须提供完整且非空的主键: 'Provide the complete, non-null primary key.',
  '结果过大，请减少读取行数或缩小筛选范围':
    'The result is too large. Reduce the limit or narrow the filter.',
  '请指定 SSH 绝对路径，不能授权 /proc、/sys 或 /dev':
    'Use an absolute SSH path outside /proc, /sys and /dev.',
  '仅支持不超过 256 KiB 的 UTF-8 文本':
    'Only UTF-8 text up to 256 KiB is supported.',
  'SSH 文件工具参数无效，请使用授权范围内的路径':
    'Invalid SSH file arguments. Use a path within the grant.',
  已开启: 'Enabled',
  未开启: 'Off',
  仅部分目录: 'Some folders',
  '该账号能访问的文本文件可能含密钥，SSH 断开后授权失效。':
    'Text files accessible to this account may contain secrets. Access expires when SSH disconnects.',
  '将配置写入 {path} 后重新加载 MCP。':
    'Add the config to {path} and reload MCP.',
  '配置含令牌，聊天时请用「复制提示词」。':
    'The config contains a token. Use “Copy prompt” for chat.',
  '单独授权的目录仍然有效，可在设置中管理。':
    'Separate folder grants remain active. Manage them in Settings.',
  'SSH 文件操作未完成，请检查会话、目录权限、文件类型及远端 Python 3 环境':
    'File operation failed. Check the SSH session, directory permissions, file type and remote Python 3 installation.',
}
