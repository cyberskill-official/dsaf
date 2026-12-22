<script setup lang="ts">
function onItemClick(e: Event) {
  if ((e.target as HTMLElement).classList.contains('outline-link')) {
    open.value = false
  }
}
</script>

<template>
  <div class="items" @click="onItemClick">
    <OutlineItem :headers="headers" />
  </div>
</template>
