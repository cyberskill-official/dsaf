<script setup lang="ts">
const props = defineProps<{ autofocus?: boolean }>()
</script>

<template>
  <input aria-label="Filter" :autofocus="props.autofocus">
</template>
