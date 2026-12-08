import assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectScope, nextTick, reactive } from 'vue'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { sourceLoader, dataModule } from './helpers/source-module.mjs'

const settings = reactive({
  maxFileTransfers: 3,
  notifyTransferComplete: true,
  overwriteBehavior: 'ask',
})
const api = {
  uploadFile: async () => '',
  downloadFile: async () => '',
  pathExists: async () => false,
  cancelTransfer: async () => {},
}
let onTransfer
let toastCount = 0
Object.assign(globalThis, {
  transferFixture: {
    settings,
    api,
    listen: handler => {
      onTransfer = handler
    },
    toast: () => {
      toastCount++
    },
  },
})
const load = sourceLoader({
  '@/api/ssh': dataModule(`
    const fixture = globalThis.transferFixture
    export const onTransfer = async handler => { fixture.listen(handler); return () => {} }
    export const uploadFile = options => fixture.api.uploadFile(options)
    export const copyBetweenSessions = options => fixture.api.copyBetweenSessions(options)
    export const downloadFile = options => fixture.api.downloadFile(options)
    export const pathExists = (session, path) => fixture.api.pathExists(session, path)
    export const cancelTransfer = taskId => fixture.api.cancelTransfer(taskId)
    export const errorMessage = error => error instanceof Error ? error.message : String(error)
  `),
  '@/utils/window': dataModule('export const IS_TAURI = true'),
  '@/stores/settings': dataModule(
    'export const useSettingsStore = () => ({ values: globalThis.transferFixture.settings })'
  ),
  '@/composables/useSettings': dataModule(`
    export const useSettings = () => ({ settings: globalThis.transferFixture.settings })
    export const settingsSnapshot = () => globalThis.transferFixture.settings
    export const settingNumber = (key, fallback) => globalThis.transferFixture.settings[key] ?? fallback
  `),
  '@/composables/useToast': dataModule(
    'export const toast = { success: globalThis.transferFixture.toast, error: globalThis.transferFixture.toast }'
  ),
})
const { useTransfersStore } = await load('src/stores/transfers.ts')
const { useRemoteUploads } = await load('src/composables/useRemoteUploads.ts')
const tick = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
  await nextTick()
}

function fixture(t) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const scope = effectScope()
  const store = useTransfersStore()
  const context = reactive({
    sessionId: 'server-a',
    connectionName: 'Server A',
    directory: '/uploads',
  })
  let refreshes = 0
  const uploads = scope.run(() =>
    useRemoteUploads({
      context: () => context,
      refresh: async () => {
        refreshes++
      },
    })
  )
  settings.maxFileTransfers = 3
  settings.folderUploadConcurrency = 4
  settings.overwriteBehavior = 'ask'
  settings.notifyTransferComplete = true
  api.pathExists = async () => false
  api.uploadFile = async () => ''
  api.downloadFile = async () => ''
  toastCount = 0
  t.after(() => {
    scope.stop()
    disposePinia(pinia)
  })
  return { store, context, uploads, scope, refreshes: () => refreshes }
}

test('上传目录成功聚合进度，完成与失败都在传输中心记录且不弹 toast', async t => {
  const { store } = fixture(t)
  api.uploadFile = async options => {
    onTransfer({
      taskId: options.taskId,
      status: 'running',
      transferredBytes: 7,
      totalBytes: 10,
      localPath: null,
      error: null,
    })
    assert.equal(store.activeTasks[0].transferredBytes, 7)
    return options.remotePath
  }
  assert.equal(
    await store.upload({
      sessionId: 'a',
      localPath: 'C:\\project',
      remotePath: '/project',
    }),
    true
  )
  assert.equal(store.tasks[0].transferredBytes, 10)
  assert.equal(store.unreadCount, 1)
  assert.equal(store.hasUnreadError, false)
  store.markAllSeen()
  api.uploadFile = async () => {
    throw new Error('permission denied')
  }
  assert.equal(
    await store.upload({
      sessionId: 'a',
      localPath: 'C:\\project',
      remotePath: '/project',
    }),
    false
  )
  assert.equal(store.tasks[0].error, 'permission denied')
  assert.equal(store.hasUnreadError, true)
  assert.equal(store.unreadCount, 1)
  api.downloadFile = async () => '/local/readme'
  assert.equal(
    await store.download({ sessionId: 'a', remotePath: '/readme' }),
    '/local/readme'
  )
  api.downloadFile = async () => {
    throw new Error('download failed')
  }
  assert.equal(
    await store.download({ sessionId: 'a', remotePath: '/readme' }),
    null
  )
  assert.equal(toastCount, 0)
  store.clearSettled()
  assert.equal(store.unreadCount, 0)
  assert.equal(store.tasks.length, 0)
})

