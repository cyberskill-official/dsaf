/**
 * R14-gate-87: the rules whose findings a finding baseline knows by their message, with the reason. For every other rule
 * something in the code, or a name in the message, says what a finding is about (KINDS in skill/scripts/lib/finding-identity.mjs).
 * A message with a number or a list in it is another one when a part of the finding is fixed: a new rule of that kind gets a
 * `subject` there, and the number as `defectCount`. Checked by run.mjs over all fixtures.
 */
export const BY_MESSAGE = {
  "registry-schema-invalid": "one finding for each error. The number in `items[3]` is left out: errors of one file that are the same without it are counted",
  "waiver-receipt-drift": "one finding for each evidence file: its path, and the waiver that names it. The number in `waivers[3]` is left out, and what the parser says",
  "provenance-stale": "one finding for each source and artifact: both paths. What the parser says is left out",
  "policy-changed": "one finding for each policy file, and what became of it. It is about the change, made after the comparison with a baseline",
  "new-drift-finding": "the result of the comparison with a baseline, which has to name the new findings and their number. It is never compared itself",
};
