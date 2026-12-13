<script>
  // The package's own stylesheet reads --toast-bg; DSAF does not scan node_modules.
  import { Toaster as Sonner } from "svelte-sonner";
</script>

<Sonner style="--toast-bg: #ffffff; --toast-text: #111827;" />
