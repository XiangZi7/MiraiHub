import assert from 'node:assert/strict'
import { test } from 'node:test'
import { all, flush, mountTable, text } from './helpers/database-table.mjs'

// 组合式键盘处理器使用 Element 排除输入控件，虚拟 DOM 的事件直接发给数据网格。
globalThis.Element ??= class {}

const columns = [
  { name: 'id', dataType: 'int' },
  { name: 'name', dataType: 'varchar(100)' },
]

/** 使用稳定主键构造两页不同的行，以便检查提交的是哪一页。 */
function rowsPage(offset) {
  return {
    columns,
    rows: [
      [String(offset + 1), 'alpha'],
      [String(offset + 2), 'beta'],
    ],
    offset,
    limit: 100,
    hasMore: offset === 0,
  }
}

/** 把按键送到实际数据网格，使用 Ctrl+Home 回到首行首列。 */
function pressGrid(root, keys) {
  const grid = all(root).find(el => el.props.role === 'grid')
  for (const key of keys)
    grid.props.onKeydown({ key, ctrlKey: key === 'Home', preventDefault() {} })
}

/** 通过工具栏和新增行输入框填写草稿，保留真实的提交确认流程。 */
async function insertDraft(view, name) {
  view.button('新增行').props.onClick()
  await flush()
  const input = all(view.root).find(
    el => el.props['data-type'] === 'varchar(100)'
  )
  input.props.onInput(name)
  await flush()
  return input
}

/** 找到当前挂载的提交确认框，供测试操作其确认、取消及预览内容。 */
function dialog(root) {
  return all(root).find(el => el.type === 'dialog')
}

test('翻页在途与读取失败时，键盘不能将旧页草稿套到下一页的主键', async t => {
  const nextPage = Promise.withResolvers()
  const view = await mountTable(t, {
    handlers: {
      fetchRows: (_id, { offset }) => (offset ? nextPage.promise : rowsPage(0)),
    },
  })
  all(view.root)
    .find(el => el.props.title === '下一页')
    .props.onClick()
  await flush()
  pressGrid(view.root, ['Home', 'ArrowRight', 'Delete'])
  await flush()
  assert.equal(view.button('新增行').props.disabled, true)
  assert.equal(view.button('提交').props.disabled, true)

  nextPage.reject(new Error('read failed'))
  await flush()
  pressGrid(view.root, ['Home', 'ArrowRight', 'Delete'])
  await flush()
  assert.equal(view.button('新增行').props.disabled, true)
  assert.equal(view.button('提交').props.disabled, true)
  assert.equal(view.calls.previewMutations.length, 0)

  view.handlers.fetchRows = (_id, { offset }) => rowsPage(offset)
  view.button('重试').props.onClick()
  await flush()
  assert.equal(view.button('新增行').props.disabled, false)
  assert.equal(view.button('提交').props.disabled, true)
  pressGrid(view.root, ['Home', 'ArrowRight', 'Delete'])
  await flush()
  view.button('提交').props.onClick()
  await flush()
  assert.deepEqual(view.calls.previewMutations[0][1].mutations, [
    {
      type: 'update',
      keys: [{ column: 'id', value: '101' }],
      changes: [{ column: 'name', value: null }],
    },
  ])
})

test('反向编辑多行后预览保持页面顺序，再追加新增行', async t => {
  const view = await mountTable(t, {
    handlers: { fetchRows: () => rowsPage(0) },
  })
  pressGrid(view.root, [
    'Home',
    'ArrowRight',
    'ArrowDown',
    'Delete',
    'ArrowUp',
    'Delete',
  ])
  await insertDraft(view, 'additional row')
  view.button('提交').props.onClick()
  await flush()
  assert.deepEqual(view.calls.previewMutations[0][1].mutations, [
    {
      type: 'update',
      keys: [{ column: 'id', value: '1' }],
      changes: [{ column: 'name', value: null }],
    },
    {
      type: 'update',
      keys: [{ column: 'id', value: '2' }],
      changes: [{ column: 'name', value: null }],
    },
    { type: 'insert', values: [{ column: 'name', value: 'additional row' }] },
  ])
})

test('取消并重新打开确认后忽略旧 SQL，重复确认只提交当前预览一次', async t => {
  const earlier = Promise.withResolvers()
  const write = Promise.withResolvers()
  const view = await mountTable(t, {
    handlers: {
      previewMutations: () => earlier.promise,
      mutateRows: () => write.promise,
    },
  })
  const input = await insertDraft(view, 'first')
  view.button('提交').props.onClick()
  await flush()
  dialog(view.root).props.onClose()
  await flush()
  input.props.onInput('second')
  await flush()
  view.handlers.previewMutations = () => ['SECOND']
  view.button('提交').props.onClick()
  await flush()
  earlier.resolve(['FIRST'])
  await flush()
  const confirm = dialog(view.root)
  assert.match(text(confirm), /SECOND/)
  assert.doesNotMatch(text(confirm), /FIRST/)
  confirm.props.onConfirm()
  confirm.props.onConfirm()
  await flush()
  assert.equal(view.calls.mutateRows.length, 1)
  assert.deepEqual(view.calls.mutateRows[0], view.calls.previewMutations[1])
  assert.equal(view.button('新增行').props.disabled, true)
  assert.equal(input.props.disabled, true)
  write.reject(new Error('write failed'))
  await flush()
  assert.equal(view.button('提交').props.disabled, false)
  assert.equal(input.props.value, 'second')
})

test('旧会话的写入成功不会清空新会话草稿或刷新新表', async t => {
  const write = Promise.withResolvers()
  const view = await mountTable(t, {
    handlers: { mutateRows: () => write.promise },
  })
  await insertDraft(view, 'old')
  view.button('提交').props.onClick()
  await flush()
  dialog(view.root).props.onConfirm()
  await flush()
  view.props.sessionId = 'reconnected'
  await flush()
  assert.equal(view.button('新增行').props.disabled, false)
  const input = await insertDraft(view, 'new')
  const before = view.calls.fetchRows.length
  write.resolve({ rowsAffected: 1, elapsedMs: 5 })
  await flush()
  assert.equal(view.calls.fetchRows.length, before)
  assert.equal(view.button('提交').props.disabled, false)
  assert.equal(input.props.value, 'new')
  view.button('提交').props.onClick()
  await flush()
  assert.equal(view.calls.previewMutations.at(-1)[0], 'reconnected')
})

test('写入期间收到外键跳转时，提交结束后加载最新的目标条件', async t => {
  const write = Promise.withResolvers()
  const view = await mountTable(t, {
    handlers: { mutateRows: () => write.promise },
  })
  await insertDraft(view, 'created')
  view.button('提交').props.onClick()
  await flush()
  dialog(view.root).props.onConfirm()
  const filter = { column: 'id', operator: 'equals', value: '2' }
  view.props.presetFilters = [filter]
  view.props.filterNonce = 1
  await flush()
  assert.equal(view.calls.fetchRows.length, 1)

  write.resolve({ rowsAffected: 1, elapsedMs: 5 })
  await flush()
  assert.deepEqual(view.calls.fetchRows.at(-1)[1].filters, [filter])
  assert.equal(view.button('新增行').props.disabled, false)
})
