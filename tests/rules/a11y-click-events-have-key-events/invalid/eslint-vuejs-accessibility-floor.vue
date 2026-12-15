<!-- expect: 1 (vuejs-accessibility names the same check; still a Floor finding) -->
<template>
  <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events -- Escape closes the dialog -->
  <div @click="close">Close</div>
</template>
