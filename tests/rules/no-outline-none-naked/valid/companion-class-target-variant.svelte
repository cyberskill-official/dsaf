<div class="app-steps flex flex-col *:has-[>[data-slot=step]]:outline-none">
  <a href="#one"><span data-slot="step">One</span></a>
  <a href="#two"><span data-slot="step">Two</span></a>
</div>

<style>
  .app-steps {
    @apply gap-2 *:has-[>[data-slot=step]]:focus-visible:ring-2 *:has-[>[data-slot=step]]:focus-visible:ring-blue-600;
  }
</style>
