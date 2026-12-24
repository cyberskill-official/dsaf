// expect: 8 - each element is focusable, or can be made so by code that is not in its tag; the last one removes the outline of buttons
export function Panel({ active, editor, ...rest }: Record<string, any>) {
  return (
    <>
      <div tabIndex={0} className="outline-none">Zero</div>
      <div tabIndex={active ? 0 : -1} className="outline-none">Roving</div>
      <div role="menuitem" className="outline-none">Role</div>
      <div contentEditable className="outline-none">Edit</div>
      <div onKeyDown={rest.onKey} className="outline-none">Handler</div>
      <div ref={editor} className="outline-none" />
      <div {...rest} className="outline-none">Spread</div>
      <div className="[&_button]:outline-none"><button type="button">Go</button></div>
    </>
  );
}
