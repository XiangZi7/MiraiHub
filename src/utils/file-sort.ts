import type { SshRemoteFile } from '@/types/ssh'

export interface FileSort {
  key: 'name' | 'size' | 'modified'
  direction: 'ascending' | 'descending'
}

export const defaultFileSort: FileSort = { key: 'name', direction: 'ascending' }
const collator = new Intl.Collator()

/** 双栏按所选列排序，目录始终在文件之前，同值按名称排列。 */
export function sortFileEntries(
  entries: readonly SshRemoteFile[],
  sort: FileSort
): SshRemoteFile[] {
  const direction = sort.direction === 'ascending' ? 1 : -1
  return entries.slice().sort((left, right) => {
    const directories =
      Number(right.kind === 'directory') - Number(left.kind === 'directory')
    if (directories) return directories
    const byName = collator.compare(left.name, right.name)
    if (sort.key === 'name') return byName * direction
    if (sort.key === 'size')
      return left.kind === 'directory'
        ? byName
        : (left.size - right.size) * direction || byName
    return (
      ((left.modifiedAt ?? 0) - (right.modifiedAt ?? 0)) * direction || byName
    )
  })
}
