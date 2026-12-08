// expect: 1
import { html } from "lit";
export const card = (cls: string) => html`<div class="card ${cls} transition-all">Card</div>`;
