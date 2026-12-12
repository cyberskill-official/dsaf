<script>
  let heading;
  export let text = "";
  $: if (heading) heading.textContent = text;
</script>

<h2 bind:this={heading}></h2>
