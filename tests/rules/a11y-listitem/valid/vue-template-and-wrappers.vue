<template>
  <ul>
    <template v-for="item in items" :key="item.id">
      <li>{{ item.label }}</li>
    </template>
  </ul>
  <TransitionGroup tag="ul">
    <li v-for="item in items" :key="item.id">{{ item.label }}</li>
  </TransitionGroup>
  <div><li role="presentation">Not a list item</li></div>
</template>
