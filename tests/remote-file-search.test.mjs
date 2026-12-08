import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sourceLoader } from './helpers/source-module.mjs'

const { searchRemoteFileNames } = await sourceLoader()(
  'src/utils/remote-file-search.ts'
)

test('递归搜索逐目录发布匹配项，跳过隐藏项、符号链接的目标和不可读取的子目录', async () => {
  const reads = []
  const progress = []
  await searchRemoteFileNames({
    directory: '/root',
    query: 'LOG',
    showHidden: false,
    signal: new AbortController().signal,
    listDirectory: async path => {
      reads.push(path)
      if (path === '/root/private') throw new Error('Permission denied')
      return {
        path,
        entries:
          path === '/root'
            ? [
                { path: '/root/log.txt', name: 'log.txt', kind: 'file' },
                { path: '/root/logs', name: 'logs', kind: 'directory' },
                { path: '/root/.hidden', name: '.hidden', kind: 'directory' },
                { path: '/root/link', name: 'link', kind: 'symlink' },
                { path: '/root/private', name: 'private', kind: 'directory' },
              ]
            : [
                {
                  path: '/root/logs/debug.log',
                  name: 'debug.log',
                  kind: 'file',
                },
              ],
      }
    },
    onProgress: event => progress.push(event),
  })
  assert.deepEqual(reads, ['/root', '/root/logs', '/root/private'])
  assert.deepEqual(
    progress.flatMap(event =>
      event.matches.map(item => [item.directory, item.entry.name])
    ),
    [
      ['/root', 'log.txt'],
      ['/root', 'logs'],
      ['/root/logs', 'debug.log'],
    ]
  )
  assert.equal(progress.at(-1).skipped, 1)
})

test('取消递归搜索时丢弃尚未完成的读取，达到结果上限时停止发布', async () => {
  const controller = new AbortController()
  const pending = Promise.withResolvers()
  const progress = []
  const cancelled = searchRemoteFileNames({
    directory: '/',
    query: 'file',
    showHidden: true,
    signal: controller.signal,
    listDirectory: () => pending.promise,
    onProgress: event => progress.push(event),
  })
  controller.abort()
  pending.resolve({
    path: '/',
    entries: [{ name: 'file.txt', path: '/file.txt', kind: 'file' }],
  })
  await cancelled
  assert.deepEqual(progress, [])

  await searchRemoteFileNames({
    directory: '/',
    query: 'file',
    showHidden: true,
    signal: new AbortController().signal,
    listDirectory: async () => ({
      path: '/',
      entries: Array.from({ length: 260 }, (_, index) => ({
        name: `file-${index}`,
        path: `/file-${index}`,
        kind: 'file',
      })),
    }),
    onProgress: event => progress.push(event),
  })
  assert.equal(progress[0].matches.length, 250)
  assert.equal(progress[0].limited, true)
})
