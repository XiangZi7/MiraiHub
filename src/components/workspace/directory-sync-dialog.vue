<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, toRefs, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppDialog from '@/components/ui/AppDialog.vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppSelect from '@/components/ui/AppSelect.vue'
import AppTextarea from '@/components/ui/AppTextarea.vue'
import {
  prepareSyncDirectory,
  scanSyncDirectories,
  type LocalFileEntry,
  type SyncOptions,
  type SyncScan,
} from '@/api/workspace-files'
import {
  canSyncDifference,
  directoryDifferences,
  selectedSyncPathsUnchanged,
  syncItemPath,
  type SyncDirection,
} from '@/utils/directory-sync'
import { useFileTransfers } from '@/composables/useFileTransfers'
import * as ssh from '@/api/ssh'
import { toast } from '@/composables/useToast'
import { formatBytes } from '@/utils/format'
import { formatDateTime } from '@/utils/time'

const props = defineProps<{
  sessionId: string
  localPath: string
  remotePath: string
}>()
const emit = defineEmits<{ close: []; complete: [] }>()
const { t } = useI18n()
const transfers = useFileTransfers()

interface Preview {
  sessionId: string
  direction: SyncDirection
  options: SyncOptions
  scan: SyncScan
}

const state = reactive({
  direction: 'upload' as SyncDirection,
  include: '',
  exclude: '',
  checksum: false,
  preview: null as Preview | null,
  selected: [] as string[],
  phase: null as 'scanning' | 'verifying' | 'preparing' | 'transferring' | null,
  changed: false,
  page: 1,
})
const { direction, include, exclude, checksum, phase, changed, page } =
  toRefs(state)
const rows = computed(() =>
  state.preview
    ? directoryDifferences(state.preview.scan, state.preview.direction)
    : []
)
const chosen = computed(() => new Set(state.selected))
const eligible = computed(() => rows.value.filter(canSyncDifference))
const pageSize = 25
const pageCount = computed(() =>
  Math.max(1, Math.ceil(rows.value.length / pageSize))
)
const visibleRows = computed(() =>
  rows.value.slice((state.page - 1) * pageSize, state.page * pageSize)
)
const directionOptions = computed(() => [
  { value: 'upload', label: t('本地 → 远端'), icon: 'lucide:upload' },
  { value: 'download', label: t('远端 → 本地'), icon: 'lucide:download' },
])
const reasonLabel = {
  missing: '新增',
  changed: '覆盖',
  targetOnly: '仅目标端有，保留',
  typeConflict: '类型冲突',
  caseConflict: '本地名称大小写冲突',
} as const
let generation = 0

// 更改规则或会话后要求重新预览，避免应用已经失效的选择。
watch([direction, include, exclude, checksum, () => props.sessionId], () => {
  generation++
  state.preview = null
  state.selected = []
  state.phase = null
  state.changed = false
  state.page = 1
})

// 关闭后丢弃迟到的扫描，已提交的传输仍由任务队列完成。
onBeforeUnmount(() => {
  generation++
})

/** 读取单行一个的相对路径规则，空行无需发送给原生端。 */
function patterns(value: string): string[] {
  return value
    .split(/\r?\n/u)
    .map(item => item.trim())
    .filter(Boolean)
}

/** 扫描两个固定目录，使用当前规则生成待用户核对的预览。 */
async function preview(): Promise<void> {
  if (state.phase) return
  const token = ++generation
  const { sessionId, localPath, remotePath } = props
  const direction = state.direction
  const options = {
    include: patterns(state.include),
    exclude: patterns(state.exclude),
    checksum: state.checksum,
  }
  state.phase = 'scanning'
  state.preview = null
  state.selected = []
  state.changed = false
  state.page = 1
  try {
    const scan = await scanSyncDirectories(
      sessionId,
      localPath,
      remotePath,
      options
    )
    if (token !== generation) return
    state.preview = { sessionId, direction, options, scan }
    state.selected = directoryDifferences(scan, direction)
      .filter(canSyncDifference)
      .map(item => item.path)
  } catch (error) {
    if (token === generation)
      toast.error({
        title: t('扫描目录失败'),
        description: ssh.errorMessage(error),
      })
  } finally {
    if (token === generation) state.phase = null
  }
}

