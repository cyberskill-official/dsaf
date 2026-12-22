// A <div>, <section> or <h2> without tabIndex, role, contentEditable, handler, ref or spread cannot take focus.
export function Card({ open, title }: { open: boolean; title: string }) {
  return (
    <section id="about" className="rounded outline-none" aria-label="About">
      <h2 className="focus:outline-none">{title}</h2>
      {open && <div data-state="open" style={{ outline: "none", padding: 8 }}>Text</div>}
    </section>
  );
}