test('跨 SSH 复制分别绑定读写会话，并在传输中心记录源路径、目标路径及进度', async t => {
  const { store } = fixture(t)
  api.copyBetweenSessions = async request => {
    assert.equal(request.sourceSessionId, 'source')
    assert.equal(request.targetSessionId, 'target')
    assert.equal(request.source, '/documents/project')
    assert.equal(request.destination, '/backup/project')
    onTransfer({
      taskId: request.taskId, transferredBytes: 24, totalBytes: 32,
      status: 'running', error: null, localPath: null,
    })
    assert.equal(store.activeTasks[0].transferredBytes, 24)
    return request.destination
  }
  assert.equal(await store.copyRemote({
    sourceSessionId: 'source', sessionId: 'target', source: '/documents/project',
    remotePath: '/backup/project', connectionName: 'Server B',
  }), true)
  const [task] = store.completedTasks
  assert.equal(task.direction, 'remote-copy')
  assert.equal(task.totalBytes, 32)
  assert.equal(task.localPath, '')
  assert.equal(task.connectionName, 'Server B')
})

test('同会话移动失败后用已选的冲突策略重试，并显示最终路径', async t => {
  const { store } = fixture(t)
  const requests = []
  api.copyBetweenSessions = async request => {
    requests.push(request)
    if (requests.length === 1) throw new Error('temporary error')
    return '/target/note1.txt'
  }
  const result = await store.moveRemote({
    sessionId: 'same',
    source: '/source/note.txt',
    remotePath: '/target/note.txt',
    connectionName: 'Server A',
    autoRename: true,
  })
  assert.equal(result, false)
  const [task] = store.failedTasks
  assert.equal(task.direction, 'remote-move')
  assert.equal(task.resumable, true)
  await store.resume(task.id)
  await tick()
  assert.equal(task.status, 'completed')
  assert.equal(task.error, '')
  assert.equal(task.target, '/target/note1.txt')
  assert.deepEqual(requests[0], requests[1])
  assert.equal(requests[1].sourceSessionId, 'same')
  assert.equal(requests[1].targetSessionId, 'same')
  assert.equal(requests[1].moveSource, true)
  assert.equal(requests[1].autoRename, true)
})

test('远端剪贴板跨面板共享快照，只清除已提交的剪切项', async t => {
  fixture(t)
  const { useRemoteFileClipboard } = await load('src/composables/useRemoteFileClipboard.ts')
  const source = useRemoteFileClipboard()
  const target = useRemoteFileClipboard()
  const files = [
    { path: '/src/note.txt', name: 'note.txt', kind: 'file' },
    { path: '/src/assets', name: 'assets', kind: 'directory' },
  ]
  source.capture('move', 'source', files)
  const cut = target.selection.value
  files[0].name = 'edited.txt'
  assert.equal(cut.sessionId, 'source')
  assert.equal(cut.files[0].name, 'note.txt')
  target.consumeCut(cut, ['/src/note.txt'])
  assert.deepEqual(target.selection.value.files, [files[1]])
  source.capture('copy', 'new-session', files)
  target.consumeCut(cut, ['/src/assets'])
  assert.equal(target.selection.value.sessionId, 'new-session')
  assert.equal(target.selection.value.files.length, 2)
})

