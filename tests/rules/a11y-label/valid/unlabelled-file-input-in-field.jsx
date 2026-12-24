export const A = (p) => (
  <FormField label="Avatar URL">
    <input type="file" className="hidden" ref={p.pick} />
    <input aria-hidden="true" tabIndex={-1} name="copy" />
    <input name="url" />
  </FormField>
);
