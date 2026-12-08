import { LitElement, html } from "lit";

export class BadChip extends LitElement {
  render() {
    return html`
      <img src="/chip.png" />
      <span>${this.label}</span>
    `;
  }
}
