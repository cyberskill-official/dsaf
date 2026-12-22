export const Form = () => (
  <form>
    <Label htmlFor="email">Email</Label>
    <input id="email" />
    <Label htmlFor="bio">Bio</Label>
    <textarea id="bio" />
    <FormItem><FormLabel>Name</FormLabel><input /></FormItem>
    <input type="file" className={cn("hidden", "x")} />
  </form>
);
