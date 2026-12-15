<pre class="shiki"><code><span class="line diff add">x</span></code></pre>
<style>
  /* Compiles to `.shiki > code > .line.diff.add::before`: three compounds. `:global(&.x)` extends a compound. */
  :global(.shiki) {
    :global(& > code) {
      :global(& > .line) {
        :global(&.diff) {
          :global(&.add) {
            &::before { content: "+"; }
          }
        }
      }
    }
  }
</style>
