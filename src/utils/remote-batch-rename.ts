import type { SshDirectoryListing, SshRemoteFile } from '@/types/ssh'

export type RemoteBatchRenameRule =
  | { mode: 'affixes'; prefix: string; suffix: string }
  | { mode: 'replace'; find: string; replacement: string }
  | { mode: 'number'; prefix: string; start: number; digits: number }

type RenameIssue =
  'sourceChanged' | 'invalidName' | 'duplicate' | 'occupied' | 'overlap'
type RuleIssue = 'emptyFind' | 'invalidNumber'

interface RenameRow {
  source: SshRemoteFile
  nextName: string
  destination: string
  changed: boolean
  issue?: RenameIssue
}

interface RenamePreview {
  rows: RenameRow[]
  ruleIssue?: RuleIssue
  ready: boolean
}

type RenameOutcome =
  | { path: string; status: 'completed' }
  | { path: string; status: 'failed'; error: unknown }

export type RemoteBatchRenameResult =
  | { status: 'stale'; listing: SshDirectoryListing }
  | { status: 'cancelled' }
  | { status: 'finished'; outcomes: RenameOutcome[] }

/** 分离普通项目的最后一个扩展名；目录和只有前导点的隐藏文件保留完整名称。 */
function splitName(file: SshRemoteFile): [string, string] {
  const point = file.kind === 'directory' ? -1 : file.name.lastIndexOf('.')
  return point > 0
    ? [file.name.slice(0, point), file.name.slice(point)]
    : [file.name, '']
}

/** 只接受可精确递增且可显示的编号，以及非空的字面查找内容。 */
function invalidRule(
  rule: RemoteBatchRenameRule,
  count: number
): RuleIssue | undefined {
  if (rule.mode === 'replace' && !rule.find) return 'emptyFind'
  if (
    rule.mode === 'number' &&
    (!Number.isSafeInteger(rule.start) ||
      rule.start < 0 ||
      !Number.isSafeInteger(rule.start + Math.max(0, count - 1)) ||
      !Number.isInteger(rule.digits) ||
      rule.digits < 1 ||
      rule.digits > 9)
  )
    return 'invalidNumber'
}

/** 根据打开窗口时的文件顺序生成名称，并保留原有扩展名。 */
function targetName(
  file: SshRemoteFile,
  index: number,
  rule: RemoteBatchRenameRule
): string {
  const [base, extension] = splitName(file)
  if (rule.mode === 'affixes')
    return `${rule.prefix}${base}${rule.suffix}${extension}`
  if (rule.mode === 'replace')
    return `${base.split(rule.find).join(rule.replacement)}${extension}`
  const number = String(rule.start + index).padStart(rule.digits, '0')
  return `${rule.prefix || `${base}-`}${number}${extension}`
}

/** 检查目录快照里的项目仍与打开窗口时一致，包括符号链接目标。 */
function sameSource(expected: SshRemoteFile, actual?: SshRemoteFile): boolean {
  return Boolean(
    actual &&
    actual.path === expected.path &&
    actual.kind === expected.kind &&
    actual.size === expected.size &&
    actual.modifiedAt === expected.modifiedAt &&
    actual.linkTarget === expected.linkTarget
  )
}

/** 预览应用到单目录的全部变更，依据完整列表检查目标冲突，交叉占用一律在写入前阻止。 */
export function planRemoteBatchRename(
  directory: string,
  files: readonly SshRemoteFile[],
  entries: readonly SshRemoteFile[],
  rule: RemoteBatchRenameRule
): RenamePreview {
  const ruleIssue = invalidRule(rule, files.length)
  const directoryPrefix = `${directory.replace(/\/+$/u, '')}/`
  const selectedPaths = new Set(files.map(file => file.path))
  const existing = new Map(entries.map(entry => [entry.name, entry]))
  const destinationCounts = new Map<string, number>()
  const draft = files.map((source, index) => {
    const nextName = ruleIssue ? source.name : targetName(source, index, rule)
    const destination = `${directoryPrefix}${nextName}`
    destinationCounts.set(nextName, (destinationCounts.get(nextName) ?? 0) + 1)
    return { source, nextName, destination, changed: nextName !== source.name }
  })
  const rows = draft.map((row): RenameRow => {
    const original = existing.get(row.source.name)
    const occupied = existing.get(row.nextName)
    let issue: RenameIssue | undefined
    if (
      row.source.path !== `${directoryPrefix}${row.source.name}` ||
      !sameSource(row.source, original)
    )
      issue = 'sourceChanged'
    else if (
      row.changed &&
      (!row.nextName.trim() ||
        row.nextName === '.' ||
        row.nextName === '..' ||
        /[\\/\p{Cc}]/u.test(row.nextName))
    )
      issue = 'invalidName'
    else if ((destinationCounts.get(row.nextName) ?? 0) > 1) issue = 'duplicate'
    else if (row.changed && occupied)
      issue = selectedPaths.has(occupied.path) ? 'overlap' : 'occupied'
    return { ...row, issue }
  })
  return {
    rows,
    ruleIssue,
    ready:
      !ruleIssue &&
      rows.some(row => row.changed) &&
      rows.every(row => !row.issue),
  }
}

/** 提交前重读目录并核对原预览，再逐个执行独立且不覆盖的改名。 */
export async function executeRemoteBatchRename(options: {
  directory: string
  files: readonly SshRemoteFile[]
  rule: RemoteBatchRenameRule
  preview: RenamePreview
  listDirectory: () => Promise<SshDirectoryListing>
  rename: (source: string, destination: string) => Promise<void>
  isCurrent: () => boolean
}): Promise<RemoteBatchRenameResult> {
  if (!options.preview.ready || !options.isCurrent())
    return { status: 'cancelled' }
  const listing = await options.listDirectory()
  if (!options.isCurrent()) return { status: 'cancelled' }
  const fresh = planRemoteBatchRename(
    options.directory,
    options.files,
    listing.entries,
    options.rule
  )
  if (
    listing.path !== options.directory ||
    !fresh.ready ||
    fresh.rows.length !== options.preview.rows.length ||
    fresh.rows.some((row, index) => {
      const previous = options.preview.rows[index]
      return (
        row.source.path !== previous?.source.path ||
        row.destination !== previous.destination
      )
    })
  )
    return { status: 'stale', listing }

  const outcomes: RenameOutcome[] = []
  for (const row of fresh.rows) {
    if (!options.isCurrent()) break
    if (!row.changed) continue
    try {
      await options.rename(row.source.path, row.destination)
      outcomes.push({ path: row.source.path, status: 'completed' })
    } catch (error) {
      outcomes.push({ path: row.source.path, status: 'failed', error })
    }
  }
  return { status: 'finished', outcomes }
}
