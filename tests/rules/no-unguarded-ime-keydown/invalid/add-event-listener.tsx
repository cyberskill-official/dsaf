const onEsc = (ev: KeyboardEvent) => { if (ev.key === "Escape") closeModal(); };
document.addEventListener("keydown", onEsc);
