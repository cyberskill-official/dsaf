<template>
  <div>
    <input ref="file" type="file" class="hidden" @change="change" />
    <button type="button" @click="$refs.file.click()">Browse</button>
  </div>
</template>