test('同名目录允许确认合并，沿用覆盖策略，失败也刷新已写入的目录', async t => {
  const f = fixture(t)
  const calls = []
  api.pathExists = async () => true
  api.uploadFile = async options => {
    calls.push(options)
    throw new Error('second file failed')
  }
  const batch = f.uploads.uploadPaths(['C:/project'])
  await tick()
  assert.equal(f.uploads.conflictOpen.value, true)
  assert.equal(f.uploads.conflictFileName.value, 'project')
  f.uploads.settleConflict('overwrite')
  await batch
  assert.equal(calls.length, 1)
  assert.equal(calls[0].remotePath, '/uploads/project')
  assert.equal(calls[0].overwrite, true)
  assert.equal(f.refreshes(), 1)
  assert.equal(f.store.tasks[0].status, 'error')
  assert.equal(toastCount, 0)
})

test('跳过、取消全部与卸载确认框都不启动上传', async t => {
  const f = fixture(t)
  api.pathExists = async () => true
  let batch = f.uploads.uploadPaths(['C:/one', 'C:/two'])
  await tick()
  f.uploads.conflictAlways.value = true
  f.uploads.settleConflict('skip')
  await batch
  assert.equal(f.store.tasks.length, 0)
  batch = f.uploads.uploadPaths(['C:/one', 'C:/two'])
  await tick()
  f.uploads.settleConflict('cancel')
  await batch
  assert.equal(f.store.tasks.length, 0)
  batch = f.uploads.uploadPaths(['C:/one'])
  await tick()
  f.scope.stop()
  await batch
  assert.equal(f.store.tasks.length, 0)
})

test('上传前检查失败进入传输中心；自动重命名保留原有文件', async t => {
  const f = fixture(t)
  api.pathExists = async () => {
    throw new Error('connection lost')
  }
  await f.uploads.uploadPaths(['C:/project'])
  assert.equal(f.store.tasks[0].error, 'connection lost')
  assert.equal(f.store.unreadCount, 1)
  assert.equal(toastCount, 0)
  settings.overwriteBehavior = 'rename'
  api.pathExists = async (_session, path) => path !== '/uploads/project (2)'
  const calls = []
  api.uploadFile = async options => {
    calls.push(options)
    return options.remotePath
  }
  await f.uploads.uploadPaths(['C:/project'])
  assert.equal(calls[0].remotePath, '/uploads/project (2)')
  assert.equal(calls[0].overwrite, false)
})

test('投放到子目录时可以对整个批次保留两份，刷新仍在浏览的目录', async t => {
  const f = fixture(t)
  const calls = []
  api.pathExists = async (_session, path) => !path.includes(' (1)')
  api.uploadFile = async options => {
    calls.push(options)
    return options.remotePath
  }
  const batch = f.uploads.uploadPaths(['C:/one.txt', 'C:/two.txt'], '/uploads/target')
  await tick()
  assert.equal(f.uploads.conflictRemaining.value, 1)
  f.uploads.conflictAlways.value = true
  f.uploads.settleConflict('rename')
  await batch
  assert.deepEqual(
    calls.map(({ remotePath, overwrite }) => [remotePath, overwrite]),
    [
      ['/uploads/target/one (1).txt', false],
      ['/uploads/target/two (1).txt', false],
    ]
  )
  assert.equal(f.refreshes(), 1)
})

test('连续批次串行确认，切换服务器不会改变已经选择的上传目标', async t => {
  const f = fixture(t)
  api.pathExists = async () => true
  const calls = []
  api.uploadFile = async options => {
    calls.push(options)
    return options.remotePath
  }
  const first = f.uploads.uploadPaths(['C:/one'])
  const second = f.uploads.uploadPaths(['C:/two'])
  await tick()
  assert.equal(f.uploads.conflictFileName.value, 'one')
  f.context.sessionId = 'server-b'
  f.context.directory = '/other'
  f.uploads.settleConflict('overwrite')
  await first
  await tick()
  assert.equal(f.uploads.conflictFileName.value, 'two')
  f.uploads.settleConflict('overwrite')
  await second
  assert.deepEqual(
    calls.map(call => [call.sessionId, call.remotePath]),
    [
      ['server-a', '/uploads/one'],
      ['server-a', '/uploads/two'],
    ]
  )
  assert.equal(f.refreshes(), 0)
})

