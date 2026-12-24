<template><h1 v-if="l === 1"><slot /></h1><h3 v-else-if="l === 3"><slot /></h3><h6 v-else><slot /></h6></template>
