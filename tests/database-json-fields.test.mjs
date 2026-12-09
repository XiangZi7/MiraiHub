import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sourceLoader } from './helpers/source-module.mjs'

const { databaseJsonFieldAt } = await sourceLoader()(
  'src/utils/database-json-fields.ts'
)

test('属性名、冒号和值定位到最内层字段，数字保持原始精度', () => {
  const source =
    '{"paid_entry": {"seconds" : 9007199254740993123}, "enabled": true}'
  const field = { path: '/paid_entry/seconds', value: '9007199254740993123' }
  const name = source.indexOf('"seconds"')
  const number = source.indexOf(field.value)

  for (const offset of [name, name + 5, name + 10, number, number + 19])
    assert.deepEqual(databaseJsonFieldAt(source, offset), field)

  assert.deepEqual(databaseJsonFieldAt(source, source.indexOf('paid_entry')), {
    path: '/paid_entry',
    value: '{…}',
  })
  assert.deepEqual(databaseJsonFieldAt(source, source.indexOf('true')), {
    path: '/enabled',
    value: 'true',
  })
})

test('重复键共享同一个路径，各次光标定位返回对应的原始值', () => {
  const source = '{"name":"a", "name":"b", "nested":{"name":"c"}}'
  const fields = [
    { path: '/name', value: '"a"' },
    { path: '/name', value: '"b"' },
    { path: '/nested/name', value: '"c"' },
  ]

  for (const field of fields)
    assert.deepEqual(
      databaseJsonFieldAt(source, source.indexOf(field.value)),
      field
    )
})

test('根数组、嵌套数组和属性名转义可形成标准 JSON Pointer', () => {
  const source = '["text", {"a~\\/b.\\u4e2d": [null, {"": false}]}]'
  const fields = [
    { path: '/0', value: '"text"' },
    { path: '/1', value: '{…}' },
    { path: '/1/a~0~1b.中', value: '[…]' },
    { path: '/1/a~0~1b.中/0', value: 'null' },
    { path: '/1/a~0~1b.中/1/', value: 'false' },
  ]
  const offsets = [
    source.indexOf('"text"'),
    source.indexOf('{'),
    source.indexOf('a~'),
    source.indexOf('null'),
    source.indexOf('false'),
  ]

  fields.forEach((field, index) =>
    assert.deepEqual(databaseJsonFieldAt(source, offsets[index]), field)
  )
})

test('未闭合文档仍可识别已经完成的字段，未输入值的字段回退为空', () => {
  const source = '{"outer": {"ready": "a\\tb", "pending":'
  const rawValue = '"a\\tb"'
  assert.deepEqual(
    databaseJsonFieldAt(source, source.indexOf(rawValue) + rawValue.length),
    { path: '/outer/ready', value: rawValue }
  )
  assert.equal(databaseJsonFieldAt(source, source.length), null)
})

test('容错树恢复出的未闭合属性名不会抛出异常', () => {
  const source = '{"not closed\n": true}'
  assert.equal(databaseJsonFieldAt(source, source.indexOf('not closed')), null)
  assert.equal(databaseJsonFieldAt(source, source.indexOf('true')), null)
})

test('数组下标随文档更新，并保留容错树可识别的空位', () => {
  assert.deepEqual(databaseJsonFieldAt('[1,,2]', 4), {
    path: '/2',
    value: '2',
  })
  assert.deepEqual(databaseJsonFieldAt('[100,2]', 5), {
    path: '/1',
    value: '2',
  })
})

test('根值和无效光标位置不产生字段路径', () => {
  assert.equal(databaseJsonFieldAt('{"enabled":true}', 0), null)
  assert.equal(databaseJsonFieldAt('[]', 1), null)
  assert.equal(databaseJsonFieldAt('null', 3), null)
  assert.equal(databaseJsonFieldAt('{"a":1}', -1), null)
  assert.equal(databaseJsonFieldAt('{"a":1}', 999), null)
})
