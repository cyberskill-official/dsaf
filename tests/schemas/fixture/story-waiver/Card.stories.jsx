export function StoryCase() {
  // eslint-disable-next-line jsx-a11y/click-events-have-key-events -- synthetic preview container
  const trigger = <div onClick={() => {}} style={{ width: "100vw" }} />;
  // eslint-disable-next-line jsx-a11y/anchor-is-valid -- placeholder link inside story
  const link = <a href="#">Preview</a>;
  return (
    <div>
      {trigger}
      {link}
    </div>
  );
}
