<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppButton from '@/components/ui/AppButton.vue'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import AppDialog from '@/components/ui/AppDialog.vue'
import AppEmptyState from '@/components/ui/AppEmptyState.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppSegmentGroup from '@/components/ui/AppSegmentGroup.vue'
import AppTextField from '@/components/ui/AppTextField.vue'
import IconButton from '@/components/ui/IconButton.vue'
import SshConfigChecklist from '@/components/connection/SshConfigChecklist.vue'
import { useSshConfigTransfer } from '@/composables/useSshConfigTransfer'

const { t } = useI18n()

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{
  close: []
  imported: []
}>()

const mode = shallowRef<'export' | 'import'>('export')
const {
  state,
  exportItems,
  canImportCredentials,
  exportSelected,
  editImportPath,
  chooseImportFile,
  previewImport,
  importSelected,
} = useSshConfigTransfer(() => props.open)

const reading = computed(() => state.previewStatus === 'reading')
const hasImportOptions = computed(
  () =>
    state.importPreview?.includesCredentials ||
    state.importPreview?.includesStartupCommands
)

// 全新工作区没有可导出的连接时，直接引导用户选择备份。
watch(
  () => state.snapshot,
  snapshot => {
    if (snapshot && !exportItems.value.length) mode.value = 'import'
  }
)

/** 导入和导出写入期间禁止重复提交及意外关闭。 */
function closeDialog(): void {
  if (!state.loading) emit('close')
}

/** 导出完成后才关闭对话框。 */
async function finishExport(): Promise<void> {
  if (await exportSelected()) emit('close')
}

/** 导入完成后通知父组件刷新连接列表。 */
async function finishImport(): Promise<void> {
  if (!(await importSelected())) return
  emit('imported')
  emit('close')
}
</script>

