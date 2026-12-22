// What a ```dot-kanban block asks for: one instruction per line, in the manner of Tasks
// queries. Read once per block; a line not understood is reported, the rest applies. Pure.
import { fieldValues, type Task } from "./collect";
import { resolveDay, type Day } from "./dates";
import { t } from "./i18n";
import { DEFAULT_COLUMNS, findStatus, statusOf, type Status } from "./statuses";
import { DATE_KINDS, fieldKey, OWNER, priorityByName, valueText, type DateKind } from "./task";

export interface SortKey {
  /** `priority`, a date kind, `path`, `file order`, or a field key. */
  key: string;
  reverse: boolean;
}

/**
 * Card sizes: `small` is one line, plus what a `show` line names; `medium` the usual card;
 * `large` adds the sub-tasks.
 */
export type CardSize = "small" | "medium" | "large";
/** Column tints, from the theme's palette. */
export const COLORS = ["red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"] as const;

export interface ColumnDef {
  /** The checkbox of the column; null on a board of notes. */
  status: Status | null;
  /** On a board of notes, the value of the `columns by` property, as written in the block. */
  value: string | null;
  label: string;
  sort: SortKey[] | null;
  limit: number | null;
  color: string | null;
  size: CardSize | null;
}

export interface Filter {
  /** The line as written, for the summary. */
  text: string;
  test: (task: Task, today: Day) => boolean;
  /**
   * The same test on a note's path, when the line looks at nothing else: the notes it
   * rejects need not be read. Null otherwise.
   */
  path: ((path: string) => boolean) | null;
}

export interface QueryError {
  /** 1-based line of the block. */
  line: number;
  text: string;
  message: string;
}

/**
 * Order of the lanes of `group by`: `natural` sorts the values alphanumerically (`2` before
 * `10`), priorities from the highest; `reverse` the other way; `custom` puts the values
 * listed first, in their order, then the others in natural order. The lane without value
 * stays last.
 */
export interface GroupOrder {
  kind: "natural" | "reverse" | "custom";
  values: string[];
}

export interface Query {
  columns: ColumnDef[];
  filters: Filter[];
  sort: SortKey[];
  groupBy: string | null;
  /** Order of the lanes, for the block's `group by` only. */
  groupOrder: GroupOrder;
  /** `| show empty`: a lane for each value `order` lists (each priority), cards or not. */
  groupEmpty: boolean;
  /** Card elements shown, §5 of the spec. */
  show: Set<string>;
  /**
   * What a `show` line names, defaults left out: all a small card adds under its first
   * line.
   */
  asked: Set<string>;
  width: string | null;
  /** `tasks`: one card per task; `notes`: one card per note. */
  cards: "tasks" | "notes";
  /** On a board of notes, the property whose value gives the column. */
  columnsBy: string | null;
  size: CardSize;
  /**
   * `add to`: the note the « Add » button writes new tasks in, its path in the vault with
   * `.md`. Null: the board has no « Add » button.
   */
  addTo: string | null;
  /** `add to … | top`: new tasks go before the note's first task; `bottom`, at its end. */
  addAt: "top" | "bottom";
  /**
   * `path root`: the folder the cards' paths are shown from, its segments without the
   * surrounding `/`, in NFC. Null to show the path in the vault. Display only.
   */
  pathRoot: string | null;
  errors: QueryError[];
}

const DEFAULT_SORT: SortKey[] = [
  { key: "priority", reverse: false },
  { key: "due", reverse: false },
  { key: "file order", reverse: false },
];
const DEFAULT_SHOW = ["priority", "due", "subtasks", OWNER, "path"];
/** Card elements that are not fields. */
export const BUILT_IN_SHOW = ["priority", ...DATE_KINDS, "subtasks", "recurrence", OWNER, "path"];
const isBuiltInGroup = (key: string) => ["priority", "note", "heading"].includes(key);
const BUILT_IN_SORTS = ["priority", ...DATE_KINDS, "path", "file order"];
const KEYWORDS = [
  "column", "columns", "cards", "size", "sort", "group", "show", "hide", "width", "add", "not", "path", "heading", "description", "filename",
  "tags", "tag", "priority", "has", "no", "is", ...DATE_KINDS,
];

