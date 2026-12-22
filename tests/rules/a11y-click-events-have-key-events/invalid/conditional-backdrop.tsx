export const Sheet = ({ close, open }) => <div className={cn(open && "fixed inset-0")} onClick={close} />;
