import type { ShellSuggestion } from '@/types/ssh'

export interface ShellCompletionToken {
  start: number
  raw: string
  value: string
  commandPosition: boolean
  home: boolean
  quote: '' | "'" | '"'
  appendMode: 'append' | 'remove-escape' | 'replace'
}

/** 扫描末尾 shell token，保留完整替换范围；只解析引用和转义，不求值变量、命令替换或通配符。 */
export function shellCompletionToken(
  line: string
): ShellCompletionToken | undefined {
  let start = -1
  let value = ''
  let quote: ShellCompletionToken['quote'] = ''
  let appendMode: ShellCompletionToken['appendMode'] = 'append'
  let commandPosition = true
  let tokenCommand = true

  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!
    if (
      (character < ' ' && character !== '\t' && character !== '\n') ||
      character === '\x7f'
    )
      return
    if (quote === "'") {
      if (character === "'") quote = ''
      else value += character
      continue
    }
    if (character === '\\') {
      if (start < 0) {
        start = index
        tokenCommand = commandPosition
      }
      const next = line[index + 1]
      if (next === undefined) {
        if (appendMode === 'append') appendMode = 'remove-escape'
        continue
      }
      if (next < ' ' && next !== '\n') return
      if (quote === '"' && !['$', '`', '"', '\\', '\n'].includes(next)) {
        value += '\\'
        continue
      }
      index += 1
      if (next !== '\n') value += next
      continue
    }
    // 已输入的历史展开需要整词转义，不能保留原样拼接。
    if (character === '!') appendMode = 'replace'
    if (quote === '"') {
      if (character === '"') quote = ''
      else if (character === '$' || character === '`') return
      else value += character
      continue
    }
    if (/\s/u.test(character)) {
      if (start >= 0) commandPosition = false
      start = -1
      value = ''
      appendMode = 'append'
      if (character === '\n') commandPosition = true
      continue
    }
    if (';|&()<>'.includes(character)) {
      start = -1
      value = ''
      appendMode = 'append'
      commandPosition = character !== '<' && character !== '>'
      continue
    }
    if ('$`*?[]{}'.includes(character)) return
    if (
      (character === '#' && start < 0) ||
      (character === '=' && commandPosition)
    )
      return
    if (start < 0) {
      start = index
      tokenCommand = commandPosition
    }
    if (character === "'" || character === '"') quote = character
    else value += character
  }

  if (start < 0) {
    if (commandPosition || !line.trim()) return
    start = line.length
    tokenCommand = false
  }
  const raw = line.slice(start)
  const home = raw === '~' || raw.startsWith('~/')
  if (raw.startsWith('~') && !home) return
  return {
    start,
    raw,
    value,
    commandPosition: tokenCommand,
    home,
    quote,
    appendMode,
  }
}

/** 在相同参数和目录前缀内复用候选，输入收窄时即时筛选，不展示另一目录或上一条命令的结果。 */
export function filterShellSuggestions(
  items: readonly ShellSuggestion[],
  token: ShellCompletionToken
): ShellSuggestion[] {
  const prefix = token.value.toLocaleLowerCase()
  return items.filter(item => {
    if (/[\x00-\x1f\x7f]/u.test(item.value)) return false
    const candidate = shellCompletionToken(item.value)
    return (
      candidate !== undefined &&
      candidate.start === 0 &&
      candidate.value.toLocaleLowerCase().startsWith(prefix)
    )
  })
}

/** 优先追加转义后的补全后缀，避免远端逐字节退格时破坏已输入的多字节路径。 */
export function shellSuggestionInput(
  line: string,
  item: ShellSuggestion
): string | undefined {
  const token = shellCompletionToken(line)
  const candidate = shellCompletionToken(item.value)
  if (
    !token ||
    !candidate ||
    candidate.start !== 0 ||
    /[\x00-\x1f\x7f]/u.test(item.value)
  )
    return
  if (
    !candidate.value
      .toLocaleLowerCase()
      .startsWith(token.value.toLocaleLowerCase())
  )
    return
  const value = item.value + (item.kind === 'directory' ? '' : ' ')
  if (value.startsWith(token.raw)) return value.slice(token.raw.length)

  if (
    token.appendMode !== 'replace' &&
    token.home === candidate.home &&
    candidate.value.startsWith(token.value)
  ) {
    const suffix = candidate.value.slice(token.value.length)
    let continuation = suffix + token.quote
    if (token.quote === "'" || !/^[-\p{L}\p{M}\p{N}_@%+:,./]*$/u.test(suffix)) {
      const opening = token.quote === "'" ? '' : token.quote + "'"
      continuation = opening + suffix.replace(/'/g, "'\\''") + "'"
    }
    const eraseEscape = token.appendMode === 'remove-escape' ? '\x7f' : ''
    return eraseEscape + continuation + (item.kind === 'directory' ? '' : ' ')
  }

  return '\x7f'.repeat([...token.raw].length) + value
}
