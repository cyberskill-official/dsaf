const SideMenu = ({ children }) => <nav className="flex">{children}</nav>;
export const A = () => <SideMenu><input aria-label="Search" autoFocus /></SideMenu>;
