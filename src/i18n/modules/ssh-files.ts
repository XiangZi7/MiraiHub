/** ssh-files 相关文案。中文原文即消息 ID，zh-CN 目录自动按 en 的键生成同名条目。 */
export const en: Record<string, string> = {
  'Tab 补齐 · Enter 打开': 'Tab to complete · Enter to open',
  输入本地目录路径: 'Enter a local directory path',
  松开即可复制: 'Drop to copy',
  '已复制 {copied} 项，{failed} 项失败':
    'Copied {copied} items, {failed} failed',
  修改权限: 'Change permissions',
  修改权限失败: 'Failed to change permissions',
  '已修改 {count} 个项目的权限': 'Changed permissions of {count} item(s)',
  所有者: 'Owner',
  用户组: 'Group',
  其他用户: 'Others',
  '读取 (r)': 'Read (r)',
  '写入 (w)': 'Write (w)',
  '执行 (x)': 'Execute (x)',
  八进制权限: 'Octal mode',
  递归应用到子项: 'Apply recursively to children',
  '目录内所有文件和子目录都会设为相同权限，不跟随符号链接。':
    'All files and subdirectories inside will get the same mode. Symbolic links are not followed.',
  应用权限: 'Apply',
  '请输入 3 到 4 位八进制权限，例如 644 或 0755':
    'Enter a 3 or 4 digit octal mode, such as 644 or 0755',
  '确定删除目录“{value0}”吗？目录中的所有文件和子目录都会被递归删除，此操作无法撤销。':
    'Delete the directory "{value0}"? All files and subdirectories inside will be deleted recursively. This cannot be undone.',
  '确定删除选中的 {count} 个项目吗？其中的目录会连同全部内容递归删除，此操作无法撤销。':
    'Delete the {count} selected items? Directories will be deleted recursively with all their contents. This cannot be undone.',
  '远端文件已被修改。覆盖保存会丢弃远端的改动，重新加载会丢弃本地草稿。':
    'The remote file has been modified. Overwriting discards the remote changes; reloading discards your local draft.',
  覆盖保存: 'Overwrite',
  重新加载: 'Reload',
  '已添加到 AI 助手': 'Added to the AI assistant',
  '已发送到主窗口的 AI 助手': 'Sent to the AI assistant in the main window',
  '发送选中内容给 AI 助手，未选中时发送整个文件':
    'Send the selection to the AI assistant, or the whole file if nothing is selected',
  '（内容过长已截断，仅包含前 {value0} 个字符，共 {value1} 个字符）':
    '(Content truncated: only the first {value0} of {value1} characters are included)',
  本地不支持该文件名: 'This file name is not supported on the local system',
  下载失败: 'Download failed',
  '已跳过 {count} 个下载项目': 'Skipped {count} download item(s)',
  远程回收站: 'Remote trash',
  '将回收站中的项目恢复到删除前的位置。':
    'Restore items from the trash to their original locations.',
  回收站设置: 'Trash settings',
  删除时移入回收站: 'Move to trash on delete',
  仅手动移入回收站: 'Move to trash manually',
  '启用后，普通删除可从回收站恢复。':
    'When enabled, items deleted normally can be restored from the trash.',
  回收站目录: 'Trash directory',
  留空使用默认位置: 'Leave blank for the default location',
  '请输入非根目录的远端绝对路径，或留空使用默认位置。':
    'Enter an absolute remote path other than the root directory, or leave it blank for the default.',
  '留空使用默认位置。修改目录不会迁移已有项目，切回原目录即可查看。':
    'Leave blank for the default location. Items stay in their previous trash directory. Switch back to that directory to view them.',
  读取远程回收站失败: 'Could not load the remote trash',
  '正在读取远程回收站…': 'Loading remote trash…',
  回收站暂不可用: 'Trash is currently unavailable',
  回收站为空: 'Trash is empty',
  '删除时间 {value0}': 'Deleted {value0}',
  '原位置已有同名项目，移开后可重试。':
    'An item already exists at the original location. Move it aside and try again.',
  '恢复 {value0}': 'Restore {value0}',
  '正在恢复 {done} / {total} 项': 'Restoring {done} of {total} items',
  恢复所选: 'Restore selected',
  '已恢复 {count} 个回收站项目': 'Restored {count} items from the trash',
  恢复回收站项目失败: 'Could not restore trash items',
  连接原服务器后可继续传输:
    'Reconnect to the original server to continue the transfer',
  '传输已中断，等待手动继续': 'Transfer interrupted. Resume when ready.',
}
