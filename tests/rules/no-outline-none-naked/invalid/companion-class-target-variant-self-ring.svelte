<div class="app-steps flex flex-col *:has-[>[data-slot=step]]:outline-none">
  <a href="#one"><span data-slot="step">One</span></a>
  <a href="#two"><span data-slot="step">Two</span></a>
</div>

<style>
  /* The ring is drawn on the list itself, not on the links that lose their outline. */
  .app-steps {
    @apply gap-2 focus-visible:ring-2 focus-visible:ring-blue-600;
  }
</style>
