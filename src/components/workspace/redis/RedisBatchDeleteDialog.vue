<script setup lang="ts">
import { computed, onScopeDispose, reactive, toRefs, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppButton from '@/components/ui/AppButton.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppDialog from '@/components/ui/AppDialog.vue'
import * as redis from '@/api/redis'
import { toast } from '@/composables/useToast'
import type { RedisPatternPreview } from '@/types/redis'

const props = defineProps<{
  open: boolean
  sessionId: string
  database: string
}>()
const emit = defineEmits<{ close: []; deleted: [count: number] }>()
const { t } = useI18n()
// 响应式状态
const state = reactive({
  // 用户当前编辑的匹配模式。
  pattern: '',
  // 预览结果对应的模式；输入变化后需重新预览
  previewed: '',
  // 最近一次成功扫描的数量与样本。
  preview: null as RedisPatternPreview | null,
  // 本次打开对话框时是否有请求在途。
  loading: false,
  // 二次确认：输入匹配数量
  confirmText: '',
})
const { pattern, preview, loading, confirmText } = toRefs(state)
let generation = 0
// 关闭、重开、重连或切库会使已有预览和进行中的确认失效。
watch(
  [() => props.open, () => props.sessionId, () => props.database],
  () => {
    generation++
    state.pattern = ''
    state.previewed = ''
    state.preview = null
    state.confirmText = ''
    state.loading = false
  },
  { flush: 'sync' }
)
// 关闭连接会直接卸载对话框，迟到的请求不再通知或触发刷新。
onScopeDispose(() => {
  generation++
})
// 即使改回原模式，也需要再次输入数量确认。
watch(
  () => state.pattern,
  () => {
    state.confirmText = ''
  },
  { flush: 'sync' }
)
const stale = computed(() => state.previewed !== state.pattern)
const canDelete = computed(
  () =>
    !!state.preview &&
    !stale.value &&
    state.preview.count > 0 &&
    state.confirmText.trim() === String(state.preview.count) &&
    !state.loading
)
/** 将扫描结果绑定到发起请求时的模式，编辑期间返回的样本只能作为过期预览。 */
async function runPreview() {
  const pattern = state.pattern
  if (!props.open || !pattern || state.loading) return
  const current = generation
  state.loading = true
  state.preview = null
  state.confirmText = ''
  try {
    const result = await redis.previewPattern(props.sessionId, pattern)
    if (current !== generation) return
    state.preview = result
    state.previewed = pattern
  } catch (error) {
    if (current === generation) toast.error(redis.errorMessage(error))
  } finally {
    if (current === generation) state.loading = false
  }
}
/** 删除本次预览并确认的模式，原会话响应不能关闭新对话框或刷新其他数据库。 */
async function remove() {
  if (!props.open || !canDelete.value) return
  const current = generation
  state.loading = true
  try {
    const count = await redis.deletePattern(props.sessionId, state.previewed)
    if (current !== generation) return
    toast.success(t('已删除 {count} 个键', { count }))
    emit('deleted', count)
    emit('close')
  } catch (error) {
    if (current === generation) toast.error(redis.errorMessage(error))
  } finally {
    if (current === generation) state.loading = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-100"
    >
      <AppDialog
        :title="t('按模式批量删除')"
        :description="
          t('在 DB {db} 中扫描匹配的键，确认后使用 UNLINK 删除。', {
            db: database,
          })
        "
        wide
        @close="!loading && emit('close')"
      >
        <form
          class="flex items-center gap-2"
          @submit.prevent="runPreview"
        >
          <AppInput
            v-model="pattern"
            monospace
            class="flex-1"
            :aria-label="t('匹配模式')"
            :placeholder="t('例如 cache:* 或 session:*:tmp')"
            spellcheck="false"
            maxlength="4096"
            autofocus
          />
          <AppButton
            type="submit"
            :disabled="!pattern || loading"
            ><AppIcon
              name="lucide:scan-search"
              :size="12"
            />{{ t('预览') }}</AppButton
          >
        </form>
        <div
          v-if="loading"
          class="progress-indeterminate mt-3 h-0.5"
        />
        <template v-if="preview">
          <p
            class="mt-3 text-[11px]"
            :class="stale ? 'text-txt-4' : 'text-txt-2'"
          >
            {{
              preview.complete
                ? t('匹配 {count} 个键', { count: preview.count })
                : t('已扫描到至少 {count} 个键（扫描超时，删除时会完整处理）', {
                    count: preview.count,
                  })
            }}
            <span
              v-if="stale"
              class="text-amber ml-1"
              >{{ t('模式已修改，请重新预览') }}</span
            >
          </p>
          <ul
            v-if="preview.keys.length"
            class="border-line-soft bg-terminal scroll-thin mt-2 max-h-56 overflow-auto rounded-md border p-2 font-mono text-[11px]"
          >
            <li
              v-for="key in preview.keys"
              :key="key.id"
              class="text-txt-2 truncate"
              :title="key.name"
            >
              {{ key.name }}
            </li>
            <li
              v-if="preview.count > preview.keys.length"
              class="text-txt-4 pt-1"
            >
              {{
                t('…另有 {count} 个', {
                  count: preview.count - preview.keys.length,
                })
              }}
            </li>
          </ul>
          <label
            v-if="preview.count > 0 && !stale"
            class="text-txt-3 mt-3 flex flex-col gap-1.5 text-[11px]"
          >
            <span>{{
              t('此操作无法撤销。请输入匹配数量 {count} 以确认：', {
                count: preview.count,
              })
            }}</span>
            <AppInput
              v-model="confirmText"
              monospace
              inputmode="numeric"
              :aria-label="t('确认数量')"
            />
          </label>
        </template>
        <template #footer>
          <AppButton
            class="ml-auto"
            variant="ghost"
            :disabled="loading"
            @click="emit('close')"
            >{{ t('取消') }}</AppButton
          >
          <AppButton
            variant="danger"
            :disabled="!canDelete"
            @click="remove"
            ><AppIcon
              name="lucide:trash-2"
              :size="12"
            />{{ t('删除匹配的键') }}</AppButton
          >
        </template>
      </AppDialog>
    </div>
  </Teleport>
</template>
