<script setup lang="ts">
defineProps<{ slug: string }>()
</script>

<template>
  <div class="w-full h-full flex">
    <img :src="`/components/${slug}.png`" class="h-[432px] w-[768px]">
  </div>
</template>
