<script setup lang="ts">
import { computed, onMounted, shallowRef, useId, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { errorMessage } from '@/api/ssh'
import AppButton from '@/components/ui/AppButton.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import { toast } from '@/composables/useToast'
import { translateNativeMessage } from '@/i18n/native'
import { useCloudStore } from '@/stores/cloud'
import { formatRelative } from '@/utils/time'

const props = defineProps<{ initial: string; avatar?: string }>()
const emit = defineEmits<{ help: [] }>()
const { t } = useI18n()
const cloud = useCloudStore()
const inputId = useId()
const input = useTemplateRef<HTMLInputElement>('input')
const pending = shallowRef<'read' | 'save' | 'logout'>()
// undefined 表示尚未编辑，null 表示正在预览移除头像后的首字母。
const draft = shallowRef<string | null>()
const photo = computed(() =>
  draft.value === undefined ? props.avatar : draft.value
)
/** 仅展示服务主机和端口，以区分不同自托管服务上的同名账号。 */
const host = computed(() => {
  try {
    return new URL(cloud.session?.server ?? '').host
  } catch {
    return ''
  }
})
const status = computed(
  () =>
    ({
      idle: t('等待同步'),
      syncing: t('同步中…'),
      synced: t('连接已同步'),
      conflict: t('同步已暂停'),
      error: t('连接同步失败'),
    })[cloud.status]
)

// 打开卡片时按账号服务的缓存策略拉取另一端更新的头像，不触发连接同步。
onMounted(() => void cloud.refreshAvatar())

/** 与 XieMemon 的头像编辑器使用相同的格式和尺寸，仅在本地生成居中裁切后的预览。 */
async function preview(): Promise<void> {
  const file = input.value?.files?.[0]
  if (!input.value || !file || pending.value) return
  input.value.value = ''
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    toast.warning(t('请选择 PNG、JPG 或 WebP 图片'))
    return
  }
  if (file.size > 10 * 1024 * 1024) {
    toast.warning(t('请选择不超过 10 MB 的图片'))
    return
  }
  pending.value = 'read'
  let bitmap: ImageBitmap | undefined
  try {
    bitmap = await createImageBitmap(file)
    const size = Math.min(bitmap.width, bitmap.height)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 256
    const context = canvas.getContext('2d')!
    context.imageSmoothingQuality = 'high'
    context.drawImage(
      bitmap,
      (bitmap.width - size) / 2,
      (bitmap.height - size) / 2,
      size,
      size,
      0,
      0,
      256,
      256
    )
    draft.value = canvas.toDataURL('image/png')
  } catch {
    toast.error(t('头像无效，请换一张图片'))
  } finally {
    bitmap?.close()
    pending.value = undefined
  }
}

/** 确认后提交无前缀的 PNG 或恢复默认头像；失败保留预览供重试。 */
async function save(): Promise<void> {
  if (pending.value || draft.value === undefined) return
  pending.value = 'save'
  try {
    await cloud.saveAvatar(
      draft.value?.slice('data:image/png;base64,'.length) ?? null
    )
    draft.value = undefined
    toast.success(t('头像已更新'))
  } catch (error) {
    toast.error(translateNativeMessage(errorMessage(error)))
  } finally {
    pending.value = undefined
  }
}

/** 从个人卡片退出当前设备，保留本机的连接和凭据。 */
async function logout(): Promise<void> {
  if (pending.value || cloud.status === 'syncing') return
  pending.value = 'logout'
  try {
    await cloud.logout()
    toast.success(t('已退出登录'))
  } catch (error) {
    toast.error(translateNativeMessage(errorMessage(error)))
  } finally {
    pending.value = undefined
  }
}
</script>

