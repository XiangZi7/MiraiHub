import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sourceLoader } from './helpers/source-module.mjs'

const { databaseJsonFieldAt, setDatabaseJsonBooleanAtPath } =
  await sourceLoader()('src/utils/database-json-fields.ts')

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

test('更新布尔值仅替换目标 token，保留原始换行、转义和数字', () => {
  const source =
    '{\r\n  "id": 9007199254740993123, "other": "\\u4e2d",\r\n  "paid_entry": { "enabled" : false }\r\n}'
  const expected = source.replace('false', 'true')

  assert.equal(
    setDatabaseJsonBooleanAtPath(source, '/paid_entry/enabled', true),
    expected
  )
  assert.equal(
    setDatabaseJsonBooleanAtPath(expected, '/paid_entry/enabled', false),
    source
  )
  assert.equal(
    setDatabaseJsonBooleanAtPath(source, '/paid_entry/enabled', false),
    source
  )
})

test('更新时可定位转义属性名、空键、数组元素及根布尔值', () => {
  const source = '[{"a~\\/b.\\u4e2d":[0,{"": false}]}]'
  assert.equal(
    setDatabaseJsonBooleanAtPath(source, '/0/a~0~1b.中/1/', true),
    source.replace('false', 'true')
  )
  assert.equal(setDatabaseJsonBooleanAtPath('  false\n', '', true), '  true\n')
  assert.equal(
    setDatabaseJsonBooleanAtPath('[true, false]', '/1', true),
    '[true, true]'
  )
})

test('重名属性使用最后一个定义，后续属性覆盖整个旧对象', () => {
  const source = '{"enabled":false,"enabled":false}'
  assert.equal(
    setDatabaseJsonBooleanAtPath(source, '/enabled', true),
    '{"enabled":false,"enabled":true}'
  )
  assert.equal(
    setDatabaseJsonBooleanAtPath(
      '{"enabled":false,"\\u0065nabled":0}',
      '/enabled',
      true
    ),
    null
  )
  assert.equal(
    setDatabaseJsonBooleanAtPath('{"a":{"b":false},"a":{}}', '/a/b', true),
    null
  )
})

test('畸形 JSON、错误路径、缺失字段及非布尔值不允许写入', () => {
  const inputs = [
    ['{"enabled":false,}', '/enabled'],
    ['{"enabled":false', '/enabled'],
    ['{"enabled":false,"broken":"\\q"}', '/enabled'],
    ['{"enabled":false}', 'enabled'],
    ['{"enabled":false}', '/~2enabled'],
    ['{"enabled":false}', '/missing'],
    ['{"enabled":"false"}', '/enabled'],
    ['{"enabled":null}', '/enabled'],
    ['{"enabled":false}', '/enabled/child'],
    ['[true]', '/00'],
    ['[true]', '/-'],
    ['[true]', '/1'],
    ['{}', ''],
  ]
  for (const [source, path] of inputs)
    assert.equal(setDatabaseJsonBooleanAtPath(source, path, true), null, path)
})
