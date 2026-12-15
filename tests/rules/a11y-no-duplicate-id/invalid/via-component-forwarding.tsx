// expect: 1
import { Field } from "../_lib/Field";
export const Form = () => (
  <form>
    <Field id="email" label="Email" />
    <Field id="email" label="Confirm email" />
  </form>
);
