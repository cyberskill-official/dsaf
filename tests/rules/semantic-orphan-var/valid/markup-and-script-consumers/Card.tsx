export function Card() {
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--read-by-name");
  const gap = `calc(var(--template-string) * 2)`;
  return (
    <div style={{ color: "var(--jsx-object)", gap }} data-accent={accent} className="bg-[var(--tw-arbitrary-value)] text-(--tw-v4-shorthand)">
      Card
    </div>
  );
}