/** Case- and accent-insensitive form: "Zoé" and "ZOE" compare equal. */
export function fold(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

/** The keyword a typo was meant to be, if one is close enough. */
function nearKeyword(word: string): string | null {
  const w = word.toLowerCase();
  // Short words are too often real field names (`to`, `due` vs `dues`…).
  if (KEYWORDS.includes(w) || w.length < 4) return null;
  const best = KEYWORDS.map((k) => ({ k, d: distance(w, k) })).sort((a, b) => a.d - b.d)[0];
  return best && best.d <= 1 ? best.k : null;
}

class ParseError extends Error {}
const fail = (message: string): never => {
  throw new ParseError(message);
};

const list = (text: string) => text.split(",").map((s) => s.trim()).filter((s) => s.length > 0);

function parseSort(text: string): SortKey[] {
  const keys = list(text).map((part) => {
    const reverse = /\s+reverse$/i.test(part);
    const raw = part.replace(/\s+reverse$/i, "").trim().toLowerCase();
    const key = BUILT_IN_SORTS.includes(raw) ? raw : fieldKey(raw);
    if (!BUILT_IN_SORTS.includes(key) && !/^[\w][\w-]*$/.test(key)) fail(t("badSort", { text: part }));
    return { key, reverse };
  });
  if (!keys.length) fail(t("emptyList", { text: "sort by" }));
  return keys;
}

/* ---------- filters ---------- */

type Test = Filter["test"];
type TextOp = "includes" | "does not include" | "is" | "is not";
const TEXT_OP = /^(includes?|does not include|do not include|is not|is)\s+(.+)$/i;

/** `"a OR b"` → `a OR b`: quotes around a value keep its spaces and its ` OR `. */
export function unquote(text: string): string {
  const t = text.trim();
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}

/**
 * A value with wildcards as a test: `*` any characters but `/`, `**` any characters, `\*` a
 * star. `whole`: the value entire (`is`), else a piece of it (`includes`). Null without wildcard.
 */
export function wildcard(wanted: string, whole: boolean): RegExp | null {
  if (!/(^|[^\\])\*/.test(wanted)) return null;
  const source = wanted
    .split(/(\\\*|\*\*|\*)/)
    .map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]*" : (part === "\\*" ? "*" : part).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(whole ? `^${source}$` : source, "s");
}

function textMatch(op: string, wanted: string): (values: string[]) => boolean {
  const w = fold(wanted.trim());
  const normalized = op.toLowerCase().replace(/^include$/, "includes").replace("do not", "does not") as TextOp;
  const any = (values: string[], match: (v: string) => boolean) => values.some((v) => match(fold(v)));
  const whole = normalized === "is" || normalized === "is not";
  const pattern = wildcard(w, whole);
  const literal = w.replaceAll("\\*", "*");
  const matches = pattern ? (v: string) => pattern.test(v) : whole ? (v: string) => v === literal : (v: string) => v.includes(literal);
  return normalized === "includes" || normalized === "is" ? (values) => any(values, matches) : (values) => !any(values, matches);
}

function textTest(op: string, wanted: string, values: (task: Task) => string[]): Test {
  const match = textMatch(op, wanted);
  return (task) => match(values(task));
}

const fileName = (path: string) => path.split("/").pop() ?? "";

