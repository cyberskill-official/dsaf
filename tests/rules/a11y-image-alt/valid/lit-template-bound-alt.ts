import { LitElement, html } from "lit";

export class Chip extends LitElement {
  render() {
    return html`<img src=${this.src} alt=${this.alt} /><img src="/x.png" alt="Avatar of ${this.name}" />`;
  }
}
