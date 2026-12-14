<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useCloudStore } from '@/stores/cloud'
import { skinRuntime } from '@/utils/skin-state'
import AccountDialog from './AccountDialog.vue'

const { t } = useI18n()
const emit = defineEmits<{ help: [] }>()
const cloud = useCloudStore()
const open = shallowRef(false)
const username = computed(() => cloud.session?.user.username)
const label = computed(() => username.value || t('登录账号'))

function showHelp(): void {
  open.value = false
  emit('help')
}
</script>

<template>
  <button
    type="button"
    class="workspace-account cursor-pointer"
    :class="
      skinRuntime.layout === 'twilight' ? 'twilight-avatar' : 'account-avatar'
    "
    :title="label"
    :aria-label="label"
    aria-haspopup="dialog"
    :aria-expanded="open"
    @click="open = true"
  >
    {{ username?.charAt(0).toUpperCase() || 'M' }}
  </button>
  <Teleport to="body">
    <AccountDialog
      v-if="open"
      @close="open = false"
      @help="showHelp"
    />
  </Teleport>
</template>

<style scoped>
.account-avatar {
  width: 28px;
  height: 28px;
  margin-left: 4px;
  border: 1px solid var(--color-line-strong);
  border-radius: 50%;
  background: linear-gradient(140deg, var(--color-orange), var(--color-pink));
  color: white;
  font-size: 12px;
  font-weight: 600;
}
.workspace-account:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
</style>