const tagText = (tag: string) => tag.replace(/^#/, "");

function dateTest(kind: DateKind, rest: string): Test {
  const m = rest.match(/^(on or before|on or after|before|after|on|is)\s+(.+)$/i);
  if (!m) fail(t("unknownInstruction", { text: `${kind} ${rest}` }));
  const [, op, expr] = m!;
  if (resolveDay(expr, 0) === null) fail(t("badDate", { text: expr }));
  return (task, today) => {
    const day = task.info.dates[kind];
    const target = resolveDay(expr, today)!;
    if (day === undefined) return false;
    switch (op.toLowerCase()) {
      case "before": return day < target;
      case "after": return day > target;
      case "on or before": return day <= target;
      case "on or after": return day >= target;
      default: return day === target;
    }
  };
}

function priorityTest(rest: string): Test {
  const m = rest.match(/^(is not|is|above|below)\s+(\S+)$/i);
  if (!m) fail(t("unknownInstruction", { text: `priority ${rest}` }));
  const p = priorityByName(m![2]) ?? fail(t("badPriority", { text: m![2] }));
  const level = p.level;
  switch (m![1].toLowerCase()) {
    case "is": return (task) => task.info.priority === level;
    case "is not": return (task) => task.info.priority !== level;
    case "above": return (task) => task.info.priority > level;
    default: return (task) => task.info.priority < level;
  }
}

function singleFilter(text: string): Test {
  const negated = text.match(/^not\s+(.+)$/i);
  if (negated) {
    const inner = singleFilter(negated[1]);
    return (task, today) => !inner(task, today);
  }
  const lower = text.toLowerCase();
  if (lower === "is recurring") return (task) => task.info.recurrence !== null;
  if (lower === "is not recurring") return (task) => task.info.recurrence === null;
  const has = lower.match(/^(has|no) (\w+) date$/);
  if (has && (DATE_KINDS as readonly string[]).includes(has[2])) {
    const kind = has[2] as DateKind;
    return has[1] === "has" ? (task) => task.info.dates[kind] !== undefined : (task) => task.info.dates[kind] === undefined;
  }

  const m = text.match(/^([\w.][\w.-]*)\s+(.+)$/);
  if (!m) fail(t("unknownInstruction", { text }));
  const subject = m![1].toLowerCase();
  const rest = m![2];
  if ((DATE_KINDS as readonly string[]).includes(subject)) return dateTest(subject as DateKind, rest);
  if (subject === "priority") return priorityTest(rest);

  const op = rest.match(TEXT_OP);
  if (!op) {
    const near = nearKeyword(subject);
    fail(t("unknownInstruction", { text }) + (near ? `, ${t("didYouMean", { word: near })}` : ""));
  }
  const verb = op![1];
  const wanted = unquote(op![2]);
  switch (subject) {
    case "path": return textTest(verb, wanted, (task) => [task.path]);
    case "filename": return textTest(verb, wanted, (task) => [fileName(task.path)]);
    case "heading": return textTest(verb, wanted, (task) => (task.heading ? [task.heading] : []));
    case "description": return textTest(verb, wanted, (task) => [task.info.description]);
    case "tags":
    case "tag": return textTest(verb, tagText(wanted), (task) => task.info.tags.map(tagText));
    case "note.tags":
    case "note.tag": return textTest(verb, tagText(wanted), (task) => task.note.tags.map(tagText));
  }
  if (subject.startsWith("note.")) {
    const prop = fieldKey(subject.slice(5));
    return textTest(verb, valueText(wanted.trim()), (task) => (task.note.props[prop] ?? []).map(valueText));
  }
  const near = nearKeyword(subject);
  if (near) fail(t("unknownInstruction", { text }) + `, ${t("didYouMean", { word: near })}`);
  const key = fieldKey(subject);
  return textTest(verb, valueText(wanted.trim()), (task) => fieldValues(task, key).map(valueText));
}

/* ---------- paths shown ---------- */

const segments = (path: string) => path.normalize("NFC").split("/").filter((s) => s.length > 0);

/**
 * A note's path as a board shows it: what follows the last occurrence of the `path root`
 * folder, compared segment by segment, with case, NFC and NFD alike. A note out of that
 * folder, or no root, keeps its path in the vault.
 */
export function shownPath(path: string, root: string | null): string {
  if (!root) return path;
  const wanted = segments(root);
  const parts = path.split("/");
  const normalized = parts.map((part) => part.normalize("NFC"));
  for (let i = parts.length - wanted.length - 1; i >= 0; i--) {
    if (wanted.every((segment, j) => normalized[i + j] === segment)) return parts.slice(i + wanted.length).join("/");
  }
  return path;
}

/** A note's path as a block writes it: no leading `/`, `.md` added if missing; null when empty. */
export function notePath(text: string): string | null {
  const path = text.trim().replace(/^\/+/, "");
  if (!path) return null;
  return /\.md$/i.test(path) ? path : `${path}.md`;
}

/** A part as a test on the note's path, when it is about `path` or `filename` only. */
function pathPart(text: string): ((path: string) => boolean) | null {
  const negated = text.match(/^not\s+(.+)$/i);
  if (negated) {
    const inner = pathPart(negated[1]);
    return inner && ((path) => !inner(path));
  }
  const m = text.match(/^(path|filename)\s+(.+)$/i);
  const op = m?.[2].match(TEXT_OP);
  if (!m || !op) return null;
  const match = textMatch(op[1], unquote(op[2]));
  return m[1].toLowerCase() === "path" ? (path) => match([path]) : (path) => match([fileName(path)]);
}

/** `a OR "b OR c"` → `a`, `"b OR c"`: an ` OR ` between quotes is part of the value. */
function splitOr(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') quoted = !quoted;
    const or = !quoted && text.slice(i).match(/^\s+OR\s+/);
    if (or) {
      parts.push(text.slice(start, i));
      i += or[0].length - 1;
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim());
}

/** A filter line: `a OR b`, each part optionally prefixed by `not`. */
export function parseFilter(text: string): Filter {
  const parts = splitOr(text);
  const tests = parts.map(singleFilter);
  const paths = parts.map(pathPart);
  const path = paths.every((p) => p !== null) ? (p: string) => paths.some((test) => test!(p)) : null;
  return { text, test: (task, today) => tests.some((test) => test(task, today)), path };
}

/** Whether the block's filters on paths let a note's tasks through: false needs no reading. */
export function inScope(query: Query, path: string): boolean {
  return query.filters.every((f) => !f.path || f.path(path));
}

/* ---------- the block ---------- */

/** `a, "b, c", d` → `a`, `b, c`, `d`: quotes keep a comma in a value. */
function quotedList(text: string): string[] {
  return [...text.matchAll(/\s*(?:"([^"]*)"|([^,"][^,]*))\s*(?:,|$)/g)].map((m) => (m[1] ?? m[2]).trim()).filter((v) => v.length > 0);
}

