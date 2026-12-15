<!-- `role` on a component is its own prop (a chat author here); its source is not readable, so it is not judged. -->
<template>
  <div>
    <UChatMessage role="user" :parts="[]" />
    <UChatMessage role="assistant" :parts="[]" />
  </div>
</template>
