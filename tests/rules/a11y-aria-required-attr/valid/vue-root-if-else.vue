<template>
  <button v-if="wide" type="button" role="switch"><slot /></button>
  <button v-else type="button" role="switch" class="small"><slot /></button>
</template>
