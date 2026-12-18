// The default theme without its bundled Inter font: the site self-hosts the CyberSkill Design System typefaces (fonts.css).
import DefaultTheme from 'vitepress/theme-without-fonts'
import { nextTick, onMounted, watch } from 'vue'
import { useRoute } from 'vitepress'
import './fonts.css'
import './tokens.css'
import './custom.css'

// The search button shows "Ctrl K" or "Cmd K" as key caps. They are a visual hint only: hiding them from assistive
// technology keeps the button's visible label equal to its accessible name ("Search", WCAG 2.5.3), and
// aria-keyshortcuts announces the shortcut instead.
function describeSearchShortcut() {
  for (const button of document.querySelectorAll('button.DocSearch-Button')) {
    button.setAttribute('aria-keyshortcuts', 'Control+K Meta+K')
    button.querySelector('.DocSearch-Button-Keys')?.setAttribute('aria-hidden', 'true')
  }
}

export default {
  extends: DefaultTheme,
  setup() {
    const route = useRoute()
    onMounted(() => {
      describeSearchShortcut()
      watch(() => route.path, () => nextTick(describeSearchShortcut))
    })
  },
}
