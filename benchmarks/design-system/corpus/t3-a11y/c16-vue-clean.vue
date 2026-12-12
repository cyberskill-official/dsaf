<template>
  <figure>
    <img src="/team.jpg" :alt="caption">
    <figcaption>{{ caption }}</figcaption>
  </figure>
</template>

<script setup>
defineProps({ caption: String });
</script>
