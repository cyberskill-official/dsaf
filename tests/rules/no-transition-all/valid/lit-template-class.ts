import { html } from "lit";
export const card = (cls: string) => html`<div class="card ${cls} transition-colors">Card</div>`;
export const note = "html`<div class=\"transition-colors\">` is how Lit writes markup";
