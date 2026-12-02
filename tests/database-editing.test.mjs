import assert from 'node:assert/strict'
import { test } from 'node:test'
import { all, flush, mountTable, text } from './helpers/database-table.mjs'

test('新增行第一次填写字段就启用提交，预览包含当前字段值，不需要额外新增行', async t => {
  const { root, button, calls } = await mountTable(t)
  assert.equal(button('提交').props.disabled, true)
  button('新增行').props.onClick()
  await flush()
  assert.equal(button('提交').props.disabled, true)
  const input = type =>
    all(root).find(el => el.type === 'input' && el.props['data-type'] === type)
  input('varchar(100)').props.onInput('First row')
  await flush()
  assert.equal(button('提交').props.disabled, false)
  assert.match(text(button('提交')), /\(1\)/)
  input('datetime').props.onInput('2026-11-06 09:30:00')
  await flush()
  button('提交').props.onClick()
  await flush()
  assert.deepEqual(calls.previewMutations[0][1].mutations, [
    {
      type: 'insert',
      values: [
        { column: 'name', value: 'First row' },
        { column: 'created_at', value: '2026-11-06 09:30:00' },
      ],
    },
  ])
})

test('首次读行失败可以直接重试，读取成功后才显示空表状态', async t => {
  let failure = 'row request timed out'
  const { root, button, calls } = await mountTable(t, {
    handlers: {
      fetchRows(_id, { offset, limit }) {
        if (failure) throw new Error(failure)
        return {
          columns: [{ name: 'id', dataType: 'int' }],
          rows: [],
          offset,
          limit,
          hasMore: false,
        }
      },
    },
  })
  const alert = () => all(root).find(el => el.props.role === 'alert')
  assert.ok(alert())
  assert.match(text(alert()), /row request timed out/)
  assert.doesNotMatch(text(alert()), /上一次成功读取的数据/)
  assert.doesNotMatch(text(root), /这张表还没有数据/)

  failure = ''
  button('重试').props.onClick()
  await flush()
  assert.equal(alert(), undefined)
  assert.match(text(root), /这张表还没有数据/)
  assert.equal(calls.tableDetail.length, 1)
  assert.equal(calls.fetchRows.length, 2)

  failure = 'sort request timed out'
  all(root)
    .find(el => el.props['data-column'] === 'id')
    .props.onClick()
  await flush()
  assert.match(text(alert()), /显示的是上一次成功读取的数据/)
  assert.doesNotMatch(text(root), /这张表还没有数据/)
})

/** 通过实际行号和内容区分哪一份分页请求已经显示。 */
function rowsFor({ offset, limit, sort, filters }) {
  return {
    columns: [{ name: 'id', dataType: 'int' }],
    rows: [
      [String(offset + 1) + (sort?.column || '') + (filters[0]?.value || '')],
    ],
    hasMore: true,
    offset,
    limit,
    elapsedMs: 1,
  }
}

