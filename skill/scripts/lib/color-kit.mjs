/*
 * lib/color-kit.mjs - the one WCAG contrast computation: used by audit-tokens and audit-runtime in Node, and by the
 * probes of audit-runtime inside the audited page.
 */

/**
 * Builds the kit. The function is also sent to the page as source text, so it must not use anything outside itself.
 *
 * A colour is `{ r, g, b, a }`: sRGB channels, gamma-encoded, 0..255. A colour inside sRGB has whole channels, like the
 * pixels a browser paints. A colour outside sRGB (display-p3 red, a saturated oklch green) keeps its real channels, below
 * 0 or above 255: clipped to 0..255 it would be another colour with another luminance.
 */
export function makeColorKit() {
  const signed = (fn) => (v) => (v < 0 ? -fn(-v) : fn(v));
  const toLinear = signed((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  const toEncoded = signed((v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));
  const times = (m, [x, y, z]) => m.map((row) => row[0] * x + row[1] * y + row[2] * z);
  const XYZ_TO_SRGB = [
    [3.2409699419045213, -1.5373831775700935, -0.4986107602930033],
    [-0.9692436362808798, 1.8759675015077206, 0.0415550574071756],
    [0.0556300796969936, -0.2039769588889765, 1.0569715142428786],
  ];
  const SRGB_TO_P3 = [
    [0.8224619687143624, 0.17753803128563772, 0],
    [0.033194198850961525, 0.9668058011490378, 0],
    [0.017082630721120033, 0.07239744066396343, 0.9105199286149165],
  ];
  const P3_TO_SRGB = [
    [1.2249401762805598, -0.22494017628055982, 0],
    [-0.04205695470968801, 1.0420569547096887, 0],
    [-0.019637554590334432, -0.07863604555063189, 1.0982736001409663],
  ];
  const linearOf = (c) => [c.r, c.g, c.b].map((v) => toLinear(v / 255));
  const clip = (v) => Math.max(0, Math.min(255, Math.round(v)));
  const alphaOf = (c) => Math.max(0, Math.min(1, Number(c?.a ?? 0)));

  /** From linear sRGB. Rounding of the source (an oklch() with three decimals) does not put a colour outside sRGB. */
  const fromLinear = (lin, a = 1) => {
    const [r, g, b] = lin.map((v) => toEncoded(v) * 255);
    return lin.some((v) => v < -0.0005 || v > 1.0005) ? { r, g, b, a } : { r: clip(r), g: clip(g), b: clip(b), a };
  };
  const isWide = (c) => [c.r, c.g, c.b].some((v) => v < -0.001 || v > 255.001);

  /** `src` over `dst` in the screen's colour space: sRGB, or display-p3 on the screens that show a colour outside sRGB. */
  const over = (src, dst) => {
    const sa = alphaOf(src);
    const da = alphaOf(dst);
    const a = sa + da * (1 - sa);
    if (a <= 1e-6) return { r: 0, g: 0, b: 0, a: 0 };
    const mix = (x, y) => (x * sa + y * da * (1 - sa)) / a;
    if ((sa === 0 || !isWide(src)) && (sa === 1 || da === 0 || !isWide(dst))) {
      return { r: mix(src.r, dst.r), g: mix(src.g, dst.g), b: mix(src.b, dst.b), a };
    }
    if (sa === 1 || da === 0) return { r: src.r, g: src.g, b: src.b, a };
    const [s, d] = [src, dst].map((c) => times(SRGB_TO_P3, linearOf(c)).map(toEncoded));
    return fromLinear(times(P3_TO_SRGB, s.map((v, i) => toLinear(mix(v, d[i])))), a);
  };

  /** WCAG relative luminance, 0..1. */
  const lum = (c) => {
    const [r, g, b] = linearOf(c);
    return Math.max(0, Math.min(1, 0.2126 * r + 0.7152 * g + 0.0722 * b));
  };

  /** WCAG contrast of two opaque colours. */
  const ratio = (c1, c2) => {
    const [l1, l2] = [c1, c2].map((c) => lum(isWide(c) ? c : { r: clip(c.r), g: clip(c.g), b: clip(c.b) }));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  /** A ratio cut to 2 decimals and never rounded up, so that 4.4995 does not read as a passing 4.5. */
  const floor2 = (n) => Math.floor(n * 100 + 1e-9) / 100;

  /** The nearest sRGB colour, as `[r, g, b]` for a hex or a report. */
  const toRgb = (c) => [clip(c.r), clip(c.g), clip(c.b)];

  // In the page only: a computed colour string. The browser converts what is not rgb(): color-mix() of a colour with
  // itself in xyz-d65 is that colour, unclipped. An engine that does not print it gives the painted (sRGB) pixel.
  const parsed = new Map();
  let ctx = null;
  const convert = (s) => {
    if (!ctx) {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.globalCompositeOperation = "copy";
    }
    ctx.fillStyle = "rgba(0,0,0,0)";
    ctx.fillStyle = `color-mix(in xyz-d65, ${s}, ${s})`;
    const m = /^color\(xyz(?:-d65)?\s+([^\s/]+)\s+([^\s/]+)\s+([^\s/)]+)\s*(?:\/\s*([^\s)]+)\s*)?\)$/.exec(String(ctx.fillStyle));
    const n = m ? [m[1], m[2], m[3], m[4] ?? 1].map((v) => (v === "none" ? 0 : Number(v))) : null;
    if (n?.every(Number.isFinite)) return fromLinear(times(XYZ_TO_SRGB, n), n[3]);
    ctx.fillStyle = "rgba(0,0,0,0)";
    ctx.fillStyle = s;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
  };
  const parse = (str) => {
    const s = String(str || "").trim();
    const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(s);
    if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    if (!s || s.toLowerCase() === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
    if (!parsed.has(s)) parsed.set(s, convert(s));
    return { ...parsed.get(s) };
  };

  // In the page only: the letters of an element. Their computed color, as a string:
  const inkOf = (cs) => (cs.webkitTextFillColor && cs.webkitTextFillColor !== "currentcolor" ? cs.webkitTextFillColor : cs.color);
  /** Whether a pseudo-element of `n` paints letters in another way than `n` does, or a background behind them. */
  const paintsApart = (n, pseudo) => {
    const [c, base] = [getComputedStyle(n, pseudo), getComputedStyle(n)];
    return inkOf(c) !== inkOf(base) || parse(c.backgroundColor).a > 0 || !/^(?:none|)$/.test(c.backgroundImage || "") || c.textShadow !== base.textShadow || c.webkitTextStrokeWidth !== base.webkitTextStrokeWidth;
  };
  const textLines = (texts) =>
    texts.flatMap((t) => {
      const range = document.createRange();
      range.selectNodeContents(t);
      return [...range.getClientRects()].filter((b) => b.width > 0 && b.height > 0);
    });
  const textsOf = (el) => [...el.childNodes].filter((t) => t.nodeType === 3 && t.data.trim());
  /** Whether text of `el` is in the first line of `n`, or has its first letter: true when not sure. */
  const isFirstIn = (n, el, letter) => {
    const texts = textsOf(el);
    if (!texts.length) return true;
    const top = Math.min(...textLines(texts).map((b) => b.top));
    const walker = document.createTreeWalker(n, 4); // text nodes
    while (walker.nextNode()) {
      const t = walker.currentNode;
      if (t.parentNode === el) return true;
      const [line] = t.data.trim() ? textLines([t]) : [];
      let inFlow = Boolean(line);
      for (let a = t.parentElement; inFlow && a !== n; a = a.parentElement) {
        const c = getComputedStyle(a);
        inFlow = !/^(?:absolute|fixed)$/.test(c.position) && c.float === "none";
      }
      if (inFlow && (letter || top >= line.bottom - 1)) return false;
    }
    return true;
  };
  /** Whether all the text in `el` itself is in its first line, and an opaque color is all that its `::first-line` changes. */
  const isLineKnown = (el, line) => {
    const own = getComputedStyle(el);
    const tops = textLines(textsOf(el)).map((b) => b.top);
    return (
      parse(inkOf(line)).a === 1 && parse(line.backgroundColor).a === 0 && /^(?:none|)$/.test(line.backgroundImage || "") &&
      line.textShadow === own.textShadow && line.webkitTextStrokeWidth === own.webkitTextStrokeWidth && own.writingMode === "horizontal-tb" &&
      // An element or a ::before above the text can be the first line.
      [...el.childNodes].find((n) => n.nodeType === 1 || (n.nodeType === 3 && n.data.trim()))?.nodeType === 3 &&
      /^(?:none|normal|)$/.test(getComputedStyle(el, "::before").content) &&
      tops.length > 0 && Math.max(...tops) - Math.min(...tops) < 1
    );
  };
  /**
   * The `::first-line` or `::first-letter` of `el` or of an ancestor that paints text of `el` in its own way, or null:
   * `{ line, reason }`. `line` is its computed style if that is the style of all the text in `el` itself, else null.
   */
  const letterPart = (el) => {
    const parts = [];
    for (let n = el; n?.nodeType === 1; n = n.assignedSlot || n.parentElement || n.getRootNode().host) {
      if (/^(?:inline|contents|(?:inline-)?(?:flex|grid|table))$/.test(getComputedStyle(n).display)) continue; // these have no such parts
      for (const p of ["::first-line", "::first-letter"]) if (paintsApart(n, p) && isFirstIn(n, el, p === "::first-letter")) parts.push([p, n]);
    }
    if (!parts.length) return null;
    const [[part, of]] = parts;
    const line = parts.length === 1 && of === el && part === "::first-line" ? getComputedStyle(el, part) : null;
    return { line: line && isLineKnown(el, line) ? line : null, reason: `${part} of <${of.tagName.toLowerCase()}> has a color or a background of its own` };
  };

  return { parse, over, lum, ratio, floor2, toRgb, isWide, linearOf, fromLinear, inkOf, paintsApart, textLines, letterPart };
}

export const colorKit = makeColorKit();

/**
 * `fn` for `page.evaluate()`, with `colorKit` in scope in the page too: Playwright sends the text of a function, so the
 * text of the result builds the kit around `fn`.
 */
export function withColorKit(fn) {
  const inPage = (...args) => fn(...args);
  inPage.toString = () => `(...args) => { const colorKit = (${makeColorKit})(); return (${fn})(...args); }`;
  return inPage;
}
