<script setup lang="ts">
import { useStorage } from '@vueuse/core'
import { computed, reactive, shallowRef, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import AppButton from '@/components/ui/AppButton.vue'
import AppDialog from '@/components/ui/AppDialog.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppTextarea from '@/components/ui/AppTextarea.vue'
import { toast } from '@/composables/useToast'
import type { DatabaseJsonField } from '@/utils/database-json-fields'

interface FieldNote {
  label: string
  description: string
}

type FieldNotes = Record<string, FieldNote>
type NotesDialog =
  | { mode: 'edit'; scope: string; path: string }
  | { mode: 'import'; scope: string }

const props = defineProps<{
  scope: string
  field: DatabaseJsonField | null
  defaultNote?: FieldNote
}>()

const { t } = useI18n()
const notes = useStorage<Record<string, FieldNotes>>(
  'miraihub:database-json-field-notes',
  {}
)
const currentNote = computed(() =>
  props.field
    ? (notes.value[props.scope]?.[props.field.path] ?? props.defaultNote)
    : undefined
)
const dialog = shallowRef<NotesDialog | null>(null)
const draft = reactive({ label: '', description: '', json: '' })
const invalidImport = shallowRef(false)
const formId = useId()
const labelId = useId()
const importErrorId = useId()

/** 锁定打开弹窗时的字段，保存时仍写入原选中的路径。 */
function openEdit(): void {
  if (!props.field) return
  const note = currentNote.value
  draft.label = note?.label ?? ''
  draft.description = note?.description ?? ''
  dialog.value = { mode: 'edit', scope: props.scope, path: props.field.path }
}

/** 打开当前列的批量导入入口。 */
function openImport(): void {
  draft.json = ''
  invalidImport.value = false
  dialog.value = { mode: 'import', scope: props.scope }
}

/** 关闭弹窗并保留已经保存的字段说明。 */
function closeDialog(): void {
  dialog.value = null
}

watch(() => props.scope, closeDialog)

/** 校验完整的说明映射，防止只导入部分条目。 */
function parseImport(text: string): FieldNotes | null {
  try {
    const value: unknown = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null

    const imported: FieldNotes = {}
    for (const [path, note] of Object.entries(
      value as Record<string, unknown>
    )) {
      if (
        !/^\/(?:[^~]|~[01])*$/u.test(path) ||
        !note ||
        typeof note !== 'object' ||
        !('label' in note) ||
        !('description' in note) ||
        typeof note.label !== 'string' ||
        typeof note.description !== 'string'
      )
        return null

      const label = note.label.trim()
      const description = note.description.trim()
      if (!label && !description) return null
      imported[path] = { label, description }
    }
    return Object.keys(imported).length ? imported : null
  } catch {
    return null
  }
}

/** 仅更新当前列的本机说明，移除已经清空的列记录。 */
function saveNotes(scope: string, columnNotes: FieldNotes): void {
  const next = { ...notes.value }
  if (Object.keys(columnNotes).length) next[scope] = columnNotes
  else delete next[scope]
  notes.value = next
  closeDialog()
}

/** 保存选中的说明，或在全部输入通过验证后合并导入。 */
function submit(): void {
  const target = dialog.value
  if (!target || target.scope !== props.scope) return

  const columnNotes = { ...notes.value[target.scope] }
  if (target.mode === 'import') {
    const imported = parseImport(draft.json)
    invalidImport.value = !imported
    if (!imported) return
    saveNotes(target.scope, { ...columnNotes, ...imported })
    toast.success(
      t('已导入 {count} 条字段说明', { count: Object.keys(imported).length })
    )
    return
  }

  const label = draft.label.trim()
  const description = draft.description.trim()
  if (label || description) columnNotes[target.path] = { label, description }
  else delete columnNotes[target.path]
  saveNotes(target.scope, columnNotes)
  toast.success(t('已保存'))
}
</script>

<template>
  <!-- JSON 字段说明区域，在侧栏中显示所选字段及操作。 -->
  <section
    class="border-line-soft scroll-thin grid max-h-[40%] shrink-0 gap-1 overflow-y-auto border-t px-2.5 py-1.5 text-[11px]"
    :aria-label="t('字段说明')"
  >
    <div class="flex flex-wrap items-center justify-between gap-x-1">
      <span class="text-txt-2 font-medium">{{ t('字段说明') }}</span>
      <div class="flex flex-wrap items-center gap-0.5">
        <AppButton
          v-if="field"
          variant="ghost"
          size="sm"
          @click="openEdit"
        >
          {{ t(currentNote ? '编辑字段说明' : '添加字段说明') }}
        </AppButton>
        <AppButton
          variant="ghost"
          size="sm"
          @click="openImport"
        >
          {{ t('导入字段说明') }}
        </AppButton>
      </div>
    </div>

    <template v-if="field">
      <div class="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
        <strong
          v-if="currentNote?.label"
          class="text-txt font-medium wrap-anywhere"
          >{{ currentNote.label }}</strong
        >
        <code class="text-txt-3 font-mono wrap-anywhere">{{ field.path }}</code>
      </div>
      <p
        class="text-txt-3 truncate"
        :title="field.value"
      >
        {{ t('当前值 {value}', { value: field.value }) }}
      </p>
      <p
        v-if="currentNote?.description"
        class="text-txt-2 wrap-anywhere whitespace-pre-line"
      >
        {{ currentNote.description }}
      </p>
    </template>
    <p
      v-else
      class="text-txt-3"
    >
      {{ t('选中 JSON 字段查看说明') }}
    </p>
  </section>

  <!-- 字段说明编辑和批量导入复用应用对话框。 -->
  <Teleport to="body">
    <div
      v-if="dialog"
      class="fixed inset-0 z-100"
    >
      <AppDialog
        :title="t(dialog.mode === 'edit' ? '编辑字段说明' : '导入字段说明')"
        :description="
          dialog.mode === 'import' ? t('导入会覆盖相同路径的说明。') : undefined
        "
        :wide="dialog.mode === 'import'"
        trap-focus
        @close="closeDialog"
      >
        <form
          :id="formId"
          class="grid gap-3"
          @submit.prevent="submit"
        >
          <template v-if="dialog.mode === 'edit'">
            <code class="text-txt-3 font-mono text-xs wrap-anywhere">
              {{ dialog.path }}
            </code>
            <label
              class="text-txt-2 -mb-1.5 text-[11px] font-medium"
              :for="labelId"
              >{{ t('名称') }}</label
            >
            <AppInput
              :id="labelId"
              v-model="draft.label"
              autofocus
            />
            <AppTextarea
              v-model="draft.description"
              :label="t('说明')"
            />
            <p class="text-txt-3 text-[11px]">
              {{
                t(
                  defaultNote
                    ? '清空后恢复默认说明。'
                    : '名称和说明均留空时会删除这条记录。'
                )
              }}
            </p>
          </template>
          <template v-else>
            <AppTextarea
              v-model="draft.json"
              :label="t('粘贴字段说明 JSON')"
              :rows="8"
              :placeholder="
                JSON.stringify({
                  '/path': { label: t('名称'), description: t('说明') },
                })
              "
              :aria-invalid="invalidImport || undefined"
              :aria-describedby="invalidImport ? importErrorId : undefined"
              class="font-mono"
              autofocus
              @input="invalidImport = false"
            />
            <p
              v-if="invalidImport"
              :id="importErrorId"
              class="text-danger text-[11px]"
              role="alert"
            >
              {{ t('请输入以 JSON 路径为键的说明对象。') }}
            </p>
          </template>
        </form>
        <template #footer>
          <div class="flex-1" />
          <AppButton @click="closeDialog">{{ t('取消') }}</AppButton>
          <AppButton
            variant="primary"
            type="submit"
            :form="formId"
          >
            {{ t(dialog.mode === 'edit' ? '保存' : '导入') }}
          </AppButton>
        </template>
      </AppDialog>
    </div>
  </Teleport>
</template>