/** 修改一个可同步项目的勾选状态。 */
function toggle(path: string, checked: boolean): void {
  state.selected = checked
    ? [...chosen.value, path]
    : state.selected.filter(item => item !== path)
}

/** 选择全部可以同步的项目，或清空选择。 */
function toggleAll(): void {
  state.selected =
    state.selected.length === eligible.value.length
      ? []
      : eligible.value.map(item => item.path)
}

/** 扫描可以取消；传输任务已提交时，关闭窗口并让队列继续。 */
function close(): void {
  if (state.phase !== 'preparing') emit('close')
}

/** 预览变化后清空旧选择，让用户重新核对两端差异。 */
function invalidatePreview(snapshot: Preview, fresh: SyncScan): void {
  state.changed = true
  state.selected = []
  state.page = 1
  state.preview =
    snapshot.scan.localRoot === fresh.localRoot &&
    snapshot.scan.remoteRoot === fresh.remoteRoot
      ? { ...snapshot, scan: fresh }
      : null
}

/** 提交前复核选中项，确认快照一致后才准备目录和提交传输任务。 */
async function execute(): Promise<void> {
  const snapshot = state.preview
  if (!snapshot || state.phase || !state.selected.length) return
  const token = ++generation
  const { sessionId, scan, options, direction } = snapshot
  const selected = [...state.selected]
  const requested = new Set(selected)
  const items = eligible.value.filter(item => requested.has(item.path))
  state.phase = 'verifying'
  state.changed = false
  try {
    const fresh = await scanSyncDirectories(
      sessionId,
      scan.localRoot,
      scan.remoteRoot,
      options
    )
    if (token !== generation) return
    if (!selectedSyncPathsUnchanged(scan, fresh, selected, direction)) {
      invalidatePreview(snapshot, fresh)
      return
    }

    state.phase = 'preparing'
    const toRemote = direction === 'upload'
    const targetRoot = toRemote ? scan.remoteRoot : scan.localRoot
    const targetEntries = new Map(
      (toRemote ? fresh.remote : fresh.local).map(entry => [entry.path, entry])
    )
    const prepared = new Map<string, string>()
    const preparedParents = new Set<string>()
    const ready: typeof items = []
    const preparationFailures: string[] = []
    let directoriesCreated = 0
    for (const item of items) {
      if (token !== generation) return
      const target = item.directory
        ? item.path
        : item.path.split('/').slice(0, -1).join('/')
      if (
        target &&
        !targetEntries.get(target)?.directory &&
        !prepared.has(target)
      ) {
        try {
          await prepareSyncDirectory(sessionId, targetRoot, target, toRemote)
          prepared.set(target, '')
          const parts = target.split('/')
          parts.forEach((_, index) =>
            preparedParents.add(parts.slice(0, index + 1).join('/'))
          )
        } catch (error) {
          prepared.set(target, ssh.errorMessage(error))
        }
      }
      const error = prepared.get(target)
      if (error) preparationFailures.push(item.path + ' · ' + error)
      else if (item.directory) directoriesCreated++
      else ready.push(item)
    }
    if (token !== generation) return
    if (preparedParents.size && ready.length) {
      state.phase = 'verifying'
      const beforeQueue = await scanSyncDirectories(
        sessionId,
        scan.localRoot,
        scan.remoteRoot,
        options
      )
      if (token !== generation) return
      if (
        !selectedSyncPathsUnchanged(
          scan,
          beforeQueue,
          ready.map(item => item.path),
          direction,
          preparedParents
        )
      ) {
        invalidatePreview(snapshot, beforeQueue)
        emit('complete')
        return
      }
    }

    state.phase = 'transferring'
    const results = await Promise.all(
      ready.map(async item => {
        const localPath = syncItemPath(scan.localRoot, item.path)
        const remotePath = syncItemPath(scan.remoteRoot, item.path)
        const overwrite = item.reason === 'changed'
        return toRemote
          ? transfers.upload({
              sessionId,
              localPath,
              remotePath,
              overwrite,
              preserveMtime: true,
            })
          : transfers.download({
              sessionId,
              localPath,
              remotePath,
              overwrite,
              preserveMtime: true,
            })
      })
    )
    if (token !== generation) return
    toast.info(
      t('同步完成：成功 {done} / {total}', {
        done: directoriesCreated + results.filter(Boolean).length,
        total: items.length,
      })
    )
    if (preparationFailures.length) {
      toast.error({
        title: t('部分同步目录无法准备'),
        description: preparationFailures.slice(0, 5).join('\n'),
      })
    }
    state.preview = null
    state.selected = []
    emit('complete')
  } catch (error) {
    if (token === generation)
      toast.error({
        title: t('同步失败'),
        description: ssh.errorMessage(error),
      })
  } finally {
    if (token === generation) state.phase = null
  }
}

