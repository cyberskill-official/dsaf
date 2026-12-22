// expect: 6 - text outside the link, a control with a handler of its own, a field that Enter does not click, a component, an icon, a disabled button
export const Rows = ({ open, remove, close }) => (
  <>
    <li onClick={open}>Row 1 <a href="/1">details</a></li>
    <li onClick={open}><button type="button" onClick={remove}>Delete</button></li>
    <div onClick={open}><input type="text" aria-label="Date" /></div>
    <div onClick={close}><CloseIcon /></div>
    <i className="ion-trash-a" onClick={remove}></i>
    <div onClick={open}><button type="button" disabled>Open</button></div>
  </>
);
