/**
 * What `dsaf fix` changes on a page: the computed styles in each state, before and after the edit. Anything but the effects
 * that docs/getting-started.md names is a difference. Runs in tests/schemas/run.mjs, the suite that has a browser in CI.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFloorFixes } from "../../skill/scripts/fix-floor.mjs";

const BODY = `<main><button id=a class=btn>a</button><button id=b class="btn primary">b</button><button id=c class=btn disabled>c</button>
<div class=bar><button id=x class="btn primary">x</button><a id=e href=#>e</a><a id=f class=btn href=#>f</a></div></main><button id=g>g</button>`;
const IDS = ["a", "b", "c", "x", "e", "f", "g"];
const PROPS = ["color", "backgroundColor", "opacity", "cursor", "borderTopColor", "boxShadow", "outlineStyle", "outlineWidth", "outlineColor", "outlineOffset"];
const isRing = (s) => s.outlineStyle !== "none" && s.outlineWidth !== "0px";

/** [style sheet, is it edited]. The forms that rounds of review found, one of each. */
export const FIX_PAGES = [
  [".btn { outline: none; }", true],
  [".btn:focus { outline: none; }\n.bar .btn { outline: none; }", true],
  [".btn { outline: none; }\n.bar .btn:focus-visible { outline: 3px solid lime; }", true],
  ["button:focus-visible { outline: 3px solid lime; }\n.btn { outline: none; }", false],
  ["button:focus { box-shadow: 0 0 0 3px lime; }\n.btn:focus { outline: none; }", false],
  ["button.btn:focus-within { outline: 3px solid lime; }\nmain > .btn { outline: none; }", false],
  [".btn:focus { outline: none; }\n:where(.btn):focus-visible { outline: 3px solid lime; }", true],
  [".btn:focus { outline: none; color: red; }\n.btn.primary:focus { color: green; }", true],
  ["button:focus, .btn { outline: 0; }\n.primary:focus-visible { outline: 2px dotted red; }", true],
  ["@layer a {\n.btn:focus { outline: none; }\n}\n.primary { outline: 2px dotted red; }", true],
  [".btn { outline: none; }\nmain button { outline: 4px solid blue !important; }", true],
  [".btn:active { outline: none; background: yellow; }\n.btn:hover { color: red; }", true],
  [".btn:disabled { opacity: .5; }\n.btn:hover { background: yellow; color: red; }", true],
  ["button:hover, .bar .btn:hover { color: red; }\n.btn:disabled { opacity: .5; }\n.btn:active { color: blue; }", true],
  [".btn:disabled { cursor: pointer; }", true],
  [".btn { color: navy; &:disabled { opacity: .5; } &:hover { color: red; } }", true],
];

async function readStates(page, css) {
  await page.setContent(`<style>* { transition: none !important; }</style><style>${css}</style>${BODY}`);
  const out = {};
  const read = async (state, ids) => {
    const styles = await page.evaluate(([list, props]) => list.map((id) => {
      const cs = getComputedStyle(document.getElementById(id));
      return Object.fromEntries(props.map((p) => [p, cs[p]]));
    }), [ids, PROPS]);
    ids.forEach((id, i) => { out[`${state} ${id}`] = styles[i]; });
  };
  const away = () => page.mouse.move(700, 500);
  const blur = () => page.evaluate(() => document.activeElement?.blur());
  await away();
  await read("rest", IDS);
  for (const id of IDS) {
    const box = await page.locator(`#${id}`).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await read("hover", [id]);
    if (id === "c") continue;
    await page.mouse.down();
    await read("press", [id]);
    await page.mouse.up();
    await read("click+hover", [id]);
    await away();
    await read("click", [id]);
    await blur();
    await page.evaluate((i) => document.getElementById(i).focus({ focusVisible: true }), id);
    await read("keyboard", [id]);
    await blur();
  }
  return out;
}

/** `dsaf fix --apply` on the sheet: { edited, after, differences: ["state id: property before -> after"] }. */
export async function compareFixedPage(page, css) {
  const dir = mkdtempSync(join(tmpdir(), "dsaf-fix-page-"));
  let after;
  try {
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, "a.css"), css);
    applyFloorFixes(dir, { dryRun: false, dsCss: false });
    after = readFileSync(join(dir, "a.css"), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (after === css) return { edited: false, after, differences: [] };
  const [old, now] = [await readStates(page, css), await readStates(page, after)];
  const differences = Object.keys(old).flatMap((key) => {
    const [state, id] = key.split(" ");
    const [was, is, rest] = [old[key], now[key], old[`rest ${id}`]];
    const changed = PROPS.filter((p) => was[p] !== is[p]);
    const isOnlyOutline = changed.every((p) => p.startsWith("outline"));
    if (isOnlyOutline && !isRing(was) && !isRing(is)) return [];
    // A disabled control no longer takes the hover styles.
    if (id === "c" && state === "hover" && changed.every((p) => is[p] === now["rest c"][p])) return [];
    if (id === "c" && changed.join() === "cursor" && is.cursor === "default") return [];
    if (state === "keyboard" && isOnlyOutline) {
      if (!isRing(was) && isRing(is)) return [];
      // The outline that the element always has does not show the focus: the ring replaces it.
      const isTheRing = is.outlineStyle === "solid" && is.outlineWidth === "2px" && is.outlineColor === is.color && is.outlineOffset === "2px";
      if (isTheRing && ["outlineStyle", "outlineWidth", "outlineColor"].every((p) => was[p] === rest[p])) return [];
      // A ring of another rule stays, and can take the distance of the added one.
      if (changed.join() === "outlineOffset" && is.outlineOffset === "2px") return [];
    }
    return changed.map((p) => `${key}: ${p} ${was[p]} -> ${is[p]}`);
  });
  return { edited: true, after, differences };
}