test('关闭完成提醒只影响导航栏标记，仍保留完成记录', async t => {
  const { store } = fixture(t)
  settings.notifyTransferComplete = false
  await store.upload({
    sessionId: 'a',
    localPath: 'C:/file',
    remotePath: '/file',
  })
  assert.equal(store.tasks[0].status, 'completed')
  assert.equal(store.unreadCount, 0)
  assert.equal(toastCount, 0)
})

function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

test('多文件上传填满并发队列，修改上限启动排队任务，单个失败不阻塞余下文件', async t => {
  const f = fixture(t)
  settings.maxFileTransfers = 2
  settings.folderUploadConcurrency = 8
  const calls = []
  const gates = []
  api.uploadFile = async options => {
    const gate = deferred()
    calls.push(options)
    gates.push(gate)
    await gate.promise
    if (options.localPath.endsWith('/one')) throw new Error('first failed')
  }
  const batch = f.uploads.uploadPaths([
    'C:/one',
    'C:/two',
    'C:/three',
    'C:/four',
    'C:/five',
  ])
  await tick()
  await tick()
  assert.equal(calls.length, 2)
  assert.equal(f.store.tasks.filter(task => task.status === 'queued').length, 3)
  assert.equal(calls[0].concurrency, 8)
  settings.maxFileTransfers = 3
  await tick()
  assert.equal(calls.length, 3)
  gates[0].resolve()
  await tick()
  assert.equal(calls.length, 4)
  assert.equal(f.store.failedTasks.length, 1)
  gates[1].resolve()
  await tick()
  assert.equal(calls.length, 5)
  gates.forEach(gate => gate.resolve())
  await batch
  assert.equal(f.store.completedTasks.length, 4)
  assert.equal(f.refreshes(), 1)
})

test('并发上传自动重命名会预留目标名称，避免同时写入同一个新文件', async t => {
  const f = fixture(t)
  settings.overwriteBehavior = 'rename'
  const gate = deferred()
  const calls = []
  api.pathExists = async (_session, path) => path === '/uploads/file.txt'
  api.uploadFile = async options => {
    calls.push(options)
    await gate.promise
  }
  const batch = f.uploads.uploadPaths([
    'C:/first/file.txt',
    'C:/second/file.txt',
  ])
  await tick()
  await tick()
  assert.deepEqual(
    calls.map(call => call.remotePath),
    ['/uploads/file (1).txt', '/uploads/file (2).txt']
  )
  gate.resolve()
  await batch
})

test('并发设为 1 时保留排队与取消能力', async t => {
  const f = fixture(t)
  settings.maxFileTransfers = 1
  const gates = []
  api.uploadFile = async () => {
    const gate = deferred()
    gates.push(gate)
    await gate.promise
  }
  const batch = f.uploads.uploadPaths(['C:/one', 'C:/two', 'C:/three'])
  await tick()
  await tick()
  assert.equal(gates.length, 1)
  const queued = f.store.tasks.find(task => task.status === 'queued')
  await f.store.cancel(queued.id)
  gates[0].resolve()
  await tick()
  assert.equal(gates.length, 2)
  gates[1].resolve()
  await batch
  assert.equal(f.store.completedTasks.length, 2)
  assert.equal(
    f.store.tasks.filter(task => task.status === 'cancelled').length,
    1
  )
})

test('一键取消会终止排队、运行与暂停中的全部任务', async t => {
  const f = fixture(t)
  settings.maxFileTransfers = 1
  const cancelled = []
  const gates = []
  api.cancelTransfer = async taskId => {
    cancelled.push(taskId)
    gates.forEach(gate => gate.reject(new Error('cancelled')))
  }
  api.uploadFile = async () => {
    const gate = deferred()
    gates.push(gate)
    await gate.promise
  }
  const batch = f.uploads.uploadPaths(['C:/one', 'C:/two', 'C:/three'])
  await tick()
  await tick()
  assert.equal(f.store.activeTasks.length, 3)
  await f.store.cancelAll()
  await tick()
  assert.equal(f.store.activeTasks.length, 0)
  assert.equal(
    f.store.tasks.filter(task => task.status === 'cancelled').length,
    3
  )
  assert.equal(cancelled.length, 1)
  await batch
})

