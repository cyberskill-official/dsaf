import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitepress'

const SITE = 'https://dsaf.cyberskill.world/'
const REPO = 'https://github.com/cyberskill-official/dsaf'
const NPM = 'https://www.npmjs.com/package/@cyberskill/dsaf'
const BUY_ME_A_COFFEE = 'https://buymeacoffee.com/cyberskill'
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const FULL_NAME = 'DSAF: Design System Audit Framework'
const description =
  'DSAF, the Design System Audit Framework, audits design tokens, component adoption, accessibility, keyboard focus, dark-mode contrast, layout resilience and visual craft. Run it in the terminal, over Model Context Protocol, or in Continuous Integration.'
// Self-hosted faces (theme/fonts.css) that render above the fold on every page.
const PRELOAD_FONTS = [/\/be-vietnam-pro-latin-400-normal\.[\w-]+\.woff2$/, /\/manrope-latin-wght-normal\.[\w-]+\.woff2$/]
// Default-theme components replaced by accessible versions in theme/components (see the comment at the top of each file).
const themeOverride = (name, file) => ({
  find: new RegExp(`^.*\\/${name}\\.vue$`),
  replacement: fileURLToPath(new URL(`./theme/components/${file}`, import.meta.url)),
})

// Static HTML files under public/ (demos, schemas, assets) are not VitePress routes;
// links to them set target "_self" so the client router hands navigation directly to the browser.
const demos = [
  { text: 'Interactive Preview Shell', link: '/demo/preview-shell.html', target: '_self' },
  { text: 'Sample Audit Report', link: '/demo/sample-report.html', target: '_self' },
]