test('翻页、换页大小和排序失败仍显示旧页，重试精确重放刚才的请求', async t => {
  const { root, button, calls, handlers } = await mountTable(t, {
    handlers: { fetchRows: (_id, request) => rowsFor(request) },
  })
  const find = predicate => all(root).find(predicate)
  const byTitle = title => find(el => el.props.title === title)
  const rowNumber = () => text(find(el => 'data-row-header' in el.props)).trim()
  const pageSize = () => find(el => el.props['aria-label'] === '分页大小')
  const header = () => find(el => el.props['data-column'] === 'id')
  const pending = Promise.withResolvers()
  handlers.fetchRows = () => pending.promise
  byTitle('下一页').props.onClick()
  await flush()
  assert.match(text(root), /第 1 页/)
  assert.equal(rowNumber(), '1')
  pending.reject(new Error('timeout'))
  await flush()
  const failed = calls.fetchRows.at(-1)[1]
  assert.equal(failed.offset, 100)
  assert.match(text(root), /第 1 页/)
  assert.equal(byTitle('上一页').props.disabled, true)
  handlers.fetchRows = (_id, request) => rowsFor(request)
  button('重试').props.onClick()
  await flush()
  assert.deepEqual(calls.fetchRows.at(-1)[1], failed)
  assert.match(text(root), /第 2 页/)
  assert.equal(rowNumber(), '101')

  handlers.fetchRows = () => {
    throw new Error('page size failed')
  }
  pageSize().props.onChange('50')
  await flush()
  assert.equal(pageSize().props.value, '100')
  assert.equal(rowNumber(), '101')
  header().props.onClick()
  await flush()
  assert.equal(header().props['aria-sort'], 'none')
  assert.equal(calls.fetchRows.at(-1)[1].limit, 100)
  handlers.fetchRows = (_id, request) => rowsFor(request)
  button('重试').props.onClick()
  await flush()
  assert.equal(header().props['aria-sort'], 'ascending')
  assert.equal(rowNumber(), '1')
})

test('外键跳转筛选失败后保留旧筛选，重试后才切换筛选和行', async t => {
  const original = { column: 'id', operator: 'equals', value: 'original' }
  const next = { ...original, value: 'updated' }
  const { root, props, button, handlers, calls } = await mountTable(t, {
    props: { filterNonce: 1, presetFilters: [original] },
    handlers: { fetchRows: (_id, request) => rowsFor(request) },
  })
  handlers.fetchRows = () => {
    throw new Error('filter failed')
  }
  props.presetFilters = [next]
  props.filterNonce = 2
  await flush()
  assert.ok(all(root).some(el => el.props.title === 'original'))
  assert.ok(!all(root).some(el => el.props.title === 'updated'))
  handlers.fetchRows = (_id, request) => rowsFor(request)
  button('重试').props.onClick()
  await flush()
  assert.deepEqual(calls.fetchRows.at(-1)[1].filters, [next])
  assert.ok(all(root).some(el => el.props.title === 'updated'))
  assert.match(text(root), /1updated/)

  const pending = Promise.withResolvers()
  handlers.fetchRows = () => pending.promise
  all(root)
    .find(el => el.props['aria-label'] === '筛选方式')
    .props.onChange('isNull')
  await flush()
  button('添加条件').props.onClick()
  await flush()
  const remove = all(root).filter(el => el.props.title === '移除条件')
  assert.equal(remove.length, 1)
  assert.equal(remove[0].props.disabled, true)
  pending.reject(new Error('append filter failed'))
  await flush()
  const request = calls.fetchRows.at(-1)[1]
  assert.deepEqual(
    request.filters.map(filter => filter.operator),
    ['equals', 'isNull']
  )
  assert.equal(all(root).filter(el => el.props.title === '移除条件').length, 1)
  assert.ok(all(root).some(el => el.props.title === 'updated'))
})

test('重连读取新结构期间旧行先返回，不会在新连接首次读行失败时展示旧页', async t => {
  const { root, props, handlers } = await mountTable(t)
  const old = Promise.withResolvers()
  const detail = Promise.withResolvers()
  const readDetail = handlers.tableDetail
  handlers.fetchRows = () => old.promise
  all(root)
    .find(el => el.props['data-column'] === 'id')
    .props.onClick()
  props.sessionId = 'new'
  handlers.tableDetail = async (...args) => {
    await detail.promise
    return readDetail(...args)
  }
  await flush()
  old.resolve(rowsFor({ offset: 100, limit: 100, filters: [] }))
  await flush()
  handlers.fetchRows = () => {
    throw new Error('new connection failed')
  }
  detail.resolve()
  await flush()
  assert.match(text(root), /new connection failed/)
  assert.doesNotMatch(text(root), /显示的是上一次成功读取的数据/)
  assert.ok(!all(root).some(el => 'data-row-header' in el.props))
})
