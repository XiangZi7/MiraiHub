/**
 * 远端目录浏览。
 *
 * 维护当前路径与前进/后退历史 —— 文件管理器的基本交互，
 * 每个用它的组件各写一份历史栈没有意义。
 */

import {
  computed,
  markRaw,
  onBeforeUnmount,
  reactive,
  shallowRef,
  toRefs,
  watch,
  type Ref,
} from 'vue'
import { useStorage } from '@vueuse/core'
import * as ssh from '@/api/ssh'
import type { SshRemoteFile } from '@/types/ssh'
import {
  defaultFileSort,
  sortFileEntries,
  type FileSort,
} from '@/utils/file-sort'

export interface RemoteFileBookmark {
  name: string
  path: string
}

export interface RemoteTrashPreferences {
  enabled: boolean
  directory: string
}

interface SavedRemoteLocations {
  lastDirectory?: string
  bookmarks: RemoteFileBookmark[]
  trash?: RemoteTrashPreferences
}

/** 管理远端目录导航、历史和刷新，优先完成用户最近选择的导航。 */
export function useRemoteFiles(
  sessionId: Ref<string>,
  connectionId?: Readonly<Ref<string | undefined>>
) {
  // 响应式状态
  const state = reactive({
    // 当前目录的绝对路径
    path: '',
    entries: [] as SshRemoteFile[],
    loading: false,
    error: '',
    // 选中的文件路径
    selected: '',
    // 浏览历史与游标。前进/后退在同一个栈上移动游标，
    // 而不是维护 back/forward 两个栈 —— 后者在"回退几步再跳新目录"时容易出错
    history: [] as string[],
    cursor: -1,
  })

  const { path, entries, loading, error, selected } = toRefs(state)
  const sort = shallowRef<FileSort>(defaultFileSort)
  const savedLocations = useStorage<Record<string, SavedRemoteLocations>>(
    'miraihub:remote-file-locations',
    {}
  )
  const bookmarks = computed(
    () => savedLocations.value[connectionId?.value ?? '']?.bookmarks ?? []
  )
  const temporaryTrash = shallowRef<RemoteTrashPreferences>()
  const trashPreferences = computed(
    () =>
      (connectionId?.value
        ? savedLocations.value[connectionId.value]?.trash
        : temporaryTrash.value) ?? { enabled: false, directory: '' }
  )

  const sortedEntries = computed(() =>
    sortFileEntries(state.entries, sort.value)
  )

  /** 保存当前连接的回收站设置，临时会话只在当前面板内保留。 */
  function saveTrashPreferences(preferences: RemoteTrashPreferences): void {
    const id = connectionId?.value
    const trash = {
      enabled: preferences.enabled,
      directory: preferences.directory.trim(),
    }
    if (id) {
      const location = savedLocations.value[id] ?? { bookmarks: [] }
      savedLocations.value[id] = { ...location, trash }
    } else temporaryTrash.value = trash
  }

  /** 收藏当前目录，对同一路径重复保存时更新已有的名称。 */
  function addBookmark(name: string): void {
    const id = connectionId?.value
    const label = name.trim()
    if (!id || !label || !state.path) return
    const location = savedLocations.value[id] ?? { bookmarks: [] }
    const bookmark = { name: label, path: state.path }
    const exists = location.bookmarks.some(item => item.path === state.path)
    savedLocations.value[id] = {
      ...location,
      bookmarks: exists
        ? location.bookmarks.map(item =>
            item.path === state.path ? bookmark : item
          )
        : [...location.bookmarks, bookmark],
    }
  }

  /** 移除这条连接的收藏记录，远端文件系统保持独立。 */
  function removeBookmark(target: string): void {
    const id = connectionId?.value
    const location = id ? savedLocations.value[id] : undefined
    if (!id || !location) return
    savedLocations.value[id] = {
      ...location,
      bookmarks: location.bookmarks.filter(item => item.path !== target),
    }
  }

  const canGoBack = computed(() => state.cursor > 0)
  const canGoForward = computed(() => state.cursor < state.history.length - 1)

  // 后一次导航使前一次失效，避免慢目录的旧响应覆盖用户刚切到的新目录/新服务器。
  let requestId = 0
  let disposed = false
  let queuedRefresh: Promise<void> | undefined
  let finishReading: (() => void) | undefined

  /** 最新读取完成或会话关闭时，唤醒所有等待同一次刷新的调用方。 */
  function releaseQueuedRefresh(): void {
    finishReading?.()
    finishReading = undefined
    queuedRefresh = undefined
  }

  /**
   * 列出目录。
   *
   * `record` 控制是否写入历史：前进/后退本身不该再产生新历史条目，
   * 否则按几次后退就再也回不到最前面了。
   */
  async function load(
    target: string,
    record = true,
    reportError = true
  ): Promise<boolean> {
    const id = sessionId.value
    const savedId = connectionId?.value
    if (!id || disposed) return false

    const currentRequest = ++requestId

    state.loading = true
    state.error = ''

    try {
      const listing = await ssh.listDirectory(id, target)

      if (currentRequest !== requestId || sessionId.value !== id) return false

      if (
        state.path !== listing.path ||
        !listing.entries.some(entry => entry.path === state.selected)
      )
        state.selected = ''
      state.path = listing.path
      state.entries = markRaw(listing.entries)
      if (savedId && savedId === connectionId?.value) {
        const location = savedLocations.value[savedId] ?? { bookmarks: [] }
        if (location.lastDirectory !== listing.path)
          savedLocations.value[savedId] = {
            ...location,
            lastDirectory: listing.path,
          }
      }

      if (record) pushHistory(listing.path)

      return true
    } catch (err) {
      if (reportError && currentRequest === requestId && sessionId.value === id)
        state.error = ssh.errorMessage(err)

      // 保留原来的列表：进不去新目录时，让用户还能看到刚才那个，
      // 而不是连当前位置也一起清空
      return false
    } finally {
      if (currentRequest === requestId) {
        state.loading = false
        releaseQueuedRefresh()
      }
    }
  }

  /** 写入历史。从中间跳转时截掉后面的"未来"分支 */
  function pushHistory(target: string): void {
    if (state.history[state.cursor] === target) return

    state.history = [...state.history.slice(0, state.cursor + 1), target]
    state.cursor = state.history.length - 1
  }

  /** 进入某个目录项：目录就进去，软链跟着走，普通文件不处理 */
  async function enter(file: SshRemoteFile): Promise<void> {
    if (file.kind === 'directory' || file.kind === 'symlink')
      await load(file.path)
  }

  /** 上一级。已在根目录时无事发生 */
  async function goUp(): Promise<void> {
    if (state.path === '/' || !state.path) return

    const parent = state.path.replace(/\/[^/]+\/?$/, '') || '/'
    await load(parent)
  }

  async function goBack(): Promise<void> {
    if (!canGoBack.value) return

    const targetCursor = state.cursor - 1
    if (await load(state.history[targetCursor], false))
      state.cursor = targetCursor
  }

  async function goForward(): Promise<void> {
    if (!canGoForward.value) return

    const targetCursor = state.cursor + 1
    if (await load(state.history[targetCursor], false))
      state.cursor = targetCursor
  }

  /** 列表读取期间合并刷新；等导航结束后，仅补读仍在显示的原目录。 */
  async function refresh(): Promise<void> {
    const id = sessionId.value
    if (!id || disposed) return
    const directory = state.path
    if (!state.loading) {
      await load(directory, !directory)
      return
    }
    if (!queuedRefresh) {
      const idle = new Promise<void>(resolve => {
        finishReading = resolve
      })
      queuedRefresh = idle.then(() => {
        if (sessionId.value === id && state.path === directory) return refresh()
      })
    }
    return queuedRefresh
  }

  /** 新会话优先打开这条收藏连接上次成功浏览的目录，失效时回到家目录。 */
  watch(
    [sessionId, () => connectionId?.value],
    async ([id, savedId]) => {
      requestId += 1
      state.path = ''
      state.entries = []
      state.loading = false
      state.error = ''
      state.selected = ''
      state.history = []
      state.cursor = -1
      temporaryTrash.value = undefined
      releaseQueuedRefresh()

      if (!id) return
      const lastDirectory = savedId
        ? savedLocations.value[savedId]?.lastDirectory
        : undefined
      if (lastDirectory) {
        const openingRequest = requestId + 1
        if (await load(lastDirectory, true, false)) return
        if (requestId !== openingRequest || sessionId.value !== id || disposed)
          return
      }
      await load('')
    },
    { immediate: true }
  )

  // 卸载时让在途读取失效，并结束仍在等待刷新结果的调用方。
  onBeforeUnmount(() => {
    disposed = true
    requestId += 1
    releaseQueuedRefresh()
  })

  return {
    path,
    entries,
    sortedEntries,
    sort,
    bookmarks,
    addBookmark,
    removeBookmark,
    trashPreferences,
    saveTrashPreferences,
    loading,
    error,
    selected,
    canGoBack,
    canGoForward,
    load,
    enter,
    goUp,
    goBack,
    goForward,
    refresh,
  }
}
