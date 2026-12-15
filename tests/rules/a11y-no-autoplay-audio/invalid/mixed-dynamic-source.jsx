// expect: 1
export const Player = ({ url }: { url: string }) => (
  <audio autoPlay>
    <source src="a.mp3#t=0,2" />
    <source src={url} />
  </audio>
);
