import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitepress'

const SITE = 'https://cyberskill-official.github.io/dsaf/'
const REPO = 'https://github.com/cyberskill-official/dsaf'
const NPM = 'https://www.npmjs.com/package/@cyberskill/dsaf'
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const description =
  'DSAF is a command-line tool with no npm dependencies that audits a web front end for accessibility failures, keyboard focus bugs, dark-mode contrast, layout clipping and design token drift. Run it in a terminal, from an AI coding agent over MCP, or as a GitHub Action. 141 rules, Node 20 or later.'

// Files under public/ (demo pages, schemas, images) are copied verbatim and are not VitePress pages:
// links to them need target "_self" so the client router leaves them to the browser.
const demos = [
  { text: 'Preview shell', link: '/demo/preview-shell.html', target: '_self' },
  { text: 'Sample audit report', link: '/demo/sample-report.html', target: '_self' },
]

export default defineConfig({
  lang: 'en',
  title: 'DSAF',
  titleTemplate: ':title | DSAF',
  description,
  base: '/dsaf/',
  // Only Markdown files are pages; nothing else in docs/ is Markdown today. Listed so a README added later is not published.
  srcExclude: ['**/README.md', 'public/**', 'node_modules/**'],
  // Off: Pages builds from a shallow checkout, where git has no per-file history.
  lastUpdated: false,
  // The default github-light / github-dark comment colour is below 4.5:1 on the code block background.
  markdown: { theme: { light: 'github-light-high-contrast', dark: 'github-dark-high-contrast' } },
  sitemap: {
    hostname: SITE,
    transformItems: (items) => [
      ...items,
      ...demos.map((d) => ({ url: d.link.slice(1), changefreq: 'weekly', priority: 0.8 })),
    ],
  },
  head: [
    ['link', { rel: 'icon', href: '/dsaf/favicon.svg', type: 'image/svg+xml' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:title', content: 'DSAF: accessibility, UI and design token audits from the command line' }],
    ['meta', { property: 'og:description', content: 'Run npx @cyberskill/dsaf check . to find accessibility failures, dark-mode contrast problems, layout clipping and design token drift in a project.' }],
    ['meta', { property: 'og:image', content: `${SITE}assets/og-card.png` }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:image', content: `${SITE}assets/og-card.png` }],
  ],
  themeConfig: {
    nav: [
      { text: 'Guide', link: '/getting-started', activeMatch: '^/(?!rules-reference|$)' },
      { text: 'Rules', link: '/rules-reference' },
      { text: 'Demos', items: demos },
      { text: 'Release notes', link: `${REPO}/blob/main/RELEASE_NOTES.md` },
      { text: 'npm', link: NPM },
    ],
    sidebar: [
      {
        text: 'Guide',
        items: [
          { text: 'Getting started', link: '/getting-started' },
          { text: 'Configuration', link: '/configuration' },
          { text: 'Exit codes', link: '/exit-codes' },
          { text: 'CI recipes', link: '/ci-recipes' },
          { text: 'Network and privacy', link: '/network-and-privacy' },
        ],
      },
      {
        text: 'Reference',
        items: [
          { text: 'Node API', link: '/api' },
          { text: 'JSON Schemas', link: '/schemas' },
          { text: 'Rule reference', link: '/rules-reference' },
        ],
      },
      {
        text: 'Contributing',
        items: [
          { text: 'Writing a rule', link: '/writing-a-rule' },
          { text: 'Releasing', link: '/releasing' },
        ],
      },
    ],
    socialLinks: [{ icon: 'github', link: REPO }],
    search: { provider: 'local' },
    editLink: { pattern: `${REPO}/edit/main/docs/:path`, text: 'Edit this page on GitHub' },
    outline: { level: [2, 3] },
    footer: { message: `DSAF v${version}, MIT licence` },
  },
})
