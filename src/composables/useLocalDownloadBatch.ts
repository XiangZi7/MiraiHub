import { reactive, readonly, shallowRef, toRefs } from 'vue'
import { listLocalDirectory } from '@/api/workspace-files'
import { useFileTransfers } from '@/composables/useFileTransfers'
import { useSettings } from '@/composables/useSettings'
import { toast } from '@/composables/useToast'
import { i18n } from '@/i18n'
import type { SshRemoteFile } from '@/types/ssh'

type DownloadDecision = 'skip' | 'rename' | 'overwrite' | 'cancel'

interface LocalDownloadBatch {
  sessionId: string
  connectionName?: string
  directory: string
  files: readonly Pick<SshRemoteFile, 'path' | 'name' | 'kind'>[]
}

interface DownloadBatchResult {
  directory: string
  completed: number
  failed: number
  skipped: number
}

const state = reactive({
  conflict: null as {
    name: string
    directory: string
    remaining: number
    allowOverwrite: boolean
  } | null,
  always: false,
})
const { conflict, always } = toRefs(state)
const completedBatch = shallowRef<DownloadBatchResult>()
const reservedPaths = new Set<string>()
let pendingPlan = Promise.resolve()
let settleDecision: ((decision: DownloadDecision) => void) | undefined

/** 文件名使用原生下载同样的安全限制，避免拼出路径、设备名或替代数据流。 */
function validLocalName(name: string): boolean {
  return (
    Boolean(name) &&
    !/[\\/:<>"|?*\u0000-\u001f\u007f-\u009f]|[ .]$/u.test(name) &&
    !/^(?:con|prn|aux|nul|(?:com|lpt)[1-9])(?:\.|$)/i.test(name)
  )
}

/** 用户决定后释放全局弹窗，关闭双栏不影响已经受理的批次。 */
function decide(action: DownloadDecision): void {
  if (action === 'overwrite' && !state.conflict?.allowOverwrite) return
  const resolve = settleDecision
  settleDecision = undefined
  state.conflict = null
  resolve?.(action)
}

/** 两个下载入口共用冲突预检和传输中心，任务不依附于本地文件栏。 */
export function useLocalDownloadBatch() {
  const transfers = useFileTransfers()
  const { settings } = useSettings()

  /** 读取一次目标目录，处理批次中的同名项，确认完成后统一入队。 */
  async function prepare(batch: LocalDownloadBatch) {
    const result: DownloadBatchResult = {
      directory: batch.directory,
      completed: 0,
      failed: 0,
      skipped: 0,
    }
    const targetDirectory = await listLocalDirectory(batch.directory).catch(
      error => {
        for (const file of batch.files) {
          transfers.recordDownloadError(
            {
              sessionId: batch.sessionId,
              connectionName: batch.connectionName,
              remotePath: file.path,
              localPath: batch.directory,
            },
            error
          )
        }
        result.failed = batch.files.length
        return null
      }
    )
    if (!targetDirectory) return { completion: Promise.resolve(result) }

    result.directory = targetDirectory.path
    const prefix = targetDirectory.path.replace(/[\\/]+$/u, '')
    const names = new Map(
      targetDirectory.entries.map(entry => [entry.name.toLowerCase(), entry])
    )
    const plannedPaths = new Set<string>()
    const planned: (Parameters<typeof transfers.download>[0] & {
      localPath: string
    })[] = []
    const behavior = settings.overwriteBehavior
    let policy: Exclude<DownloadDecision, 'cancel'> | undefined

    /** 检查批内及其它已入队的目标，阻止并行任务互相覆盖。 */
    function isReserved(name: string): boolean {
      const path = `${prefix}/${name}`.toLowerCase()
      return reservedPaths.has(path) || plannedPaths.has(path)
    }

    for (const [index, file] of batch.files.entries()) {
      const options = {
        sessionId: batch.sessionId,
        connectionName: batch.connectionName,
        remotePath: file.path,
        localPath: '',
        overwrite: false,
      }
      if (!validLocalName(file.name)) {
        transfers.recordDownloadError(
          { ...options, localPath: targetDirectory.path },
          new Error(i18n.global.t('本地不支持该文件名'))
        )
        result.failed++
        continue
      }
      let name = file.name
      const existing = names.get(name.toLowerCase())
      const reserved = isReserved(name)
      if (existing || reserved) {
        const allowOverwrite =
          !reserved && existing?.directory === false && file.kind === 'file'
        let action: DownloadDecision | undefined = policy
        if (!action && behavior === 'rename') action = 'rename'
        if (!action && behavior === 'overwrite' && allowOverwrite)
          action = 'overwrite'
        if (!action || (action === 'overwrite' && !allowOverwrite)) {
          state.always = false
          state.conflict = {
            name,
            directory: targetDirectory.path,
            remaining: batch.files.length - index - 1,
            allowOverwrite,
          }
          action = await new Promise<DownloadDecision>(
            resolve => (settleDecision = resolve)
          )
          if (state.always && action !== 'cancel') policy = action
        }
        if (action === 'cancel') {
          result.skipped = batch.files.length - result.failed
          return { completion: Promise.resolve(result) }
        }
        if (action === 'skip') {
          result.skipped++
          continue
        }
        if (action === 'rename') {
          const dot = file.kind === 'directory' ? -1 : name.lastIndexOf('.')
          const base = dot > 0 ? name.slice(0, dot) : name
          const extension = dot > 0 ? name.slice(dot) : ''
          let count = 1
          while (names.has(name.toLowerCase()) || isReserved(name))
            name = `${base} (${count++})${extension}`
        } else if (allowOverwrite && existing) {
          name = existing.name
          options.overwrite = true
        }
      }
      options.localPath = `${prefix}/${name}`
      plannedPaths.add(options.localPath.toLowerCase())
      planned.push(options)
    }

    if (result.skipped)
      toast.info(
        i18n.global.t('已跳过 {count} 个下载项目', { count: result.skipped })
      )
    const jobs = planned.map(options => {
      const path = options.localPath.toLowerCase()
      reservedPaths.add(path)
      return transfers
        .download(options)
        .finally(() => reservedPaths.delete(path))
    })
    const completion = Promise.allSettled(jobs).then(outcomes => {
      for (const outcome of outcomes) {
        if (outcome.status === 'fulfilled' && outcome.value) result.completed++
        else result.failed++
      }
      if (result.completed) completedBatch.value = result
      return result
    })
    return { completion }
  }

  /** 按批次排队处理弹窗，已规划的传输并发执行，切换面板不改变文件快照。 */
  function enqueue(batch: LocalDownloadBatch): Promise<DownloadBatchResult> {
    const snapshot = {
      ...batch,
      files: batch.files.map(({ path, name, kind }) => ({ path, name, kind })),
    }
    const planned = pendingPlan.then(() => prepare(snapshot))
    pendingPlan = planned.then(
      () => undefined,
      () => undefined
    )
    return planned.then(({ completion }) => completion)
  }

  return {
    enqueue,
    conflict: readonly(conflict),
    always,
    decide,
    completedBatch: readonly(completedBatch),
  }
}
