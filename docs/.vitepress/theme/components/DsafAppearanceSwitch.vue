<script setup>
// Replaces the default theme's VPSwitchAppearance (aliased in config.mjs). The upstream switch fills its title only after
// mount, so the server-rendered HTML shipped a nameless button. A fixed accessible name ("Dark theme") with aria-checked
// states the control in every render; the title keeps the upstream hover hint. The server render always has isDark false
// and hydration does not patch attributes, so aria-checked is bound only after mount: a dark first load then reads "on".
import { inject, onMounted, ref, watchPostEffect } from 'vue'
import { useData } from 'vitepress'
import VPSwitch from 'vitepress/dist/client/theme-default/components/VPSwitch.vue'

const { isDark, theme } = useData()

const toggleAppearance = inject('toggle-appearance', () => {
  isDark.value = !isDark.value
})

const switchTitle = ref('')
const mounted = ref(false)
onMounted(() => {
  mounted.value = true
})

watchPostEffect(() => {
  switchTitle.value = isDark.value
    ? theme.value.lightModeSwitchTitle || 'Switch to light theme'
    : theme.value.darkModeSwitchTitle || 'Switch to dark theme'
})
</script>

<template>
  <VPSwitch
    :title="switchTitle"
    aria-label="Dark theme"
    class="VPSwitchAppearance"
    :aria-checked="mounted && isDark"
    @click="toggleAppearance"
  >
    <span class="vpi-sun sun" />
    <span class="vpi-moon moon" />
  </VPSwitch>
</template>

<style scoped>
.sun {
  opacity: 1;
}

.moon {
  opacity: 0;
}

.dark .sun {
  opacity: 0;
}

.dark .moon {
  opacity: 1;
}
</style>
