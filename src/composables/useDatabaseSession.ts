import {
  computed,
  markRaw,
  onBeforeUnmount,
  reactive,
  toRefs,
  watch,
  type Ref,
} from 'vue'
import * as database from '@/api/database'
import type { SavedConnection } from '@/types/connection'
import {
  connectionFingerprint,
  isSqlConnection,
  toDatabaseConfig,
} from '@/types/connection'
import type {
  DatabaseColumn,
  DatabaseExecution,
  DatabaseObject,
  DatabaseSession,
} from '@/types/database'
import type { AppErrorKind, SshSessionStatus } from '@/types/ssh'
import { invalidateCompletionCache } from '@/composables/useDatabaseCompletions'

/** 会改变对象结构的语句；执行成功后补全元数据缓存需要失效。 */
const DDL_PATTERN =
  /^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*(?:CREATE|ALTER|DROP|RENAME|TRUNCATE|COMMENT)/iu

interface UseDatabaseSessionOptions {
  onStatus?: (status: SshSessionStatus, sessionId: string) => void
  onBackgroundObjectError?: (database: string, message: string) => void
}

export function databaseObjectKey(
  object: Pick<DatabaseObject, 'schema' | 'name'> &
    Partial<Pick<DatabaseObject, 'kind' | 'identity'>>
): string {
  return `${object.schema}\u0000${object.kind ?? ''}\u0000${object.name}\u0000${object.identity ?? ''}`
}

/**
 * 一条数据库标签的完整生命周期：连接池、元数据、查询与卸载清理。
 * 组件只消费只读状态并调用动作，不直接接触 IPC 命令名。
 */
