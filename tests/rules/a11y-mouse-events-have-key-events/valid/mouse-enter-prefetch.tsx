export function NavLink({ prefetch }: { prefetch: () => void }) {
  return (
    <a href="/pricing" onMouseEnter={prefetch}>
      Pricing
    </a>
  );
}
