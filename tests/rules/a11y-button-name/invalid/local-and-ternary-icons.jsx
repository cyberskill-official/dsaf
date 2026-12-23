const Close = () => <svg viewBox="0 0 8 8"><path d="M0 0" /></svg>;
export const A = (p) => <button onClick={p.close}><Close /></button>;
export const B = (p) => <button onClick={p.toggle}>{p.open ? <XIcon /> : <MenuIcon />}</button>;
export const C = (p) => <button onClick={p.close}>{/* close */}<svg /></button>;
