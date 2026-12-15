// expect: 1
export const T = ({ dyn }: { dyn: string }) => (
  <table>
    <tbody>
      <tr>
        <td headers={dyn}>A</td>
        <td headers="nonexistent">B</td>
      </tr>
    </tbody>
  </table>
);
