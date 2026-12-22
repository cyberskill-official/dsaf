<!-- expect: 5 - it has content or a name, does not cover the viewport, or wraps a slot whose content is not known -->
<template>
  <div>
    <div class="fixed inset-0" @click="show = false"><p>Tap to close</p></div>
    <div class="fixed inset-0" aria-label="Close" @click="show = false"></div>
    <div class="absolute inset-0" @click="open"></div>
    <div style="position: fixed; top: 0; right: 0" @click="show = false" />
    <div style="position: absolute" @click.stop="show = !autoClose"><slot name="dropdown" /></div>
  </div>
</template>