<template>
  <Teleport to="body">
    <Transition name="ssh-config-transfer">
      <AppDialog
        v-if="open"
        :title="t('SSH / RDP 配置导入导出')"
        wide
        trap-focus
        @close="closeDialog"
      >
        <AppSegmentGroup
          class="ssh-config-transfer-tabs mb-3.5 grid grid-cols-2 gap-0.5 rounded-lg p-0.5"
          role="group"
          :aria-label="t('SSH / RDP 配置导入导出')"
        >
          <button
            type="button"
            :disabled="state.loading"
            :aria-pressed="mode === 'export'"
            :autofocus="mode === 'export'"
            class="ssh-config-transfer-tab"
            @click="mode = 'export'"
          >
            <AppIcon
              name="lucide:file-output"
              :size="14"
            />
            {{ t('导出') }}
          </button>
          <button
            type="button"
            :disabled="state.loading"
            :aria-pressed="mode === 'import'"
            :autofocus="mode === 'import'"
            class="ssh-config-transfer-tab"
            @click="mode = 'import'"
          >
            <AppIcon
              name="lucide:file-input"
              :size="14"
            />
            {{ t('导入') }}
          </button>
        </AppSegmentGroup>

        <div
          v-if="mode === 'export'"
          class="grid min-w-0 gap-3"
        >
          <SshConfigChecklist
            key="export"
            v-model="state.selectedExportIds"
            :items="exportItems"
            :loading="state.loadingSnapshot"
            :disabled="state.loading"
          />

          <div
            v-if="exportItems.length"
            class="ssh-config-options"
          >
            <AppCheckbox
              v-model="state.exportBasicOnly"
              :label="t('仅导出基础信息（不加密）')"
              :description="
                state.exportBasicOnly
                  ? t(
                      '保留账号和连接设置，不包含登录密码、代理密码、私钥文件及路径、私钥口令和启动命令。'
                    )
                  : ''
              "
              :disabled="state.loading"
            />

            <div
              v-if="!state.exportBasicOnly"
              class="grid gap-2"
            >
              <p class="ssh-config-transfer-warning">
                <AppIcon
                  name="lucide:shield-alert"
                  :size="13"
                />
                {{
                  t(
                    '完整备份会加密保存所选连接的账号、已保存的密码、SSH 代理设置、关联的私钥文件及口令和启动命令。恢复时需要相同的备份密码。'
                  )
                }}
              </p>
              <AppTextField
                v-model="state.exportPassword"
                type="password"
                autocomplete="new-password"
                required
                :label="t('备份密码')"
                :placeholder="t('至少 10 字节')"
                :disabled="state.loading"
              />
            </div>
          </div>
        </div>

        <div
          v-else
          class="grid min-w-0 gap-3"
        >
          <div class="flex items-center gap-2">
            <label class="field h-8.5 min-w-0 flex-1 px-2.5">
              <AppIcon
                name="lucide:file-json"
                :size="15"
                class="text-txt-3 shrink-0"
              />
              <input
                type="text"
                class="min-w-0 text-xs"
                autocomplete="off"
                spellcheck="false"
                :value="state.importPath"
                :aria-label="t('配置文件')"
                :placeholder="t('选择文件或粘贴 JSON 备份路径')"
                :title="state.importPath"
                :disabled="state.loading"
                @input="
                  editImportPath(($event.target as HTMLInputElement).value)
                "
                @keydown.enter.prevent="previewImport"
              />
            </label>
            <AppButton
              class="h-8.5 shrink-0 px-3 text-xs"
              :disabled="state.loading"
              @click="chooseImportFile"
            >
              <AppIcon
                name="lucide:folder-open"
                :size="14"
              />
              {{ state.importPath ? t('更换文件') : t('选择文件') }}
            </AppButton>
          </div>

          <div
            v-if="reading"
            role="status"
            aria-busy="true"
            class="text-txt-2 flex min-h-32 items-center justify-center gap-2 text-xs"
          >
            <AppIcon
              name="lucide:loader-circle"
              class="motion-safe:animate-spin"
              :size="16"
            />
            {{ t('读取中…') }}
          </div>

          <div
            v-else-if="state.previewStatus === 'locked'"
            class="ssh-config-options"
          >
            <p class="text-txt-2 flex items-center gap-2 text-xs">
              <AppIcon
                name="lucide:lock-keyhole"
                class="text-violet"
                :size="15"
              />
              {{ t('此备份已加密，请输入备份密码。') }}
            </p>
            <form
              class="flex items-center gap-2"
              @submit.prevent="previewImport"
            >
              <AppTextField
                v-model="state.importPassword"
                type="password"
                class="min-w-0 flex-1"
                :label="t('解密密码')"
                hide-label
                :placeholder="t('备份密码')"
                autofocus
                required
              />
              <AppButton
                type="submit"
                class="h-8.5 shrink-0 px-3 text-xs"
                :disabled="!state.importPassword"
                >{{ t('解密并预览') }}</AppButton
              >
            </form>
          </div>

          <template v-else-if="state.importPreview">
            <div
              class="text-txt-2 flex items-center gap-2 text-xs"
              role="status"
            >
              <AppIcon
                name="lucide:badge-check"
                :size="15"
                class="text-success"
              />
              {{
                t('ssh.importPreview', {
                  format: state.importPreview.sourceFormat,
                  count: state.importPreview.connections.length,
                })
              }}
              <IconButton
                icon="lucide:refresh-cw"
                :title="t('重新读取')"
                :size="14"
                class="ml-auto"
                :disabled="state.loading"
                @click="previewImport"
              />
            </div>

            <p
              v-for="warning in state.importPreview.warnings"
              :key="warning"
              class="ssh-config-transfer-warning"
            >
              <AppIcon
                name="lucide:triangle-alert"
                :size="13"
              />
              {{ warning }}
            </p>

            <SshConfigChecklist
              v-model="state.selectedImportIds"
              :items="state.importPreview.connections"
              :disabled="state.loading"
            />

            <div
              v-if="hasImportOptions"
              class="ssh-config-options"
            >
              <AppCheckbox
                v-if="state.importPreview.includesCredentials"
                v-model="state.importCredentials"
                :label="t('导入密码和私钥')"
                :description="
                  canImportCredentials
                    ? t(
                        '内嵌私钥将保存到本机 ~/.ssh，RDP 密码将为当前系统用户重新加密。'
                      )
                    : t('当前已关闭“记住密码”，因此敏感凭据不会导入。')
                "
                :disabled="state.loading || !canImportCredentials"
              />
              <AppCheckbox
                v-if="state.importPreview.includesStartupCommands"
                v-model="state.importStartupCommands"
                :label="t('导入启动命令')"
                :description="
                  t('只保存配置；本次导入不会连接服务器或执行命令。')
                "
                :disabled="state.loading"
              />
            </div>
          </template>
          <AppEmptyState
            v-else-if="state.previewStatus === 'failed'"
            compact
            icon="lucide:file-question"
            :title="t('请检查文件路径和备份格式')"
          >
            <AppButton
              size="sm"
              @click="previewImport"
            >
              {{ t('重新读取') }}
            </AppButton>
          </AppEmptyState>
          <AppEmptyState
            v-else
            compact
            icon="lucide:file-input"
            :title="t('选择 SSH / RDP 配置备份')"
            :description="t('选择后自动识别文件，确认导入前可预览并勾选连接。')"
          />
        </div>

        <template #footer>
          <div
            class="text-txt-3 flex min-w-0 flex-1 items-center gap-1.5 text-[11px]"
          >
            <AppIcon
              name="lucide:shield-check"
              :size="14"
              class="shrink-0"
            />
            <span>{{
              mode === 'import' && state.importPreview
                ? t('自动跳过相同 ID 的连接')
                : t('文件仅在本机处理')
            }}</span>
          </div>
          <AppButton
            class="min-w-16 px-3 text-xs"
            :disabled="state.loading"
            @click="emit('close')"
          >
            {{ t('取消') }}
          </AppButton>
          <AppButton
            v-if="mode === 'export'"
            variant="primary"
            class="min-w-20 px-3 text-xs"
            :disabled="
              state.loading ||
              state.loadingSnapshot ||
              !state.selectedExportIds.length
            "
            @click="finishExport"
          >
            {{
              state.loading
                ? t('导出中…')
                : t('导出 {value0} 条', {
                    value0: state.selectedExportIds.length,
                  })
            }}
          </AppButton>
          <AppButton
            v-else-if="state.importPreview"
            variant="primary"
            class="min-w-20 px-3 text-xs"
            :disabled="state.loading || !state.selectedImportIds.length"
            @click="finishImport"
          >
            {{
              state.loading
                ? t('导入中…')
                : t('导入 {value0} 条', {
                    value0: state.selectedImportIds.length,
                  })
            }}
          </AppButton>
        </template>
      </AppDialog>
    </Transition>
  </Teleport>
