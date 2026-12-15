export const Actions = ({ label }: { label: string }) => (
  <div>
    <button type="button" children={label} />
    <button type="button" dangerouslySetInnerHTML={{ __html: label }} />
  </div>
);