test('数据库导出复用传输队列、行数进度和完成历史', async t => {
  const { store } = fixture(t)
  const gate = deferred()
  const done = store.exportFile({
    fileName: 'result.xlsx',
    source: 'demo.events',
    target: 'C:/result.xlsx',
    connectionName: 'DB',
    run: async context => {
      context.progress({ phase: 'reading', processedRows: 1000 })
      await gate.promise
      context.progress({
        phase: 'writing',
        totalBytes: 2048,
        transferredBytes: 1024,
      })
      return 'C:/result.xlsx'
    },
  })
  await tick()
  assert.equal(store.panelOpen, true)
  assert.equal(store.activeTasks[0].processedRows, 1000)
  assert.equal(store.activeTasks[0].totalBytes, 0)
  gate.resolve()
  assert.equal(await done, 'C:/result.xlsx')
  assert.equal(store.tasks[0].status, 'completed')
  assert.equal(store.tasks[0].transferredBytes, 2048)
  assert.equal(store.tasks[0].localPath, 'C:/result.xlsx')
  assert.equal(store.unreadCount, 1)
})

test('数据库导出取消后忽略迟到进度，排队任务取消后不再执行', async t => {
  const { store } = fixture(t)
  settings.maxFileTransfers = 1
  const gate = deferred()
  let cancelled = 0,
    queuedRan = false
  const first = store.exportFile({
    fileName: 'first.csv',
    source: 'db.first',
    target: 'C:/first.csv',
    connectionName: 'DB',
    run: async context => {
      context.bindCancel(async () => {
        cancelled++
      })
      await gate.promise
      context.progress({ transferredBytes: 100, totalBytes: 100 })
      return 'C:/first.csv'
    },
  })
  await tick()
  const second = store.exportFile({
    fileName: 'second.csv',
    source: 'db.second',
    target: 'C:/second.csv',
    connectionName: 'DB',
    run: async () => {
      queuedRan = true
      return 'C:/second.csv'
    },
  })
  const running = store.tasks.find(task => task.fileName === 'first.csv')
  const queued = store.tasks.find(task => task.fileName === 'second.csv')
  assert.equal(queued.status, 'queued')
  await store.cancelAll()
  gate.resolve()
  assert.equal(await first, null)
  assert.equal(await second, null)
  assert.equal(cancelled, 1)
  assert.equal(queuedRan, false)
  onTransfer({
    taskId: running.id,
    status: 'completed',
    transferredBytes: 100,
    totalBytes: 100,
    error: null,
    localPath: 'C:/first.csv',
  })
  assert.equal(running.status, 'cancelled')
})

test('数据库编解码串行运行，同时保留 SSH 的传输并发', async t => {
  const { store } = fixture(t)
  settings.maxFileTransfers = 3
  const gate = deferred()
  const started = []
  const make = name =>
    store.exportFile({
      fileName: name,
      source: 'db.table',
      target: `C:/${name}`,
      connectionName: 'DB',
      run: async () => {
        started.push(name)
        if (name === 'one') await gate.promise
        return `C:/${name}`
      },
    })
  const first = make('one')
  await tick()
  const second = make('two')
  await tick()
  assert.deepEqual(started, ['one'])
  assert.equal(
    store.tasks.find(task => task.fileName === 'two').status,
    'queued'
  )
  gate.resolve()
  await Promise.all([first, second])
  assert.deepEqual(started, ['one', 'two'])
})

test('数据库导入使用上传方向并保留目标库名称', async t => {
  const { store } = fixture(t)
  let queuedId
  await store.exportFile({
    kind: 'database-import',
    fileName: 'users.xlsx',
    source: 'C:/users.xlsx',
    target: 'demo',
    connectionName: 'DB',
    onQueued: id => {
      queuedId = id
    },
    run: async context => {
      context.progress({ processedRows: 5 })
      return 'C:/users.xlsx'
    },
  })
  const task = store.tasks.find(task => task.id === queuedId)
  assert.equal(task.direction, 'upload')
  assert.equal(task.target, 'demo')
  assert.equal(task.processedRows, 5)
  assert.equal(task.status, 'completed')
})
