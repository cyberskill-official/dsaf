export const A = (p) => (<div className="board" onClick={(e) => { if (e.target.classList.contains("button")) onPick(e); }}><button className="button">x</button><div>y</div></div>);
