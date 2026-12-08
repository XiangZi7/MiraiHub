import type { SshDirectoryListing, SshRemoteFile } from '@/types/ssh'

export interface RemoteFileSearchResult {
  directory: string
  entry: SshRemoteFile
}

interface RemoteFileSearchProgress {
  matches: RemoteFileSearchResult[]
  scanned: number
  skipped: number
  limited: boolean
}

const directoryLimit = 400
const entryLimit = 15_000
const resultLimit = 250
const scanConcurrency = 3

/** 按层搜索远端文件名。并行读取数、访问范围和结果数受限，取消后忽略已经发出的读取。 */
export async function searchRemoteFileNames(options: {
  directory: string
  query: string
  showHidden: boolean
  signal: AbortSignal
  listDirectory: (path: string) => Promise<SshDirectoryListing>
  onProgress: (progress: RemoteFileSearchProgress) => void
}): Promise<void> {
  const query = options.query.trim().toLocaleLowerCase()
  if (!query) return
  const queue = [options.directory]
  const queued = new Set(queue)
  const visited = new Set<string>()
  let next = 0
  let scanned = 0
  let skipped = 0
  let entries = 0
  let results = 0
  let limited = false
  let done = false

  /** 读取一个目录并发布即时结果，权限不足的子目录会跳过并计数。 */
  async function scan(directory: string): Promise<void> {
    let listing: SshDirectoryListing
    try {
      listing = await options.listDirectory(directory)
    } catch (error) {
      if (options.signal.aborted || done) return
      if (directory === options.directory) throw error
      skipped++
      options.onProgress({ matches: [], scanned, skipped, limited })
      return
    }
    if (options.signal.aborted || done || visited.has(listing.path)) return
    visited.add(listing.path)
    scanned++
    const matches: RemoteFileSearchResult[] = []
    for (const entry of listing.entries) {
      if (++entries > entryLimit) {
        limited = done = true
        break
      }
      if (!options.showHidden && entry.name.startsWith('.')) continue
      if (entry.kind === 'directory' && !queued.has(entry.path)) {
        if (queued.size < directoryLimit) {
          queue.push(entry.path)
          queued.add(entry.path)
        } else limited = true
      }
      if (!entry.name.toLocaleLowerCase().includes(query)) continue
      if (results === resultLimit) {
        limited = done = true
        break
      }
      matches.push({ directory: listing.path, entry })
      results++
    }
    options.onProgress({ matches, scanned, skipped, limited })
  }

  while (!options.signal.aborted && !done && next < queue.length) {
    const batch = queue.slice(next, next + scanConcurrency)
    next += batch.length
    await Promise.all(batch.map(scan))
  }
}
