<template>
  <div>
    <div style="position: fixed; top: 0; right: 0; left: 0; bottom: 0; background: black" @click="show = false" />
    <div class="fixed inset-0 bg-black/50" @click="show = false"></div>
    <button type="button" @click="show = false">Close</button>
  </div>
</template>
