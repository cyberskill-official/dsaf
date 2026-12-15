// expect: 1 (opacity 0 keeps the input in the accessibility tree)
export const Upload = () => <input type="file" style={{ opacity: 0 }} />;
