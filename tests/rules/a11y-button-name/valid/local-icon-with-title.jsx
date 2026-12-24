const CloseIcon = () => <svg viewBox="0 0 8 8"><title>Close</title><path d="M0 0" /></svg>;
const MenuIcon = ({ label }) => <svg aria-label={label}><path d="M0 0" /></svg>;
export const A = (p) => <><button onClick={p.close}><CloseIcon /></button><button onClick={p.open}><MenuIcon label="Menu" /></button></>;
