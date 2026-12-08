<script setup lang="ts">
import {
  computed,
  onBeforeUnmount,
  reactive,
  shallowRef,
  toRefs,
  watch,
} from 'vue'
import { useI18n } from 'vue-i18n'
import * as ssh from '@/api/ssh'
import AppButton from '@/components/ui/AppButton.vue'
import AppDialog from '@/components/ui/AppDialog.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppSelect from '@/components/ui/AppSelect.vue'
import { toast } from '@/composables/useToast'
import type { SshRemoteFile } from '@/types/ssh'
import {
  executeRemoteBatchRename,
  planRemoteBatchRename,
  type RemoteBatchRenameResult,
  type RemoteBatchRenameRule,
} from '@/utils/remote-batch-rename'

const props = defineProps<{
  sessionId: string
  directory: string
  files: readonly SshRemoteFile[]
  entries: readonly SshRemoteFile[]
}>()
const emit = defineEmits<{ close: []; applied: [] }>()
const busy = defineModel<boolean>('busy', { required: true })
const { t } = useI18n()
const { sessionId, directory } = props
const files = props.files.map(file => ({ ...file }))
const form = reactive({
  mode: 'affixes',
  prefix: '',
  suffix: '',
  find: '',
  replacement: '',
  numberPrefix: '',
  start: '1',
  digits: '3',
})
const { mode, prefix, suffix, find, replacement, numberPrefix, start, digits } =
  toRefs(form)
const modes = computed(() => [
  { value: 'affixes', label: t('添加前缀或后缀') },
  { value: 'replace', label: t('替换文件名中的文字') },
  { value: 'number', label: t('按顺序编号') },
])
const rule = computed<RemoteBatchRenameRule>(() => {
  if (form.mode === 'replace')
    return { mode: 'replace', find: form.find, replacement: form.replacement }
  if (form.mode === 'number')
    return {
      mode: 'number',
      prefix: form.numberPrefix,
      start: String(form.start).trim() ? Number(form.start) : NaN,
      digits: String(form.digits).trim() ? Number(form.digits) : NaN,
    }
  return { mode: 'affixes', prefix: form.prefix, suffix: form.suffix }
})
const issueLabels = {
  sourceChanged: '源项目已变化，请重新选择',
  invalidName: '目标名称无效',
  duplicate: '多个项目会改为同一名称',
  occupied: '目标名称已存在',
  overlap: '目标是本批次的源项目，暂不支持交换或链式改名',
} as const
const refreshedEntries = shallowRef<readonly SshRemoteFile[]>()
const preview = computed(() =>
  planRemoteBatchRename(
    directory,
    files,
    refreshedEntries.value ?? props.entries,
    rule.value
  )
)
const result =
  shallowRef<Extract<RemoteBatchRenameResult, { status: 'finished' }>>()
const completedPreview = shallowRef<typeof preview.value>()
const displayedPreview = computed(() => completedPreview.value ?? preview.value)
const outcomes = computed(
  () => new Map(result.value?.outcomes.map(outcome => [outcome.path, outcome]))
)
const changed = computed(
  () => displayedPreview.value.rows.filter(row => row.changed).length
)
const blockers = computed(
  () => displayedPreview.value.rows.filter(row => row.issue).length
)
const successful = computed(
  () =>
    result.value?.outcomes.filter(outcome => outcome.status === 'completed')
      .length ?? 0
)
const failed = computed(
  () =>
    result.value?.outcomes.filter(outcome => outcome.status === 'failed')
      .length ?? 0
)
const skipped = computed(() =>
  Math.max(0, changed.value - (result.value?.outcomes.length ?? 0))
)
const planChanged = shallowRef(false)
const directoryChanged = shallowRef(false)
const stopping = shallowRef(false)
const applying = shallowRef(false)
const blockersOnly = shallowRef(false)
const visibleRows = computed(() =>
  blockersOnly.value
    ? displayedPreview.value.rows.filter(row => row.issue)
    : displayedPreview.value.rows
)
const pageSize = 20
const page = shallowRef(1)
const pageCount = computed(() =>
  Math.max(1, Math.ceil(visibleRows.value.length / pageSize))
)
const pagedRows = computed(() =>
  visibleRows.value.slice((page.value - 1) * pageSize, page.value * pageSize)
)
let disposed = false

