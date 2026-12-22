<template>
  <section>
    <div v-if="open" class="outline-none">{{ text }}</div>
    <button type="button" class="outline-none focus-visible:ring-2">Go</button>
  </section>
</template>
