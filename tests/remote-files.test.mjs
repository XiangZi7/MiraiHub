import assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectScope, nextTick, ref } from 'vue'
import { dataModule, sourceLoader } from './helpers/source-module.mjs'

const nativeUrl = dataModule(`
  export const requests = []
  export const errorMessage = error => error.message
  export function listDirectory(id, path) {
    const { promise, resolve, reject } = Promise.withResolvers()
    requests.push({ id, path, resolve, reject })
    return promise
  }
`)
const vueUrl = JSON.stringify(import.meta.resolve('vue'))
const load = sourceLoader({
  '@/api/ssh': nativeUrl,
  vue: dataModule(`
    export * from ${vueUrl}
    export { onScopeDispose as onBeforeUnmount } from ${vueUrl}
  `),
})
const { requests } = await import(nativeUrl)
const { useRemoteFiles } = await load('src/composables/useRemoteFiles.ts')

/** 启动真实目录浏览逻辑，测试逐个决定列表请求的完成时间。 */
async function fixture(t, connection) {
  requests.length = 0
  const scope = effectScope()
  const session = ref('first')
  const files = scope.run(() => useRemoteFiles(session, connection))
  t.after(() => scope.stop())
  requests[0].resolve({ path: '/home', entries: [] })
  await new Promise(resolve => setImmediate(resolve))
  return { files, session, scope }
}