export default defineConfig({
  lang: 'en',
  title: 'DSAF',
  titleTemplate: `:title | ${FULL_NAME}`,
  description,
  base: '/',
  // Exclude non-page files in docs/ so stray READMEs are never published as routes.
  srcExclude: ['**/README.md', 'public/**', 'node_modules/**'],
  // Disabled because Pages builds from shallow git checkouts without per-file history.
  lastUpdated: false,
  // High-contrast themes preserve >= 4.5:1 comment and punctuation contrast on code blocks.
  markdown: {
    theme: { light: 'github-light-high-contrast', dark: 'github-dark-high-contrast' },
    // Vue evaluates {{ }} in inline code too (VitePress marks only fenced blocks v-pre): show it as written.
    config: (md) => {
      const codeInline = md.renderer.rules.code_inline;
      md.renderer.rules.code_inline = (tokens, i, ...rest) => {
        tokens[i].attrSet('v-pre', '');
        return codeInline(tokens, i, ...rest);
      };
    },
  },
  vite: {
    resolve: {
      alias: [
        themeOverride('VPSwitchAppearance', 'DsafAppearanceSwitch.vue'),
        themeOverride('VPHome', 'DsafHome.vue'),
      ],
    },
  },
  sitemap: {
    hostname: SITE,
    transformItems: (items) => [
      ...items,
      ...demos.map((d) => ({ url: d.link.slice(1), changefreq: 'weekly', priority: 0.8 })),
    ],
  },
  head: [
    ['link', { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:image', content: `${SITE}assets/og-card.png` }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:image', content: `${SITE}assets/og-card.png` }],
  ],
  transformHead({ pageData, assets }) {
    // Preload the Latin body and heading faces so the swap from the fallback font does not shift the page (CLS).
    const fontPreloads = (assets || [])
      .filter((file) => PRELOAD_FONTS.some((re) => re.test(file)))
      .map((href) => ['link', { rel: 'preload', href, as: 'font', type: 'font/woff2', crossorigin: '' }])
    if (pageData.isNotFound) {
      return [...fontPreloads, ['meta', { name: 'robots', content: 'noindex' }]]
    }
    const rel = String(pageData.relativePath || 'index.md')
      .replace(/(?:^|\/)index\.md$/, '')
      .replace(/\.md$/, '.html')
    const canonical = rel ? `${SITE}${rel}` : SITE
    const pageTitle =
      !rel || !pageData.title || pageData.title === 'DSAF'
        ? FULL_NAME
        : `${pageData.title} | DSAF`
    const pageDesc = String(pageData.description || description)
    return [
      ...fontPreloads,
      ['link', { rel: 'canonical', href: canonical }],
      ['meta', { property: 'og:url', content: canonical }],
      ['meta', { property: 'og:title', content: pageTitle }],
      ['meta', { property: 'og:description', content: pageDesc }],
    ]
  },
  themeConfig: {
    logo: '/favicon.svg',
    siteTitle: 'DSAF',
    nav: [
      {
        text: 'Guide',
        link: '/getting-started',
        activeMatch: '^/(?:getting-started|concepts|design-system-auditing|browser-verification|ai-agents)(?:\\.html)?$',
      },
      {
        text: 'Governance',
        link: '/configuration',
        activeMatch: '^/(?:configuration|custom-rules|exit-codes|ci-recipes|network-and-privacy)(?:\\.html)?$',
      },
      {
        text: 'Reference',
        link: '/cli-reference',
        activeMatch: '^/(?:cli-reference|rules-reference|api|schemas|benchmarks)(?:\\.html)?$',
      },
      { text: 'Demos', items: demos },
      {
        text: 'Project',
        activeMatch: '^/(?:writing-a-rule|releasing)(?:\\.html)?$',
        items: [
          { text: 'Writing a Rule', link: '/writing-a-rule' },
          { text: 'Releasing & Compatibility', link: '/releasing' },
          { text: 'Release Notes', link: `${REPO}/blob/main/RELEASE_NOTES.md` },
          { text: 'npm Package', link: NPM },
        ],
      },
    ],
    sidebar: [
      {
        text: 'Introduction',
        items: [
          { text: 'Getting Started', link: '/getting-started' },
          { text: 'Core Concepts & Architecture', link: '/concepts' },
        ],
      },
      {
        text: 'Auditing Guides',
        items: [
          { text: 'Design System & Token Auditing', link: '/design-system-auditing' },
          { text: 'Browser Verification & Visual Craft', link: '/browser-verification' },
          { text: 'AI Coding Agents & MCP', link: '/ai-agents' },
        ],
      },
      {
        text: 'Governance & Automation',
        items: [
          { text: 'Configuration & Policy', link: '/configuration' },
          { text: 'Custom Rules', link: '/custom-rules' },
          { text: 'Exit Codes & Coverage', link: '/exit-codes' },
          { text: 'Continuous Integration Recipes', link: '/ci-recipes' },
          { text: 'Network & Privacy', link: '/network-and-privacy' },
        ],
      },
      {
        text: 'Reference',
        items: [
          { text: 'Command-Line Reference', link: '/cli-reference' },
          { text: 'Rule Reference', link: '/rules-reference' },
          { text: 'Node.js Programmatic API', link: '/api' },
          { text: 'JSON Schemas', link: '/schemas' },
          { text: 'Benchmarks & Accuracy', link: '/benchmarks' },
        ],
      },
      {
        text: 'Contributing',
        items: [
          { text: 'Writing a Rule', link: '/writing-a-rule' },
          { text: 'Releasing & Compatibility', link: '/releasing' },
        ],
      },
    ],
    socialLinks: [
      { icon: 'github', link: REPO },
      // Buy Me a Coffee support link (mirrors .github/FUNDING.yml and package.json#funding).
      {
        icon: {
          svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M4 8h13v5a6 6 0 0 1-6 6h-1a6 6 0 0 1-6-6V8zm13 1h1.5a2.5 2.5 0 0 1 0 5H17v-1.6h1.5a.9.9 0 0 0 0-1.8H17V9zM3 20h16v1.5H3V20zM8 2.5c.8.8.8 1.7 0 2.5s-.8 1.7 0 2.5H6.6c-.8-.8-.8-1.7 0-2.5s.8-1.7 0-2.5H8zm4 0c.8.8.8 1.7 0 2.5s-.8 1.7 0 2.5h-1.4c-.8-.8-.8-1.7 0-2.5s.8-1.7 0-2.5H12z"/></svg>',
        },
        link: BUY_ME_A_COFFEE,
        ariaLabel: 'Buy Me a Coffee',
      },
    ],
    search: { provider: 'local' },
    editLink: { pattern: `${REPO}/edit/main/docs/:path`, text: 'Edit this page on GitHub' },
    outline: { level: [2, 3] },
    footer: {
      message: `${FULL_NAME} v${version} · MIT License`,
      copyright: `Like DSAF? Support it on <a href="${BUY_ME_A_COFFEE}">Buy Me a Coffee</a>.`,
    },
  },
})