<template>
  <div
    class="account-profile scroll-thin overflow-y-auto p-1.5"
    :aria-busy="Boolean(pending)"
  >
    <div class="flex items-center gap-3 px-2.5 py-3">
      <label
        :for="inputId"
        class="profile-photo relative grid shrink-0 cursor-pointer place-items-center rounded-full text-lg font-semibold text-white"
        :class="draft === undefined ? 'size-13' : 'size-18'"
      >
        <img
          v-if="photo"
          :src="photo"
          alt=""
          draggable="false"
          class="bg-canvas size-full rounded-full object-cover"
        />
        <template v-else>{{ initial }}</template>
        <span
          class="bg-accent absolute -right-0.5 -bottom-0.5 grid size-5 place-items-center rounded-full shadow-sm"
        >
          <AppIcon
            :name="
              pending === 'read' ? 'lucide:loader-circle' : 'lucide:camera'
            "
            :class="pending === 'read' && 'motion-safe:animate-spin'"
            :size="12"
          />
        </span>
      </label>
      <input
        ref="input"
        :id="inputId"
        type="file"
        hidden
        accept="image/png,image/jpeg,image/webp"
        :disabled="Boolean(pending)"
        @change="preview"
      />
      <div class="min-w-0">
        <p class="mb-0.5 text-sm font-semibold wrap-anywhere">
          {{ cloud.session?.user.username }}
        </p>
        <p
          v-if="host"
          class="text-txt-2 truncate text-[11px]"
        >
          {{ host }}
        </p>
        <div class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <button
            type="button"
            class="text-accent cursor-pointer hover:underline"
            :disabled="Boolean(pending)"
            @click="input?.click()"
          >
            {{ avatar || draft ? t('更换头像') : t('上传头像') }}
          </button>
          <button
            v-if="avatar && draft === undefined"
            type="button"
            class="text-txt-2 hover:text-txt cursor-pointer"
            :disabled="Boolean(pending)"
            @click="draft = null"
          >
            {{ t('移除头像') }}
          </button>
        </div>
      </div>
    </div>
    <div
      v-if="draft !== undefined"
      class="px-2.5 pb-2"
    >
      <p class="text-txt-2 mb-3 text-[11px] leading-4">
        {{
          draft ? t('此头像与 XieMemon 共用') : t('XieMemon 中的头像也会移除')
        }}
      </p>
      <div class="flex justify-end gap-2">
        <AppButton
          size="sm"
          :disabled="Boolean(pending)"
          @click="draft = undefined"
        >
          {{ t('取消') }}
        </AppButton>
        <AppButton
          size="sm"
          variant="primary"
          :disabled="Boolean(pending)"
          @click="save"
        >
          <AppIcon
            v-if="pending === 'save'"
            name="lucide:loader-circle"
            class="motion-safe:animate-spin"
            :size="13"
          />
          {{ draft ? t('保存头像') : t('确认移除') }}
        </AppButton>
      </div>
    </div>
    <template v-else>
      <div
        class="border-line-soft text-txt-2 mx-2.5 flex items-center gap-2.5 border-t py-2.5 text-[11px]"
        role="status"
      >
        <AppIcon
          :name="
            cloud.status === 'synced' ? 'lucide:cloud-check' : 'lucide:cloud'
          "
          :size="15"
          :class="{
            'text-success': cloud.status === 'synced',
            'text-amber':
              cloud.status === 'conflict' || cloud.status === 'error',
          }"
        />
        {{ status }}
        <span
          v-if="cloud.lastSyncedAt && cloud.status === 'synced'"
          class="ml-auto"
        >
          {{ formatRelative(cloud.lastSyncedAt) }}
        </span>
      </div>
      <button
        type="button"
        class="hover:bg-hover flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2"
        @click="emit('help')"
      >
        <AppIcon
          name="lucide:circle-help"
          :size="15"
          class="text-txt-2"
        />
        {{ t('帮助与快捷键') }}
        <AppIcon
          name="lucide:chevron-right"
          :size="13"
          class="text-txt-3 ml-auto"
        />
      </button>
      <button
        type="button"
        class="text-danger hover:bg-danger/10 flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 disabled:cursor-default disabled:opacity-50"
        :disabled="Boolean(pending) || cloud.status === 'syncing'"
        @click="logout"
      >
        <AppIcon
          :name="
            pending === 'logout' ? 'lucide:loader-circle' : 'lucide:log-out'
          "
          :class="pending === 'logout' && 'motion-safe:animate-spin'"
          :size="15"
        />
        {{ t('退出登录') }}
      </button>
    </template>
  </div>
</template>

<style scoped>
.account-profile {
  max-height: calc(100vh / var(--preview-zoom, 1) - 56px);
}
.account-profile button:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
.profile-photo:not(:has(img)) {
  background: linear-gradient(140deg, var(--color-orange), var(--color-pink));
}
</style>
