/**
 * Public UI patterns as their documentation shows them: [file name, "-a11y", source]. No accessibility rule may report one.
 * Bootstrap 5, the ARIA Authoring Practices Guide, Headless UI, Radix / shadcn, and the scaffolds of Rails, Laravel, Django,
 * Next.js, Nuxt, SvelteKit and Angular Material.
 */
const page = (body) => `<!doctype html>\n<html lang="en">\n<head><title>T</title></head>\n<body>\n<main>\n<h1>Page</h1>\n${body}\n</main>\n</body>\n</html>`;
const jsx = (body, head = "") => `${head}\nexport function View(props) {\n  return (\n    <section>\n${body}\n    </section>\n  );\n}`;
const PATTERNS = {
  // ---- Bootstrap 5 ----
  "bootstrap-modal.html": page(`<button type="button" class="btn btn-primary" data-bs-toggle="modal" data-bs-target="#exampleModal">Launch</button>
<div class="modal fade" id="exampleModal" tabindex="-1" aria-labelledby="exampleModalLabel" aria-hidden="true">
  <div class="modal-dialog modal-dialog-centered">
    <div class="modal-content">
      <div class="modal-header">
        <h2 class="modal-title fs-5" id="exampleModalLabel">Modal title</h2>
        <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>
      </div>
      <div class="modal-body"><label for="n" class="form-label">Name</label><input type="text" class="form-control" id="n"></div>
      <div class="modal-footer"><button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Close</button></div>
    </div>
  </div>
</div>`),
  "bootstrap-offcanvas.html": page(`<a class="btn" data-bs-toggle="offcanvas" href="#menu" role="button" aria-controls="menu">Open</a>
<div class="offcanvas offcanvas-start" tabindex="-1" id="menu" aria-labelledby="menuLabel" aria-hidden="true">
  <div class="offcanvas-header"><h2 class="offcanvas-title" id="menuLabel">Menu</h2><button type="button" class="btn-close" data-bs-dismiss="offcanvas" aria-label="Close"></button></div>
  <div class="offcanvas-body"><a href="/a">A</a></div>
</div>`),
  "bootstrap-navbar.html": page(`<nav class="navbar navbar-expand-lg" aria-label="Main">
  <a class="navbar-brand" href="/">Site</a>
  <button class="navbar-toggler" type="button" data-bs-toggle="collapse" data-bs-target="#nav" aria-controls="nav" aria-expanded="false" aria-label="Toggle navigation"><span class="navbar-toggler-icon"></span></button>
  <div class="collapse navbar-collapse" id="nav">
    <ul class="navbar-nav">
      <li class="nav-item"><a class="nav-link active" aria-current="page" href="/home">Home</a></li>
      <li class="nav-item dropdown">
        <a class="nav-link dropdown-toggle" href="/more" role="button" data-bs-toggle="dropdown" aria-expanded="false">More</a>
        <ul class="dropdown-menu"><li><a class="dropdown-item" href="/a">Action</a></li><li><hr class="dropdown-divider"></li></ul>
      </li>
    </ul>
    <form class="d-flex" role="search"><input class="form-control" type="search" placeholder="Search" aria-label="Search"><button class="btn" type="submit">Search</button></form>
  </div>
</nav>`),
  "bootstrap-carousel.html": page(`<div id="c" class="carousel slide">
  <div class="carousel-indicators"><button type="button" data-bs-target="#c" data-bs-slide-to="0" class="active" aria-current="true" aria-label="Slide 1"></button></div>
  <div class="carousel-inner"><div class="carousel-item active"><img src="a.png" class="d-block w-100" alt="First"></div></div>
  <button class="carousel-control-prev" type="button" data-bs-target="#c" data-bs-slide="prev"><span class="carousel-control-prev-icon" aria-hidden="true"></span><span class="visually-hidden">Previous</span></button>
</div>`),
  "bootstrap-forms.html": page(`<form>
  <div class="form-floating mb-3"><input type="email" class="form-control" id="e" placeholder="name@example.com"><label for="e">Email</label></div>
  <div class="form-check form-switch"><input class="form-check-input" type="checkbox" role="switch" id="s"><label class="form-check-label" for="s">On</label></div>
  <div class="input-group"><span class="input-group-text" id="at">@</span><input type="text" class="form-control" aria-label="User name" aria-describedby="at"></div>
  <select class="form-select" aria-label="Size"><option selected>Open</option></select>
  <input type="text" class="form-control is-invalid" id="z" aria-describedby="zf" required aria-labelledby="zl"><span id="zl">Zip</span><div id="zf" class="invalid-feedback">Give a zip.</div>
</form>`),
  "bootstrap-tabs.html": page(`<ul class="nav nav-tabs" role="tablist">
  <li class="nav-item" role="presentation"><button class="nav-link active" id="home-tab" data-bs-toggle="tab" data-bs-target="#home" type="button" role="tab" aria-controls="home" aria-selected="true">Home</button></li>
</ul>
<div class="tab-content"><div class="tab-pane fade show active" id="home" role="tabpanel" aria-labelledby="home-tab" tabindex="0">a</div></div>
<div class="toast" role="alert" aria-live="assertive" aria-atomic="true"><div class="toast-header"><strong>B</strong><button type="button" class="btn-close" data-bs-dismiss="toast" aria-label="Close"></button></div></div>
<div class="spinner-border" role="status"><span class="visually-hidden">Loading...</span></div>
<div class="progress" role="progressbar" aria-label="Basic" aria-valuenow="25" aria-valuemin="0" aria-valuemax="100"><div class="progress-bar" style="width: 25%"></div></div>`),
  // ---- ARIA Authoring Practices Guide ----
  "apg-listbox.html": page(`<span id="l">Choose</span>
<ul id="lb" tabindex="0" role="listbox" aria-labelledby="l" aria-activedescendant="e1"><li id="e1" role="option" aria-selected="true">Np</li><li id="e2" role="option" aria-selected="false">Pu</li></ul>`),
  "apg-combobox.html": page(`<label for="cb">State</label>
<div class="combobox"><input id="cb" type="text" role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="lb1" aria-activedescendant="o1"><button type="button" tabindex="-1" aria-label="States" aria-expanded="true" aria-controls="lb1"><svg aria-hidden="true" focusable="false"><path d="M0 0"/></svg></button></div>
<ul id="lb1" role="listbox" aria-label="States"><li id="o1" role="option" aria-selected="true">Alabama</li></ul>`),
  "apg-select-only.html": page(`<div id="combo-label">Fruit</div>
<div aria-controls="listbox1" aria-expanded="false" aria-haspopup="listbox" aria-labelledby="combo-label" id="combo1" role="combobox" tabindex="0" aria-activedescendant=""></div>
<div role="listbox" id="listbox1" aria-labelledby="combo-label" tabindex="-1"><div role="option" id="c0" aria-selected="true">Apple</div></div>`),
  "apg-menu.html": page(`<button type="button" id="mb" aria-haspopup="true" aria-controls="m">Actions</button>
<ul id="m" role="menu" tabindex="-1" aria-labelledby="mb" aria-activedescendant="mi1"><li id="mi1" role="menuitem">One</li><li id="mi2" role="menuitem">Two</li></ul>`),
  "apg-tabs-tree.html": page(`<h2 id="t">Files</h2>
<ul role="tree" aria-labelledby="t"><li role="treeitem" aria-expanded="false" aria-selected="false" tabindex="0"><span>Projects</span><ul role="group"><li role="treeitem" aria-selected="false" tabindex="-1">a.docx</li></ul></li></ul>
<div role="tablist" aria-labelledby="t"><button id="t1" type="button" role="tab" aria-selected="true" aria-controls="p1">One</button><button id="t2" type="button" role="tab" aria-selected="false" aria-controls="p2" tabindex="-1">Two</button></div>
<div id="p1" role="tabpanel" tabindex="0" aria-labelledby="t1">a</div><div id="p2" role="tabpanel" tabindex="0" aria-labelledby="t2" hidden>b</div>`),
  "apg-widgets.html": page(`<div role="radiogroup" aria-label="Crust"><div role="radio" aria-checked="false" tabindex="0">Regular</div><div role="radio" aria-checked="false" tabindex="-1">Thin</div></div>
<div role="slider" tabindex="0" aria-valuemin="0" aria-valuenow="4" aria-valuemax="9" aria-label="Seats"></div>
<div role="switch" aria-checked="false" tabindex="0"><span>Lights</span></div>
<h2><button type="button" aria-expanded="true" aria-controls="s1" id="a1">Personal</button></h2><div id="s1" role="region" aria-labelledby="a1">x</div>
<nav aria-label="Breadcrumb"><ol><li><a href="/">Home</a></li><li><a href="/x" aria-current="page">X</a></li></ol></nav>
<table><caption>Runs</caption><thead><tr><th scope="col">A</th><th scope="col">B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>`),
  "micromodal.html": page(`<div class="modal micromodal-slide" id="modal-1" aria-hidden="true">
  <div class="modal__overlay" tabindex="-1" data-micromodal-close>
    <div class="modal__container" role="dialog" aria-modal="true" aria-labelledby="modal-1-title"><h2 id="modal-1-title">M</h2><button type="button" aria-label="Close modal" data-micromodal-close></button></div>
  </div>
</div>`),
  "flowbite-drawer.html": page(`<div id="drawer-navigation" class="fixed top-0 left-0 z-40 h-screen -translate-x-full" tabindex="-1" aria-labelledby="dl" aria-hidden="true"><h2 id="dl">Menu</h2><button type="button" data-drawer-hide="drawer-navigation"><svg aria-hidden="true"></svg><span class="sr-only">Close menu</span></button></div>`),
  "alpine-dropdown.html": page(`<div x-data="dropdown"><button type="button" x-bind="trigger"></button><div x-show="open" @click.outside="open = false" x-bind="dialogue"><a href="/a">A</a></div><img x-bind="avatar"><input type="text" x-bind="field"></div>`),
  // ---- React: Headless UI, Radix, shadcn, Next.js, downshift ----
  "headless-dialog.jsx": jsx(`      <Dialog open={props.open} onClose={props.onClose} className="relative z-50">
        <DialogBackdrop className="fixed inset-0 bg-black/30" />
        <DialogPanel>
          <DialogTitle className="font-bold">Deactivate</DialogTitle>
          <button onClick={props.onClose}>Cancel</button>
        </DialogPanel>
      </Dialog>
      <Listbox value={props.p} onChange={props.set}>
        <ListboxButton>{props.p.name}</ListboxButton>
        <ListboxOptions>{props.people.map((x) => <ListboxOption key={x.id} value={x}>{x.name}</ListboxOption>)}</ListboxOptions>
      </Listbox>
      <Field><Label>Name</Label><Input name="full_name" /></Field>
      <Switch checked={props.on} onChange={props.set}><span className="sr-only">Enable</span><span aria-hidden="true" /></Switch>`),
  "radix-shadcn.tsx": jsx(`      <Dialog>
        <DialogTrigger asChild><button type="button">Edit</button></DialogTrigger>
        <DialogContent><DialogHeader><DialogTitle>Edit</DialogTitle></DialogHeader>
          <FormField control={form.control} name="email" render={({ field }) => (
            <FormItem><FormLabel>Email</FormLabel><FormControl><input type="email" {...field} /></FormControl><FormMessage /></FormItem>
          )} />
          <Label htmlFor="user">User</Label><input id="user" type="text" />
        </DialogContent>
      </Dialog>
      <Tooltip><TooltipTrigger asChild><a href="/x">x</a></TooltipTrigger></Tooltip>
      <Table><TableHeader><TableRow><TableHead>A</TableHead></TableRow></TableHeader></Table>`),
  "shadcn-ui.tsx": `const Input = React.forwardRef(({ className, type, ...props }, ref) => (
  <input type={type} className={cn("flex h-10", className)} ref={ref} {...props} />
));
const Table = React.forwardRef(({ className, ...props }, ref) => <table ref={ref} className={cn("w-full", className)} {...props} />);
const Label = React.forwardRef(({ className, ...props }, ref) => <label ref={ref} className={cn("text-sm", className)} {...props} />);
const CardTitle = ({ className, ...props }) => <h3 className={cn("text-2xl", className)} {...props} />;
const DialogClose = () => <DialogPrimitive.Close className="absolute"><X className="h-4 w-4" /><span className="sr-only">Close</span></DialogPrimitive.Close>;
export { Input, Table, Label, CardTitle, DialogClose };`,
  "next-link.jsx": jsx(`      <Link href="/about" passHref legacyBehavior><a className="nav">About</a></Link>
      <Link href="/"><Image src="/a.svg" alt="Home" width={10} height={10} /></Link>`),
  "downshift.jsx": jsx(`      <label {...getLabelProps()}>Fruit</label>
      <input {...getInputProps()} />
      <button type="button" {...getToggleButtonProps()}><Arrow /></button>
      <ul role="listbox" {...getMenuProps()}>{items.map((item, index) => <li key={item} role="option" aria-selected={index === highlighted} onClick={() => select(item)}>{item}</li>)}</ul>`),
  "markdown-links.jsx": `export function Prose({ html, router }) {
  const onClick = useCallback((e) => {
    const link = e.target.closest("a");
    if (!link) return;
    e.preventDefault();
    router.push(link.getAttribute("href"));
  }, [router]);
  return <article className="prose" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}`,
  "loading-states.tsx": `export function List({ data, error, isLoading }) {
  if (isLoading) return <main><h1 id="t">Items</h1><p role="status">Loading</p></main>;
  if (error) return <main><h1 id="t">Items</h1><p role="alert">{error.message}</p></main>;
  return (
    <main>
      <h1 id="t">Items</h1>
      {data.length === 0 && <p id="state">None</p>}
      {data.length > 0 && <ul id="state">{data.map((x) => <li key={x.id}>{x.name}</li>)}</ul>}
    </main>
  );
}`,
  // ---- Scaffolds of server frameworks ----
  "rails-form.html": page(`<%= form_with(model: user) do |form| %>
  <% if user.errors.any? %>
    <div id="error"><h2><%= pluralize(user.errors.count, "error") %></h2><ul><% user.errors.each do |error| %><li><%= error.full_message %></li><% end %></ul></div>
  <% end %>
  <div><%= form.label :name, style: "display: block" %><input type="text" name="user[name]" id="user_name"></div>
  <div><%= form.submit %></div>
<% end %>
<table><thead><%= render "head" %></thead><tbody><% @users.each do |user| %><tr><td><%= user.name %></td><td><%= link_to "Show", user %></td></tr><% end %></tbody></table>`),
  "laravel-form.html": page(`<form method="POST" action="{{ route('login') }}">
  @csrf
  <div><x-input-label for="email" :value="__('Email')" /><input id="email" type="email" name="email" value="{{ old('email') }}" required autocomplete="username" />@error('email')<p>{{ $message }}</p>@enderror</div>
  <div><label for="remember"><input id="remember" type="checkbox" name="remember"><span>{{ __('Remember me') }}</span></label></div>
  @if (Route::has('password.request'))
    <a href="{{ route('password.request') }}">{{ __('Forgot?') }}</a>
  @endif
  <button type="submit">{{ __('Log in') }}</button>
</form>
@if ($rows) <ul id="rows"><li>a</li></ul> @else <p id="rows">None</p> @endif`),
  "django-form.html": page(`<form method="post">{% csrf_token %}
  {{ form.non_field_errors }}
  {% for field in form %}<div class="field">{{ field.errors }}{{ field.label_tag }} {{ field }}{% if field.help_text %}<p id="{{ field.auto_id }}_h">{{ field.help_text|safe }}</p>{% endif %}</div>{% endfor %}
  <div>{{ form.subject.label_tag }}<input type="text" name="subject" id="{{ form.subject.id_for_label }}"></div>
  <button type="submit">{% translate "Save" %}</button>
</form>
{% if is_paginated %}<nav aria-label="Pages">{% if page_obj.has_previous %}<a href="?page={{ page_obj.previous_page_number }}">previous</a>{% endif %}</nav>{% endif %}
<table>{% include "head.html" %}<tbody>{% for row in rows %}<tr><td>{{ row.a }}</td><td>{{ row.b }}</td></tr>{% endfor %}</tbody></table>`),
  "django-base.html": `{% load static %}<!doctype html>
<html lang="{{ LANGUAGE_CODE }}">
<head><title>{% block title %}{% endblock %}</title></head>
<body>{% include "nav.html" %}{% block content %}{% endblock %}</body>
</html>`,
  // ---- Vue, Svelte, Angular ----
  "nuxt-layout.vue": `<template>
  <div><AppHeader /><main><slot /></main>
    <NuxtLink to="/a">A</NuxtLink>
    <table><thead><slot name="head" /></thead><tbody><tr v-for="r in rows" :key="r.id"><td>{{ r.a }}</td><td>{{ r.b }}</td></tr></tbody></table>
    <label><slot name="label" /><input v-bind="$attrs" type="text"></label>
    <button v-bind="$attrs"><slot /></button>
  </div>
</template>`,
  "vue-combobox.vue": `<script setup>
const active = ref(0);
</script>
<template>
  <div>
    <input role="combobox" aria-label="Search" :aria-expanded="open" aria-controls="list" :aria-activedescendant="'o-' + active" @keydown.down.prevent="active++" @keydown.up.prevent="active--">
    <ul id="list" role="listbox" aria-label="Results"><li v-for="(o, i) in items" :id="'o-' + i" :key="o" role="option" :aria-selected="i === active" @click="pick(o)">{{ o }}</li></ul>
  </div>
</template>`,
  "sveltekit-form.svelte": `<script>
  let { form, children } = $props();
</script>
<svelte:head><title>Log in</title></svelte:head>
<form method="POST" use:enhance>
  {#if form?.missing}<p id="msg" class="error">The email is required</p>{:else if form?.incorrect}<p id="msg" class="error">Invalid</p>{/if}
  <label>Email <input name="email" type="email" value={form?.email ?? ""}></label>
  <button>Log in</button>
</form>
{@render children()}`,
  "material.component.html": `<mat-form-field><mat-label>Name</mat-label><input matInput [(ngModel)]="name"></mat-form-field>
<table mat-table [dataSource]="rows"><ng-container matColumnDef="a"><th mat-header-cell *matHeaderCellDef>A</th><td mat-cell *matCellDef="let r">{{ r.a }}</td></ng-container><tr mat-header-row *matHeaderRowDef="cols"></tr><tr mat-row *matRowDef="let r; columns: cols"></tr></table>
<button mat-icon-button aria-label="Menu" [matMenuTriggerFor]="m"><mat-icon>menu</mat-icon></button>
@if (user$ | async; as user) { <p id="u">{{ user.name }}</p> } @else { <p id="u">Guest</p> }
<ng-content></ng-content>`,
};
export const patterns = Object.entries(PATTERNS).map(([name, source]) => [name, "-a11y", source]);
