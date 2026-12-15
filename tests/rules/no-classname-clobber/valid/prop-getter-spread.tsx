export function Card({ className, ...props }: { className?: string }) {
  return (
    <div {...getRootProps({ className })} {...props}>
      <span className="icon" />
    </div>
  );
}
