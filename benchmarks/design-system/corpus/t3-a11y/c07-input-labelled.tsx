export function Example(props: any) {
  return (
    <form>
      <label htmlFor="email">Email</label>
      <input id="email" type="text" name="email" />
      <label>
        Phone
        <input type="tel" name="phone" />
      </label>
      <input type="search" name="q" aria-label="Search" />
      <input type="hidden" name="csrf" value="x" />
    </form>
  );
}