// 规则切换或查看阻塞项时回到第一页，编号始终沿用打开窗口时的顺序。
watch([mode, blockersOnly, result], () => (page.value = 1))
watch(pageCount, count => {
  page.value = Math.min(page.value, count)
})

// 连接或页面关闭时结束后续操作，并解除宿主的提交禁用状态。
onBeforeUnmount(() => {
  disposed = true
  if (applying.value) busy.value = false
})

/** 提交期间不关闭窗口，改为停止尚未开始的项目。 */
function close(): void {
  if (applying.value) stopping.value = true
  else emit('close')
}

/** 先用最新目录校验预览，执行后保持结果可见并刷新受影响的列表。 */
async function apply(): Promise<void> {
  if (
    !preview.value.ready ||
    busy.value ||
    result.value ||
    directoryChanged.value
  )
    return
  applying.value = true
  stopping.value = false
  busy.value = true
  planChanged.value = false
  const submittedPreview = preview.value
  try {
    const response = await executeRemoteBatchRename({
      directory,
      files,
      rule: rule.value,
      preview: submittedPreview,
      listDirectory: () => ssh.listDirectory(sessionId, directory),
      rename: (source, destination) =>
        ssh.renamePath(sessionId, source, destination),
      isCurrent: () =>
        !disposed &&
        !stopping.value &&
        props.sessionId === sessionId &&
        props.directory === directory,
    })
    if (disposed || response.status === 'cancelled') return
    if (response.status === 'stale') {
      planChanged.value = true
      directoryChanged.value = response.listing.path !== directory
      if (!directoryChanged.value)
        refreshedEntries.value = response.listing.entries
      return
    }
    completedPreview.value = submittedPreview
    result.value = response
    if (response.outcomes.length) emit('applied')
  } catch (error) {
    if (!disposed)
      toast.error({
        title: t('重命名失败'),
        description: ssh.errorMessage(error),
      })
  } finally {
    applying.value = false
    if (!disposed) busy.value = false
  }
}

/** 提供命名冲突、重命名失败或跳过的逐项说明。 */
function rowStatus(path: string, issue?: keyof typeof issueLabels): string {
  if (issue) return t(issueLabels[issue])
  const outcome = outcomes.value.get(path)
  if (outcome?.status === 'completed') return t('已更名')
  if (outcome?.status === 'failed') return ssh.errorMessage(outcome.error)
  if (result.value) return t('未执行')
  return ''
}
</script>

