import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nextTick, reactive } from 'vue'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { dataModule, sourceLoader } from './helpers/source-module.mjs'

const load = sourceLoader({
  '@/api/ssh': dataModule(`
    const fixture = () => globalThis.transferRecoveryFixture
    export const onTransfer = async () => () => {}
    export const listSessions = async () => fixture().sessions
    export const uploadFile = request => fixture().dispatch('upload', request)
    export const downloadFile = request => fixture().dispatch('download', request)
    export const copyBetweenSessions = request => fixture().dispatch('copy', request)
    export const errorMessage = error => error.message
  `),
  '@/utils/window': dataModule('export const IS_TAURI = true'),
  '@/stores/settings': dataModule(`
    export const useSettingsStore = () => ({ values: { maxFileTransfers: 3 } })
  `),
  '@/stores/workspace': dataModule(`
    export const useWorkspaceStore = () => ({ tabs: globalThis.transferRecoveryFixture.tabs })
  `),
  '@/composables/useSettings': dataModule(`
    export const settingNumber = (_key, fallback) => fallback
    export const settingsSnapshot = () => ({})
  `),
})
const { useTransfersStore } = await load('src/stores/transfers.ts')
const { TRANSFER_RECOVERY_KEY } = await load(
  'src/utils/file-transfer-recovery.ts'
)

const tick = async () => {
  for (let index = 0; index < 24; index++) await nextTick()
}
const tab = (profileId, sessionId, host = 'example.test') => ({
  id: profileId,
  sessionId,
  status: 'connected',
  connection: {
    id: profileId,
    name: `${profileId} server`,
    kind: 'ssh',
    host,
    port: 22,
    username: 'tester',
    settings: {
      auth: { kind: 'password', password: 'do-not-store-password' },
      proxy: {
        kind: 'socks5',
        host: 'proxy.test',
        port: 8080,
        username: 'proxy-user',
        password: 'do-not-store-proxy-secret',
      },
    },
  },
})
const session = (id, host = 'example.test') => ({
  id,
  host,
  port: 22,
  username: 'tester',
  status: 'connected',
})

/** 用实际传输 store 模拟关闭重开，持久化和原生边界由测试控制。 */
function fixture(t) {
  const previousStorage = globalThis.localStorage
  const storage = new Map()
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  }
  const calls = []
  const data = {
    tabs: reactive([]),
    sessions: [],
    dispatch(kind, request) {
      const deferred = Promise.withResolvers()
      calls.push({ kind, request, ...deferred })
      return deferred.promise
    },
  }
  globalThis.transferRecoveryFixture = data
  let pinia
  const restart = () => {
    if (pinia) disposePinia(pinia)
    pinia = createPinia()
    setActivePinia(pinia)
    return useTransfersStore()
  }
  t.after(() => {
    if (pinia) disposePinia(pinia)
    delete globalThis.transferRecoveryFixture
    if (previousStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previousStorage
  })
  return { data, calls, storage, restart }
}

test('重启后下载等待连接，验证实际目的地并续用原任务 ID', async t => {
  const { data, calls, storage, restart } = fixture(t)
  data.tabs.push(tab('saved', 'old-session'))
  data.sessions = [session('old-session')]
  const first = restart()
  void first.download({
    sessionId: 'old-session',
    remotePath: '/srv/build.zip',
    localPath: 'C:/build.zip',
    overwrite: true,
    preserveMtime: true,
  })
  await tick()
  const taskId = first.tasks[0].id
  assert.equal(first.tasks[0].status, 'running')
  const saved = storage.get(TRANSFER_RECOVERY_KEY)
  assert.ok(saved.includes(taskId))
  for (const secret of [
    'old-session',
    'do-not-store-password',
    'do-not-store-proxy-secret',
  ])
    assert.ok(!saved.includes(secret))
  data.tabs.splice(0)
  const reopened = restart()
  assert.equal(reopened.tasks[0].id, taskId)
  assert.equal(reopened.tasks[0].interrupted, true)
  assert.equal(reopened.tasks[0].connectionName, 'saved server')
  assert.ok(reopened.awaitingConnection.has(taskId))
  await reopened.resume(taskId)
  assert.equal(calls.length, 1)

  data.tabs.push(tab('saved', 'new-session'))
  data.sessions = [session('new-session', 'changed.test')]
  await reopened.resume(taskId)
  assert.equal(calls.length, 1)

  data.sessions = [session('new-session')]
  await reopened.resume(taskId)
  await tick()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].request.sessionId, 'new-session')
  assert.equal(calls[1].request.taskId, taskId)
  assert.equal(calls[1].request.overwrite, false)
  assert.equal(calls[1].request.resume, true)
  assert.equal(calls[1].request.preserveMtime, true)
  calls[1].resolve('C:/build.zip')
  await tick()
  assert.equal(reopened.tasks[0].status, 'completed')
  assert.equal(storage.has(TRANSFER_RECOVERY_KEY), false)
})