function parseGroupOrder(text: string): GroupOrder {
  const word = text.trim().toLowerCase();
  if (word === "reverse") return { kind: "reverse", values: [] };
  if (word === "alphanumeric" || word === "natural") return { kind: "natural", values: [] };
  const values = quotedList(text);
  if (!values.length) fail(t("emptyList", { text: "order" }));
  return { kind: "custom", values };
}

/** `group by x`, then options after `|`: `order …`, `show empty`. */
function parseGroup(rest: string, query: Query) {
  const [head, ...options] = rest.split("|").map((s) => s.trim());
  const m = head.match(/^by\s+([\w][\w-]*)$/i) ?? fail(t("badGroup", { text: head }));
  query.groupBy = isBuiltInGroup(m[1].toLowerCase()) ? m[1].toLowerCase() : fieldKey(m[1]);
  for (const option of options) {
    if (/^show\s+empty$/i.test(option)) {
      query.groupEmpty = true;
      continue;
    }
    const order = option.match(/^order(?:\s+(.*))?$/i);
    if (!order) fail(t("unknownInstruction", { text: option }));
    query.groupOrder = parseGroupOrder(order![1] ?? "");
  }
}

function parseSize(text: string): CardSize {
  const size = text.trim().toLowerCase();
  if (size === "small" || size === "short") return "small";
  if (size === "medium" || size === "large") return size;
  return fail(t("badSize", { text }));
}

function parseColumn(rest: string, query: Query) {
  const [head, ...options] = rest.split("|").map((s) => s.trim());
  let column: ColumnDef;
  if (query.cards === "notes") {
    const m = head.match(/^(?:"([^"]+)"|(\S+))\s*(.*)$/) ?? fail(t("emptyList", { text: "column" }));
    const value = (m[1] ?? m[2]).trim();
    if (query.columns.some((c) => c.value !== null && fold(c.value) === fold(value))) fail(t("duplicateColumn", { ref: `"${value}"` }));
    column = { status: null, value, label: m[3].trim() || value, sort: null, limit: null, color: null, size: null };
  } else {
    const m = head.match(/^(\[.\]|\S+)\s*(.*)$/);
    const status = m ? findStatus(m[1]) : null;
    if (!m || !status) return fail(t("unknownStatus", { ref: m?.[1] ?? head }));
    if (query.columns.some((c) => c.status === status)) fail(t("duplicateColumn", { ref: `[${status.symbol}]` }));
    column = { status, value: null, label: m[2].trim() || status.name, sort: null, limit: null, color: null, size: null };
  }
  for (const option of options) {
    const sort = option.match(/^sort by\s+(.+)$/i);
    const limit = option.match(/^limit\s+(.+)$/i);
    const color = option.match(/^colou?r\s+(.+)$/i);
    const size = option.match(/^size\s+(.+)$/i);
    if (sort) column.sort = parseSort(sort[1]);
    else if (limit) {
      const n = Number(limit[1]);
      if (!Number.isInteger(n) || n < 1) fail(t("badLimit", { text: limit[1] }));
      column.limit = n;
    } else if (color) {
      const name = color[1].trim().toLowerCase();
      if (!(COLORS as readonly string[]).includes(name)) fail(t("badColor", { text: color[1], colors: COLORS.join(", ") }));
      column.color = name;
    } else if (size) column.size = parseSize(size[1]);
    else fail(t("unknownInstruction", { text: option }));
  }
  query.columns.push(column);
}

