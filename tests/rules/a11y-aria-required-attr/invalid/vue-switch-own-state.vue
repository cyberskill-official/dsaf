<script setup>
const props = defineProps({ modelValue: Boolean }); const emit = defineEmits(['update:modelValue'])
</script>
<template><button type="button" role="switch" :class="{ on: modelValue }" @click="emit('update:modelValue', !modelValue)">Dark</button></template>