test('应用内重连后上传使用新会话，重复点击续传不会创建重复任务', async t => {
  const { data, calls, restart } = fixture(t)
  data.tabs.push(tab('saved', 'first-session'))
  data.sessions = [session('first-session')]
  const store = restart()
  const first = store.upload({
    sessionId: 'first-session',
    localPath: 'C:/readme.txt',
    remotePath: '/docs/readme.txt',
  })
  await tick()
  const taskId = store.tasks[0].id
  calls[0].reject(new Error('Disconnected'))
  assert.equal(await first, false)
  await tick()
  data.tabs.splice(0, 1, tab('other-profile', 'new-session'))
  data.sessions = [session('new-session')]
  await store.resume(taskId)
  assert.equal(calls.length, 1)
  data.tabs.splice(0, 1, tab('saved', 'new-session'))
  await Promise.all([store.resume(taskId), store.resume(taskId)])
  assert.equal(calls.length, 2)
  assert.equal(calls[1].request.sessionId, 'new-session')
  assert.equal(calls[1].request.taskId, taskId)
  assert.equal(calls[1].request.resume, true)
  assert.equal(store.tasks.length, 1)
  calls[1].resolve('/docs/readme.txt')
  await tick()
  assert.equal(store.tasks[0].status, 'completed')
})

test('跨 SSH 复制需要匹配两端，重启后不重新提交远端移动', async t => {
  const { data, calls, storage, restart } = fixture(t)
  data.tabs.push(
    tab('source', 'source-old'),
    tab('target', 'target-old', 'target.test')
  )
  data.sessions = [session('source-old'), session('target-old', 'target.test')]
  const first = restart()
  void first.copyRemote({
    sourceSessionId: 'source-old',
    sessionId: 'target-old',
    source: '/data/config.txt',
    remotePath: '/backups/config.txt',
    connectionName: 'Target',
  })
  void first.moveRemote({
    sessionId: 'source-old',
    source: '/data/other.txt',
    remotePath: '/docs/other.txt',
    connectionName: 'Source',
  })
  await tick()
  assert.equal(calls.length, 2)
  const [record] = JSON.parse(storage.get(TRANSFER_RECOVERY_KEY))
  assert.equal(record.recovery.direction, 'remote-copy')
  data.tabs.splice(0, 2, tab('source', 'source-new'))
  data.sessions = [session('source-new')]
  const reopened = restart()
  assert.deepEqual(
    reopened.tasks.map(task => task.id),
    [record.taskId]
  )
  assert.ok(reopened.awaitingConnection.has(record.taskId))
  await reopened.resume(record.taskId)
  assert.equal(calls.length, 2)

  data.tabs.push(tab('target', 'target-new', 'target.test'))
  data.sessions.push(session('target-new', 'target.test'))
  await reopened.resume(record.taskId)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].request.sourceSessionId, 'source-new')
  assert.equal(calls[2].request.targetSessionId, 'target-new')
  assert.equal(calls[2].request.taskId, record.taskId)
  assert.equal(calls[2].request.moveSource, false)
  calls[2].resolve('/backups/config.txt')
  await tick()
  assert.equal(reopened.tasks[0].status, 'completed')
})