export function parseQuery(source: string): Query {
  const query: Query = {
    columns: [],
    filters: [],
    sort: DEFAULT_SORT,
    groupBy: null,
    groupOrder: { kind: "natural", values: [] },
    groupEmpty: false,
    show: new Set(DEFAULT_SHOW),
    asked: new Set(),
    width: null,
    cards: "tasks",
    columnsBy: null,
    size: "medium",
    addTo: null,
    addAt: "bottom",
    pathRoot: null,
    errors: [],
  };
  const report = (index: number, line: string, error: unknown) => {
    if (!(error instanceof ParseError)) throw error;
    query.errors.push({ line: index + 1, text: line, message: error.message });
  };
  // Columns are read last: what they name depends on `cards`, written anywhere.
  const columns: { index: number; line: string; rest: string }[] = [];
  let cardsLine = -1;
  source.split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    try {
      const [, word, rest = ""] = line.match(/^(\S+)\s*(.*)$/)!;
      switch (word.toLowerCase()) {
        case "column":
          columns.push({ index, line, rest });
          return;
        case "cards": {
          const kind = rest.trim().toLowerCase();
          if (kind !== "tasks" && kind !== "notes") fail(t("badCards", { text: rest }));
          query.cards = kind as Query["cards"];
          cardsLine = index;
          return;
        }
        case "columns": {
          const m = rest.match(/^by\s+([\w][\w-]*)$/i) ?? fail(t("badColumnsBy", { text: rest }));
          query.columnsBy = fieldKey(m[1]);
          return;
        }
        case "size":
          query.size = parseSize(rest);
          return;
        case "sort": {
          const m = rest.match(/^by\s+(.+)$/i) ?? fail(t("badSort", { text: rest }));
          query.sort = parseSort(m[1]);
          return;
        }
        case "group":
          parseGroup(rest, query);
          return;
        case "show":
        case "hide": {
          const items = list(rest.toLowerCase());
          if (!items.length) fail(t("emptyList", { text: word }));
          for (const item of items.map((i) => (BUILT_IN_SHOW.includes(i) ? i : fieldKey(i)))) {
            if (word.toLowerCase() === "show") {
              query.show.add(item);
              query.asked.add(item);
            } else {
              query.show.delete(item);
              query.asked.delete(item);
            }
          }
          return;
        }
        case "add": {
          // `add to …` names the note of the « Add » button; any other `add …` is a filter.
          const to = rest.match(/^to(?:\s+(.*))?$/i);
          if (!to) return void query.filters.push(parseFilter(line));
          const [note, ...options] = (to[1] ?? "").split("|").map((s) => s.trim());
          let at: Query["addAt"] = "bottom";
          for (const option of options) {
            const word = option.toLowerCase();
            if (word !== "top" && word !== "bottom") fail(t("badAddAt", { text: option }));
            at = word as Query["addAt"];
          }
          query.addTo = notePath(note) ?? fail(t("badAddTo"));
          query.addAt = at;
          return;
        }
        case "path": {
          // `path root …` sets how paths are shown; any other `path …` is a filter.
          const root = rest.match(/^root(?:\s+(.*))?$/i);
          if (!root) return void query.filters.push(parseFilter(line));
          const folder = segments(root[1] ?? "");
          if (!folder.length) fail(t("badPathRoot"));
          query.pathRoot = folder.join("/");
          return;
        }
        case "width":
          if (!/^\d+(\.\d+)?(px|rem|em|%)$/.test(rest)) fail(t("badWidth", { text: rest }));
          query.width = rest;
          return;
        default:
          query.filters.push(parseFilter(line));
      }
    } catch (error) {
      report(index, line, error);
    }
  });
  if (query.cards === "notes" && !query.columnsBy) {
    report(cardsLine, "cards notes", new ParseError(t("notesNeedColumnsBy")));
    query.cards = "tasks";
  }
  for (const { index, line, rest } of columns) {
    try {
      parseColumn(rest, query);
    } catch (error) {
      report(index, line, error);
    }
  }
  if (!query.columns.length && query.cards === "tasks") {
    for (const symbol of DEFAULT_COLUMNS) {
      const status = statusOf(symbol)!;
      query.columns.push({ status, value: null, label: status.name, sort: null, limit: null, color: null, size: null });
    }
  }
  if (!query.columns.length) query.errors.push({ line: cardsLine + 1, text: "cards notes", message: t("notesNeedColumns") });
  query.errors.sort((a, b) => a.line - b.line);
  return query;
}

