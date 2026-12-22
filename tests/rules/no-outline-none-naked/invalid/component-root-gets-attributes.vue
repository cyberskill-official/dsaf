<!-- expect: 2 - the root of a component receives what the caller writes on it, `<Card tabindex="0">` included -->
<template>
  <div v-if="wide" class="outline-none"><slot /></div>
  <section v-else class="outline-none"><slot /></section>
</template>
