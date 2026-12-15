// expect: 1 (display depends on state, so the input may be visible)
export const Upload = ({ open }: { open: boolean }) => <input type="file" style={{ display: open ? "block" : "none" }} />;