</template>

<style scoped>
.ssh-config-transfer-tabs {
  background: var(--track, var(--color-panel));
  box-shadow: inset 0 0 0 1px var(--color-line-soft);
}

.ssh-config-transfer-tab {
  display: inline-flex;
  cursor: pointer;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: 6px;
  height: 29px;
  color: var(--color-txt-2);
  font-size: 12px;
  font-weight: 500;
}

.ssh-config-transfer-tab:hover,
.ssh-config-transfer-tab[aria-pressed='true'] {
  color: var(--color-txt);
}

.ssh-config-transfer-tabs:not(.segment-track)
  .ssh-config-transfer-tab[aria-pressed='true'] {
  background: color-mix(in oklch, var(--color-violet) 14%, var(--color-panel));
  color: var(--color-violet);
  box-shadow: inset 0 0 0 1px
    color-mix(in oklch, var(--color-violet) 30%, transparent);
}

.ssh-config-options {
  display: grid;
  gap: 12px;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--color-line-soft);
  background: var(--group-bg, var(--color-card));
}

.ssh-config-transfer-warning {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  color: var(--color-amber);
  font-size: 10.5px;
  line-height: 1.55;
}

.ssh-config-transfer-warning > :first-child {
  margin-top: 1px;
  flex-shrink: 0;
}

.ssh-config-transfer-enter-active,
.ssh-config-transfer-leave-active {
  transition: opacity 150ms ease;
}

.ssh-config-transfer-enter-from,
.ssh-config-transfer-leave-to {
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .ssh-config-transfer-enter-active,
  .ssh-config-transfer-leave-active {
    transition: none;
  }
}
</style>
