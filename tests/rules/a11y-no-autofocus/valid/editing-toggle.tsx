// The field is swapped in by an edit toggle, so focusing it follows the user's own action.
export function LinkEditor({ isEditing, href }: { isEditing: boolean; href: string }) {
  return <div>{isEditing ? <input aria-label="Link URL" defaultValue={href} autoFocus /> : <a href={href}>{href}</a>}</div>;
}