export function useDatabaseSession(
  connection: Ref<SavedConnection | undefined>,
  options: UseDatabaseSessionOptions = {}
) {
  const state = reactive({
    sessionId: '',
    session: null as DatabaseSession | null,
    status: 'disconnected' as SshSessionStatus,
    connectionError: '',
    // 后端错误类别，连接状态页据此归类失败原因
    connectionErrorKind: '' as AppErrorKind | '',
    needsPassword: false,
    databases: [] as string[],
    databasesLoading: false,
    selectedDatabase: '',
    objects: [] as DatabaseObject[],
    // 已读取的数据库，即使没有对象也保留已加载状态。
    loadedDatabases: new Set<string>(),
    // 按库跟踪目录请求，多个 MySQL 库可以同时读取。
    objectRequests: new Map<string, Promise<void>>(),
    // 未缓存目录的选中库仍在等待查询连接池切换。
    switchingDatabase: false,
    objectsError: '',
    columnsByObject: {} as Record<string, DatabaseColumn[] | undefined>,
    inspectingKeys: new Set<string>(),
    queryExecution: null as DatabaseExecution | null,
    queryLoading: false,
    queryError: '',
  })

  let generation = 0
  let databaseRequest = 0
  let databasesRequest = 0
  let metadataGeneration = 0
  let databaseSwitch = Promise.resolve()
  let runtimePassword: string | undefined

  const connected = computed(
    () => state.status === 'connected' && Boolean(state.sessionId)
  )
  const loadingDatabases = computed(() => new Set(state.objectRequests.keys()))
  const objectsLoading = computed(
    () =>
      state.switchingDatabase || state.objectRequests.has(state.selectedDatabase)
  )

  function emitStatus(): void {
    options.onStatus?.(state.status, state.sessionId)
  }

  function setStatus(status: SshSessionStatus, sessionId = ''): void {
    state.status = status
    state.sessionId = status === 'connected' ? sessionId : ''
    if (status !== 'connected') state.session = null
    emitStatus()
  }

  async function release(sessionId: string): Promise<void> {
    if (!sessionId) return
    // 会话 ID 不再复用，其元数据缓存不必等 LRU 淘汰。
    invalidateCompletionCache(sessionId)

    try {
      await database.disconnect(sessionId)
    } catch (error) {
      // 会话可能已因应用退出或后端错误被清理；前端状态已完成释放。
      console.warn('释放数据库连接失败：', database.errorMessage(error))
    }
  }

  /** 连接重建或断开时清理目录缓存，并使旧会话的元数据响应失效。 */
  function resetBrowserData(): void {
    metadataGeneration++
    databaseRequest++
    databasesRequest++
    state.selectedDatabase = ''
    state.objects = []
    state.loadedDatabases.clear()
    state.objectRequests.clear()
    state.databases = []
    state.databasesLoading = false
    state.switchingDatabase = false
    state.objectsError = ''
    state.columnsByObject = {}
    state.inspectingKeys.clear()
  }

  /** 连接重建或断开时清理元数据与查询结果；普通标签切换保留当前状态。 */
  function resetData(): void {
    databaseSwitch = Promise.resolve()
    resetBrowserData()
    state.queryExecution = null
    state.queryLoading = false
    state.queryError = ''
  }

  async function connect(password?: string): Promise<void> {
    const target = connection.value
    const request = ++generation
    const previousSession = state.sessionId

    runtimePassword = password ?? runtimePassword
    setStatus('connecting')
    state.connectionError = ''
    state.connectionErrorKind = ''
    state.needsPassword = false
    resetData()
    void release(previousSession)

    if (!target || !isSqlConnection(target)) {
      setStatus('disconnected')
      return
    }

    try {
      const session = await database.connect(
        toDatabaseConfig(target, runtimePassword)
      )
      if (request !== generation) {
        void release(session.sessionId)
        return
      }

      state.session = session
      setStatus('connected', session.sessionId)
      // MySQL 先只读取库名，用户选择后才读取对应库的对象。
      // PostgreSQL 需要先读取当前库的 schema，供侧栏选择。
      if (target.kind !== 'mysql') state.selectedDatabase = session.database
      await Promise.all([refreshDatabases(), refreshObjects()])
    } catch (error) {
      if (request !== generation) return

      setStatus('disconnected')
      state.connectionError = database.errorMessage(error)
      state.connectionErrorKind = database.isAppError(error) ? error.kind : ''
      state.needsPassword = database.isAppError(error) && error.kind === 'auth'
    }
  }

  async function disconnect(): Promise<void> {
    generation++
    const sessionId = state.sessionId
    setStatus('disconnected')
    resetData()
    await release(sessionId)
  }

  /** 读取指定库的目录并复用同库进行中的请求；连接重建或库被移除后忽略迟到结果。 */
  async function loadObjects(
    name: string,
    keepCompletions = false
  ): Promise<void> {
    const sessionId = state.sessionId
    if (!sessionId) return
    const pending = state.objectRequests.get(name)
    if (pending) return pending

    if (!keepCompletions) invalidateCompletionCache(sessionId, name)
    if (state.selectedDatabase === name) state.objectsError = ''
    const mysql = connection.value?.kind === 'mysql'
    const listing = mysql
      ? database.listObjects(sessionId, name)
      : database.listObjects(sessionId)
    const request: Promise<void> = listing
      .then(objects => {
        if (state.objectRequests.get(name) !== request) return
        if (mysql) {
          state.objects = [
            ...state.objects.filter(object => object.schema !== name),
            ...objects.filter(object => object.schema === name),
          ]
        } else state.objects = objects
        state.loadedDatabases.add(name)
        // 只清理这次读取的库或 schema 的字段缓存。
        const schemas = new Set([name])
        if (!mysql) for (const object of objects) schemas.add(object.schema)
        for (const key of Object.keys(state.columnsByObject)) {
          const [schema = ''] = key.split('\u0000', 1)
          if (schemas.has(schema)) delete state.columnsByObject[key]
        }
      })
      .catch(error => {
        if (state.objectRequests.get(name) !== request) return
        const message = database.errorMessage(error)
        if (state.selectedDatabase === name) state.objectsError ||= message
        else options.onBackgroundObjectError?.(name, message)
      })
      .finally(() => {
        if (state.objectRequests.get(name) === request)
          state.objectRequests.delete(name)
      })
    state.objectRequests.set(name, request)
    return request
  }

  /** 刷新当前库结构；DML 后传 keepCompletions 保留 SQL 补全缓存。 */
  async function refreshObjects(
    options: { keepCompletions?: boolean } = {}
  ): Promise<void> {
    const name = state.selectedDatabase
    if (!name || name !== state.session?.database) return
    // 显式刷新要重新读取，防止复用变更前发起的请求。
    state.objectRequests.delete(name)
    await loadObjects(name, options.keepCompletions)
  }

  /** 更新库列表并清理已经被删除的库缓存，保留其他库已展开的元数据。 */
  async function refreshDatabases(): Promise<void> {
    const sessionId = state.sessionId
    if (!sessionId) return
    const request = ++databasesRequest

    state.databasesLoading = true
    try {
      const databases = await database.listDatabases(sessionId)
      if (state.sessionId === sessionId && request === databasesRequest) {
        state.databases = databases
        if (connection.value?.kind === 'mysql') {
          const available = new Set(databases)
          state.objects = state.objects.filter(object =>
            available.has(object.schema)
          )
          for (const name of state.loadedDatabases)
            if (!available.has(name)) state.loadedDatabases.delete(name)
          for (const name of state.objectRequests.keys())
            if (!available.has(name)) state.objectRequests.delete(name)
        }
      }
    } catch (error) {
      if (state.sessionId === sessionId && request === databasesRequest)
        state.objectsError = database.errorMessage(error)
    } finally {
      if (state.sessionId === sessionId && request === databasesRequest)
        state.databasesLoading = false
    }
  }

  /** 串行切换查询连接池，保持最后一次选择；MySQL 目录按库独立加载并缓存。 */
  async function switchDatabase(name: string): Promise<void> {
    const sessionId = state.sessionId
    if (!sessionId || !name) return
    if (name === state.selectedDatabase && !state.objectsError) {
      await Promise.all([databaseSwitch, state.objectRequests.get(name)])
      return
    }

    const mysql = connection.value?.kind === 'mysql'
    const request = ++databaseRequest
    state.selectedDatabase = name
    if (!mysql) {
      state.objectRequests.clear()
      state.objects = []
      state.columnsByObject = {}
      state.inspectingKeys.clear()
    }
    const cached = state.loadedDatabases.has(name)
    state.switchingDatabase = !cached
    state.objectsError = ''
    const mysqlObjects = mysql && !cached ? loadObjects(name) : undefined
    // MySQL 目录读取按库名定位，可以与查询连接池切换同时进行。
    const switched = databaseSwitch.then(async () => {
      if (state.sessionId !== sessionId || request !== databaseRequest) return
      if (name !== state.session?.database) {
        const session = await database.useDatabase(sessionId, name)
        if (state.sessionId !== sessionId) return
        state.session = session
      }
    })
    databaseSwitch = switched.catch(() => {})
    try {
      await switched
      if (
        state.sessionId === sessionId &&
        request === databaseRequest &&
        !mysql &&
        !cached
      )
        await refreshObjects()
    } catch (error) {
      if (state.sessionId === sessionId && request === databaseRequest)
        state.objectsError = database.errorMessage(error)
    } finally {
      if (state.sessionId === sessionId && request === databaseRequest)
        state.switchingDatabase = false
    }
    await mysqlObjects
  }

  // 字段请求绑定当前会话的目录缓存，连接重建后忽略旧会话的迟到结果。
  async function inspectObject(object: DatabaseObject): Promise<void> {
    const sessionId = state.sessionId
    const version = metadataGeneration
    const key = databaseObjectKey(object)
    if (
      !sessionId ||
      state.inspectingKeys.has(key) ||
      state.columnsByObject[key]
    )
      return

    state.inspectingKeys.add(key)
    try {
      const columns = await database.describeObject(
        sessionId,
        object.schema,
        object.name
      )
      if (state.sessionId === sessionId && version === metadataGeneration)
        state.columnsByObject[key] = columns
    } catch (error) {
      if (state.sessionId === sessionId && version === metadataGeneration)
        state.objectsError = database.errorMessage(error)
    } finally {
      if (version === metadataGeneration) state.inspectingKeys.delete(key)
    }
  }

  async function executeSql(
    sql: string,
    maxRows = 500,
    params?: (string | null)[]
  ): Promise<void> {
    const sessionId = state.sessionId
    if (!sessionId || state.queryLoading) return

    state.queryLoading = true
    state.queryError = ''
    state.queryExecution = null
    try {
      const result = await database.execute(sessionId, sql, maxRows, params)
      if (state.sessionId !== sessionId) return

      // 结果集只整体替换、从不原地修改；跳过深层代理，大结果集不必逐行建响应式。
      state.queryExecution = markRaw(result)
      // DDL 可能跨库（如 DROP TABLE other.t），清空整个会话的补全缓存，而不只是当前库。
      if (
        result.statements.some(
          statement => !statement.error && DDL_PATTERN.test(statement.statement)
        )
      )
        invalidateCompletionCache(sessionId)
      // DDL/DML 可能改变对象结构；异步刷新，不阻塞结果展示。
      if (
        result.statements.some(
          statement => !statement.error && !statement.columns.length
        )
      )
        void refreshObjects({
          keepCompletions: !result.statements.some(
            statement => !statement.error && DDL_PATTERN.test(statement.statement)
          ),
        })
    } catch (error) {
      if (state.sessionId === sessionId)
        state.queryError = database.errorMessage(error)
    } finally {
      if (state.sessionId === sessionId) state.queryLoading = false
    }
  }

  async function cancelQuery(): Promise<void> {
    if (!state.sessionId || !state.queryLoading) return

    try {
      await database.cancelQuery(state.sessionId)
    } catch (error) {
      state.queryError = database.errorMessage(error)
    }
  }

  // 只在连接参数变化时重连，重新打开标签刷新 lastUsedAt 不应断开会话。
  watch(
    () => connectionFingerprint(connection.value),
    () => {
      runtimePassword = undefined
      void connect()
    },
    { immediate: true }
  )

  onBeforeUnmount(() => void disconnect())

  return {
    ...toRefs(state),
    connected,
    loadingDatabases,
    objectsLoading,
    connect,
    disconnect,
    refreshObjects,
    refreshDatabases,
    switchDatabase,
    inspectObject,
    executeSql,
    cancelQuery,
  }
}
