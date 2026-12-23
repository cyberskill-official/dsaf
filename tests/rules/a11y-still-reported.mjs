/**
 * Real defects that every version since 6a797cd reports: [file name, the rules that must report it, source]. An exemption that
 * makes one of these silent is too wide. The names say which exemption is near.
 */
const js = (body, params = "p") => `export function View(${params}) {\n  ${body}\n}\n`;
const jsx = (markup, params) => js(`return (${markup});`, params);
const vue = (markup, script = "") => `${script ? `<script setup>\n${script}\n</script>\n` : ""}<template>${markup}</template>\n`;
const TABLE = "+a11y-table-headers";
const VIDEO = "+a11y-media-has-caption";
const IMG = "+a11y-role-img-name";
const LABEL = "+a11y-label";
const SELECT = "+a11y-select-name";
const CLICK = "+a11y-click-events-have-key-events";
const FOCUS = "+a11y-interactive-supports-focus";
const HIDDEN = "+a11y-aria-hidden-focus";
const ID = "+a11y-no-duplicate-id";
const NAV = "+a11y-landmark-unique";
const HEADERS = "+a11y-td-headers-attr";

export const stillReported = [
  // Rows from a callback, in every form of it: the elements are in the file, and none is a header.
  ["table-destructured.tsx", TABLE, jsx("<table><tbody>{rows.map(({ id, name, total }) => (<tr key={id}><td>{name}</td><td>{total}</td></tr>))}</tbody></table>", "{ rows }")],
  ["table-filter-map.tsx", TABLE, jsx("<table><tbody>{p.data.filter((d) => d.on).map((d) => <tr key={d.id}><td>{d.k}</td><td>{d.v}</td></tr>)}</tbody></table>")],
  ["table-sort-map.jsx", TABLE, jsx("<table><tbody>{[...p.data].sort((a, b) => a.x - b.x).map((d) => <tr key={d.id}><td>{d.k}</td><td>{d.v}</td></tr>)}</tbody></table>")],
  ["table-block-body.tsx", TABLE, jsx("<table><tbody>{p.data.map((d) => { const { k, v } = d; return (<tr key={k}><td>{k}</td><td>{v}</td></tr>); })}</tbody></table>")],
  ["table-function.jsx", TABLE, jsx("<table><tbody>{p.data.map(function (d) { return <tr key={d.k}><td>{d.k}</td><td>{d.v}</td></tr>; })}</tbody></table>")],
  ["table-entries.tsx", TABLE, jsx("<table><tbody>{Object.entries(p.data ?? {}).map(([k, v]) => <tr key={k}><td>{k}</td><td>{format(v)}</td></tr>)}</tbody></table>")],
  ["table-loading.tsx", TABLE, jsx("<table><tbody>{p.loading ? <tr><td colSpan={2}>{t(\"loading\")}</td></tr> : p.data.map(({ k, v }) => <tr key={k}><td>{k}</td><td>{v}</td></tr>)}</tbody></table>")],
  ["table-of-page.tsx", TABLE, jsx("<table>{table.getRowModel().rows.map((row) => (<tr key={row.id}>{row.getVisibleCells().map((cell) => (<td key={cell.id}>{cell.getValue()}</td>))}<td>{row.id}</td></tr>))}</table>")],
  ["table-rows-variable.tsx", TABLE, jsx("<table><tbody>{p.rows}<tr><td>Total</td><td>{p.total}</td></tr></tbody></table>")],
  ["table.astro", TABLE, "---\nconst { rows } = Astro.props;\n---\n<table><tbody>{rows.map(({ id, name }) => (<tr><td>{id}</td><td>{name}</td></tr>))}</tbody></table>\n"],
  ["table.vue", TABLE, vue('<table><tbody><tr v-for="{ id, name } in rows" :key="id"><td>{{ id }}</td><td>{{ $t(name) }}</td></tr></tbody></table>')],
  ["table.svelte", TABLE, "<table><tbody>{#each rows as { id, name } (id)}<tr><td>{id}</td><td>{name}</td></tr>{:else}<tr><td>{none}</td></tr>{/each}</tbody></table>\n"],
  ["table.html", TABLE, '<table data-i18n="orders"><tbody hx-get="/rows"><tr><td>a</td><td>b</td></tr></tbody></table>\n'],
  ["table-jinja.html", TABLE, "<table><tbody>{% for r in rows %}<tr><td>{{ r.a }}</td><td>{{ r.b|default('-') }}</td></tr>{% endfor %}{{ total }}</tbody></table>\n"],
  ["table-erb.html", TABLE, "<table><% @rows.each do |r| %><tr><td><%= r.a %></td><td><%= link_to r.b, r %></td></tr><% end %></table>\n"],
  ["td-headers.tsx", HEADERS, jsx('<table><tbody>{p.rows.map(({ id, v }) => (<tr key={id}><td headers="total">{v}</td><td>{id}</td></tr>))}</tbody></table>')],
  ["td-headers.vue", HEADERS, vue('<table><tbody><tr v-for="r in rows"><td headers="total">{{ r.v }}</td><td>{{ r.id }}</td></tr></tbody></table>')],
  // Media and images: a text is no <track> and no <title>.
  ["video-map.tsx", VIDEO, jsx("<video controls>{p.sources.map(({ src, type }) => <source key={src} src={src} type={type} />)}</video>")],
  ["video-fallback.tsx", VIDEO, jsx('<video controls src="a.mp4">{t("noSupport")}</video>')],
  ["video-fallback-value.tsx", VIDEO, jsx('<video controls src="a.mp4">{p.fallback}</video>')],
  ["video.vue", VIDEO, vue('<video controls src="a.mp4">{{ $t("noSupport") }}</video>')],
  ["video.svelte", VIDEO, '<video controls src="a.mp4">{$_("noSupport")}</video>\n'],
  ["video-server.html", VIDEO, '<video controls><source src="{{ url }}" type="video/mp4">{{ _("no support") }}</video>\n'],
  ["video-php.html", VIDEO, "<video controls src=\"a.mp4\"><?= __('no support') ?></video>\n"],
  ["role-img-map.tsx", IMG, jsx('<svg role="img">{p.pts.map(({ x, y }) => <circle key={x} cx={x} cy={y} r="1" />)}</svg>')],
  ["role-img-map-function.jsx", IMG, jsx('<svg role="img">{p.pts.filter(Boolean).map(function (d) { return <path key={d} d={d} />; })}</svg>')],
  ["role-img.svelte", IMG, '<svg role="img">{#each pts as { x, y }}<circle cx={x} cy={y} r="1" />{/each}</svg>\n'],
  ["role-img.vue", IMG, vue('<svg role="img"><circle v-for="d in pts" :key="d.x" :cx="d.x" r="1" /></svg>')],
  ["role-img-jinja.html", IMG, '<svg role="img">{% for d in pts %}<path d="{{ d }}"/>{% endfor %}</svg>\n'],
  // Labels: one source names one control, in its own row.
  ["label-group-in-field.tsx", LABEL, 'function AddressFields() { return <><input name="street" /><input name="city" /><input name="zip" /></>; }\nexport function F() { return <FormField label="Address"><AddressFields /></FormField>; }\n'],
  ["label-around-two.tsx", LABEL, 'function field() { return <div><input name="a" /><input name="b" /></div>; }\nexport function F() { return <label>Name {field()}</label>; }\n'],
  ["label-one-use-without.tsx", LABEL, 'function Control() { return <input name="a" />; }\nexport function F() { return <div><label>Name <Control /></label><Control /></div>; }\n'],
  ["label-value-beside.tsx", LABEL, js('const input = <input name="a" />;\n  return p.label ? <label>{input}{p.label}</label> : input;')],
  ["label-field-of-value.tsx", LABEL, js('const control = <input name="a" />;\n  return <div><label htmlFor="b">{control.label}</label>{control}</div>;')],
  ["label-tab.tsx", LABEL, jsx('<Tab label="Billing" value="billing"><input id="billing" type="text" /></Tab>')],
  ["label-second-in-field.vue", LABEL, vue('<FormField label="Range"><input name="from"><input name="to"></FormField>')],
  ["label-snippet-twice.svelte", LABEL, "{#snippet box()}<input bind:value={v} />{/snippet}\n<label>Name {@render box()}</label><p>{@render box()}</p>\n"],
  ["label-text-only.vue", LABEL, vue("<div><label>{{ label }}</label><p>{{ hint }}</p></div>")],
  ["label-next-row-erb.html", LABEL, '<form><div class="field"><input id="coupon" type="text"></div><div class="field"><%= f.label :email %><%= f.email_field :email %></div></form>\n'],
  ["label-next-column-django.html", LABEL, '<form><div class="row"><div>{{ form.email.label_tag }} {{ form.email }}</div><div><input id="search" name="q"></div></div></form>\n'],
  ["label-same-row-django.html", LABEL, "<form><p>{{ form.email.label_tag }} {{ form.email }} <input id=\"search\" name=\"q\"></p></form>\n"],
  ["label-include.html", LABEL, '<div>{% include "status_label.html" %}<input id="search" name="q"></div>\n'],
  ["label-only-text-jinja.html", LABEL, "<label>{{ title }}</label>\n"],
  ["select-in-group.tsx", SELECT, 'function Dates() { return <><select name="d"><option>1</option></select><select name="m"><option>1</option></select></>; }\nexport function F() { return <FormField label="Date"><Dates /></FormField>; }\n'],
  ["select-next-row.html", SELECT, "<div><p>{{ form.size.label_tag }} {{ form.size }}</p><p><select id=\"color\"><option>a</option></select></p></div>\n"],
  // Clicks: the mouse does something that the keyboard cannot.
  ["click-self-row.tsx", CLICK, jsx("<ul><li onClick={(e) => { if (e.target === e.currentTarget) select(p.x); }}>Item {p.x}</li></ul>")],
  ["click-self-dialog.tsx", CLICK, jsx('<div className="overlay" onClick={(e) => { if (e.target === e.currentTarget) p.onClose(); }}><div role="dialog" aria-label="x">{p.children}</div></div>')],
  ["click-self-and.jsx", CLICK, jsx('<div className="overlay" onClick={(e) => e.target === e.currentTarget && p.onClose()}><div role="dialog" aria-label="x">{p.children}</div></div>')],
  ["click-self.vue", CLICK, vue('<div class="overlay" @click="onClick"><div role="dialog" aria-label="x"><slot /></div></div>', "function onClick(e) {\n  if (e.target !== e.currentTarget) return;\n  close();\n}")],
  ["click-self.svelte", CLICK, '<div class="overlay" onclick={(e) => { if (e.target === e.currentTarget) close(); }}><div role="dialog" aria-label="x"><p>a</p></div></div>\n'],
  ["click-self.html", CLICK, '<div class="overlay" onclick="if (event.target === event.currentTarget) { hide(); }"><div role="dialog" aria-label="x">a</div></div>\n'],
  ["click-then-more.tsx", CLICK, jsx('<div onClick={(e) => { e.target.matches("a") && track("link"); navigate(p.url); }}><a href="/x">x</a> more</div>')],
  ["click-then-more-if.tsx", CLICK, jsx('<div onClick={(e) => { if (e.target.closest("a")) track("link"); navigate(p.url); }}><a href="/x">x</a> more</div>')],
  ["click-chip.tsx", CLICK, jsx('<div onClick={(e) => { if (e.target.closest(".chip")) toggle(); }}>{p.xs.map(({ id }) => <span key={id} className="chip">{id}</span>)}</div>')],
  ["click-chip-component.tsx", CLICK, jsx('<div onClick={(e) => { if (e.target.closest(".chip")) toggle(); }}>{p.xs.map((x) => <Chip key={x} className="chip">{x}</Chip>)}</div>')],
  ["click-focus-card.tsx", CLICK, jsx("<div onClick={() => card.current?.focus()}><p ref={card}>a</p></div>")],
  ["click-erb.html", CLICK, "<% @rows.each do |r| %><div class=\"card\" onclick=\"location.href='/x'\"><%= r.name %></div><% end %>\n"],
  // Focus: the combobox has another list.
  ["menu-beside-combobox.tsx", `${CLICK} ${FOCUS}`, jsx('<><input role="combobox" aria-label="s" aria-expanded aria-controls="hits" aria-activedescendant={p.a} /><div role="menu"><div role="menuitem" onClick={p.out}>Log out</div></div></>')],
  ["menu-beside-dynamic-combobox.tsx", `${CLICK} ${FOCUS}`, jsx('<><input role="combobox" aria-label="s" aria-expanded aria-controls={p.id} aria-activedescendant={p.a} /><ul role="menu" id={p.menu}><li role="menuitem" onClick={p.out}>Log out</li></ul></>')],
  ["list-without-id-beside-combobox.tsx", `${CLICK} ${FOCUS}`, jsx('<><input role="combobox" aria-label="s" aria-expanded aria-controls="hits" aria-activedescendant={p.a} /><ul role="listbox"><li role="option" aria-selected="false" onClick={p.out}>a</li></ul></>')],
  ["list-with-props.tsx", `${CLICK} ${FOCUS}`, jsx('<ul role="listbox" {...p.rest}><li role="option" aria-selected="false" onClick={p.out}>a</li></ul>')],
  ["menu.vue", `${CLICK} ${FOCUS}`, vue('<div><input role="combobox" aria-label="s" aria-expanded="true" aria-controls="hits" :aria-activedescendant="a"><ul role="menu"><li role="menuitem" @click="out">Log out</li></ul></div>')],
  ["menu.svelte", `${CLICK} ${FOCUS}`, '<input role="combobox" aria-label="s" aria-expanded="true" aria-controls="hits" aria-activedescendant={a}><ul role="menu"><li role="menuitem" onclick={out}>Log out</li></ul>\n'],
  ["menu.html", `${CLICK} ${FOCUS}`, '<input role="combobox" aria-label="s" aria-expanded="true" aria-controls="hits" aria-activedescendant="h1"><ul role="menu"><li role="menuitem" onclick="out()">Log out</li></ul>\n'],
  // Hidden for good: nothing here takes the attribute away.
  ["hidden-overlay.tsx", HIDDEN, jsx('<div className="fixed inset-0 bg-black/50" aria-hidden="true"><div role="dialog" aria-modal="true" aria-label="Edit"><button onClick={p.onClose}>Close</button></div></div>')],
  ["hidden-open-dialog.tsx", HIDDEN, jsx('<>{p.open && <div role="dialog" aria-hidden="true"><button>Close</button></div>}</>')],
  ["hidden-shown-modal.tsx", HIDDEN, jsx('<div className="modal fade show" tabIndex={-1} aria-hidden="true"><button>Close</button></div>')],
  ["hidden-dialog.vue", HIDDEN, vue('<div v-if="open" class="modal" tabindex="-1" aria-hidden="true"><button>Close</button></div>')],
  ["hidden-dialog.svelte", HIDDEN, '{#if open}<div role="dialog" aria-modal="true" aria-hidden="true"><button>Close</button></div>{/if}\n'],
  ["hidden-overlay.html", HIDDEN, '<div class="overlay" aria-hidden="true"><div role="dialog" aria-label="a"><button>Close</button></div></div>\n'],
  ["hidden-dialog.component.html", HIDDEN, '<div role="dialog" aria-hidden="true"><button>Close</button></div>\n'],
  ["hidden-panel.html", `${HIDDEN} +a11y-image-alt +a11y-button-name`, '<button aria-expanded="false" aria-controls="p1">Q</button><div id="p1" aria-hidden="true"><img src="a.png"><button></button></div>\n'],
  ["hidden-card-jinja.html", HIDDEN, '{% for c in cards %}<div class="card" aria-hidden="true"><a href="{{ c.url }}">{{ c.name }}</a></div>{% endfor %}\n'],
  // Together in the page: the else of an unless is the if, a loop shows one arm and then the other, a name gets a new value.
  ["ids-unless.html", ID, '<body>{{#unless a}}<p>x</p>{{else}}<div id="m">1</div>{{/unless}}{{#if a}}<div id="m">2</div>{{/if}}</body>\n'],
  ["ids-unless-chain.html", ID, '<body>{{#if b}}<p>x</p>{{else unless a}}<p>y</p>{{else}}<div id="m">1</div>{{/if}}{{#if a}}<div id="m">2</div>{{/if}}</body>\n'],
  ["ids-unless-liquid.html", ID, '<body>{% unless a %}<p>x</p>{% else %}<div id="m">1</div>{% endunless %}{% if a %}<div id="m">2</div>{% endif %}</body>\n'],
  ["ids-unless-erb.html", ID, '<body><% unless a %><p>x</p><% else %><div id="m">1</div><% end %><% if a %><div id="m">2</div><% end %></body>\n'],
  ["ids-unless-blade.html", ID, '<body>@unless($a)<p>x</p>@else<div id="m">1</div>@endunless @if($a)<div id="m">2</div>@endif</body>\n'],
  ["ids-guest-blade.html", ID, '<body>@guest<p>x</p>@else<div id="m">1</div>@endguest @auth<div id="m">2</div>@endauth</body>\n'],
  ["ids-inverse.html", ID, '<body>{{^a}}<p>x</p>{{else}}<div id="m">1</div>{{/a}}{{#if a}}<div id="m">2</div>{{/if}}</body>\n'],
  ["navs-unless-erb.html", NAV, '<body><% unless user %><p>x</p><% else %><nav><a href="/a">a</a></nav><% end %><% if user %><nav><a href="/b">b</a></nav><% end %></body>\n'],
  ["ids-reassigned.html", ID, '<body>{% if a %}<i id="z"></i>{% endif %}{% set a = false %}{% if not a %}<i id="z"></i>{% endif %}</body>\n'],
  ["ids-reassigned-php.html", ID, '<body><?php if ($a) { ?><i id="z"></i><?php $a = false; } ?><?php if (!$a) { ?><i id="z"></i><?php } ?></body>\n'],
  ["ids-reassigned-erb.html", ID, '<body><% if a %><i id="z"></i><% end %><% a = nil %><% unless a %><i id="z"></i><% end %></body>\n'],
  ["ids-loop-jinja.html", ID, '<ul>{% for t in tabs %}{% if t.left %}<li id="m">a</li>{% else %}<li id="m">b</li>{% endif %}{% endfor %}</ul>\n'],
  ["ids-loop-php.html", ID, '<ul><?php foreach ($tabs as $t): ?><?php if ($t->left): ?><li id="m">a</li><?php else: ?><li id="m">b</li><?php endif; ?><?php endforeach; ?></ul>\n'],
  ["navs-loop.tsx", NAV, jsx('<div>{p.tabs.map((t) => (t.left ? <nav key={t.id}>{t.a}</nav> : <nav key={t.id}>{t.b}</nav>))}</div>')],
  ["navs-loop.vue", NAV, vue('<div><template v-for="t in tabs"><nav v-if="t.left">{{ t.a }}</nav><nav v-else>{{ t.b }}</nav></template></div>')],
  ["navs-loop.svelte", NAV, "{#each tabs as t}{#if t.left}<nav>{t.a}</nav>{:else}<nav>{t.b}</nav>{/if}{/each}\n"],
  ["navs-loop-jinja.html", NAV, "<div>{% for t in tabs %}{% if t.left %}<nav>{{ t.a }}</nav>{% else %}<nav>{{ t.b }}</nav>{% endif %}{% endfor %}</div>\n"],
  // Names, links and nesting.
  ["button-icon.tsx", "+a11y-button-name", jsx('<button type="button" onClick={p.go}><svg className="x" /></button>')],
  ["button-icon.vue", "+a11y-button-name", vue('<button type="button"><svg v-if="a" /><svg v-else /></button>')],
  ["button-icon.svelte", "+a11y-button-name", '<button type="button"><svg class="x" /></button>\n'],
  ["button-icon-erb.html", "+a11y-button-name", '<button type="button" class="<%= a %>"><i class="x"></i></button>\n'],
  ["button-attachment.svelte", "+a11y-button-name", '<button type="button" {@attach tooltip}><svg /></button>\n'],
  ["button-knockout.html", "+a11y-button-name", '<button type="button" data-bind="click: save"><i class="x"></i></button>\n'],
  ["label-knockout.html", LABEL, '<input type="text" data-bind="value: name">\n'],
  ["link-icon.tsx", "+a11y-link-name", jsx('<a href="/a"><svg aria-hidden="true" /></a>')],
  ["link-icon-jinja.html", "+a11y-link-name", '<a href="{{ url }}"><i class="x {{ a }}"></i></a>\n'],
  ["anchor-in-card.tsx", "+a11y-anchor-is-valid", jsx('<Card href="/a"><a>About</a></Card>')],
  ["heading-empty.tsx", "+a11y-heading-has-content", jsx("<section><h2><svg /></h2><p>{p.a}</p></section>")],
  ["heading-order-branch.tsx", "+a11y-heading-order", jsx("<main><h1>a</h1>{p.a ? <p>b</p> : <h4>c</h4>}</main>")],
  ["heading-order-jinja.html", "+a11y-heading-order", "<main><h1>a</h1>{% if b %}<h4>{{ c }}</h4>{% endif %}</main>\n"],
  ["nested.tsx", "+a11y-nested-interactive", jsx('<a href="/x">T {p.ok && <button>x</button>}</a>')],
  ["nested-jinja.html", "+a11y-nested-interactive", '{% if u %}<a href="/x">T <button>x</button></a>{% endif %}\n'],
  ["frame.vue", "+a11y-frame-title", vue('<iframe :src="src"></iframe>')],
  ["object.html", "+a11y-object-alt", '<object data="{{ a }}"></object>\n'],
  ["mouse.tsx", "+a11y-mouse-events-have-key-events", jsx("<div onMouseOver={p.show}>a</div>")],
];
