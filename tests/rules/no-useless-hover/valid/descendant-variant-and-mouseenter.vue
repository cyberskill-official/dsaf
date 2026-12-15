<template>
  <!-- prose-a:hover styles the links inside the block; the row reacts to mouseenter with a highlight. -->
  <div class="prose prose-a:underline prose-a:hover:text-neutral-300" v-html="html" />
  <div class="p-1.5 hover:bg-elevated/50" @mouseenter="highlight(name)" @mouseleave="clear">{{ name }}</div>
</template>
