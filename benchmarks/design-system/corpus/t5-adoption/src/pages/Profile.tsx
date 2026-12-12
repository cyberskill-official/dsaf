import { Button as Btn } from "@acme/ui";
import * as UI from "@acme/ui";

export function Profile(props: any) {
  return (
    <form>
      <UI.Input name="name" label="Name" />
      <input type="text" name="nickname" aria-label="Nickname" />
      <select name="tz" aria-label="Time zone">
        <option>UTC</option>
      </select>
      <Btn type="submit">Save</Btn>
      <button type="reset">Reset</button>
    </form>
  );
}
