import type { LocalFileEntry, SyncScan } from '@/api/workspace-files'
export type SyncDirection = 'upload' | 'download'
export interface SyncDifference {
  path: string
  local?: LocalFileEntry
  remote?: LocalFileEntry
  directory: boolean
  conflict: boolean
  reason: 'missing' | 'changed' | 'targetOnly' | 'typeConflict' | 'caseConflict'
}

/** 将根内相对路径拆成全部祖先，供目标类型和快照检查复用。 */
function ancestors(path: string): string[] {
  const parts = path.split('/').slice(0, -1)
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'))
}

/** 根据较强的内容校验结果或大小与修改时间判断同名文件是否相同。 */
function sameContent(left: LocalFileEntry, right: LocalFileEntry): boolean {
  if (left.size !== right.size) return false
  if (left.sha256 && right.sha256) return left.sha256 === right.sha256
  return Math.abs(left.modifiedAt - right.modifiedAt) < 2000
}

/** 生成双端差异，只允许复制源侧新增和变化的项目，保留仅在目标端的项目。 */
export function directoryDifferences(
  scan: SyncScan,
  direction: SyncDirection
): SyncDifference[] {
  const [source, target] =
    direction === 'upload'
      ? [scan.local, scan.remote]
      : [scan.remote, scan.local]
  const insensitive = direction === 'download' && scan.localCaseInsensitive
  const key = (path: string) => (insensitive ? path.toLowerCase() : path)
  const targets = new Map(target.map(item => [key(item.path), item]))
  const sourceCounts = new Map<string, number>()
  for (const item of source) {
    const path = key(item.path)
    sourceCounts.set(path, (sourceCounts.get(path) ?? 0) + 1)
  }
  const rows: SyncDifference[] = []
  for (const item of source) {
    if (item.included === false) continue
    const previous = targets.get(key(item.path))
    const parents = ancestors(item.path)
    const caseConflict =
      insensitive &&
      [item.path, ...parents].some(path => {
        const existing = targets.get(key(path))
        return (
          (sourceCounts.get(key(path)) ?? 0) > 1 ||
          (existing && existing.path !== path)
        )
      })
    const typeConflict =
      (previous && previous.directory !== item.directory) ||
      parents.some(path => targets.get(key(path))?.directory === false)
    if (
      !caseConflict &&
      !typeConflict &&
      previous &&
      (item.directory || sameContent(item, previous))
    )
      continue
    rows.push({
      path: item.path,
      local: direction === 'upload' ? item : previous,
      remote: direction === 'upload' ? previous : item,
      directory: item.directory,
      conflict: Boolean(caseConflict || typeConflict),
      reason: caseConflict
        ? 'caseConflict'
        : typeConflict
          ? 'typeConflict'
          : previous
            ? 'changed'
            : 'missing',
    })
  }
  for (const item of target) {
    if (item.included === false || sourceCounts.has(key(item.path))) continue
    rows.push({
      path: item.path,
      local: direction === 'download' ? item : undefined,
      remote: direction === 'upload' ? item : undefined,
      directory: item.directory,
      conflict: false,
      reason: 'targetOnly',
    })
  }
  return rows
}

/** 只有无冲突的源侧新增或变化可以进入传输批次。 */
export function canSyncDifference(row: SyncDifference): boolean {
  return row.reason === 'missing' || row.reason === 'changed'
}

/** 提交前核对根目录及每个已选项目和父级；无关项目变化不阻断本次提交。 */
export function selectedSyncPathsUnchanged(
  before: SyncScan,
  after: SyncScan,
  selected: readonly string[],
  direction: SyncDirection,
  preparedParents: ReadonlySet<string> = new Set()
): boolean {
  if (
    before.localRoot !== after.localRoot ||
    before.remoteRoot !== after.remoteRoot
  )
    return false
  const fresh = new Map(
    directoryDifferences(after, direction).map(row => [row.path, row])
  )
  const changed = new Map(
    directoryDifferences(before, direction).map(row => [row.path, row])
  )
  for (const path of selected) {
    const beforeRow = changed.get(path)
    const afterRow = fresh.get(path)
    if (
      !beforeRow ||
      !afterRow ||
      !canSyncDifference(afterRow) ||
      afterRow.reason !== beforeRow.reason
    )
      return false
  }
  for (const side of ['local', 'remote'] as const) {
    const original = new Map(before[side].map(item => [item.path, item]))
    const current = new Map(after[side].map(item => [item.path, item]))
    for (const path of selected) {
      const left = original.get(path)
      const right = current.get(path)
      if (
        left?.directory !== right?.directory ||
        left?.size !== right?.size ||
        left?.modifiedAt !== right?.modifiedAt ||
        left?.sha256 !== right?.sha256
      )
        return false
      const targetSide = direction === 'upload' ? 'remote' : 'local'
      if (
        ancestors(path).some(parent => {
          const previous = original.get(parent)
          const next = current.get(parent)
          if (previous?.directory === next?.directory) return false
          return !(
            side === targetSide &&
            !previous &&
            next?.directory &&
            preparedParents.has(parent)
          )
        })
      )
        return false
    }
  }
  return true
}

/** 拼接已经通过原生校验的根内相对路径，保留 Windows 扩展路径使用的反斜杠。 */
export function syncItemPath(root: string, path: string): string {
  const separator = root.includes('\\') && !root.startsWith('/') ? '\\' : '/'
  return `${root.replace(/[\\/]+$/u, '')}${separator}${path.split('/').join(separator)}`
}
