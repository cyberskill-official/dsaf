/** dsaf/a11y-html-lang-valid: `<html lang>` must hold a BCP 47 tag whose primary language subtag is registered (WCAG 3.1.1). */
import { attrValue, defineRule } from "../rule-api.mjs";

// ISO 639-1 codes, all in the IANA language subtag registry (the deprecated in, iw, ji, jw, mo and sh included).
const TWO_LETTER = new Set(
  (
    "aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu " +
    "fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik in io is it iu iw ja ji jv jw ka kg ki kj kk " +
    "kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mo mr ms mt my na nb nd ne ng nl nn no nr nv ny oc " +
    "oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg sh si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn " +
    "to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu"
  ).split(" ")
);

// ISO 639-2 codes (terminology and bibliographic) of languages that have a two-letter code: BCP 47 requires the
// shortest code, so the registry has `en`, never `eng`. Three-letter codes not listed here are accepted.
const THREE_LETTER_WITH_TWO = new Set(
  (
    "aar abk afr aka alb amh ara arg arm asm ava aym aze bak bam baq bel ben bis bod bos bre bul bur cat ces cha che chi chu chv cor cos " +
    "cre cym cze dan deu div dut dzo ell eng epo est eus ewe fao fas fij fin fra fre fry ful geo ger gla gle glg glv gre grn guj hat hau " +
    "heb her hin hmo hrv hun hye ibo ice ido iii iku ile ina ind ipk isl ita jav jpn kal kan kas kat kau kaz khm kik kin kir kom kon kor " +
    "kua kur lao lat lav lim lin lit ltz lub lug mac mah mal mao mar may mkd mlg mlt mon mri msa mya nau nav nbl nde ndo nep nld nno nob " +
    "nor nya oci oji ori orm oss pan per pli pol por pus que roh ron rum run rus sag san sin slk slo slv sme smo sna snd som sot spa sqi " +
    "srd srp ssw sun swa swe tah tam tat tel tgk tgl tha tib tir ton tsn tso tuk tur twi uig ukr urd uzb ven vie vol wel wln wol xho yid " +
    "yor zha zho zul"
  ).split(" ")
);

/** Null when `value` is acceptable, otherwise the reason it is not a valid language tag. */
export function invalidLanguageTag(value) {
  const tag = String(value).trim();
  if (!/^[A-Za-z0-9]{1,8}(?:-[A-Za-z0-9]{1,8})*$/.test(tag)) return "is not a well-formed BCP 47 tag (letters and digits in hyphen-separated subtags)";
  const parts = tag.split("-");
  const primary = parts[0].toLowerCase();
  if (primary === "x") return parts.length >= 2 ? null : "is an incomplete private-use tag (needs `x-` plus a subtag)";
  if (primary === "i") return "is a deprecated grandfathered tag";
  if (!/^[a-z]+$/.test(primary)) return "does not start with a language subtag";
  if (primary.length === 2) return TWO_LETTER.has(primary) ? null : `starts with \`${primary}\`, which is not a registered language subtag`;
  if (primary.length === 3) return THREE_LETTER_WITH_TWO.has(primary) ? `uses the three-letter code \`${primary}\` where a two-letter code is registered` : null;
  return `starts with \`${primary}\`, which is not a registered language subtag`;
}

export default defineRule({
  meta: {
    id: "dsaf/a11y-html-lang-valid",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<html lang> value is not a valid BCP 47 language tag.",
    help: "Use a registered language tag such as lang='en', lang='en-GB', lang='vi' or lang='zh-Hant-TW' (two-letter code where one exists).",
    basis: "wcag-failure",
    standards: [{ spec: "WCAG 2.2", sc: "3.1.1", level: "A" }],
    rationale: "Screen readers pick pronunciation rules from the page language; an unknown tag such as 'english' or 'eng' leaves them guessing or falling back to the wrong voice.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["jsx", "html"],
    personaGroup: "language",
  },
  create(context) {
    return {
      element(node) {
        if (!node.isNative || node.tag !== "html" || node.hasSpread) return;
        const attr = node.byBase.get("lang");
        const value = attrValue(attr);
        if (value === null || !value.trim()) return; // missing or empty: dsaf/a11y-html-has-lang; dynamic: unknown
        const reason = invalidLanguageTag(value);
        if (reason) context.report({ offset: attr.offset, message: `\`<html lang="${value.trim()}">\` ${reason}; use a registered tag such as \`en\`, \`en-GB\` or \`vi\`.` });
      },
    };
  },
});