<template>
  <AppDialog
    wide
    trap-focus
    :title="t('批量重命名')"
    :description="directory"
    @close="close"
  >
    <div
      v-if="!result"
      class="space-y-3"
    >
      <AppSelect
        v-model="mode"
        :label="t('重命名方式')"
        :options="modes"
        :disabled="busy"
      />
      <div
        v-if="mode === 'affixes'"
        class="grid gap-2 sm:grid-cols-2"
      >
        <label class="text-txt-3 space-y-1 text-xs">
          <span class="block">{{ t('前缀') }}</span>
          <AppInput
            v-model="prefix"
            :placeholder="t('例如 backup-')"
            :disabled="busy"
          />
        </label>
        <label class="text-txt-3 space-y-1 text-xs">
          <span class="block">{{ t('后缀') }}</span>
          <AppInput
            v-model="suffix"
            :placeholder="t('例如 -old')"
            :disabled="busy"
          />
        </label>
      </div>
      <div
        v-else-if="mode === 'replace'"
        class="grid gap-2 sm:grid-cols-2"
      >
        <label class="text-txt-3 space-y-1 text-xs">
          <span class="block">{{ t('查找字面文字') }}</span>
          <AppInput
            v-model="find"
            :disabled="busy"
          />
        </label>
        <label class="text-txt-3 space-y-1 text-xs">
          <span class="block">{{ t('替换为') }}</span>
          <AppInput
            v-model="replacement"
            :placeholder="t('留空可删除匹配文字')"
            :disabled="busy"
          />
        </label>
      </div>
      <div
        v-else
        class="grid gap-2 sm:grid-cols-[minmax(0,1fr)_6.5rem_5.5rem]"
      >
        <label class="text-txt-3 space-y-1 text-xs">
          <span class="block">{{ t('编号前缀') }}</span>
          <AppInput
            v-model="numberPrefix"
            :placeholder="t('留空时保留原文件名')"
            :disabled="busy"
          />
        </label>
        <label class="text-txt-3 space-y-1 text-xs">
          <span class="block">{{ t('起始编号') }}</span>
          <AppInput
            v-model="start"
            type="number"
            min="0"
            step="1"
            :disabled="busy"
          />
        </label>
        <label class="text-txt-3 space-y-1 text-xs">
          <span class="block">{{ t('编号位数') }}</span>
          <AppInput
            v-model="digits"
            type="number"
            min="1"
            max="9"
            step="1"
            :disabled="busy"
          />
        </label>
      </div>
      <p class="text-txt-3 text-xs">
        {{
          mode === 'number'
            ? t('按下方顺序编号，保留各文件的扩展名。')
            : t('仅更改名称，保留各文件的扩展名。')
        }}
      </p>
      <p
        v-if="preview.ruleIssue"
        class="text-amber text-xs"
        role="status"
      >
        {{
          preview.ruleIssue === 'emptyFind'
            ? t('请输入要查找的文字。')
            : t('起始编号应为非负整数，位数应为 1 到 9。')
        }}
      </p>
      <p
        v-if="planChanged"
        class="text-amber text-xs"
        role="status"
      >
        {{
          directoryChanged
            ? t('远端目录位置已变化，请关闭后重新选择。')
            : t('目录内容已变化，请重新查看下方预览。')
        }}
      </p>
    </div>

    <div
      class="text-txt-3 mt-3 flex flex-wrap items-center justify-between gap-2 text-xs"
    >
      <p role="status">
        {{
          result
            ? t('已更名 {success} 项，失败 {failed} 项，未执行 {skipped} 项', {
                success: successful,
                failed,
                skipped,
              })
            : t('将更名 {changed} 项，{blocked} 项需要处理', {
                changed,
                blocked: blockers,
              })
        }}
      </p>
      <AppButton
        v-if="blockers"
        size="sm"
        :aria-pressed="blockersOnly"
        @click="blockersOnly = !blockersOnly"
        >{{ blockersOnly ? t('显示全部项目') : t('只看阻塞项') }}</AppButton
      >
    </div>

    <ul
      class="border-line divide-line mt-2 divide-y rounded-lg border"
      :aria-label="t('重命名预览')"
    >
      <li
        v-for="row in pagedRows"
        :key="row.source.path"
        class="px-2 py-2"
      >
        <div
          class="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 font-mono text-[11px]"
        >
          <span
            class="text-txt-3 break-all"
            :title="row.source.name"
            >{{ row.source.name }}</span
          >
          <AppIcon
            name="lucide:arrow-right"
            :size="13"
            class="text-txt-4"
            aria-hidden="true"
          />
          <span class="sr-only">{{ t('改为') }}</span>
          <span
            :class="row.changed ? 'text-txt' : 'text-txt-3'"
            class="break-all"
            :title="row.nextName"
            >{{ row.nextName }}</span
          >
        </div>
        <p
          v-if="row.issue || (result && row.changed)"
          :class="
            row.issue || outcomes.get(row.source.path)?.status === 'failed'
              ? 'text-amber'
              : 'text-txt-3'
          "
          class="mt-0.5 text-[11px] break-all"
        >
          {{ rowStatus(row.source.path, row.issue) }}
        </p>
      </li>
    </ul>

    <div
      v-if="pageCount > 1"
      class="text-txt-3 mt-2 flex items-center justify-end gap-2 text-xs"
    >
      <AppButton
        size="sm"
        :disabled="page <= 1"
        @click="page--"
        >{{ t('上一页') }}</AppButton
      >
      <span>{{ page }} / {{ pageCount }}</span>
      <AppButton
        size="sm"
        :disabled="page >= pageCount"
        @click="page++"
        >{{ t('下一页') }}</AppButton
      >
    </div>

    <template #footer>
      <div class="flex-1" />
      <AppButton
        size="sm"
        :disabled="applying && stopping"
        @click="close"
      >
        {{ result ? t('完成') : applying ? t('取消剩余操作') : t('取消') }}
      </AppButton>
      <AppButton
        v-if="!result"
        size="sm"
        variant="primary"
        :disabled="busy || !preview.ready || directoryChanged"
        @click="apply"
      >
        <AppIcon
          v-if="applying"
          name="lucide:loader-circle"
          :size="13"
          class="mr-1 motion-safe:animate-spin"
          aria-hidden="true"
        />
        {{ applying ? t('正在重命名…') : t('应用重命名') }}
      </AppButton>
    </template>
  </AppDialog>
</template>
