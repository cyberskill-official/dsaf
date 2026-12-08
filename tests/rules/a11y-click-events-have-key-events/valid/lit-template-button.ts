import { html } from "lit";
export const row = (open: () => void, items: string[]) => html`
  <button type="button" @click=${open}>Open</button>
  <ul>${items.map((i) => html`<li>${i}</li>`)}</ul>
`;
