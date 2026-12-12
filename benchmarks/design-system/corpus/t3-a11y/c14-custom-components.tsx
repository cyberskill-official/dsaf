import { Image, IconButton, TextField } from "@acme/ui";

export function Example(props: any) {
  return (
    <section>
      <Image src="/hero.png" />
      <IconButton icon="close" onClick={props.onClose} />
      <TextField name="email" />
    </section>
  );
}
