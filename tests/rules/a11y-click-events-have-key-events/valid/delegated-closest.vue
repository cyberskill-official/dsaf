<script setup>
function onClick(e) {
  const link = e.target.closest("a");
  if (!link) return;
  router.push(link.href);
}
</script>
<template><div class="prose" @click="onClick" v-html="html"></div></template>
