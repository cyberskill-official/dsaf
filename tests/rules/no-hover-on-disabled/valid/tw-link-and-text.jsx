export const A = ({ on }) => (
  <div className="bg-surface hover:bg-raised disabled:opacity-50">
    <a href="/a" className={cn("hover:bg-raised", on && "disabled:opacity-50")}>A</a>
  </div>
);
