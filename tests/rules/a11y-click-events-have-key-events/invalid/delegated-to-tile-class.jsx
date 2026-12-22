export const A = (p) => (<div className="board" onClick={(e) => { if (e.target.classList.contains("tile")) onPick(e.target.dataset.id); }}>
{items.map((i) => <div key={i.id} className="tile" data-id={i.id}>{i.name}</div>)}
</div>);
