const Panel = ({ children }) => <div role="dialog" aria-modal="true">{children}</div>;
export const A = () => <Panel><input aria-label="Name" autoFocus /></Panel>;
