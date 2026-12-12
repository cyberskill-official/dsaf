import { Button, Input, Modal } from "@acme/ui";

export function Billing(props: any) {
  return (
    <main>
      <h1>Billing</h1>
      <Input name="card" label="Card number" />
      <Input name="cvc" label="CVC" />
      <Button onClick={props.onPay}>Pay</Button>
      <button type="button" className="link" onClick={props.onCancel}>Cancel</button>
      <Modal open={props.open} title="Confirm">
        <Button variant="danger" onClick={props.onConfirm}>Confirm</Button>
      </Modal>
    </main>
  );
}
