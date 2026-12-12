export function Example(props: any) {
  return (
    <video controls src="/intro.mp4">
      <track kind="captions" src="/intro.vtt" srcLang="en" label="English" />
    </video>
  );
}
