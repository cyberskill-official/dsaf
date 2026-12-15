// Focus moves into a surface the user just opened: a dialog, a native <dialog>, a popover dropdown.
import { Popover } from "./Popover";
export const Surfaces = () => (
  <div>
    <div role="dialog" aria-modal="true" aria-label="Rename">
      <input aria-label="Name" autoFocus />
    </div>
    <dialog open>
      <input aria-label="Title" autoFocus />
    </dialog>
    <Popover>
      <Popover.Dropdown>
        <input aria-label="Emoji search" autoFocus />
      </Popover.Dropdown>
    </Popover>
  </div>
);
