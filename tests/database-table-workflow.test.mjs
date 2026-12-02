import assert from 'node:assert/strict'
import { test } from 'node:test'
import { all, flush, mountTable, text } from './helpers/database-table.mjs'

/** 返回能辨别来源、目标页和列顺序的模拟数据库读取结果。 */
function rowPage(_id, query) {
  return {
    offset: query.offset,
    limit: query.limit,
    hasMore: false,
    elapsedMs: 1,
    columns: [
      { name: 'name', dataType: 'varchar' },
      { name: 'id', dataType: 'int' },
    ],
    rows: [[query.table, String(query.offset + 1)]],
  }
}

test('页码支持键盘输入和取消；合法目标直接读取对应偏移', async t => {
  const { root, button, calls } = await mountTable(t, {
    handlers: { fetchRows: rowPage },
  })
  await button('第 1 页').props.onClick()
  const field = all(root).find(el => el.props['aria-label'] === '目标页码')
  const form = field.parent
  const event = { preventDefault() {}, stopPropagation() {} }
  for (const target of [NaN, 0, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
    field.valueAsNumber = target
    form.props.onSubmit(event)
    assert.equal(calls.fetchRows.length, 1)
  }
  form.props.onKeydown({ ...event, key: 'Escape' })
  await flush()
  assert.ok(button('第 1 页'))
  assert.equal(calls.fetchRows.length, 1)
  await button('第 1 页').props.onClick()
  const nextField = all(root).find(el => el.props['aria-label'] === '目标页码')
  nextField.valueAsNumber = 8
  nextField.parent.props.onSubmit(event)
  await flush()
  assert.equal(calls.fetchRows.at(-1)[1].offset, 700)
  assert.ok(button('第 8 页'))
})

test('有草稿时跳页先确认，取消保留原页，提交后跳页并作废旧行数', async t => {
  const count = Promise.withResolvers()
  const view = await mountTable(t, {
    handlers: { fetchRows: rowPage, countRows: () => count.promise },
  })
  const byTitle = title => all(view.root).find(el => el.props.title === title)
  const dialog = () => all(view.root).find(el => el.type === 'dialog')
  /** 在实际页码输入器里提交目标，触发与键盘 Enter 相同的表单事件。 */
  async function jump() {
    await view.button('第 1 页').props.onClick()
    const input = all(view.root).find(
      el => el.props['aria-label'] === '目标页码'
    )
    input.valueAsNumber = 5
    input.parent.props.onSubmit({ preventDefault() {} })
    await flush()
  }
  byTitle('统计总行数').props.onClick()
  view.button('新增行').props.onClick()
  await flush()
  const draft = all(view.root).find(
    el => el.props['data-type'] === 'varchar(100)'
  )
  draft.props.onInput('保留这个值')
  await flush()
  await jump()
  assert.equal(view.calls.fetchRows.length, 1)
  dialog().props.onClose()
  await flush()
  assert.equal(draft.props.value, '保留这个值')
  assert.ok(view.button('第 1 页'))
  await jump()
  view.button('提交并继续').props.onClick()
  await flush()
  dialog().props.onConfirm()
  await flush()
  assert.deepEqual(view.calls.mutateRows[0][1].mutations, [
    { type: 'insert', values: [{ column: 'name', value: '保留这个值' }] },
  ])
  assert.ok(view.button('第 5 页'))
  count.resolve(10)
  await flush()
  assert.doesNotMatch(text(byTitle('统计总行数')), /精确 10 行/)
  assert.equal(byTitle('统计总行数').props.disabled, false)
})

test('切表时旧统计不会覆盖新统计或解锁按钮；统计不会清除读行错误', async t => {
  const old = Promise.withResolvers()
  const current = Promise.withResolvers()
  const view = await mountTable(t, {
    handlers: {
      countRows: (_id, _schema, name) =>
        name === 'items' ? old.promise : current.promise,
      fetchRows: (id, query) => {
        if (query.table === 'archive') throw new Error('暂时无法读取记录')
        return rowPage(id, query)
      },
    },
  })
  const count = () => all(view.root).find(el => el.props.title === '统计总行数')
  count().props.onClick()
  count().props.onClick()
  assert.equal(view.calls.countRows.length, 1)
  view.props.object = {
    ...view.props.object,
    name: 'archive',
    identity: 'demo.archive',
  }
  await flush()
  assert.equal(count().props.disabled, false)
  count().props.onClick()
  old.resolve(99)
  await flush()
  assert.equal(count().props.disabled, true)
  assert.doesNotMatch(text(view.root), /精确 99 行/)
  current.resolve(3)
  await flush()
  assert.match(text(count()), /精确 3 行/)
  assert.match(text(view.root), /暂时无法读取记录/)
  assert.ok(view.button('重试'))
})

test('导出取可见列和成功页的条件，排队后切表仍从原表读取', async t => {
  const filter = { column: 'id', operator: 'equals', value: '42' }
  const view = await mountTable(t, {
    props: { filterNonce: 1, presetFilters: [filter] },
    handlers: { fetchRows: rowPage },
  })
  view.props.filterNonce = 2
  view.props.presetFilters = [{ ...filter, value: '999' }]
  view.handlers.fetchRows = () => {
    throw new Error('新条件读行失败')
  }
  await flush()
  const menu = all(view.root).find(el => el.type === 'export-menu')
  assert.equal(menu.props.rowsAvailable, true)
  assert.deepEqual(
    menu.props.data.columns.map(column => column.name),
    ['name', 'id']
  )
  assert.deepEqual(menu.props.data.rows, [['items', '1']])
  const loader = menu.props.loadAll()
  view.handlers.fetchRows = rowPage
  view.props.object = {
    ...view.props.object,
    name: 'archive',
    identity: 'demo.archive',
  }
  await flush()
  const output = await loader({
    signal: new AbortController().signal,
    onProgress() {},
  })
  const [id, request] = view.calls.fetchRows.at(-1)
  assert.equal(id, 'export')
  assert.deepEqual(request.filters, [filter])
  assert.equal(request.table, 'items')
  assert.deepEqual(output.rows, [['items', '1']])
  assert.deepEqual(view.calls.disconnect, [['export']])
})

test('整表分批导出发现列顺序变化时终止，释放会话且不写入不匹配的批次', async t => {
  const view = await mountTable(t, { handlers: { fetchRows: rowPage } })
  const loader = all(view.root)
    .find(el => el.type === 'export-menu')
    .props.loadAll()
  view.handlers.fetchRows = (id, request) => {
    const result = rowPage(id, request)
    if (request.offset === 0) result.hasMore = true
    else result.columns.reverse()
    return result
  }
  const written = []
  await assert.rejects(
    loader({
      signal: new AbortController().signal,
      onProgress() {},
      onRows: async rows => written.push(...rows),
    }),
    /导出期间列已改变/
  )
  assert.deepEqual(written, [['items', '1']])
  assert.deepEqual(view.calls.disconnect, [['export']])
})
