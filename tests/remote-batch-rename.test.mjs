import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sourceLoader } from './helpers/source-module.mjs'

const { executeRemoteBatchRename, planRemoteBatchRename } =
  await sourceLoader()('src/utils/remote-batch-rename.ts')
const directory = '/uploads'

/** 构造同一远端目录中的文件，测试时允许替换快照元数据。 */
function item(name, details = {}) {
  return {
    name,
    path: `${directory}/${name}`,
    kind: 'file',
    modifiedAt: 1,
    size: 12,
    linkTarget: null,
    ...details,
  }
}

test('三种规则保留文件扩展名，按预览顺序编号并进行字面替换', () => {
  const files = [
    item('z[1].txt'),
    item('.env'),
    item('photos.v1', { kind: 'directory' }),
  ]
  const listed = [...files].reverse()
  const plan = rule => planRemoteBatchRename(directory, files, listed, rule)
  assert.deepEqual(
    plan({ mode: 'affixes', prefix: 'arch-', suffix: '-old' }).rows.map(
      row => row.nextName
    ),
    ['arch-z[1]-old.txt', 'arch-.env-old', 'arch-photos.v1-old']
  )
  assert.deepEqual(
    plan({ mode: 'replace', find: '[1]', replacement: '$&' }).rows.map(
      row => row.nextName
    ),
    ['z$&.txt', '.env', 'photos.v1']
  )
  assert.deepEqual(
    plan({ mode: 'number', prefix: 'file-', start: 9, digits: 3 }).rows.map(
      row => row.nextName
    ),
    ['file-009.txt', 'file-010', 'file-011']
  )
  assert.equal(
    plan({ mode: 'number', prefix: '', start: -1, digits: 3 }).ready,
    false
  )
})

test('预览阻止隐藏目标重名、无效路径、重复目标和交叉占用', () => {
  const entries = [
    item('first'),
    item('xfirst'),
    item('.first', { kind: 'symlink' }),
  ]
  const plan = (files, rule) =>
    planRemoteBatchRename(directory, files, entries, rule)
  assert.equal(
    plan(entries.slice(0, 1), { mode: 'affixes', prefix: '.', suffix: '' })
      .rows[0].issue,
    'occupied'
  )
  assert.equal(
    plan(entries.slice(0, 1), { mode: 'affixes', prefix: '../', suffix: '' })
      .rows[0].issue,
    'invalidName'
  )
  assert.equal(
    plan(entries.slice(0, 2), { mode: 'replace', find: 'x', replacement: '' })
      .rows[1].issue,
    'duplicate'
  )
  assert.equal(
    plan(entries.slice(0, 2), { mode: 'affixes', prefix: 'x', suffix: '' })
      .rows[0].issue,
    'overlap'
  )
})

test('提交重读完整目录，有新冲突、源文件元数据变化或目录变化时不调用重命名', async () => {
  const files = [item('one.txt'), item('two.txt')]
  const rule = { mode: 'affixes', prefix: '.', suffix: '' }
  const preview = planRemoteBatchRename(directory, files, files, rule)
  const changes = [
    { path: directory, entries: [...files, item('.one.txt')] },
    {
      path: directory,
      entries: [item('one.txt', { modifiedAt: 123 }), files[1]],
    },
    { path: '/different', entries: files },
  ]
  for (const listing of changes) {
    const result = await executeRemoteBatchRename({
      directory,
      files,
      rule,
      preview,
      listDirectory: async () => listing,
      rename: async () => assert.fail('stale plan reached SSH write'),
      isCurrent: () => true,
    })
    assert.equal(result.status, 'stale')
  }
})

test('独立条目逐个执行，返回失败详情，停止后保留尚未处理的源文件', async () => {
  const files = [item('one'), item('two'), item('three')]
  const rule = { mode: 'affixes', prefix: 'old-', suffix: '' }
  const preview = planRemoteBatchRename(directory, files, files, rule)
  let active = true
  const calls = []
  const result = await executeRemoteBatchRename({
    directory,
    files,
    rule,
    preview,
    listDirectory: async () => ({
      path: directory,
      entries: [...files].reverse(),
    }),
    rename: async (source, destination) => {
      calls.push([source, destination])
      if (source.endsWith('/one')) throw new Error('Permission denied')
      active = false
    },
    isCurrent: () => active,
  })
  assert.deepEqual(calls, [
    ['/uploads/one', '/uploads/old-one'],
    ['/uploads/two', '/uploads/old-two'],
  ])
  assert.equal(result.status, 'finished')
  assert.deepEqual(
    result.outcomes.map(outcome => outcome.status),
    ['failed', 'completed']
  )
  assert.match(result.outcomes[0].error.message, /Permission denied/)
})