/** 以文件大小和修改时间说明一侧的内容；空位和文件夹使用明确的状态。 */
function describe(entry?: LocalFileEntry): string {
  if (!entry) return t('缺失')
  if (entry.directory) return t('文件夹')
  return entry.modifiedAt
    ? formatBytes(entry.size) + ' · ' + formatDateTime(entry.modifiedAt)
    : formatBytes(entry.size)
}
</script>

<template>
  <Teleport to="body">
    <AppDialog
      class="z-110"
      :title="t('目录同步')"
      trap-focus
      wide
      @close="close"
    >
      <div class="grid min-h-0 gap-3 text-xs">
        <dl
          class="text-txt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1"
        >
          <dt>{{ t('本地目录') }}</dt>
          <dd class="font-mono break-all">
            {{ state.preview?.scan.localRoot ?? localPath }}
          </dd>
          <dt>{{ t('远端目录') }}</dt>
          <dd class="font-mono break-all">
            {{ state.preview?.scan.remoteRoot ?? remotePath }}
          </dd>
        </dl>
        <AppSelect
          v-model="direction"
          icon="lucide:arrow-left-right"
          :label="t('同步方向')"
          :options="directionOptions"
          :disabled="Boolean(phase)"
        />
        <details class="border-line-soft rounded-lg border px-2.5 py-2">
          <summary class="text-txt-2 cursor-pointer font-medium">
            {{ t('过滤与校验') }}
          </summary>
          <div class="mt-2 grid gap-2 sm:grid-cols-2">
            <AppTextarea
              v-model="include"
              :rows="2"
              :label="t('包含规则')"
              placeholder="**/*.txt"
              :disabled="Boolean(phase)"
            />
            <AppTextarea
              v-model="exclude"
              :rows="2"
              :label="t('排除规则')"
              placeholder="node_modules/**"
              :disabled="Boolean(phase)"
            />
            <p class="text-txt-3 sm:col-span-2">
              {{
                t(
                  '每行填写一条相对路径规则。* 匹配同一级，? 匹配一个字符，** 可跨目录。排除优先。'
                )
              }}
            </p>
            <AppCheckbox
              v-model="checksum"
              :label="t('校验同大小文件的 SHA-256')"
              :description="
                t(
                  '每个文件最多 16 MiB，最多 128 对，双端合计 128 MiB。超出时按大小和修改时间比较。'
                )
              "
              :disabled="Boolean(phase)"
              class="sm:col-span-2"
            />
          </div>
        </details>
        <p class="text-txt-3">
          {{ t('仅应用勾选的新增和覆盖，目标端独有的内容会保留。') }}
        </p>
        <p
          v-if="changed"
          class="text-amber"
          role="status"
        >
          {{ t('同步快照已变化，请核对最新差异并重新勾选。') }}
        </p>
        <p
          v-if="state.preview?.scan.checksumSkipped"
          class="text-txt-3"
          role="status"
        >
          {{
            t('有 {count} 对文件达到校验上限，按大小和修改时间比较。', {
              count: state.preview.scan.checksumSkipped,
            })
          }}
        </p>
        <div v-if="state.preview">
          <div class="mb-1 flex items-center justify-between gap-2">
            <span
              class="text-txt-3"
              role="status"
              >{{ t('已选择 {count} 项', { count: chosen.size }) }}</span
            >
            <AppButton
              v-if="eligible.length"
              size="sm"
              :disabled="Boolean(phase)"
              @click="toggleAll"
              >{{
                chosen.size === eligible.length
                  ? t('取消全选')
                  : t('选择全部可同步项')
              }}</AppButton
            >
          </div>
          <div class="border-line rounded-lg border">
            <p
              v-if="!rows.length"
              class="text-txt-3 p-3"
            >
              {{ t('没有发现目录差异') }}
            </p>
            <ul
              v-else
              class="scroll-thin divide-line max-h-80 divide-y overflow-auto"
              :aria-label="t('目录同步差异')"
            >
              <li
                v-for="item in visibleRows"
                :key="item.path"
                class="px-2 py-1.5"
              >
                <div class="flex min-w-0 items-center gap-2">
                  <AppCheckbox
                    :model-value="chosen.has(item.path)"
                    :label="item.path"
                    hide-label
                    :disabled="Boolean(phase) || !canSyncDifference(item)"
                    @update:model-value="toggle(item.path, $event)"
                  />
                  <AppIcon
                    :name="item.directory ? 'lucide:folder' : 'lucide:file'"
                    :size="13"
                    class="text-txt-3"
                  />
                  <span
                    class="text-txt min-w-0 flex-1 truncate font-mono"
                    :title="item.path"
                    >{{ item.path }}</span
                  >
                  <span :class="item.conflict ? 'text-danger' : 'text-txt-3'">{{
                    t(reasonLabel[item.reason])
                  }}</span>
                </div>
                <div
                  class="text-txt-3 mt-0.5 grid grid-cols-2 gap-2 pl-6 text-[11px]"
                >
                  <span
                    class="min-w-0 truncate"
                    :title="describe(item.local)"
                    >{{ t('本地') }} · {{ describe(item.local) }}</span
                  >
                  <span
                    class="min-w-0 truncate"
                    :title="describe(item.remote)"
                    >{{ t('远端') }} · {{ describe(item.remote) }}</span
                  >
                </div>
              </li>
            </ul>
          </div>
          <div
            v-if="pageCount > 1"
            class="text-txt-3 mt-2 flex items-center justify-end gap-2"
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
        </div>
      </div>
      <template #footer>
        <div class="flex-1" />
        <AppButton
          size="sm"
          :disabled="phase === 'preparing'"
          @click="close"
        >
          {{ phase === 'transferring' ? t('转到后台') : t('关闭') }}
        </AppButton>
        <AppButton
          size="sm"
          :disabled="Boolean(phase)"
          @click="preview"
        >
          {{ phase === 'scanning' ? t('扫描中…') : t('预览差异') }}
        </AppButton>
        <AppButton
          size="sm"
          variant="primary"
          :disabled="Boolean(phase) || !chosen.size"
          @click="execute"
        >
          <AppIcon
            v-if="phase && phase !== 'scanning'"
            name="lucide:loader-circle"
            :size="13"
            class="mr-1 motion-safe:animate-spin"
            aria-hidden="true"
          />
          {{
            phase === 'verifying'
              ? t('复核目录中…')
              : phase === 'preparing'
                ? t('准备目标目录…')
                : phase === 'transferring'
                  ? t('同步中…')
                  : t('同步选中项目')
          }}
        </AppButton>
      </template>
    </AppDialog>
  </Teleport>
</template>
