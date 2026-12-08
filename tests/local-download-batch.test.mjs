import assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectScope } from 'vue'
import { dataModule, sourceLoader } from './helpers/source-module.mjs'

const fixture = {
  entries: [],
  jobs: [],
  errors: [],
  notifications: [],
  settings: { overwriteBehavior: 'ask' },
}
globalThis.localDownloadFixture = fixture
const load = sourceLoader({
  '@/api/workspace-files': dataModule(`
    export const listLocalDirectory = async path => ({ path, entries: globalThis.localDownloadFixture.entries })
  `),
  '@/composables/useFileTransfers': dataModule(`
    const fixture = globalThis.localDownloadFixture
    export const useFileTransfers = () => ({
      download(options) { return new Promise(resolve => fixture.jobs.push({ options, resolve })) },
      recordDownloadError(options, error) { fixture.errors.push({ options, error }) },
    })
  `),
  '@/composables/useSettings': dataModule(`
    export const useSettings = () => ({ settings: globalThis.localDownloadFixture.settings })
  `),
  '@/composables/useToast': dataModule(`
    export const toast = { info: text => globalThis.localDownloadFixture.notifications.push(text) }
  `),
})
const { useLocalDownloadBatch } = await load(
  'src/composables/useLocalDownloadBatch.ts'
)

const file = (name, kind = 'file') => ({ path: `/remote/${name}`, name, kind })
const batch = files => ({
  sessionId: 'session',
  directory: 'C:\\target',
  files,
})
const tick = async () => {
  for (let index = 0; index < 16; index++) await Promise.resolve()
}

test('双栏卸载不取消批量下载，后续批次不能覆盖已排队的目标', async () => {
  const pane = effectScope()
  const host = useLocalDownloadBatch()
  const first = pane.run(() =>
    useLocalDownloadBatch().enqueue(batch([file('A.txt'), file('B.txt')]))
  )
  pane.stop()
  const second = host.enqueue(batch([file('a.txt')]))
  await tick()
  assert.equal(fixture.jobs.length, 2)
  assert.equal(host.conflict.value.name, 'a.txt')
  assert.equal(host.conflict.value.allowOverwrite, false)
  host.decide('overwrite')
  assert.ok(host.conflict.value)
  host.decide('rename')
  await tick()
  assert.equal(fixture.jobs.length, 3)
  assert.equal(fixture.jobs[2].options.localPath, 'C:\\target/a (1).txt')
  assert.equal(fixture.jobs[2].options.overwrite, false)
  for (const { options, resolve } of fixture.jobs.splice(0))
    resolve(options.localPath)
  assert.equal((await first).completed, 2)
  assert.equal((await second).completed, 1)
})

test('取消冲突预检不会启动下载，文件与目录同名不能覆盖', async () => {
  fixture.entries = [{ name: 'existing', directory: true }]
  fixture.settings.overwriteBehavior = 'overwrite'
  const host = useLocalDownloadBatch()
  const operation = host.enqueue(batch([file('new.txt'), file('existing')]))
  await tick()
  assert.equal(host.conflict.value.name, 'existing')
  assert.equal(host.conflict.value.allowOverwrite, false)
  assert.equal(fixture.jobs.length, 0)
  host.decide('cancel')
  assert.deepEqual(await operation, {
    directory: 'C:\\target',
    completed: 0,
    failed: 0,
    skipped: 2,
  })
  assert.equal(fixture.jobs.length, 0)
})

test('常规文件显式覆盖沿用实际目标名称，非法名称单独记为失败', async () => {
  fixture.entries = [{ name: 'Existing.txt', directory: false }]
  fixture.settings.overwriteBehavior = 'overwrite'
  const host = useLocalDownloadBatch()
  const operation = host.enqueue(batch([file('existing.txt'), file('NUL.txt')]))
  await tick()
  const [{ resolve, options }] = fixture.jobs.splice(0)
  assert.equal(options.localPath, 'C:\\target/Existing.txt')
  assert.equal(options.overwrite, true)
  assert.equal(fixture.errors[0].options.remotePath, '/remote/NUL.txt')
  assert.equal(host.conflict.value, null)
  resolve(options.localPath)
  assert.deepEqual(await operation, {
    directory: 'C:\\target',
    completed: 1,
    failed: 1,
    skipped: 0,
  })
})

test('批次的保留两份决定优先于全局覆盖设置', async () => {
  fixture.entries = [
    { name: 'existing', directory: true },
    { name: 'existing.txt', directory: false },
  ]
  fixture.settings.overwriteBehavior = 'overwrite'
  const host = useLocalDownloadBatch()
  const operation = host.enqueue(
    batch([file('existing'), file('existing.txt')])
  )
  await tick()
  host.always.value = true
  host.decide('rename')
  await tick()
  assert.equal(host.conflict.value, null)
  assert.deepEqual(
    fixture.jobs.map(job => job.options.localPath),
    ['C:\\target/existing (1)', 'C:\\target/existing (1).txt']
  )
  for (const { options, resolve } of fixture.jobs.splice(0))
    resolve(options.localPath)
  assert.equal((await operation).completed, 2)
})
