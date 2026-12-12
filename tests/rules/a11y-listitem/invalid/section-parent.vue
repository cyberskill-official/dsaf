<template>
  <section>
    <li v-for="item in items" :key="item.id">{{ item.label }}</li>
  </section>
</template>
