import { html } from "lit";
export const row = (open: () => void) => html`<div @click=${open}>Open</div>`;
