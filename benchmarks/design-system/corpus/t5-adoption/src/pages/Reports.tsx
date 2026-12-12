import { Table } from "@acme/ui";
import { PrimaryButton } from "../components/PrimaryButton";

export function Reports(props: any) {
  return (
    <section>
      <Table rows={props.rows} />
      <table>
        <tbody>
          <tr><td>Legacy</td></tr>
        </tbody>
      </table>
      <PrimaryButton onClick={props.onExport}>Export</PrimaryButton>
      <dialog open={props.help}>Help</dialog>
    </section>
  );
}
