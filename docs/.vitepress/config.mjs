import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitepress'

const SITE = 'https://dsaf.cyberskill.world/'
const REPO = 'https://github.com/cyberskill-official/dsaf'
const NPM = 'https://www.npmjs.com/package/@cyberskill/dsaf'
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const description =
  'DSAF — Design System Audit Framework: audits design tokens, component adoption, accessibility, keyboard focus, dark-mode contrast, layout resilience, and visual craft. Run in the terminal, over Model Context Protocol, or in Continuous Integration.'

// Static HTML files under public/ (demos, schemas, assets) are not VitePress routes;
// links to them set target "_self" so the client router hands navigation directly to the browser.
const demos = [
  { text: 'Interactive Preview Shell', link: '/demo/preview-shell.html', target: '_self' },
  { text: 'Sample Audit Report', link: '/demo/sample-report.html', target: '_self' },
]

export default defineConfig({
  lang: 'en',
  title: 'DSAF',
  titleTemplate: ':title | DSAF — Design System Audit Framework',
  description,
  base: '/',
  // Exclude non-page files in docs/ so stray READMEs are never published as routes.
  srcExclude: ['**/README.md', 'public/**', 'node_modules/**'],
  // Disabled because Pages builds from shallow git checkouts without per-file history.
  lastUpdated: false,
  // High-contrast themes preserve >= 4.5:1 comment and punctuation contrast on code blocks.
  markdown: { theme: { light: 'github-light-high-contrast', dark: 'github-dark-high-contrast' } },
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
  transformHead({ pageData }) {
    if (pageData.isNotFound) {
      return [['meta', { name: 'robots', content: 'noindex' }]]
    }
    const rel = String(pageData.relativePath || 'index.md')
      .replace(/(?:^|\/)index\.md$/, '')
      .replace(/\.md$/, '.html')
    const canonical = rel ? `${SITE}${rel}` : SITE
    const pageTitle =
      !rel || !pageData.title || pageData.title === 'DSAF'
        ? 'DSAF — Design System Audit Framework'
        : `${pageData.title} | DSAF`
    const pageDesc = String(pageData.description || description)
    return [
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
        activeMatch: '^/(?:configuration|exit-codes|ci-recipes|network-and-privacy)(?:\\.html)?$',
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
    socialLinks: [{ icon: 'github', link: REPO }],
    search: { provider: 'local' },
    editLink: { pattern: `${REPO}/edit/main/docs/:path`, text: 'Edit this page on GitHub' },
    outline: { level: [2, 3] },
    footer: { message: `DSAF — Design System Audit Framework v${version} · MIT License` },
  },
})
