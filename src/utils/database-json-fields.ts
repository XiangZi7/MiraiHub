import { jsonLanguage } from '@codemirror/lang-json'
import type { SyntaxNode, Tree } from '@lezer/common'

export type DatabaseJsonField = { path: string; value: string }

const valueNodes = new Set([
  'Object',
  'Array',
  'String',
  'Number',
  'True',
  'False',
  'Null',
])
const strictParser = jsonLanguage.parser.configure({ strict: true })
const boundaryNodes = new Set(['JsonText', 'Object', 'Array', ',', '}', ']'])
type ArrayIndexes = Map<number, Map<number, number>>
let parsed:
  { source: string; tree: Tree; arrayIndexes: ArrayIndexes } | undefined

/** 首次进入数组时记录元素下标，逗号保留编辑中的空位。 */
function arrayIndex(
  array: SyntaxNode,
  position: number,
  cache: ArrayIndexes
): number | undefined {
  let indexes = cache.get(array.from)
  if (!indexes) {
    indexes = new Map()
    const cursor = array.cursor()
    let index = 0
    if (cursor.firstChild()) {
      do {
        if (cursor.name === ',') index += 1
        else if (valueNodes.has(cursor.name)) indexes.set(cursor.from, index)
      } while (cursor.nextSibling())
    }
    cache.set(array.from, indexes)
  }
  return indexes.get(position)
}

/** 解码属性名并按 JSON Pointer 转义，容错树里的未闭合属性回退为空。 */
function pointerSegment(source: string, key: SyntaxNode): string | null {
  try {
    const name: unknown = JSON.parse(source.slice(key.from, key.to))
    return typeof name === 'string'
      ? name.replaceAll('~', '~0').replaceAll('/', '~1')
      : null
  } catch {
    return null
  }
}

/** 根据编辑器的光标返回最内层字段，保留标量原文并适配未完成的草稿。 */
export function databaseJsonFieldAt(
  source: string,
  offset: number
): DatabaseJsonField | null {
  if (!Number.isInteger(offset) || offset < 0 || offset > source.length)
    return null

  // 光标移动时复用当前文档的容错语法树和已访问数组的索引。
  if (parsed?.source !== source)
    parsed = {
      source,
      tree: jsonLanguage.parser.parse(source),
      arrayIndexes: new Map(),
    }

  let node = parsed.tree.resolve(offset, 1)
  if (boundaryNodes.has(node.name)) {
    const previous = parsed.tree.resolve(offset, -1)
    if (previous.to === offset) node = previous
  }
  if (node.type.isError) return null

  const path: string[] = []
  let value: SyntaxNode | null = null
  for (let parent = node.parent; parent; node = parent, parent = node.parent) {
    if (node.name === 'Property') {
      const key = node.getChild('PropertyName')
      const child = node.lastChild
      if (!key || !child || !valueNodes.has(child.name)) return null
      const segment = pointerSegment(source, key)
      if (segment === null) return null
      path.push(segment)
      value ??= child
    } else if (parent.name === 'Array' && valueNodes.has(node.name)) {
      const index = arrayIndex(parent, node.from, parsed.arrayIndexes)
      if (index === undefined) return null
      path.push(String(index))
      value ??= node
    }
  }

  if (!value) return null
  const valueText =
    value.name === 'Object'
      ? '{…}'
      : value.name === 'Array'
        ? '[…]'
        : source.slice(value.from, value.to)

  return { path: '/' + path.reverse().join('/'), value: valueText }
}

/** 按 JSON Pointer 找到直接子值，对象重名属性取最后一个。 */
function jsonChildAt(
  source: string,
  node: SyntaxNode,
  segment: string
): SyntaxNode | null {
  if (node.name === 'Object') {
    for (
      let property = node.lastChild;
      property;
      property = property.prevSibling
    ) {
      if (property.name !== 'Property') continue
      const key = property.getChild('PropertyName')
      if (key && pointerSegment(source, key) === segment)
        return property.lastChild
    }
    return null
  }

  if (node.name !== 'Array') return null
  let index = Number(segment)
  if (!Number.isSafeInteger(index) || index < 0 || String(index) !== segment)
    return null
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (!valueNodes.has(child.name)) continue
    if (index === 0) return child
    index -= 1
  }
  return null
}

/** 严格校验 JSON，仅替换指定路径的布尔字面量，保留文档其他原文。 */
export function setDatabaseJsonBooleanAtPath(
  source: string,
  path: string,
  checked: boolean
): string | null {
  if (path && !path.startsWith('/')) return null

  let node: SyntaxNode | null
  try {
    node = strictParser.parse(source).topNode.firstChild
  } catch {
    return null
  }

  for (const segment of path ? path.slice(1).split('/') : []) {
    if (!node) return null
    node = jsonChildAt(source, node, segment)
  }
  if (node?.name !== 'True' && node?.name !== 'False') return null
  return (
    source.slice(0, node.from) +
    (checked ? 'true' : 'false') +
    source.slice(node.to)
  )
}
