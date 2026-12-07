import { jsonLanguage } from '@codemirror/lang-json'
import type { DateValueMode } from '@/utils/date-value'

/** 判断列是否声明为 JSON 或 JSONB，普通文本和数据库数组保留原有显示方式。 */
export function isJsonType(dataType = ''): boolean {
  return /^jsonb?$/iu.test(dataType.trim())
}

/** 校验编辑草稿的 JSON 语法，返回第一个错误位置的行、列（从 1 开始）。 */
export function validateDatabaseJson(
  source: string
): { line: number; column: number } | null {
  const cursor = jsonLanguage.parser.parse(source).cursor()
  do {
    if (cursor.type.isError) {
      const lines = source.slice(0, cursor.from).split(/\r\n|\r|\n/u)
      return {
        line: lines.length,
        column: [...(lines.at(-1) ?? '')].length + 1,
      }
    }
  } while (cursor.next())
  return null
}

/**
 * 按列类型决定单元格是否挂日期选择器。
 *
 * 选择器的输入框仍是文本框，微秒、零日期、超过 24 小时的 TIME 和时区后缀
 * 都能原样键入和保留，所以这里只看类型，不再因为值的格式退回纯文本。
 */
export function databaseInputType(dataType = ''): DateValueMode | 'text' {
  const type = dataType
    .trim()
    .toLowerCase()
    .replace(/\(\d+\)/g, '')
  if (type === 'date') return 'date'
  if (
    [
      'time',
      'time without time zone',
      'time with time zone',
      'timetz',
    ].includes(type)
  )
    return 'time'
  if (
    [
      'datetime',
      'timestamp',
      'timestamp without time zone',
      'timestamp with time zone',
      'timestamptz',
      'datetime2',
      'smalldatetime',
      'datetimeoffset',
    ].includes(type)
  )
    return 'datetime'
  return 'text'
}
