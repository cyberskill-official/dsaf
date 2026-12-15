export const Steps = ({ step }: { step: number }) => (
  <div>
    {step === 1 && <label htmlFor="x">A<input id="x" /></label>}
    {step === 2 && <label htmlFor="x">B<input id="x" /></label>}
  </div>
);