test('收藏和上次成功目录按连接隔离，旧位置失效时回到主目录', async t => {
  const connection = ref('saved-first')
  const { files, session } = await fixture(t, connection)
  const navigate = files.load('/deploy')
  requests.at(-1).resolve({ path: '/deploy', entries: [] })
  await navigate
  files.addBookmark('生产部署')
  assert.deepEqual(files.bookmarks.value, [
    { name: '生产部署', path: '/deploy' },
  ])

  connection.value = 'saved-second'
  session.value = 'other'
  await nextTick()
  assert.deepEqual(files.bookmarks.value, [])
  assert.equal(requests.at(-1).path, '')
  requests.at(-1).resolve({ path: '/other', entries: [] })
  await new Promise(resolve => setImmediate(resolve))

  connection.value = 'saved-first'
  session.value = 'reconnect'
  await nextTick()
  assert.equal(requests.at(-1).path, '/deploy')
  requests.at(-1).reject(new Error('removed'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.at(-1).path, '')
  assert.equal(files.error.value, '')
  requests.at(-1).resolve({ path: '/home', entries: [] })
  files.removeBookmark('/deploy')
  assert.deepEqual(files.bookmarks.value, [])
})

test('按大小或修改时间排序保留目录优先，同目录刷新保留有效焦点', async t => {
  const { files } = await fixture(t)
  const entries = [
    {
      kind: 'file',
      name: 'a.txt',
      path: '/home/a.txt',
      size: 7,
      modifiedAt: 1,
    },
    {
      kind: 'directory',
      name: 'docs',
      path: '/home/docs',
      size: 0,
      modifiedAt: 2,
    },
    {
      kind: 'file',
      name: 'b.txt',
      path: '/home/b.txt',
      size: 3,
      modifiedAt: 3,
    },
  ]
  const first = files.refresh()
  requests.at(-1).resolve({ path: '/home', entries })
  await first
  files.selected.value = '/home/a.txt'
  files.sort.value = { key: 'size', direction: 'ascending' }
  assert.deepEqual(
    files.sortedEntries.value.map(item => item.name),
    ['docs', 'b.txt', 'a.txt']
  )
  files.sort.value = { key: 'modified', direction: 'ascending' }
  assert.deepEqual(
    files.sortedEntries.value.map(item => item.name),
    ['docs', 'a.txt', 'b.txt']
  )
  const refresh = files.refresh()
  requests.at(-1).resolve({ path: '/home', entries })
  await refresh
  assert.equal(files.selected.value, '/home/a.txt')
})

test('回收站开关按保存的连接隔离，重连沿用同一连接的自定义位置', async t => {
  const connection = ref('trash-profile-one')
  const { files, session } = await fixture(t, connection)
  assert.deepEqual(files.trashPreferences.value, {
    enabled: false,
    directory: '',
  })
  files.saveTrashPreferences({ enabled: true, directory: ' /data/.trash ' })

  connection.value = 'trash-profile-two'
  session.value = 'trash-session-two'
  await nextTick()
  requests.at(-1).resolve({ path: '/home', entries: [] })
  assert.deepEqual(files.trashPreferences.value, {
    enabled: false,
    directory: '',
  })

  connection.value = 'trash-profile-one'
  session.value = 'trash-reconnected'
  await nextTick()
  requests.at(-1).resolve({ path: '/home', entries: [] })
  assert.deepEqual(files.trashPreferences.value, {
    enabled: true,
    directory: '/data/.trash',
  })

  connection.value = undefined
  session.value = 'trash-temporary'
  await nextTick()
  requests.at(-1).resolve({ path: '/home', entries: [] })
  files.saveTrashPreferences({ enabled: true, directory: '' })
  session.value = 'trash-temporary-reconnected'
  await nextTick()
  requests.at(-1).resolve({ path: '/home', entries: [] })
  assert.deepEqual(files.trashPreferences.value, {
    enabled: false,
    directory: '',
  })
})

test('后台刷新遇到连续导航时保留最后选择的目录和历史', async t => {
  const { files } = await fixture(t)
  const earlier = files.load('/first')
  const refresh = files.refresh()
  const latest = files.load('/second')
  requests.at(-1).resolve({ path: '/second', entries: [{ name: 'second' }] })
  await latest
  await refresh
  requests[1].resolve({ path: '/first', entries: [] })
  assert.equal(await earlier, false)
  assert.deepEqual(
    requests.map(r => r.path),
    ['', '/first', '/second']
  )
  assert.equal(files.path.value, '/second')
  assert.deepEqual(files.entries.value, [{ name: 'second' }])
  assert.equal(files.canGoBack.value, true)
  const back = files.goBack()
  assert.equal(requests.at(-1).path, '/home')
  requests.at(-1).resolve({ path: '/home', entries: [] })
  await back
  assert.equal(files.canGoForward.value, true)
})

test('导航失败后合并补读原目录，补读期间发生的变更也会再读取一次', async t => {
  const { files } = await fixture(t)
  const navigation = files.load('/missing')
  const first = files.refresh()
  const second = files.refresh()
  requests[1].reject(new Error('directory missing'))
  assert.equal(await navigation, false)
  assert.deepEqual(
    requests.map(r => r.path),
    ['', '/missing', '/home']
  )

  const third = files.refresh()
  requests[2].resolve({ path: '/home', entries: [{ name: 'first.txt' }] })
  await Promise.all([first, second])
  assert.deepEqual(
    requests.map(r => r.path),
    ['', '/missing', '/home', '/home']
  )
  requests[3].resolve({ path: '/home', entries: [{ name: 'latest.txt' }] })
  await third
  assert.deepEqual(files.entries.value, [{ name: 'latest.txt' }])
  assert.equal(files.loading.value, false)
  assert.equal(files.canGoBack.value, false)
})

test('切换会话、卸载都会结束等待中的刷新，旧列表响应不会触发新读取', async t => {
  const { files, session, scope } = await fixture(t)
  const old = files.load('/old')
  const refresh = files.refresh()
  session.value = 'second'
  await nextTick()
  await refresh
  assert.deepEqual(
    requests.map(r => [r.id, r.path]),
    [
      ['first', ''],
      ['first', '/old'],
      ['second', ''],
    ]
  )
  requests[2].resolve({ path: '/home', entries: [{ name: 'new.txt' }] })
  requests[1].resolve({ path: '/old', entries: [] })
  assert.equal(await old, false)
  assert.deepEqual(files.entries.value, [{ name: 'new.txt' }])

  const pending = files.refresh()
  const queued = files.refresh()
  scope.stop()
  await queued
  requests[3].resolve({ path: '/home', entries: [] })
  await pending
  assert.equal(requests.length, 4)
  assert.deepEqual(files.entries.value, [{ name: 'new.txt' }])
})
