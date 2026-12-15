// The component forwards the consumer's own prop: the consumer decides (and is reported where it hard-codes it).
export function PinInput({ autoFocus, length = 4 }: { autoFocus?: boolean; length?: number }) {
  return (
    <div>
      {Array.from({ length }).map((_, index) => (
        <input key={index} aria-label={`Digit ${index + 1}`} autoFocus={autoFocus && index === 0} />
      ))}
    </div>
  );
}
export const Search = (props: { autoFocus?: boolean }) => <input aria-label="Search" autoFocus={props.autoFocus} />;
