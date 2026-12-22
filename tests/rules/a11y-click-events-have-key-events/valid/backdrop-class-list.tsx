export const Backdrops = ({ close, x }) => (
  <>
    <div className={cn("fixed inset-0", x)} onClick={close} />
    <div className={`fixed inset-0 ${x}`} onClick={close} />
    <div className="fixed top-0 right-0 bottom-0 left-0" onClick={close} />
  </>
);
