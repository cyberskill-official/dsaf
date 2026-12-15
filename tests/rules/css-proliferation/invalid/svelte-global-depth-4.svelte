<!-- expect: 1 (`:global(& .c .d)` under .a .b compiles to `.a .b .c .d`) -->
<div class="a"><div class="b"><span class="c"><i class="d">x</i></span></div></div>
<style>
  .a .b {
    :global(& .c .d) { color: inherit; }
  }
</style>
