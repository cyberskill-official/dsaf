// expect: 1 (the component spreads its props onto a div, so the typo reaches the DOM)
function Box(props: React.HTMLAttributes<HTMLDivElement>) {
  return <div {...props} />;
}
export const S = () => <Box role="buton">Save</Box>;
