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
async function fixture(t) {
  requests.length = 0
  const scope = effectScope()
  const session = ref('first')
  const files = scope.run(() => useRemoteFiles(session))
  t.after(() => scope.stop())
  requests[0].resolve({ path: '/home', entries: [] })
  await new Promise(resolve => setImmediate(resolve))
  return { files, session, scope }
}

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
