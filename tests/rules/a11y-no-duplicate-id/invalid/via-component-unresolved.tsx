// expect: 1 (the component's source is not readable, so the duplicate is still reported, with that caveat)
import { FormControl } from "@acme/ui";
export const Captions = () => (
  <div>
    <FormControl.Caption id="caption">One</FormControl.Caption>
    <FormControl.Caption id="caption">Two</FormControl.Caption>
  </div>
);
