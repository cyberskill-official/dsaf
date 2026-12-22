<!-- expect: 4 - a variant or a bound class shows the field, a script can show the text field, `sr-only` is still exposed -->
<template>
  <div>
    <input type="file" class="hidden md:block" />
    <input type="file" class="hidden" :class="{ block: open }" />
    <input type="text" class="hidden" />
    <input type="file" class="sr-only" />
  </div>
</template>
