import DefaultTheme from 'vitepress/theme'
import { onMounted, watch } from 'vue'
import { useData } from 'vitepress'
import './custom.css'

export default {
  extends: DefaultTheme,
  setup() {
    // The default theme's home layout has no <main> landmark (doc pages have one inside #VPContent).
    // "Skip to content" already targets #VPContent, so on the home page that element takes the role.
    const { frontmatter } = useData()
    const sync = () => {
      const el = document.getElementById('VPContent')
      if (!el) return
      if (frontmatter.value.layout === 'home') el.setAttribute('role', 'main')
      else el.removeAttribute('role')
    }
    onMounted(() => {
      sync()
      watch(() => frontmatter.value.layout, sync, { flush: 'post' })
    })
  },
}
