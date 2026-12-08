// A prop only exists at runtime: not reported, and counted in `unknownValues` instead of passing as judged.
export const B = (props) => <button aria-label={props.label} />;
