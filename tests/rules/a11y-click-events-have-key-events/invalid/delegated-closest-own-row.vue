<!-- expect: 1 -->
<script setup>
function onClick(e) {
  const row = e.target.closest("div");
  if (!row) return;
  open(row.id);
}
</script>
<template><div class="row" @click="onClick">a</div></template>
