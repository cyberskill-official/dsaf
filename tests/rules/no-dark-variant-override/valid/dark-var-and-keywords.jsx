// var() values, the v4 (--x) shorthand and the transparent/current/inherit keywords are not raw colors.
export const A = () => <div className="dark:bg-[var(--surface-2)] dark:bg-(--surface-2) dark:bg-[color:var(--surface-2)] dark:bg-transparent dark:text-current dark:text-inherit dark:border-transparent" />;
