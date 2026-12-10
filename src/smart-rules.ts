// Round 126: smart-playlist rules (mirror of the Rust SmartRules in
// library_db.rs — the backend re-validates everything, this only keeps the
// dialog honest and builds the human summary).
export type SmartField = "rating" | "genre" | "artist" | "album" | "year" | "plays" | "lastPlayed";
export type SmartOp = "is" | "isNot" | "atLeast" | "atMost" | "between" | "lessThan" | "greaterThan" | "contains" | "notContains" | "within" | "notWithin" | "never";
export type SmartRule = { field: SmartField; op: SmartOp; value: number; value2: number; text?: string };
export type SmartSort = "title" | "artist" | "rating-desc" | "added-desc" | "plays-desc" | "played-desc";
export type SmartRules = { rules: SmartRule[]; matchAll: boolean; sort: SmartSort; limit: number | null };

export const SMART_FIELDS: { id: SmartField; label: string }[] = [
  { id: "rating", label: "Rating" },
  { id: "genre", label: "Genre" },
  { id: "artist", label: "Artist" },
  { id: "album", label: "Album" },
  { id: "year", label: "Year" },
  { id: "plays", label: "Play count" },
  { id: "lastPlayed", label: "Last played" },
];
const OP_LABEL: Record<SmartOp, string> = {
  is: "is", isNot: "is not", atLeast: "is at least", atMost: "is at most", between: "is between",
  lessThan: "is less than", greaterThan: "is more than", contains: "contains", notContains: "does not contain",
  within: "is within the last", notWithin: "is not within the last", never: "never",
};
const OPS_BY_KIND: Record<"stars" | "number" | "text" | "date", SmartOp[]> = {
  stars: ["is", "isNot", "atLeast", "atMost", "between"],
  number: ["is", "isNot", "atLeast", "atMost", "lessThan", "greaterThan", "between"],
  text: ["is", "contains", "isNot", "notContains"],
  date: ["within", "notWithin", "never"],
};
export const fieldKind = (f: SmartField): "stars" | "number" | "text" | "date" =>
  f === "rating" ? "stars" : f === "year" || f === "plays" ? "number" : f === "lastPlayed" ? "date" : "text";
export const opsForField = (f: SmartField): { id: SmartOp; label: string }[] =>
  OPS_BY_KIND[fieldKind(f)].map(id => ({ id, label: OP_LABEL[id] }));
/** Used to be the full list of (rating) ops; kept for older callers. */
export const SMART_OPS = opsForField("rating");

export const SMART_SORTS: { id: SmartSort; label: string }[] = [
  { id: "title", label: "Title" },
  { id: "artist", label: "Artist" },
  { id: "rating-desc", label: "Highest rated first" },
  { id: "added-desc", label: "Recently added first" },
  { id: "plays-desc", label: "Most played first" },
  { id: "played-desc", label: "Recently played first" },
];
export const MAX_SMART_RULES = 10;
export const MAX_SMART_LIMIT = 100000;
export const MAX_SMART_TEXT = 200;
export const MAX_SMART_DAYS = 36500;

export const defaultSmartRules = (): SmartRules => ({
  rules: [{ field: "rating", op: "atLeast", value: 4, value2: 0 }],
  matchAll: true, sort: "title", limit: null,
});

/** A fresh rule for a field, with sensible starting values. */
export function defaultRuleFor(field: SmartField): SmartRule {
  switch (fieldKind(field)) {
    case "stars": return { field, op: "atLeast", value: 4, value2: 0 };
    case "number": return field === "year" ? { field, op: "atLeast", value: 2000, value2: 0 } : { field, op: "lessThan", value: 2, value2: 0 };
    case "date": return { field, op: "notWithin", value: 30, value2: 0 };
    default: return { field, op: "contains", value: 0, value2: 0, text: "" };
  }
}

const star = (n: number) => (n <= 0 ? "unrated" : `${n}★`);
const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
const label = (f: SmartField) => SMART_FIELDS.find(x => x.id === f)!.label;

export function describeRule(r: SmartRule): string {
  const kind = fieldKind(r.field);
  if (kind === "stars") {
    switch (r.op) {
      case "is": return `Rating is ${star(r.value)}`;
      case "isNot": return `Rating is not ${star(r.value)}`;
      case "atLeast": return `Rating ≥ ${star(r.value)}`;
      case "atMost": return `Rating ≤ ${star(r.value)}`;
      default: return `Rating ${star(Math.min(r.value, r.value2))}–${star(Math.max(r.value, r.value2))}`;
    }
  }
  if (kind === "text") return `${label(r.field)} ${OP_LABEL[r.op]} “${r.text ?? ""}”`;
  if (kind === "date") return r.op === "never" ? "Never played" : `Last played ${OP_LABEL[r.op]} ${days(r.value)}`;
  if (r.op === "between") return `${label(r.field)} ${Math.min(r.value, r.value2)}–${Math.max(r.value, r.value2)}`;
  return `${label(r.field)} ${OP_LABEL[r.op]} ${r.value}`;
}

export function describeRules(s: SmartRules): string {
  const parts = s.rules.map(describeRule);
  const joined = parts.join(s.matchAll ? " and " : " or ");
  return s.limit ? `${joined} · first ${s.limit}` : joined;
}

const clampInt = (n: unknown, lo: number, hi: number) => { const v = Math.round(Number(n)); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo; };

/** Returns a cleaned copy, or an error message for the dialog. */
export function normalizeSmartRules(s: SmartRules): { ok: SmartRules } | { error: string } {
  if (!s.rules.length) return { error: "Add at least one rule." };
  if (s.rules.length > MAX_SMART_RULES) return { error: `At most ${MAX_SMART_RULES} rules.` };
  const rules: SmartRule[] = [];
  for (const r of s.rules) {
    const kind = fieldKind(r.field);
    if (!opsForField(r.field).some(o => o.id === r.op)) return { error: "Pick a valid condition for each rule." };
    if (kind === "text") {
      const text = (r.text ?? "").trim();
      if (!text) return { error: `Type a ${label(r.field).toLowerCase()} for the ${label(r.field).toLowerCase()} rule.` };
      if ([...text].length > MAX_SMART_TEXT) return { error: `A rule's text can be at most ${MAX_SMART_TEXT} characters.` };
      rules.push({ field: r.field, op: r.op, value: 0, value2: 0, text });
    } else if (kind === "date") {
      if (r.op === "never") { rules.push({ field: r.field, op: r.op, value: 0, value2: 0 }); continue; }
      const n = Number(r.value);
      if (!Number.isFinite(n) || n < 1) return { error: "Enter the number of days (1 or more)." };
      rules.push({ field: r.field, op: r.op, value: clampInt(n, 1, MAX_SMART_DAYS), value2: 0 });
    } else {
      const max = kind === "stars" ? 5 : r.field === "year" ? 3000 : 1_000_000;
      const value = clampInt(r.value, 0, max);
      if (r.op !== "between") { rules.push({ field: r.field, op: r.op, value, value2: 0 }); continue; }
      const v2 = clampInt(r.value2, 0, max);
      rules.push({ field: r.field, op: "between", value: Math.min(value, v2), value2: Math.max(value, v2) });
    }
  }
  let limit: number | null = null;
  if (s.limit != null && Number(s.limit) > 0) {
    limit = Math.floor(Number(s.limit));
    if (!Number.isFinite(limit)) return { error: "The limit must be a number." };
    limit = Math.min(limit, MAX_SMART_LIMIT);
  }
  return { ok: { rules, matchAll: !!s.matchAll, sort: s.sort, limit } };
}
