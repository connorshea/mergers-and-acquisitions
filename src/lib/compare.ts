// Wikidata item comparison heuristics.
//
// This module is intentionally DOM-free and dependency-free so it can be shared
// by the React UI, the server routes, and the background jobs (sync +
// candidate hunting). Keep it that way — no React, no browser globals.

import { coordinateDistance, formatMeters, globeOf } from "./coordinates.ts";
import { POINT_PLACE_CLASSES } from "./import-classes.ts";
import { PLACE_PROPS, type PlaceContainment } from "./places.ts";
import { coarseTimeRange, coarseTimeText, isCoarseTime } from "./time.ts";
import { sitelinkHost } from "./wiki.ts";

// ---------- Types ----------

// "somevalue" / "novalue" mirror Wikidata's special snak types: an *unknown*
// value (a value exists but isn't recorded — a blank node on the wire) and an
// explicit *no* value (the property is asserted to have none). They carry no
// meaningful `value` string. "musical-notation" is a LilyPond score (P6670
// musical quotation or excerpt): kept and shown, but never compared.
export type ValueType =
  | "item"
  | "string"
  | "time"
  | "quantity"
  | "url"
  | "external-id"
  | "coordinate"
  | "musical-notation"
  | "somevalue"
  | "novalue";

export interface Value {
  type: ValueType;
  value: string;
  /** Human label for item values; ignored otherwise. */
  label?: string;
  /**
   * Quantity values only: the QID of the unit (e.g. "Q7727" for minute).
   * Absent for unitless quantities, and on the SPARQL path, whose `wdt:`
   * literal carries only the amount.
   */
  unit?: string;
  /** Human label for `unit`, backfilled for display like `label`. */
  unitLabel?: string;
  /** Coordinate values only: latitude and longitude, in degrees. */
  latitude?: number;
  longitude?: number;
  /**
   * Coordinate values only: the precision in degrees, as Wikibase stores it.
   * Absent when unknown: on the SPARQL path, and for Wikibase's null precision.
   */
  precision?: number;
  /**
   * Coordinate values only: the QID of the globe (Mars is "Q111"). Absent for
   * Earth, like `unit` for unitless quantities. See src/lib/coordinates.ts.
   */
  globe?: string;
  /** Human label for `globe`, backfilled for display like `unitLabel`. */
  globeLabel?: string;
  /**
   * Time values only: Wikibase's precision when it is coarser than a year (8
   * decade, 7 century, 6 millennium, …), since `value` alone can't say so:
   * "20th century" is stored as `+1901-00-00`. Absent at year precision and
   * finer, which the zeroed month and day already encode. See src/lib/time.ts.
   */
  timePrecision?: number;
  /**
   * QIDs of the *other* items this identifier is declared to also cover —
   * Wikidata's "identifier shared with" (P4070) qualifier on the statement. An
   * editor adds it when one external id (e.g. a MusicBrainz release group)
   * legitimately covers several distinct items, so a match on such a value is
   * not evidence of a duplicate (see sharedIdentifierProps). Only ever set on
   * identifier-like values; absent otherwise.
   */
  sharedWith?: string[];
}

export interface Item {
  id: string;
  labels: Record<string, string>;
  descriptions: Record<string, string>;
  aliases: Record<string, string[]>;
  sitelinks: Record<string, string>;
  /**
   * Badges on the item's sitelinks (wiki → badge QIDs), only for sitelinks that
   * carry any — e.g. featured article, or the "sitelink to redirect" badges (see
   * isRedirectSitelink). Absent on items stored before badges were kept, and on
   * the SPARQL path, which never sees them.
   */
  sitelinkBadges?: Record<string, string[]>;
  /**
   * Sitelinks whose page the Wiki Replicas show is a redirect (wiki → target
   * page title, null when the target is unknown). A target that isn't a
   * main-namespace page on the same wiki keeps its prefix ("Category:Foo",
   * "wikt:Foo"), so it never equals a partner's page. A redirect to a
   * section keeps it as "Title#Section" (sitelinkRedirectTarget), so it never
   * equals a partner's page: the wiki is treating the subject as part of that
   * article, not as the same subject. Not part of the
   * stored item: the server overlays it from `sitelink_pages`, which only covers
   * pages behind a same-wiki clash on an open candidate (see
   * server/sitelink-redirects.ts).
   */
  sitelinkRedirects?: Record<string, string | null>;
  statements: Record<string, Value[]>;
}

/** Sitelink badge: the linked page is a redirect. */
export const SITELINK_TO_REDIRECT = "Q70893996";
/** Sitelink badge: the linked page is a redirect, deliberately linked. */
export const INTENTIONAL_SITELINK_TO_REDIRECT = "Q70894304";

/**
 * Whether the item's sitelink on `wiki` points at a redirect: badged as one, or
 * resolved as one against the wiki (sitelinkRedirects). Wikidata only accepts a
 * sitelink to a redirect with a badge, but a linked page that *later* became a
 * redirect carries none, and only clashing pages are resolved — so false does
 * not prove the page is a real article.
 */
export function isRedirectSitelink(item: Item, wiki: string): boolean {
  return (
    (item.sitelinkRedirects !== undefined && wiki in item.sitelinkRedirects) ||
    (item.sitelinkBadges?.[wiki] ?? []).some(
      (b) => b === SITELINK_TO_REDIRECT || b === INTENTIONAL_SITELINK_TO_REDIRECT,
    )
  );
}

/**
 * Whether the item's sitelink on `wiki` carries the "intentional sitelink to
 * redirect" badge: editors linked the redirect on purpose because the item is a
 * separate subject from the page it redirects to (an enhanced edition, a port,
 * one platform's version of a combined article). So it is never evidence of a
 * duplicate, and never a sitelink to remove so the pair can merge.
 */
export function isIntentionalRedirect(item: Item, wiki: string): boolean {
  return (item.sitelinkBadges?.[wiki] ?? []).includes(INTENTIONAL_SITELINK_TO_REDIRECT);
}

/**
 * The page the item's sitelink on `wiki` redirects to, when resolved — with
 * "#Section" appended when the redirect points at a section of that page.
 */
export function sitelinkRedirectTarget(item: Item, wiki: string): string | undefined {
  return item.sitelinkRedirects?.[wiki] ?? undefined;
}

/**
 * Whether `item`'s page on `wiki` is resolved as a redirect to `other`'s page
 * there — the whole page, not a section of it — and not an intentional one
 * (isIntentionalRedirect).
 */
export function redirectsToPartner(item: Item, other: Item, wiki: string): boolean {
  const target = sitelinkRedirectTarget(item, wiki);
  return (
    target !== undefined && target === other.sitelinks[wiki] && !isIntentionalRedirect(item, wiki)
  );
}

/**
 * The section of `other`'s page on `wiki` that `item`'s page redirects to, when
 * it redirects to one. The wiki is covering the item as part of the other's
 * article (a building in its station's history, an enhanced edition in the
 * original game's): a separate subject, much like an intentional redirect, not
 * the same one.
 */
export function redirectsToPartnerSection(
  item: Item,
  other: Item,
  wiki: string,
): string | undefined {
  const target = sitelinkRedirectTarget(item, wiki);
  const page = other.sitelinks[wiki];
  if (target === undefined || page === undefined || !target.startsWith(`${page}#`)) return;
  return target.slice(page.length + 1);
}

/** The redirect target with its section, MediaWiki-style ("Title#Section"). */
export function withFragment(target: string, fragment: string | null | undefined): string {
  return fragment ? `${target}#${fragment}` : target;
}

/**
 * Whether a clash on `wiki` is plausibly one page redirecting to the other: a
 * side is a redirect whose target is unknown (badge only) or is the partner's
 * page. A redirect known to point elsewhere leaves two distinct pages, and an
 * intentional one marks a separate subject.
 */
function clashExplainedByRedirect(a: Item, b: Item, wiki: string): boolean {
  const explains = (item: Item, other: Item) =>
    isRedirectSitelink(item, wiki) &&
    !isIntentionalRedirect(item, wiki) &&
    (sitelinkRedirectTarget(item, wiki) === undefined || redirectsToPartner(item, other, wiki));
  return explains(a, b) || explains(b, a);
}

/**
 * The item whose sitelink on `wiki` is the redirect side of a clash still
 * waiting for the resolve-sitelinks job: badged as a redirect (not an
 * intentional one) with no known target, facing a page that isn't a redirect.
 * That page is most likely the partner's, and the merge flow asks the wiki
 * before merging (removing the sitelink if so, refusing if not), so the clash
 * isn't one the user has to fix by hand. Undefined when the clash isn't that
 * shape.
 */
export function pendingRedirectSitelink(a: Item, b: Item, wiki: string): Item | undefined {
  const unchecked = (item: Item) =>
    isRedirectSitelink(item, wiki) &&
    !isIntentionalRedirect(item, wiki) &&
    sitelinkRedirectTarget(item, wiki) === undefined;
  if (unchecked(a) && !isRedirectSitelink(b, wiki)) return a;
  if (unchecked(b) && !isRedirectSitelink(a, wiki)) return b;
  return undefined;
}

export type Status = "identical" | "similar" | "distinct";
/** Row-level category: a row is one-sided when only one item has any value for it. */
export type RowStatus = Status | "one-sided";

export interface AnnotatedValue extends Value {
  status: Status; // how this value relates to the other side
  note?: string;
  /**
   * Similar only as a place inside a country on the other side (Tokyo vs.
   * Japan): not a contradiction, but not evidence either (see Row.broad).
   */
  broad?: boolean;
  /** Sitelink values only: the page is a redirect (isRedirectSitelink). */
  redirect?: boolean;
  /** Sitelink values only: the page it redirects to, when resolved. */
  redirectTarget?: string;
}

export interface Row {
  key: string; // e.g. "P31" or "label:en" or "sitelink:enwiki"
  label: string;
  kind: "term" | "sitelink" | "statement";
  status: RowStatus;
  blocker: boolean; // wbmergeitems would reject without ignoreconflicts
  a: AnnotatedValue[];
  b: AnnotatedValue[];
  note?: string;
  /** Collapsed sitelink rows only (collapseRepeatedRows): every wiki sharing these values. */
  sites?: string[];
  /**
   * A similar statement row whose every value matches only as a place inside
   * a country on the other side (AnnotatedValue.broad). Scoring counts it as
   * neither agreement nor disagreement. A row with a broad match beside values
   * that plainly differ is distinct instead.
   */
  broad?: boolean;
}

// ---------- Property labels ----------

export const PROPERTY_LABELS: Record<string, string> = {
  P31: "instance of",
  P136: "genre",
  P178: "developer",
  P123: "publisher",
  P400: "platform",
  P577: "publication date",
  P856: "official website",
  P1733: "Steam application ID",
  P2725: "GOG application ID",
  P404: "game mode",
  P1476: "title",
  P569: "date of birth",
  P27: "country of citizenship",
  P106: "occupation",
  P214: "VIAF ID",
  P2002: "X username",
  P57: "director",
  P50: "author",
  P495: "country of origin",
  P571: "inception",
  P159: "headquarters location",
  P1128: "employees",
  P1441: "present in work",
};

// ---------- Comparison ----------

/**
 * Apostrophe look-alikes: curly quotes (’ ‘), the modifier letter (ʼ), prime
 * (′), grave/acute accents (` ´), and the fullwidth form (＇). Titles type them
 * interchangeably ("Foo '97" vs "Foo ’97"), so normalize() folds them to "'".
 */
const APOSTROPHES_RE = /[\u2018\u2019\u201B\u02BC\u2032\u0060\u00B4\uFF07]/g;

/**
 * normalize()'s recent results. Scoring compares every label, alias and
 * description of one item with every one of the other's, so each string is
 * normalized many times per pair; the hunt reuses an item across many pairs
 * too. Cleared when full rather than evicting, which is cheap and enough.
 */
const normalized = new Map<string, string>();
const NORMALIZED_MAX = 50_000;

export function normalize(s: string): string {
  let n = normalized.get(s);
  if (n === undefined) {
    if (normalized.size >= NORMALIZED_MAX) normalized.clear();
    n = normalizeUncached(s);
    normalized.set(s, n);
  }
  return n;
}

function normalizeUncached(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(APOSTROPHES_RE, "'")
    .replace(/^https?:\/\/(www\.)?/, "")
    .replace(/\/+$/, "")
    .replace(/\s+/g, " ");
}

export function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  // One row, updated in place: `diag` holds the previous row's value at j - 1.
  const row = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) row[j] = j;
  for (let i = 1; i <= m; i++) {
    let diag = row[0]!;
    row[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const up = row[j]!;
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      row[j] = Math.min(up + 1, row[j - 1]! + 1, diag + cost);
      diag = up;
    }
  }
  return row[n]!;
}

/**
 * Similarity (0–1) of two strings after normalize(): 1 minus their edit
 * distance over the longer length. With `atLeast`, a caller that only asks
 * whether the pair clears that bar skips the edit distance when the lengths
 * alone rule it out (it is at least their difference), and gets that bound
 * back instead, which is below `atLeast`.
 */
export function stringSimilarity(a: string, b: string, atLeast = 0): number {
  const na = normalize(a);
  const nb = normalize(b);
  if (na === nb) return 1;
  const max = Math.max(na.length, nb.length);
  if (max === 0) return 1;
  const bound = 1 - Math.abs(na.length - nb.length) / max;
  if (bound < atLeast) return bound;
  return 1 - levenshtein(na, nb) / max;
}

/** Dice coefficient (0–1) over the distinct words of two strings. */
export function wordOverlap(a: string, b: string): number {
  const wa = new Set(normalize(a).split(" ").filter(Boolean));
  const wb = new Set(normalize(b).split(" ").filter(Boolean));
  if (wa.size === 0 || wb.size === 0) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return (2 * shared) / (wa.size + wb.size);
}

/**
 * Blocking key for a label: a deliberately looser normalization than
 * `normalize()` used only to decide which items are *considered* as a pair (see
 * the label+type route in queues/hunt-candidates.ts). It drops punctuation and
 * symbols so titles that differ only in punctuation land in the same bucket —
 * e.g. "Go West: A Lucky Luke Adventure" and "Go West! A Lucky Luke Adventure",
 * or straight vs. curly apostrophes and en/em dashes. Letters (incl. accented)
 * and digits are kept, so sequels ("Portal" vs "Portal 2") stay distinct. This
 * only widens what gets scored; scoreCandidate still gates the result, so a
 * looser key can't by itself create a false positive.
 */
export function blockingLabelKey(label: string): string {
  return normalize(label)
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Longest blocking key `items.blocking_key` holds (varchar, in characters). */
export const BLOCKING_KEY_MAX = 255;

/**
 * The `items.blocking_key` value for a primary label: `blockingLabelKey`,
 * clipped to the column (lowercasing can lengthen a label that was already at
 * the 255-character limit). The hunt groups on the stored value in SQL, so a
 * change to `blockingLabelKey` must ship with a migration that nulls the
 * column, which makes the next hunt recompute every key.
 */
export function storedBlockingKey(label: string | null | undefined): string | null {
  return label == null ? null : blockingLabelKey(label).slice(0, BLOCKING_KEY_MAX);
}

const COMMONS_WIKI = "https://commons.wikimedia.org/wiki/";

/**
 * Percent-encode an identifier value for a formatter URL the way Wikibase does
 * (MediaWiki's wfUrlencode): everything but the unreserved characters and
 * `;:@$!*(),/~`, so a DOI's slash survives but `?`, `#`, `&` and spaces can't
 * add query parameters, a fragment, or a host to the link.
 */
function encodeIdValue(value: string): string {
  return encodeURIComponent(value).replace(/%(3B|3A|40|24|2C|2F)/gi, (m) => decodeURIComponent(m));
}

/** A value that may stand in for a host label, e.g. an itch.io or Bandcamp account. */
const HOST_LABELS = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;

/**
 * Build the external URL for an identifier value from a Wikidata formatter URL
 * (P1630), substituting the value for the `$1` placeholder — e.g.
 * ("https://store.steampowered.com/app/$1/", "268220") →
 * "https://store.steampowered.com/app/268220/". Returns null when there is no
 * template or it has no placeholder, so callers can fall back to plain text.
 *
 * Both the template and the value are plain strings anyone can edit on
 * Wikidata. The result must be an http(s) URL (`safeHttpUrl`), the value is
 * percent-encoded as Wikibase does, and the link must stay on the host the
 * template names: a `$1` in the host ("https://$1.itch.io") only takes a
 * value that is nothing but host labels, and elsewhere the host after
 * substitution has to equal the template's own. A Commons page title is
 * written MediaWiki-style, with underscores for spaces ("Foo bar.jpg" →
 * ".../wiki/File:Foo_bar.jpg").
 */
export function formatIdUrl(template: string | undefined, value: string): string | null {
  if (!template || !template.includes("$1")) return null;
  const v = template.startsWith(COMMONS_WIKI) ? value.replaceAll(" ", "_") : value;
  const authority = template.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/, 1)[0] ?? "";
  if (authority.includes("$1")) {
    return HOST_LABELS.test(v) ? safeHttpUrl(template.split("$1").join(v)) : null;
  }
  const url = safeHttpUrl(template.split("$1").join(encodeIdValue(v)));
  if (!url) return null;
  const expected = safeHttpUrl(template.split("$1").join("x"));
  return expected && new URL(url).host === new URL(expected).host ? url : null;
}

/**
 * `raw` when it is an absolute http(s) URL, else null. Values from Wikidata
 * (formatter URLs, `url` statements) become link targets; this keeps a
 * `javascript:`/`data:` value from ever reaching an `href`.
 */
export function safeHttpUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? raw : null;
}

/** The URL without its http(s) scheme or trailing slashes. */
const schemelessUrl = (raw: string): string =>
  raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");

/** Whether two URLs differ at most by http vs https and a trailing slash. */
function sameUrlIgnoringScheme(a: string, b: string): boolean {
  return schemelessUrl(a) === schemelessUrl(b);
}

/**
 * The DOI a doi.org resolver link points at, lowercased (DOIs are
 * case-insensitive), else null. The resolver answers on several hosts —
 * "https://doi.org/10.1017/x" and "http://dx.doi.org/10.1017/X" are the same
 * work.
 */
function doiOf(raw: string): string | null {
  const m = /^https?:\/\/(?:dx\.|www\.)?doi\.org\/(10\.[^?#]+?)\/*$/i.exec(raw.trim());
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!).toLowerCase();
  } catch {
    return m[1]!.toLowerCase();
  }
}

/**
 * Item properties whose few values have look-alike labels for opposite things,
 * so a close label says nothing: "male" and "female" are two edits apart.
 */
const NO_FUZZY_ITEM_LABELS = new Set<string>([
  "P21", // sex or gender
]);

/**
 * Phone-number string properties. Their values are free text, so one number is
 * written many ways ("+33 1 47 27 56 52", "+33(0)147275652"), and two
 * different numbers often share most of their characters (one switchboard's
 * lines). Compared by digits, never by string similarity.
 */
const PHONE_PROPS = new Set<string>([
  "P1329", // phone number
  "P2900", // fax number
]);

/**
 * A phone number reduced to its digits, with a leading "+" when it is in
 * international form: "+33 (0)1 47-27-56-52" → "+33147275652". The "(0)" some
 * writers put after the country code is the domestic trunk prefix, not part of
 * the number, and a leading "00" is the international prefix, i.e. "+".
 */
export function phoneDigits(value: string): string {
  const s = value
    .trim()
    .replace(/^tel:/i, "")
    .replace(/^(\+\d{1,3})[\s.-]*\(0\)/, "$1")
    .replace(/^00(?=\d)/, "+");
  return (s.startsWith("+") ? "+" : "") + s.replace(/\D/g, "");
}

/**
 * Two phone numbers: the same digits are the same number whatever the
 * formatting. A domestic number ("01 47 27 56 52") matches an international one
 * ("+33 1 47 27 56 52") when it is the latter's tail behind a trunk "0"; the
 * country code can't be checked, so that is only similar. Any other difference,
 * even one digit, is a different line.
 */
function comparePhones(a: string, b: string): [Status, string?] {
  const da = phoneDigits(a);
  const db = phoneDigits(b);
  if (da.length === 0 || db.length === 0) return ["distinct"];
  if (da === db) return ["similar", "same number, different formatting"];
  const [intl, domestic] = da.startsWith("+") ? [da, db] : [db, da];
  if (
    intl.startsWith("+") &&
    !domestic.startsWith("+") &&
    /^0[1-9]/.test(domestic) &&
    domestic.length >= 8 &&
    intl.endsWith(domestic.slice(1))
  )
    return ["similar", "same number, one without the country code"];
  return ["distinct"];
}

/**
 * Two places where one contains the other (PLACE_PROPS values, see
 * src/lib/places.ts), as a similar result: "Akasaka is in Tokyo". Containment
 * in a country is flagged broad. Null when neither contains the other.
 */
function comparePlaces(
  x: Value,
  y: Value,
  places: PlaceContainment,
): [Status, string, boolean] | null {
  const orders: [inner: Value, outer: Value][] = [
    [x, y],
    [y, x],
  ];
  for (const [inner, outer] of orders) {
    const level = places(inner.value, outer.value);
    if (!level) continue;
    const name = (v: Value): string => v.label ?? v.value;
    return level === "country"
      ? ["similar", `${name(inner)} is in ${name(outer)}, a country: too broad to count`, true]
      : ["similar", `${name(inner)} is in ${name(outer)}`, false];
  }
  return null;
}

/**
 * Two times at least one of which is only known to the decade, century or
 * coarser, compared as the spans of years they cover: the same span at the
 * same precision is identical, an overlapping one similar (1978 is in the 20th
 * century), a disjoint one distinct.
 */
function compareCoarseTimes(x: Value, y: Value): [Status, string?] {
  const span = (v: Value): [number, number] | null => {
    const coarse = coarseTimeRange(v);
    if (coarse) return coarse;
    const year = parseInt(/^[+-]?\d+/.exec(v.value)?.[0] ?? "", 10);
    return Number.isFinite(year) ? [year, year] : null;
  };
  const sx = span(x);
  const sy = span(y);
  if (!sx || !sy || sx[1] < sy[0] || sy[1] < sx[0]) return ["distinct"];
  if (sx[0] === sy[0] && sx[1] === sy[1] && x.timePrecision === y.timePrecision)
    return ["identical"];
  const [inner, outer] = sx[1] - sx[0] <= sy[1] - sy[0] ? [x, y] : [y, x];
  const name = (v: Value): string =>
    coarseTimeText(v) ?? (/^[+-]?\d+/.exec(v.value)?.[0] ?? v.value).replace(/^\+/, "");
  return ["similar", `${name(inner)} is in the ${name(outer)}`];
}

/**
 * Returns [status, note, broad] for a pair of values of the same property.
 * `pid`, when given, is that property; it turns off the fuzzy item-label hint
 * for NO_FUZZY_ITEM_LABELS and compares PHONE_PROPS values by digits. With
 * `places`, a PLACE_PROPS value inside the other is similar; `broad` is set
 * when the containing place is a country (AnnotatedValue.broad).
 */
export function compareValues(
  x: Value,
  y: Value,
  pid?: string,
  places?: PlaceContainment,
): [status: Status, note?: string, broad?: boolean] {
  if (x.type !== y.type) return ["distinct"];
  // Unknown value (somevalue): a value exists but isn't recorded, so two of them
  // can't be confirmed equal — never an identical match, and their (blank-node)
  // `value` strings must not be compared. No value (novalue): an explicit
  // assertion of absence, so two of them agree.
  if (x.type === "somevalue") return ["distinct", "unknown value on both sides"];
  if (x.type === "novalue") return ["identical"];
  // The same amount in different units (90 minutes vs 90 seconds) differs.
  if (x.type === "quantity" && x.unit !== y.unit) return ["distinct"];
  // Points on different globes never match, whatever their numbers.
  if (x.type === "coordinate" && globeOf(x) !== globeOf(y)) return ["distinct"];
  // A decade, century or coarser: a span of years, not the year it's stored as.
  if (x.type === "time" && (isCoarseTime(x) || isCoarseTime(y))) return compareCoarseTimes(x, y);
  if (x.value === y.value) return ["identical"];

  switch (x.type) {
    case "item": {
      // A place and the place containing it (Akasaka vs. Tokyo) are one place
      // given at two levels of detail.
      const contained = pid && places && PLACE_PROPS.has(pid) ? comparePlaces(x, y, places) : null;
      if (contained) return contained;
      // Different QIDs; fall back to label similarity as a hint only.
      if (
        x.label &&
        y.label &&
        !(pid && NO_FUZZY_ITEM_LABELS.has(pid)) &&
        stringSimilarity(x.label, y.label, 0.6) >= 0.6
      )
        return ["similar", "different items with similar labels"];
      return ["distinct"];
    }
    case "time": {
      // Wikidata times are `±YYYY-MM-DDThh:mm:ssZ`; a "00" month or day marks an
      // unspecified (coarser-precision) part, e.g. year precision is
      // `+2022-00-00T…`. Parse the calendar parts so we can tell an actual
      // difference (a day off) from a genuine precision mismatch.
      const parse = (s: string): { y: number; mo: number; d: number } | null => {
        const m = /^([+-]?\d+)-(\d\d)-(\d\d)/.exec(s);
        return m ? { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) } : null;
      };
      const da = parse(x.value);
      const db = parse(y.value);
      if (!da || !db)
        return x.value.slice(0, 4) === y.value.slice(0, 4)
          ? ["similar", "same year"]
          : ["distinct"];
      if (da.y !== db.y) return ["distinct"];
      // Same year. Precision = how many calendar parts are specified.
      const precision = (p: { mo: number; d: number }): number =>
        p.mo === 0 ? 1 : p.d === 0 ? 2 : 3;
      if (precision(da) !== precision(db)) return ["similar", "same year, different precision"];
      // Same precision, same year — report how they actually differ. (An exact
      // match was already returned above, so something differs here.)
      if (da.mo !== db.mo) return ["similar", "same year, different month"];
      const gap = Math.abs(da.d - db.d);
      return ["similar", gap === 1 ? "one day apart" : `${gap} days apart`];
    }
    case "quantity":
    case "external-id":
      return ["distinct"]; // must match exactly
    case "musical-notation":
      // LilyPond source: string similarity says nothing about whether two
      // scores are the same music, so only an exact match (above) counts.
      return ["distinct"];
    case "coordinate": {
      // Points a short walk apart are one spot given different precision or a
      // different entrance; anything further is distinct. Either way, say how
      // far apart they are.
      const d = coordinateDistance(x, y);
      if (d === null) return ["distinct"];
      return [d <= NEAR_COORDINATES_M ? "similar" : "distinct", `${formatMeters(d)} apart`];
    }
    case "url":
      // The scheme ("http://x.cat" vs "https://x.cat") or a trailing slash alone
      // ("https://x.cat/" vs "https://x.cat") is the same page, so count it as an
      // exact match.
      if (sameUrlIgnoringScheme(x.value, y.value)) return ["identical"];
      if (normalize(x.value) === normalize(y.value)) return ["similar", "same host and path"];
      {
        const da = doiOf(x.value);
        if (da && da === doiOf(y.value)) return ["similar", "same DOI"];
      }
      return ["distinct"];
    case "string": {
      if (pid && PHONE_PROPS.has(pid)) return comparePhones(x.value, y.value);
      const s = stringSimilarity(x.value, y.value, 0.75);
      if (s === 1) return ["similar", "equal after normalization"];
      if (s >= 0.75) return ["similar", `${Math.round(s * 100)}% string match`];
      return ["distinct"];
    }
  }
}

/**
 * Compares two sides' values for one property. `broad` is set when the
 * property agrees only through values marked AnnotatedValue.broad (see
 * Row.broad).
 */
export function compareSets(
  a: Value[],
  b: Value[],
  pid?: string,
  places?: PlaceContainment,
): { status: Status; a: AnnotatedValue[]; b: AnnotatedValue[]; broad?: boolean } {
  const annotate = (side: Value[], other: Value[]): AnnotatedValue[] =>
    side.map((v) => {
      let best: Status = "distinct";
      let note: string | undefined;
      let broad = false;
      // A distinct coordinate keeps the note of the nearest point on the other side.
      let nearest = Infinity;
      for (const o of other) {
        const [s, n, isBroad = false] = compareValues(v, o, pid, places);
        if (s === "identical") return { ...v, status: s };
        // A close match beats a broad one (a place's city over its country).
        if (s === "similar" && (best !== "similar" || (broad && !isBroad))) {
          best = "similar";
          note = n;
          broad = isBroad;
        }
        if (s === "distinct" && n && best === "distinct" && v.type === "coordinate") {
          const d = coordinateDistance(v, o) ?? Infinity;
          if (d < nearest) {
            nearest = d;
            note = n;
          }
        }
      }
      return broad ? { ...v, status: best, note, broad } : { ...v, status: best, note };
    });

  const aa = annotate(a, b);
  const bb = annotate(b, a);
  const all = [...aa, ...bb];
  // A broad match is no evidence either way, so the row is judged by its other
  // values: when they all differ (Tokyo and Paris vs. Japan: Paris still
  // differs), the row does too, and with none left it's broad.
  const firm = all.filter((v) => !v.broad);
  let status: Status;
  if (all.every((v) => v.status === "identical")) status = "identical";
  else if (firm.length > 0 && firm.every((v) => v.status === "distinct")) status = "distinct";
  else status = "similar";
  const broad = all.length > 0 && firm.length === 0;
  return broad ? { status, a: aa, b: bb, broad } : { status, a: aa, b: bb };
}

/**
 * Build the field-by-field comparison rows for a pair. `propertyLabels` (Pxxx →
 * human label) is an optional DB-backed override; it falls back to the built-in
 * PROPERTY_LABELS map and finally to the bare property id. `valueLabels` (Qxxx →
 * human label) backfills the display label of item-valued statements whose
 * label the sync didn't resolve, so genre/platform/etc. show a name instead of
 * a bare QID, and likewise the unit of quantity values and the globe of
 * non-Earth coordinates. `places` (PLACE_PROPS containment) makes a place and
 * the place containing it similar.
 */
export function buildRows(
  a: Item,
  b: Item,
  propertyLabels: Record<string, string> = {},
  valueLabels: Record<string, string> = {},
  places?: PlaceContainment,
): Row[] {
  const rows: Row[] = [];

  // Backfill a display label for item values missing one, for quantity
  // units, and for coordinate globes, from valueLabels.
  const withLabels = (values: Value[]): Value[] =>
    values.map((v) =>
      v.type === "item" && !v.label && valueLabels[v.value]
        ? { ...v, label: valueLabels[v.value] }
        : v.unit && !v.unitLabel && valueLabels[v.unit]
          ? { ...v, unitLabel: valueLabels[v.unit] }
          : v.globe && !v.globeLabel && valueLabels[v.globe]
            ? { ...v, globeLabel: valueLabels[v.globe] }
            : v,
    );

  /**
   * Label/alias values are also checked against the *other* term kind on the
   * opposite item (an alias here vs. the label there, and vice versa), so a
   * renamed or re-aliased item still shows up as similar rather than distinct.
   */
  const termRow = (
    key: string,
    label: string,
    va: string[],
    vb: string[],
    blocker: boolean,
    cross?: { a: string[]; b: string[]; what: string },
  ) => {
    const cmp = compareSets(
      va.map((v) => ({ type: "string" as const, value: v })),
      vb.map((v) => ({ type: "string" as const, value: v })),
    );
    let crossMatched = false;
    if (cross) {
      const mark = (vals: AnnotatedValue[], pool: string[], otherId: string) => {
        for (const v of vals) {
          if (v.status === "identical") continue;
          if (pool.some((p) => normalize(p) === normalize(v.value))) {
            v.status = "similar";
            v.note = `matches ${cross.what} on ${otherId}`;
            crossMatched = true;
          }
        }
      };
      mark(cmp.a, cross.b, b.id);
      mark(cmp.b, cross.a, a.id);
    }
    const oneSided = (va.length === 0 || vb.length === 0) && !crossMatched;
    const all = [...cmp.a, ...cmp.b];
    let status: RowStatus;
    if (oneSided) status = "one-sided";
    else if (all.every((v) => v.status === "identical")) status = "identical";
    else if (all.some((v) => v.status !== "distinct")) status = "similar";
    else status = "distinct";
    rows.push({
      key,
      label,
      kind: "term",
      status,
      blocker: blocker && status !== "identical" && status !== "one-sided",
      a: cmp.a,
      b: cmp.b,
    });
  };

  const langs = (o: Record<string, unknown>, p: Record<string, unknown>) =>
    Array.from(new Set([...Object.keys(o), ...Object.keys(p)])).sort();

  for (const l of langs(a.labels, b.labels))
    termRow(
      `label:${l}`,
      `label (${l})`,
      a.labels[l] ? [a.labels[l]] : [],
      b.labels[l] ? [b.labels[l]] : [],
      false,
      {
        a: a.aliases[l] ?? [],
        b: b.aliases[l] ?? [],
        what: "an alias",
      },
    );
  for (const l of langs(a.descriptions, b.descriptions))
    termRow(
      `description:${l}`,
      `description (${l})`,
      a.descriptions[l] ? [a.descriptions[l]] : [],
      b.descriptions[l] ? [b.descriptions[l]] : [],
      true, // conflicting descriptions block wbmergeitems unless ignoreconflicts=description
    );
  for (const l of langs(a.aliases, b.aliases))
    termRow(`alias:${l}`, `aliases (${l})`, a.aliases[l] ?? [], b.aliases[l] ?? [], false, {
      a: a.labels[l] ? [a.labels[l]] : [],
      b: b.labels[l] ? [b.labels[l]] : [],
      what: "the label",
    });

  for (const wiki of langs(a.sitelinks, b.sitelinks)) {
    const va = a.sitelinks[wiki] ? [{ type: "string" as const, value: a.sitelinks[wiki] }] : [];
    const vb = b.sitelinks[wiki] ? [{ type: "string" as const, value: b.sitelinks[wiki] }] : [];
    const cmp = compareSets(va, vb);
    const oneSided = va.length === 0 || vb.length === 0;
    const clash = !oneSided && cmp.status !== "identical";
    const redirectA = isRedirectSitelink(a, wiki);
    const redirectB = isRedirectSitelink(b, wiki);
    const targetA = sitelinkRedirectTarget(a, wiki);
    const targetB = sitelinkRedirectTarget(b, wiki);
    const mark = (vs: AnnotatedValue[], redirect: boolean, redirectTarget?: string) =>
      redirect
        ? vs.map((v) => ({ ...v, redirect, ...(redirectTarget ? { redirectTarget } : {}) }))
        : vs;
    // A clash where one side is a redirect is the classic duplicate shape: the
    // redirect usually points at the other item's page. Wikidata still refuses
    // the merge until that sitelink is removed, so it stays a blocker — only
    // the explanation changes, and it's definite when the target is known.
    // An intentional redirect is the opposite: editors saying the item is its
    // own subject, even when the page it points at is the other item's.
    // A redirect to a section of the other item's page says the same without
    // the badge: the wiki covers the item as part of that article.
    const intentional = [a, b].find((it) => isIntentionalRedirect(it, wiki));
    const sectionA = redirectsToPartnerSection(a, b, wiki);
    const sectionB = redirectsToPartnerSection(b, a, wiki);
    let note: string | undefined;
    if (clash && intentional)
      note = `${intentional.id}'s sitelink is badged as an intentional redirect. Editors keep it as a separate subject from the page it points at.`;
    else if (clash && (sectionA !== undefined || sectionB !== undefined)) {
      const [from, to, section] = sectionA !== undefined ? [a, b, sectionA] : [b, a, sectionB];
      note = `${from.id}'s page redirects to the “${section}” section of ${to.id}'s page. The wiki covers it as part of that article, which usually means a separate subject (a part, predecessor or version).`;
    } else if (clash && redirectsToPartner(a, b, wiki))
      note = `${a.id}'s page redirects to ${b.id}'s page. Merging will remove ${a.id}'s sitelink for you.`;
    else if (clash && redirectsToPartner(b, a, wiki))
      note = `${b.id}'s page redirects to ${a.id}'s page. Merging will remove ${b.id}'s sitelink for you.`;
    else if (clash && targetA !== undefined && targetA === targetB)
      note = `Both pages redirect to “${targetA}”. One will need to be removed manually before merging.`;
    else if (clash && redirectA && redirectB)
      note = "Both pages are redirects. One will need to be removed manually before merging.";
    else if (clash && (redirectA || redirectB)) {
      const [id, target] = redirectA ? [a.id, targetA] : [b.id, targetB];
      note = target
        ? `${id}'s page redirects to “${target}”, not the other item's page. One will need to be removed manually before merging.`
        : `${id}'s page is a redirect, likely to the other item's page. The merge checks the wiki first and removes ${id}'s sitelink if so.`;
    } else if (clash)
      note =
        "Two different pages on the same wiki. One will need to be removed manually before merging.";
    rows.push({
      key: `sitelink:${wiki}`,
      label: wiki,
      kind: "sitelink",
      status: oneSided ? "one-sided" : cmp.status,
      blocker: clash,
      a: mark(cmp.a, redirectA, targetA),
      b: mark(cmp.b, redirectB, targetB),
      note,
    });
  }

  // Identifiers either item declares (P4070) to be shared with the other are
  // annotated so the UI can explain why an agreeing value is not a match signal.
  const sharedProps = sharedIdentifierProps(a, b);
  for (const pid of langs(a.statements, b.statements)) {
    const va = withLabels(a.statements[pid] ?? []);
    const vb = withLabels(b.statements[pid] ?? []);
    const cmp = compareSets(va, vb, pid, places);
    const oneSided = va.length === 0 || vb.length === 0;
    rows.push({
      key: pid,
      label: propertyLabels[pid] ?? PROPERTY_LABELS[pid] ?? pid,
      kind: "statement",
      status: oneSided ? "one-sided" : cmp.status,
      blocker: false,
      a: cmp.a,
      b: cmp.b,
      note: sharedProps.has(pid)
        ? "declared shared between these two items (P4070), so agreeing on it is not evidence of a duplicate"
        : [...va, ...vb].some((v) => v.type === "musical-notation")
          ? "musical notation isn't compared, so it doesn't count toward the score"
          : undefined,
      ...(cmp.broad && !oneSided ? { broad: true } : {}),
    });
  }

  return rows;
}

/**
 * Whether a statement row holds musical notation, which is shown but left out of
 * scoring: neither agreement nor a difference says anything about the pair.
 */
export function isUncomparedRow(r: Row): boolean {
  return r.kind === "statement" && [...r.a, ...r.b].some((v) => v.type === "musical-notation");
}

/**
 * Collapses label and sitelink rows that carry exactly the same values (and
 * status/notes) into one row listing every language or wiki, e.g. seven
 * "label (de)" … "label (nl)" rows all reading "Teen Angels - La Despedida" vs
 * "Teen Angels: La Despedida" become a single "label (de, en, es, fi, fr, ga,
 * nl)" row, and enwiki/eswiki/mkwiki sitelinks all titled "Crush 'Em" become one
 * "enwiki, eswiki, mkwiki" row carrying the wikis in `sites`. Blocker rows (two
 * different pages on one wiki) are never merged, so each clash keeps its own
 * row and note; redirect sitelinks differ in their values' `redirect` flag and
 * so only group with other redirects. The merged row takes the first row's
 * place; rows that don't share their values are left as-is.
 */
export function collapseRepeatedRows(rows: Row[]): Row[] {
  const prefix = (r: Row): string | undefined =>
    r.blocker ? undefined : ["label:", "sitelink:"].find((p) => r.key.startsWith(p));
  const signature = (r: Row): string => JSON.stringify([prefix(r), r.status, r.note, r.a, r.b]);
  const namesBySig = new Map<string, string[]>();
  for (const r of rows) {
    const p = prefix(r);
    if (!p) continue;
    const sig = signature(r);
    const names = namesBySig.get(sig) ?? [];
    names.push(r.key.slice(p.length));
    namesBySig.set(sig, names);
  }
  const emitted = new Set<string>();
  const out: Row[] = [];
  for (const r of rows) {
    const p = prefix(r);
    const names = p ? namesBySig.get(signature(r)) : undefined;
    if (!p || !names || names.length < 2) {
      out.push(r);
      continue;
    }
    const sig = signature(r);
    if (emitted.has(sig)) continue;
    emitted.add(sig);
    out.push(
      p === "label:"
        ? { ...r, key: `label:${names.join(",")}`, label: `label (${names.join(", ")})` }
        : { ...r, key: `sitelink:${names.join(",")}`, label: names.join(", "), sites: names },
    );
  }
  return out;
}

/**
 * Display order for rows within a status group: P31 (instance of) first, then
 * sitelinks (in build order), then labels, then the other terms (aliases)
 * in build order, then non-identifier statements by
 * P-number, then external-identifier statements by P-number. Returns a sort
 * tuple; compare with `compareRowRank`. `demoted` rows (mirrored / shared ids)
 * sort after everything else, in the same order among themselves.
 */
export function rowDisplayRank(r: Row, demoted = false): [number, number, number] {
  const pnum = (key: string): number => Number(key.slice(1)) || 0;
  let tier: number;
  if (r.key === "P31") tier = -2;
  else if (r.kind === "sitelink") tier = -1;
  else if (r.kind === "term") tier = r.key.startsWith("label:") ? 0 : 1;
  else tier = r.a.concat(r.b).some((v) => v.type === "external-id") ? 4 : 3;
  return [demoted ? 1 : 0, tier, r.kind === "statement" ? pnum(r.key) : 0];
}

export function compareRowRank(x: [number, number, number], y: [number, number, number]): number {
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** The conflict kinds `wbmergeitems` refuses on unless told to `ignoreconflicts` them. */
export type MergeConflict = "description" | "sitelink" | "statement";

/**
 * The only conflict kinds the merge flow passes to `ignoreconflicts`, so the
 * user never has to resolve them and they don't count as blockers. A differing
 * description is dropped from the source item — which is becoming a redirect —
 * and the survivor keeps its own; for a genuine duplicate that is always safe,
 * and real duplicates routinely disagree on wording. The server sends exactly
 * this list on every merge (see server/edits.ts); every other kind (clashing
 * sitelinks, the items linking to each other) is left for Wikidata to refuse,
 * and the user fixes it on the items by hand before merging. The UI treats
 * these rows as auto-handled rather than as blockers.
 */
export const AUTO_IGNORED_CONFLICTS: readonly MergeConflict[] = ["description"];

/** A sitelink the merge flow removes first: a redirect to the partner's page. */
export interface SitelinkFix {
  /** The item whose sitelink is removed. */
  qid: string;
  wiki: string;
  /** The redirect page it links. */
  title: string;
  /** The partner's page, which the redirect points at. */
  target: string;
}

/**
 * How to clear every same-wiki sitelink clash between `a` and `b` by removing
 * the side that is a redirect to the other's page (known from
 * `sitelinkRedirects`) — the shape where one wiki already treats the two as one
 * subject, so dropping the redirect loses nothing. Empty when they don't clash;
 * null when some clash isn't that shape and still needs a person.
 */
export function redirectSitelinkFixes(a: Item, b: Item): SitelinkFix[] | null {
  const fixes: SitelinkFix[] = [];
  for (const [wiki, titleA] of Object.entries(a.sitelinks)) {
    const titleB = b.sitelinks[wiki];
    if (titleB === undefined || titleB === titleA) continue;
    if (redirectsToPartner(a, b, wiki))
      fixes.push({ qid: a.id, wiki, title: titleA, target: titleB });
    else if (redirectsToPartner(b, a, wiki))
      fixes.push({ qid: b.id, wiki, title: titleB, target: titleA });
    else return null;
  }
  return fixes;
}

/** A badge-only redirect sitelink the merge checks against the wiki first. */
export interface PendingSitelinkCheck {
  /** The item whose sitelink is badged as a redirect. */
  qid: string;
  wiki: string;
  /** The badged page. */
  title: string;
  /** The partner's page, which it most likely redirects to. */
  partnerTitle: string;
}

/**
 * The mirror's view of how a merge clears `a` and `b`'s sitelink clashes, for
 * the confirm dialog: the redirects it already knows point at the partner's
 * page (`fixes`, see redirectSitelinkFixes), and badge-only redirects it will
 * check against the wiki first (`pending`, see pendingRedirectSitelink). Null
 * when some clash is neither and needs a person. The server always decides on
 * a live check of its own (server/edits.ts), never on this.
 */
export function plannedSitelinkFixes(
  a: Item,
  b: Item,
): { fixes: SitelinkFix[]; pending: PendingSitelinkCheck[] } | null {
  const fixes: SitelinkFix[] = [];
  const pending: PendingSitelinkCheck[] = [];
  for (const [wiki, titleA] of Object.entries(a.sitelinks)) {
    const titleB = b.sitelinks[wiki];
    if (titleB === undefined || titleB === titleA) continue;
    const unchecked = pendingRedirectSitelink(a, b, wiki);
    if (redirectsToPartner(a, b, wiki))
      fixes.push({ qid: a.id, wiki, title: titleA, target: titleB });
    else if (redirectsToPartner(b, a, wiki))
      fixes.push({ qid: b.id, wiki, title: titleB, target: titleA });
    else if (unchecked)
      pending.push(
        unchecked === a
          ? { qid: a.id, wiki, title: titleA, partnerTitle: titleB }
          : { qid: b.id, wiki, title: titleB, partnerTitle: titleA },
      );
    else return null;
  }
  return { fixes, pending };
}

/**
 * Whether a comparison `Row` is an auto-ignored conflict (see
 * `AUTO_IGNORED_CONFLICTS`). Keyed off the row key so both the scorer and the UI
 * exclude it from the blocker set identically.
 */
export function isAutoIgnoredConflict(rowKey: string): boolean {
  return rowKey.startsWith("description:");
}

/**
 * Whether a comparison `Row` of `a` vs `b` is a conflict the user has to
 * resolve before merging. Not the ones the merge flow handles itself: an
 * auto-ignored conflict (isAutoIgnoredConflict), a sitelink clash where one
 * page redirects to the other's (its sitelink is removed first — see
 * redirectSitelinkFixes), or one where a page badged as a redirect hasn't been
 * resolved yet (pendingRedirectSitelink): the merge asks the wiki before going
 * ahead, so a fresh pair isn't flagged as blocked for the day until the
 * resolve-sitelinks job has looked.
 */
export function isMergeBlocker(row: Row, a: Item, b: Item): boolean {
  if (!row.blocker || isAutoIgnoredConflict(row.key)) return false;
  if (row.kind !== "sitelink") return true;
  const wiki = row.key.slice("sitelink:".length);
  return (
    !redirectsToPartner(a, b, wiki) &&
    !redirectsToPartner(b, a, wiki) &&
    pendingRedirectSitelink(a, b, wiki) === undefined
  );
}

/**
 * Which conflict kinds `wbmergeitems` would hit on this pair, judged from the
 * mirror: differing descriptions in a shared language, two different pages on
 * one wiki, or a statement on either item whose value is the other item
 * (Wikibase refuses to merge items that link to each other). The confirm
 * dialog uses it to warn about the kinds the tool won't override (everything
 * but AUTO_IGNORED_CONFLICTS). The mirror can be stale, so this is a hint,
 * never a substitute for Wikidata's own answer.
 */
export function mergeConflicts(a: Item, b: Item): MergeConflict[] {
  const out = new Set<MergeConflict>();
  for (const row of buildRows(a, b)) {
    if (!row.blocker) continue;
    if (row.key.startsWith("description:")) out.add("description");
    else if (row.kind === "sitelink") out.add("sitelink");
  }
  const linksTo = (from: Item, toId: string) =>
    Object.values(from.statements).some((values) =>
      values.some((v) => v.type === "item" && v.value === toId),
    );
  if (linksTo(a, b.id) || linksTo(b, a.id)) out.add("statement");
  return [...out];
}

/** Wikidata convention: the newer (higher-numbered) item is merged into the older one. */
export function orderByAge(x: Item, y: Item): [from: Item, into: Item] {
  const n = (id: string) => parseInt(id.replace(/^Q/, ""), 10);
  return n(x.id) > n(y.id) ? [x, y] : [y, x];
}

// ---------- Confidence scoring ----------

/**
 * External-identifier properties that identify an *account or franchise*, not a
 * single title — a developer's Facebook page or a series' Twitter handle is the
 * same across their whole catalog, so a shared value here is weak evidence of a
 * duplicate (it's exactly what makes a game and its sequel look identical).
 * Per-subject store/database IDs (Steam, GOG, MobyGames, …) are not listed and
 * keep their full weight.
 */
const WEAK_ID_PROPS = new Set<string>([
  "P2013", // Facebook ID
  "P2002", // X/Twitter username
  "P2003", // Instagram username
  "P2397", // YouTube channel ID
  "P7085", // TikTok username
  "P3789", // Telegram
  "P4264", // LinkedIn company ID
  "P2984", // Snapchat
  "P6634", // LinkedIn personal profile ID
  "P1581", // official blog URL
  "P3185", // VK username
  "P3579", // Sina Weibo user ID
  "P11245", // YouTube handle
  "P6455", // Bilibili UID
  "P5797", // Twitch username
  "P2037", // GitHub account
  "P12361", // Bluesky handle
  "P3943", // Tumblr username
  "P11079", // Linktree ID
  "P4175", // Patreon ID
  "P4033", // Mastodon address
  "P11892", // Threads username
  "P7650", // WeChat ID
  "P11705", // Facebook numeric ID
  "P2847", // Google+ ID
  // Series/franchise-level catalogue IDs — one page often covers a whole series,
  // so a shared value doesn't mean two items are the same *title* (e.g. a game
  // and its sequel share a TV Tropes or speedrun.com page, a subreddit, a Fandom
  // wiki or a Discord server).
  "P6839", // TV Tropes ID
  "P6783", // speedrun.com game ID
  "P3984", // subreddit
  "P4073", // Fandom wiki ID (one wiki per franchise; P6262 article ID stays per-subject)
  "P9078", // Discord invite ID
  // Name-derived slugs: the id is the name itself, so two different acts with
  // the same name get the same one (e.g. both bands called The Radiators are
  // Billboard "the-radiators").
  "P4208", // Billboard artist ID
]);

/**
 * Aggregator ids built by machine-matching many sources — Freebase (P646), the
 * Google Knowledge Graph (P2671) and ISNI (P213). Their entities are notoriously
 * conflated (a game's regional release folded into its sibling, two albums
 * sharing one mid, namesake authors or a publisher and its imprint clustered
 * under one ISNI), so a shared value is weak evidence, like an account id. A
 * *differing* Freebase id still counts as a per-subject difference
 * (SUBJECT_PAGE_ID_PROPS); a differing ISNI never does, as ISNI keeps duplicate
 * records of its own.
 */
const CONFLATED_AGGREGATOR_ID_PROPS = new Set<string>([
  "P646", // Freebase ID
  "P2671", // Google Knowledge Graph ID
  "P213", // ISNI
]);

/**
 * Ubiquitous, low-information item-valued properties. Thousands of unrelated
 * games share these exact values ("single-player", "action game", a country),
 * so agreement on them is near-meaningless and must not inflate the
 * statement-agreement signal — it's excluded from that term entirely. Genuinely
 * discriminative properties (developer, publisher, per-subject ids) keep full
 * weight. Series (P179) is here too: sharing a series is at best a weak hint of
 * sameness — every entry in a franchise shares it, and a sequel is not a
 * duplicate — so it must not inflate the match signal.
 */
const LOW_ENTROPY_PROPS = new Set<string>([
  "P136", // genre
  "P404", // game mode
  "P495", // country of origin
  "P407", // language of work or name
  "P179", // part of the series (a whole franchise shares it; weak match evidence)
  // Storefront boilerplate: most games are "Steam / digital download", so two
  // unrelated same-named Steam games otherwise "agree" on both. Shares measured
  // across ~171k mirrored video games — a random pair collides on P750 87%,
  // P437 82% (genre is 30%). Platform (P400) stays discriminative: sharing
  // Windows says little, but sharing a console is real evidence.
  "P750", // distributed by (Steam on 93%)
  "P437", // distribution format (digital distribution on 90%)
  "P306", // operating system
  "P8956", // compatible with
  "P479", // input device
  // Near-constant tags and business/legal boilerplate.
  "P1552", // has characteristic
  "P7936", // business model
  "P6216", // copyright status
  "P275", // copyright license
  "P6195", // funding scheme
  "P195", // collection
  "P1872", // minimum number of players
  "P1873", // maximum number of players
  // Age ratings: a handful of buckets each, so shared by ~25% of random pairs.
  "P852", // ESRB rating
  "P853", // CERO rating
  "P908", // PEGI rating
  "P914", // USK rating
  "P3156", // Australian Classification
  "P9897", // App Store age rating
  // Two-bucket film/media attribute: "black-and-white" or "color".
  "P462", // color
  // Time-varying snapshot: a count captured on some date, so real duplicates
  // rarely match exactly and a match is coincidence, not evidence.
  "P8687", // social media followers
  // Wikimedia maintenance: a WikiProject tags every item in its scope, so the
  // whole topic shares one value and a match says nothing about the pair.
  "P5008", // on focus list of Wikimedia project
  // Person boilerplate. Sex and citizenship have a handful of values, and the
  // mirror's humans are game people, anime staff and Olympians, most sharing a
  // handful of occupations. Given and family names are the label restated, so
  // two namesakes always agree on them and the name check already counted it.
  "P21", // sex or gender
  "P27", // country of citizenship
  "P106", // occupation
  "P735", // given name
  "P734", // family name
  "P1412", // languages spoken, written or signed
  "P103", // native language
  // A pseudonym restates the label (a progamer's handle), and every player of
  // one game shares its sport and discipline.
  "P742", // pseudonym
  "P641", // sport
  "P2416", // sports discipline competed in
  "P1532", // country for sport (citizenship again, for athletes)
]);

/**
 * Identifiers that third-party databases populate *from* Wikidata rather than
 * independently (they mirror Wikidata's own item mapping). A shared value is
 * therefore circular — not independent evidence the two items are the same — and
 * a differing value only means one side hasn't been re-synced, not that the
 * subjects are distinct. Ignore them as an identifier signal in both directions
 * (neither a match nor a distinction).
 *
 * This is a hardcoded *floor*, unioned at runtime with the synced set of
 * properties tagged P31 = Q24075706 ("authority control with reciprocal use of
 * Wikidata") via ScoreOptions.isMirroredIdProp. The floor guarantees correct
 * behaviour before the first property sync and in callers that pass no options
 * (the unit tests), and additionally covers services Wikidata hasn't tagged
 * (GamerProfiles, Scilit, HAND). Once synced, the (much larger) tagged set
 * handles the rest — including vglist — and stays current without edits here.
 */
const MIRRORED_ID_PROPS = new Set<string>([
  "P8351", // vglist video game ID (also tagged P31=Q24075706, so synced too)
  "P12001", // GamerProfiles game ID — mirrors Wikidata but untagged (P31≠Q24075706)
  "P14075", // Scilit organization ID — partly sourced from ROR (which mirrors Wikidata), untagged
  "P14750", // HAND ID — registry seeded from Wikidata, untagged (P31≠Q24075706)
]);

/**
 * Library subject classifications. Wikidata types them as external ids, but a
 * value names a subject, not a work: unrelated books share a Dewey number (813.54
 * is most post-war American fiction), and two editions of one work can be
 * classed differently. So they are evidence in neither direction, and the hunt
 * doesn't block on them either (a shared value would pair every book on the
 * subject).
 */
export const CLASSIFICATION_PROPS: ReadonlySet<string> = new Set<string>([
  "P1036", // Dewey Decimal Classification
  "P1149", // Library of Congress Classification
  "P1190", // Universal Decimal Classification
  "P8248", // Colon Classification
]);

/**
 * Whether a property is a *hardcoded* Wikidata-mirroring identifier (the
 * MIRRORED_ID_PROPS floor). This is the subset that callers without the synced
 * `properties.mirrors_wikidata` set — chiefly the UI — can recognise on their
 * own, and notably includes services Wikidata hasn't tagged P31=Q24075706 (e.g.
 * GamerProfiles). The full runtime predicate additionally unions the synced set;
 * see ScoreOptions.isMirroredIdProp.
 */
export function isHardcodedMirrorProp(pid: string): boolean {
  return MIRRORED_ID_PROPS.has(pid);
}

const HUMAN = "Q5";
const NAME_IN_NATIVE_LANGUAGE = "P1559";

const isHuman = (item: Item): boolean =>
  (item.statements.P31 ?? []).some((v) => v.type === "item" && v.value === HUMAN);

/**
 * Countries whose citizens' native names are written in kanji or hangul, and
 * the label language holding that name. Romanization collapses many of these
 * names onto one Latin spelling (山本雅博 and 山本正弘 are both "Masahiro
 * Yamamoto"), so the native script is what tells namesakes apart.
 */
const NATIVE_NAME_LANGS: Record<string, string> = {
  Q17: "ja", // Japan
  Q884: "ko", // South Korea
  Q423: "ko", // North Korea
};

/**
 * Old and variant kanji forms folded to their common form. One person's name
 * turns up both ways across items and databases (髙野/高野, 宮﨑/宮崎, 淺雄/浅雄),
 * and that must not read as two different names.
 */
const KANJI_VARIANTS: Record<string, string> = Object.fromEntries(
  (
    "髙高 﨑崎 嵜崎 碕崎 德徳 邊辺 邉辺 淺浅 澤沢 濱浜 廣広 國国 眞真 瀨瀬 櫻桜 龍竜 實実 臺台 繪絵 惠恵 " +
    "榮栄 齋斎 齊斉 藏蔵 壽寿 豐豊 彌弥 當当 學学 圓円 萬万 與与 條条 對対 賴頼 桒桑 冨富 嶋島 嶌島 峯峰 " +
    "埜野 渕淵 淸清 靜静 曉暁 來来 兒児 應応 縣県 藝芸 聲声 爲為 黑黒 橫横 巖巌 將将 莊荘 禮礼 靑青 薰薫 " +
    "驛駅 寬寛 槇槙 𠮷吉"
  )
    .split(" ")
    .map((pair) => Array.from(pair) as [string, string]),
);

const HAN_RE = /\p{Script=Han}/u;
const HANGUL_RE = /\p{Script=Hangul}/u;
const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;

/**
 * A native-script name reduced to what identifies it: width-folded, spacing,
 * name separators and parentheticals dropped, katakana read as hiragana, and
 * variant kanji folded to their common form.
 */
export function foldNativeName(name: string): string {
  const stripped = name
    .normalize("NFKC")
    .replace(/[(（][^)）]*[)）]/gu, "")
    .replace(/[\s・·=＝、]/gu, "");
  let out = "";
  for (const ch of stripped) {
    const cp = ch.codePointAt(0)!;
    out +=
      cp >= 0x30a1 && cp <= 0x30f6 ? String.fromCodePoint(cp - 0x60) : (KANJI_VARIANTS[ch] ?? ch);
  }
  return out;
}

/**
 * A human's native-script names, split by script: `han` holds names with kanji
 * or hanja in them, `hangul` all-hangul ones. They come from "name in native
 * language" (P1559) and, for a Japanese or Korean citizen, the ja/ko labels and
 * aliases. All-kana and Latin names are left out: an all-kana name is often a
 * reading of the kanji (いぬい とみこ for 乾 富子), not a different name. A
 * ja/ko label counts only for that country's citizens, since elsewhere it's a
 * transliteration (다카노 아야 for Aya Takano, or a Chinese name in shinjitai).
 */
function nativeNames(item: Item): { han: Map<string, string>; hangul: Map<string, string> } {
  const langs = new Set(
    (item.statements.P27 ?? []).flatMap((v) => {
      const lang = v.type === "item" ? NATIVE_NAME_LANGS[v.value] : undefined;
      return lang ? [lang] : [];
    }),
  );
  // Without a Japanese/Korean citizenship, a P1559 value counts only when its
  // own script shows it's Japanese or Korean (a Chinese name is all Han, and
  // simplified vs. traditional forms would read as different names).
  const p1559 = (item.statements[NAME_IN_NATIVE_LANGUAGE] ?? [])
    .map((v) => v.value)
    .filter((s) => langs.size > 0 || KANA_RE.test(s) || HANGUL_RE.test(s));
  const raw = [
    ...p1559,
    ...[...langs].flatMap((l) => [item.labels[l], ...(item.aliases[l] ?? [])]),
  ];
  // Folded name → the name as written, for the reason text.
  const han = new Map<string, string>();
  const hangul = new Map<string, string>();
  for (const s of raw) {
    if (!s) continue;
    const folded = foldNativeName(s);
    if (folded.length < 2) continue;
    if (HAN_RE.test(folded)) han.set(folded, s);
    else if (HANGUL_RE.test(folded) && !KANA_RE.test(folded)) hangul.set(folded, s);
  }
  return { han, hangul };
}

/**
 * The two humans' native-script names when they conflict, or null. They
 * conflict when both have names in some script (kanji/hanja, or hangul) and no
 * name on one side matches — or contains, for a prefix like 二代目 or a
 * married name's added surname — a name on the other in any script. Two people
 * sharing a romanized name are usually told apart this way (髙野綾 vs タカノ綾,
 * 山本雅博 vs 山本正弘).
 */
export function differingNativeNames(a: Item, b: Item): [string, string] | null {
  if (!isHuman(a) || !isHuman(b)) return null;
  const na = nativeNames(a);
  const nb = nativeNames(b);
  const overlaps = (xs: Map<string, string>, ys: Map<string, string>) =>
    [...xs.keys()].some((x) => [...ys.keys()].some((y) => x.includes(y) || y.includes(x)));
  if (overlaps(na.han, nb.han) || overlaps(na.hangul, nb.hangul)) return null;
  for (const script of ["han", "hangul"] as const) {
    const [x] = na[script].values();
    const [y] = nb[script].values();
    if (x !== undefined && y !== undefined) return [x, y];
  }
  return null;
}

/**
 * Personal social-media accounts: one person, one handle (mostly). For people
 * they tell namesakes apart — a progamer's `azure_sc2` and an illustrator's
 * `azure_0608_sub` — but only weakly: handles get renamed, and about one in
 * 30 people with an X username on Wikidata lists more than one.
 */
const PERSONAL_ACCOUNT_PROPS = [
  "P2002", // X/Twitter username
  "P2003", // Instagram username
  "P7085", // TikTok username
  "P5797", // Twitch username
  "P2397", // YouTube channel ID
  "P11245", // YouTube handle
  "P12361", // Bluesky handle
  "P11892", // Threads username
  "P3185", // VK username
  "P3579", // Sina Weibo user ID
  "P6455", // Bilibili UID
  "P2037", // GitHub account
  "P3943", // Tumblr username
  "P4175", // Patreon ID
  "P4033", // Mastodon address
];

/**
 * Distance in metres between the closest pair of coordinate locations (P625)
 * on the two items, or null when either has none (or none comparable).
 */
function nearestCoordinateDistance(a: Item, b: Item): number | null {
  let nearest: number | null = null;
  for (const x of a.statements.P625 ?? [])
    for (const y of b.statements.P625 ?? []) {
      if (x.type !== "coordinate" || y.type !== "coordinate") continue;
      const d = coordinateDistance(x, y);
      if (d !== null && (nearest === null || d < nearest)) nearest = d;
    }
  return nearest;
}

/**
 * The personal-account properties on which two people each have a handle but
 * share none. Handles compare case-insensitively, ignoring a leading "@".
 */
export function differingPersonalAccounts(a: Item, b: Item): string[] {
  if (!isHuman(a) || !isHuman(b)) return [];
  const handles = (item: Item, pid: string) =>
    new Set((item.statements[pid] ?? []).map((v) => v.value.toLowerCase().replace(/^@/, "")));
  return PERSONAL_ACCOUNT_PROPS.filter((pid) => {
    const ha = handles(a, pid);
    const hb = handles(b, pid);
    return ha.size > 0 && hb.size > 0 && ![...ha].some((h) => hb.has(h));
  });
}

/**
 * A publication-year gap at or beyond this is treated as near-conclusive that
 * two items are different games/editions: no single game is first published a
 * decade-plus apart, so even a shared external identifier (more likely stale or
 * mis-entered data than a real match) is outweighed. See scoreCandidate.
 */
const LARGE_YEAR_GAP = 10;

/**
 * Who made a work: two works whose creators don't overlap are different works
 * that share a title. Developer (P178) and publisher (P123) are handled apart,
 * more leniently — studios are renamed and ports change hands.
 */
const CREATOR_PROP_LABELS: Record<string, string> = {
  P50: "author",
  P2093: "author name string",
  P175: "performer",
  P86: "composer",
  P676: "lyricist",
  P57: "director",
  P170: "creator",
};
const CREATOR_PROPS = Object.keys(CREATOR_PROP_LABELS);

/**
 * Whether both items name creators under `pid` and none of them overlap.
 * Items overlap on a shared QID, or (when labels are loaded) on near-identical
 * labels — two items for one person shouldn't read as different creators.
 * String values (author name string) overlap on near-identical text.
 */
function disjointCreators(a: Item, b: Item, pid: string): boolean {
  const va = (a.statements[pid] ?? []).filter((v) => v.type === "item" || v.type === "string");
  const vb = (b.statements[pid] ?? []).filter((v) => v.type === "item" || v.type === "string");
  if (va.length === 0 || vb.length === 0) return false;
  const text = (v: Value): string | undefined => (v.type === "string" ? v.value : v.label);
  const overlaps = (x: Value, y: Value): boolean => {
    if (x.type === y.type && x.value === y.value) return true;
    const tx = text(x);
    const ty = text(y);
    return tx !== undefined && ty !== undefined && stringSimilarity(tx, ty, 0.9) >= 0.9;
  };
  return !va.some((x) => vb.some((y) => overlaps(x, y)));
}

/**
 * Participles that put a role, not the work's maker, before "by": "developed
 * by" names a studio (renamed often enough to split a real duplicate),
 * "performed by" a cover's singer. Most end in -ed; these are the rest.
 */
const BY_PARTICIPLES = new Set([
  "written",
  "drawn",
  "sung",
  "made",
  "done",
  "run",
  "held",
  "shown",
]);

/** Words that join names rather than being one ("by Colt Ford with Jake Owen"). */
const NAME_JOINERS = new Set(["the", "and", "with", "feat", "featuring"]);

/**
 * The maker an English description names as "<noun> by X" — "2019 single by
 * Måns Zelmerlöw", "1944 film by Arthur Lubin" — and its distinct lowercase
 * words, or null. A role ("developed by", "performed by"; see BY_PARTICIPLES)
 * doesn't count, and a trailing parenthetical or clause is dropped.
 */
export function descriptionCreator(
  description: string | undefined,
): { name: string; words: Set<string> } | null {
  const m = description && /(\S+) by ([^,;(]+)/i.exec(description);
  if (!m) return null;
  const before = m[1]!.toLowerCase();
  if (before.endsWith("ed") || BY_PARTICIPLES.has(before)) return null;
  const name = m[2]!.trim();
  const words = name
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0 && !NAME_JOINERS.has(w));
  return words.length > 0 ? { name, words: new Set(words) } : null;
}

/**
 * The year an English description opens with ("1995 EP by Twila Paris",
 * "2022 video game"), or null. A decade ("1990s …") isn't a year.
 */
export function descriptionYear(description: string | undefined): number | null {
  const m = description && /^(1\d{3}|20\d\d)\b/.exec(description);
  return m ? parseInt(m[1]!, 10) : null;
}

/**
 * The birth year an English description states ("football player (born
 * 1989)", "Chinese association football player, born October 1993", "b. 12
 * May 1990", or a bulk import's "Date of birth: 1991-10-29"), or null. Only an
 * explicit "born" or "date of birth" counts: a bare span like "(1984–1984)" is
 * a career as often as a lifespan (see descriptionYearSpan).
 */
export function descriptionBirthYear(description: string | undefined): number | null {
  const m =
    description &&
    (/\b(?:born|b\.)\s+(?:in\s+)?(?:\d{1,2}\s+)?(?:[A-Z][a-z]+\.?\s+)?(?:\d{1,2},?\s+)?(1\d{3}|20\d\d)\b/.exec(
      description,
    ) ??
      /\bdate of birth:?\s+(1\d{3}|20\d\d)\b/i.exec(description));
  return m ? parseInt(m[1]!, 10) : null;
}

/**
 * A parenthesized year span in an English description: "college basketball
 * player (1964–1964)", "American politician (1912–1994)". For a person it is
 * either a career or a lifespan, and either way the person was alive
 * throughout it, which is all activityConflicts reads into it. Null without
 * one, or for a span that runs backwards.
 */
export function descriptionYearSpan(description: string | undefined): [number, number] | null {
  const m = description && /\((1\d{3}|20\d\d)\s*[–—-]\s*(1\d{3}|20\d\d)\)/.exec(description);
  if (!m) return null;
  const start = parseInt(m[1]!, 10);
  const end = parseInt(m[2]!, 10);
  return start <= end ? [start, end] : null;
}

/**
 * Statements that put a person alive at a date: start and end of work period,
 * and floruit. Unlike a birth date they are never compared year to year with
 * the other item's (a career starts decades after the birth the other item may
 * carry), only checked against its life dates.
 */
const ACTIVITY_PROPS = ["P2031", "P2032", "P1317"] as const;

/**
 * Years apart before activity outside a lifespan counts: a season written as
 * its start year, or a year-precision date, can be off by one.
 */
const ACTIVITY_SLACK_YEARS = 2;

/**
 * Where one person was active (work period, floruit, or a description's year
 * span) before the other was born or after they died: impossible for one
 * person, so they are namesakes from different eras. A college player active
 * in 1968 against a namesake born in 1985 is the common case: the sparse
 * bulk-imported player has no birth date, only its career years. Career
 * changes don't matter here, and neither does age: a child performer can be
 * active at five, but no one is active before birth. Empty unless both are
 * humans.
 */
export function activityConflicts(a: Item, b: Item): string[] {
  if (!isHuman(a) || !isHuman(b)) return [];
  // Exact years only: a birth in the "20th century" is stored as 1901.
  const years = (item: Item, pids: readonly string[]): number[] =>
    pids
      .flatMap((pid) => item.statements[pid] ?? [])
      .filter((v) => v.type === "time" && !isCoarseTime(v))
      .map((v) => parseInt(/^[+-]?\d+/.exec(v.value)?.[0] ?? "", 10))
      .filter((n) => Number.isFinite(n));
  const conflicts: string[] = [];
  const check = (active: Item, other: Item): void => {
    const span = descriptionYearSpan(active.descriptions.en);
    const activity = [...years(active, ACTIVITY_PROPS), ...(span ?? [])];
    if (activity.length === 0) return;
    const source = span ? `${active.id} (in its description)` : active.id;
    const first = Math.min(...activity);
    const last = Math.max(...activity);
    // The earliest birth and the latest death the other item lists, so a
    // disputed date never makes a conflict on its own.
    const births = years(other, ["P569"]);
    const deaths = years(other, ["P570"]);
    if (births.length > 0 && Math.min(...births) - first >= ACTIVITY_SLACK_YEARS) {
      conflicts.push(
        `${source} was active by ${first}, before ${other.id} was born (${Math.min(...births)})`,
      );
    }
    if (deaths.length > 0 && last - Math.max(...deaths) >= ACTIVITY_SLACK_YEARS) {
      conflicts.push(
        `${source} was active in ${last}, after ${other.id} died (${Math.max(...deaths)})`,
      );
    }
  };
  check(a, b);
  check(b, a);
  return conflicts;
}

/** Sex or gender (P21) values that read as a conflict when the two items differ. */
const MALE = "Q6581097";
const FEMALE = "Q6581072";

/**
 * Where one person is recorded only as male and the other only as female:
 * namesakes, since two items for one person don't disagree on it. Any other
 * value (trans woman, trans man, non-binary, intersex, …) on either side
 * leaves the pair alone, since a person's items can legitimately record their
 * gender differently. Null unless both are humans.
 */
export function sexConflict(a: Item, b: Item): string | null {
  if (!isHuman(a) || !isHuman(b)) return null;
  const only = (item: Item): string | null => {
    const values = new Set(
      (item.statements.P21 ?? []).filter((v) => v.type === "item").map((v) => v.value),
    );
    return values.size === 1 && (values.has(MALE) || values.has(FEMALE)) ? [...values][0]! : null;
  };
  const sa = only(a);
  const sb = only(b);
  if (!sa || !sb || sa === sb) return null;
  const name = (q: string) => (q === MALE ? "male" : "female");
  return `${a.id} is ${name(sa)} and ${b.id} is ${name(sb)}`;
}

/**
 * A label block at least this big is a common name: on the LLM review
 * batches, namesakes with no occupation in common were almost never one
 * person once five or more people shared the name, while real duplicates
 * with differing occupations mostly had rare names.
 */
export const COMMON_NAME_MIN = 5;

/**
 * Occupations that sit above many specific ones (an "athlete" item is often
 * the bulk-imported copy of a diver or a sprinter), so they agree with any
 * occupation.
 */
const UMBRELLA_OCCUPATIONS = new Set<string>([
  "Q2066131", // athlete
  "Q50995749", // sportsperson
  "Q11513337", // athletics competitor
  "Q483501", // artist
]);

/**
 * Occupations one person's items often split between: an actor recorded as
 * a "film actor" on one item and a "voice actor" on the other, a musician as
 * a singer and a composer. Two occupations in one family agree.
 */
const OCCUPATION_FAMILIES: Record<string, readonly string[]> = {
  acting: ["Q33999", "Q10800557", "Q10798782", "Q2405480", "Q2259451"], // actor, film/TV/voice/stage actor
  music: [
    "Q639669",
    "Q177220",
    "Q488205",
    "Q753110",
    "Q36834",
    "Q855091",
    "Q486748",
    "Q584301",
    "Q1643514",
  ], // musician, singer, singer-songwriter, songwriter, composer, guitarist, pianist, bassist, arranger
  writing: ["Q36180", "Q6625963", "Q49757", "Q28389", "Q214917", "Q482980"], // writer, novelist, poet, screenwriter, playwright, author
  filmmaking: ["Q2526255", "Q3282637", "Q3455803", "Q28389", "Q2059704"], // film director, film producer, director, screenwriter, television director
};
const OCCUPATION_FAMILY = new Map<string, string[]>();
for (const [family, qids] of Object.entries(OCCUPATION_FAMILIES))
  for (const q of qids) OCCUPATION_FAMILY.set(q, [...(OCCUPATION_FAMILY.get(q) ?? []), family]);

/**
 * Where two people both have occupations (P106) and none agree: no value in
 * common, none in a shared family (OCCUPATION_FAMILIES), and no umbrella
 * occupation on either side. Null otherwise, or unless both are humans. On
 * its own it says little, since people change careers; scoreCandidate only
 * counts it for a common name.
 */
export function occupationConflict(a: Item, b: Item): string | null {
  if (!isHuman(a) || !isHuman(b)) return null;
  const occupations = (item: Item) => (item.statements.P106 ?? []).filter((v) => v.type === "item");
  const oa = occupations(a);
  const ob = occupations(b);
  if (oa.length === 0 || ob.length === 0) return null;
  if ([...oa, ...ob].some((v) => UMBRELLA_OCCUPATIONS.has(v.value))) return null;
  const keys = (values: typeof oa) =>
    new Set(values.flatMap((v) => [v.value, ...(OCCUPATION_FAMILY.get(v.value) ?? [])]));
  const kb = keys(ob);
  if ([...keys(oa)].some((k) => kb.has(k))) return null;
  const names = (values: typeof oa) => values.map((v) => v.label ?? v.value).join(", ");
  return `no occupation in common (${names(oa)} / ${names(ob)})`;
}

/**
 * The two English descriptions' makers when they name different ones, with no
 * word in common ("by Aska" / "by Måns Zelmerlöw"). A stub item created from a
 * single article often carries nothing but its type and a description like
 * that, so it's the only place the creator shows. Null when either side names
 * none, or the names share a word ("by Colt Ford with Jake Owen" / "by Colt
 * Ford").
 */
export function differingDescriptionCreators(a: Item, b: Item): [string, string] | null {
  const ca = descriptionCreator(a.descriptions.en);
  const cb = descriptionCreator(b.descriptions.en);
  if (!ca || !cb || [...ca.words].some((w) => cb.words.has(w))) return null;
  return [ca.name, cb.name];
}

/**
 * Life dates that, matched to the day, are strong evidence two people are one:
 * namesakes are common, a shared day of birth or death is not. Year- and
 * month-precision matches get nothing extra (they still count as agreeing
 * statements).
 */
const DAY_MATCH_DATES = [
  { pid: "P569", bonus: 0.2, what: "date of birth" },
  { pid: "P570", bonus: 0.15, what: "date of death" },
] as const;

/** Country properties whose disagreement is a penalty (see scoreCandidate). */
const COUNTRY_PROPS = ["P495", "P27"] as const;
const COUNTRY_PROP_LABELS: Record<(typeof COUNTRY_PROPS)[number], string> = {
  P495: "country of origin",
  P27: "country of citizenship",
};

/**
 * Coordinate locations (P625) whose nearest pair is at least this far apart
 * (in metres) put the two items in different places: a company's Swedish and
 * Brazilian subsidiaries, two namesake castles. Set high because one subject's
 * coordinates can legitimately sit far apart — a river's mouth vs. its source
 * (a real merge in the eval set is 39 km apart), a large region's centroid vs.
 * its capital, a value rounded to a whole degree (≈111 km).
 */
const FAR_COORDINATES_M = 1_000_000;

/**
 * Coordinates this close are one spot: the same building given at different
 * precision, or placed on a different entrance or platform.
 */
const NEAR_COORDINATES_M = 250;

/**
 * Two point places (POINT_PLACE_CLASSES) at least this far apart are two
 * places: on QLever, ~90% of same-name stations, museums and stadiums are
 * 25 km or more apart, and under 10% within 5 km.
 */
const DISTANT_PLACES_M = 5_000;

/** Two point places this far apart (but under DISTANT_PLACES_M) are probably two. */
const SEPARATE_PLACES_M = 1_000;

/** Whether an item is a point place: a museum, station, school or the like (POINT_PLACE_CLASSES). */
const isPointPlace = (item: Item): boolean =>
  (item.statements.P31 ?? []).some((v) => v.type === "item" && POINT_PLACE_CLASSES.has(v.value));

/** State of use (P5817) values meaning the subject is operating now. */
const IN_USE_STATES: ReadonlyMap<string, string> = new Map([
  ["Q55654238", "in use"],
  ["Q55570821", "open to the public"],
  ["Q109551035", "in partial operation"],
  ["Q29415466", "active"],
]);

/**
 * State of use (P5817) values meaning the subject is gone for good. Temporary
 * states (temporarily closed, out of service, under reconstruction) are left
 * out: a building in either can be the same one as an item marked in use.
 */
const GONE_STATES: ReadonlyMap<string, string> = new Map([
  ["Q11639308", "decommissioned"],
  ["Q104664889", "permanently closed"],
  ["Q63065035", "abandoned"],
  ["Q56556915", "demolished or destroyed"],
  ["Q125582222", "abolished"],
  ["Q11486291", "permanently closed school"],
  ["Q56557159", "ruinous"],
  ["Q109607", "ruins"],
  ["Q15893266", "former entity"],
  ["Q29933838", "service retirement"],
]);

/**
 * When one item is in use and the other gone for good (by state of use, P5817),
 * the gone item's state ("decommissioned"), else null. An item listing both
 * kinds (a history with qualifiers) doesn't count either way.
 */
function stateOfUseClash(a: Item, b: Item): string | null {
  const states = (item: Item) => {
    const values = (item.statements.P5817 ?? []).flatMap((v) =>
      v.type === "item" ? [v.value] : [],
    );
    const inUse = values.some((q) => IN_USE_STATES.has(q));
    const gone = values.flatMap((q) => GONE_STATES.get(q) ?? []);
    return { inUse: inUse && gone.length === 0, gone: inUse ? undefined : gone[0] };
  };
  const sa = states(a);
  const sb = states(b);
  if (sa.inUse && sb.gone) return sb.gone;
  if (sb.inUse && sa.gone) return sa.gone;
  return null;
}

/** Date properties compared for the release/founding/birth year gap. */
const YEAR_GAP_PROPS = ["P577", "P571", "P569"] as const;

/**
 * Start of work period: the founding-year equivalent for a band or studio
 * that records it instead of inception. Not for people, whose career starts
 * decades after the birth year the other item may carry.
 */
const WORK_PERIOD_START = "P2031";

/**
 * Same-wiki sitelink clashes (two different, non-redirect pages on one wiki) at
 * or beyond this are treated as near-conclusive that the items are different
 * subjects: independent wiki communities each keep a separate article for
 * them (a TV series and its sequel, each with its own page on enwiki and
 * tawiki). One clash is tolerated — a wiki can carry a duplicated article, or
 * an unbadged redirect — but two wikis agreeing is a pattern, and none of the
 * eval set's real merges has even one. See scoreCandidate.
 */
const MANY_SITELINK_CLASHES = 2;

/** Whether a sitelink site id is a Wikisource (a language's, or multilingual sourceswiki). */
function isWikisource(site: string): boolean {
  const host = sitelinkHost(site);
  return host === "wikisource.org" || (host?.endsWith(".wikisource.org") ?? false);
}

/**
 * Per-subject identifiers where each distinct subject has exactly one page: a
 * specific store or database entry for one game, artist, release, film or person. If
 * two items each carry their *own differing* value for two or more of these,
 * they point at two different store/database pages — near-conclusive that they
 * are different subjects, even if some other id happens to collide (a shared id
 * across differing store pages is far more likely stale/mis-entered than a real
 * match). A single differing id can be a data-entry slip; two or more is a
 * pattern. One-sided ids — present on only one item — never count. (itch.io URL
 * is a `url` datatype, not an ExternalId, so this set is matched by property id
 * rather than value shape.)
 *
 * None of the eval set's real merges differ on any of the non-game ids here;
 * library authority files (VIAF, LoC, GND, ISNI) are left out, since their own
 * duplicate records are common enough to split a real duplicate.
 */
const SUBJECT_PAGE_ID_PROPS = new Set<string>([
  // Video games
  "P1733", // Steam application ID
  "P6337", // PCGamingWiki ID
  "P11688", // MobyGames game ID
  "P1933", // MobyGames game ID (former scheme)
  "P5794", // IGDB game ID
  "P7294", // itch.io URL
  "P5247", // Giant Bomb ID
  "P5494", // GameSpot game ID
  "P7597", // Lutris game ID
  "P12561", // SteamGridDB ID
  "P12570", // IsThereAnyDeal ID
  // Not per-platform catalogues (TheGamesDB, Gaming-History): one game has an
  // entry per platform there, so a real duplicate can carry two different ones.
  // Music. Not MusicBrainz: it's sourced from Wikidata (tagged P31=Q24075706,
  // so the synced mirror set already makes it non-evidence either way).
  "P1953", // Discogs artist ID
  "P1954", // Discogs master ID
  "P1728", // AllMusic artist ID
  "P1729", // AllMusic album ID
  // Anime and manga: one entry per series/season/film, so two items with their
  // own MyAnimeList and AniList entries are two works (a manga and its sequel
  // series, a 1966 anime and its 1986 remake, a film and its follow-up).
  "P4086", // MyAnimeList anime ID
  "P4087", // MyAnimeList manga ID
  "P8729", // AniList anime ID
  "P8731", // AniList manga ID
  // Film/TV and general
  "P345", // IMDb ID
  "P646", // Freebase ID
  // Books: one title/work record per literary work.
  "P1274", // ISFDB title ID
  "P7439", // FantLab work ID
  // People: one page per person. Namesake progamers share a handle, but each
  // has their own Liquipedia, Aligulac and Esports Earnings page.
  "P10918", // Liquipedia ID
  "P10803", // Esports Earnings player ID
  "P11706", // Aligulac player ID
  "P11721", // cybersport.ru player ID
  "P3913", // MobyGames person ID
  "P11227", // AniList staff ID
  "P4084", // MyAnimeList people ID
  // Olympians. Not The-Sports.org: ~3% of its people carry two of its ids, so
  // it keeps duplicate pages of its own.
  "P8286", // Olympedia people ID
  "P5815", // Olympics.com athlete ID
  "P1447", // Sports-Reference.com Olympic athlete ID (archived)
  "P14105", // InterSportStats athlete ID
]);

/** A trailing `--N` disambiguation suffix on a slug id. */
const SLUG_SUFFIX_RE = /--\d+$/;

/**
 * A slug numbered with a single dash, as Sports Reference numbers every
 * same-named player ("mike-williams-8"). The base needs a letter, and the
 * number at most three digits: a disambiguation counter stays small, while a
 * longer number is a serial id ("item-20417") whose neighbours are unrelated.
 */
const NUMBERED_SLUG_RE = /^(.*\p{L}.*)-(\d{1,3})$/u;

/**
 * Whether two external-id values are the same slug told apart only by a
 * number: a `--N` suffix on one or both ("mutant" vs "mutant--1"), or a
 * `-N` on both ("mike-williams-8" vs "mike-williams-11"). A single-dash
 * number is only read when both sides have one: on one side alone it is as
 * likely part of the title ("halo" vs "halo-2" is a sequel, which other rules
 * handle).
 */
function isSlugSuffixSplit(x: Value, y: Value): boolean {
  if (x.type !== "external-id" || y.type !== "external-id" || x.value === y.value) return false;
  if (SLUG_SUFFIX_RE.test(x.value) || SLUG_SUFFIX_RE.test(y.value)) {
    return x.value.replace(SLUG_SUFFIX_RE, "") === y.value.replace(SLUG_SUFFIX_RE, "");
  }
  const mx = NUMBERED_SLUG_RE.exec(x.value);
  const my = NUMBERED_SLUG_RE.exec(y.value);
  return mx !== null && my !== null && mx[1] === my[1] && Number(mx[2]) !== Number(my[2]);
}

const ROMAN_RE = /^m{0,3}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/i;

/** Parse a Roman numeral (i–mmmm range); null if not a well-formed numeral. */
function romanToInt(s: string): number | null {
  const t = s.toLowerCase();
  if (!t || !ROMAN_RE.test(t)) return null;
  const map: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
  let total = 0;
  for (let i = 0; i < t.length; i++) {
    // ROMAN_RE passed, so every character is a numeral in the map.
    const cur = map[t[i]!]!;
    const next = map[t[i + 1] ?? ""] ?? 0;
    total += cur < next ? -cur : cur;
  }
  return total;
}

/**
 * Split a title into its base and a trailing installment number, e.g.
 * "Revenge on the Streets 2" → { base: "revenge on the streets", num: 2 } and
 * "Final Fantasy VII" → { base: "final fantasy", num: 7 }. `num` is null when
 * there's no trailing arabic/Roman number. NFKC folds the Unicode Roman
 * numeral characters ("Ⅱ", U+2161) and fullwidth digits to ASCII first, so
 * "Beneath the Raptor's Wing Ⅰ" vs "… Ⅱ" reads as a sequel pair. An
 * apostrophe-abbreviated year counts too ("World of Tennis '74" → 74), so
 * consecutive annuals and yearbooks read as different entries.
 *
 * A number closing a trailing bracketed group counts too, with the brackets
 * dropped: "Dove... quando... (parte II)" → { base: "dove... quando... parte",
 * num: 2 }. A four-digit year there is left alone — "Doom (2016)" is a
 * Wikipedia-style disambiguator, not an installment. A bracket with no number
 * is a qualifier, and a number just before it counts: "Obras completas:
 * novelas V (Fernán Caballero)" → { base: "obras completas: novelas (fernán
 * caballero)", num: 5 }.
 */
export function installment(label: string): { base: string; num: number | null } {
  const norm = normalize(label.normalize("NFKC"));
  const direct = trailingInstallment(norm);
  if (direct) return direct;
  const bracketed = norm.match(/^(.+?)\s*[([]([^()[\]]+)[)\]]$/);
  if (bracketed) {
    const head = bracketed[1]!;
    const qualifier = bracketed[2]!.trim();
    const inner = trailingInstallment(`${head} ${qualifier}`);
    if (inner) return inner.num < 1000 ? inner : { base: norm, num: null };
    // No number inside: the bracket is a qualifier (an author, a medium), so the
    // number may sit just before it. It stays in the base, so only labels
    // qualified the same way read as one series.
    const before = trailingInstallment(head);
    if (before) return { base: `${before.base} (${qualifier})`, num: before.num };
  }
  return { base: norm, num: null };
}

function trailingInstallment(norm: string): { base: string; num: number } | null {
  const m = norm.match(/^(.+?)[\s:._-]+(?:['‘’]([0-9]{2})|([0-9]{1,4}|[ivxlcdm]+))$/i);
  if (!m) return null;
  const base = m[1]!.trim();
  // One of the two alternatives always matched.
  const tok = (m[2] ?? m[3])!;
  const num = /^[0-9]+$/.test(tok) ? parseInt(tok, 10) : romanToInt(tok);
  if (num === null || base.length === 0) return null;
  return { base, num };
}

function bestLabel(item: Item): string {
  return item.labels.en ?? item.labels.mul ?? Object.values(item.labels)[0] ?? "";
}

/**
 * Every label (and, optionally, alias) string an item carries, across
 * languages, normalized and deduplicated — a well-known item repeats the same
 * name in dozens of languages.
 */
function nameStrings(item: Item, includeAliases: boolean): string[] {
  const out = new Set<string>();
  for (const label of Object.values(item.labels)) if (label) out.add(normalize(label));
  if (includeAliases)
    for (const arr of Object.values(item.aliases))
      for (const alias of arr) if (alias) out.add(normalize(alias));
  return [...out];
}

/**
 * Best string similarity (0–1) between any name of `a` and any name of `b`.
 * With `includeAliases` (the default) it also considers aliases on both sides,
 * so a rename — where the label differs but matches the other item's alias —
 * still reads as a match. With it off, only labels are compared, which lets the
 * caller tell an outright identical label from an alias-only match.
 *
 * Equal to the best `stringSimilarity` over every name pair, computed without
 * trying every pair: items with hundreds of labels and aliases made this
 * all-pairs loop nearly all of the hunt's scoring time. Names are normalized
 * once, an exact match is a set lookup, and a pair is skipped when the length
 * difference alone (a lower bound on the edit distance) rules out beating the
 * best so far.
 */
export function bestNameSimilarity(a: Item, b: Item, includeAliases = true): number {
  const as = nameStrings(a, includeAliases);
  const bs = nameStrings(b, includeAliases);
  if (as.length === 0 || bs.length === 0) return 0;
  const bSet = new Set(bs);
  if (as.some((x) => bSet.has(x))) return 1;
  let best = 0;
  for (const x of as) {
    for (const y of bs) {
      const max = Math.max(x.length, y.length);
      if (1 - Math.abs(x.length - y.length) / max <= best) continue;
      best = Math.max(best, 1 - levenshtein(x, y) / max);
    }
  }
  return best;
}

/**
 * True when two titles are different entries in the same series (a sequel), not
 * duplicates — same base, but different (or present-vs-absent) installment
 * numbers, e.g. "X" vs "X 2" or "X II" vs "X III".
 */
export function isSeriesSequelPair(a: Item, b: Item): boolean {
  const ia = installment(bestLabel(a));
  const ib = installment(bestLabel(b));
  if (!ia.base || ia.base !== ib.base) return false;
  if (ia.num === null && ib.num === null) return false;
  return ia.num !== ib.num;
}

const PLUS_SUFFIX_RE = /(?:\s*\+|\s+plus)$/u;

/**
 * True when one title is the other with a "Plus" / "+" suffix: "maimai DX
 * BUDDiES" vs "… BUDDiES PLUS", "Cave Story" vs "Cave Story+". That suffix
 * names an updated re-release (an arcade revision, an enhanced port), which
 * Wikidata models as its own item; it shares the developer, series and genre,
 * so it otherwise reads like a sequel without a number. "X Plus" and "X+" are
 * the same title.
 */
export function isPlusEditionPair(a: Item, b: Item): boolean {
  const na = normalize(bestLabel(a).normalize("NFKC"));
  const nb = normalize(bestLabel(b).normalize("NFKC"));
  const pa = PLUS_SUFFIX_RE.test(na);
  const pb = PLUS_SUFFIX_RE.test(nb);
  if (pa === pb) return false;
  const base = (s: string) => s.replace(PLUS_SUFFIX_RE, "").trim();
  return base(na) !== "" && base(na) === base(nb);
}

/** Division words that number the parts of a set, folded to one spelling each. */
const DIVISION_WORDS: Record<string, string> = {
  volume: "volume",
  vol: "volume",
  tome: "volume",
  tomo: "volume",
  band: "volume",
  bd: "volume",
  part: "part",
  pt: "part",
  teil: "part",
  book: "book",
  issue: "issue",
  season: "season",
  episode: "episode",
  chapter: "chapter",
};
const DIVISION_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(${Object.keys(DIVISION_WORDS).join("|")})\\.?\\s*(\\d{1,4}|[IVXLC]+)(?![\\p{L}\\p{N}])`,
  "giu",
);

/**
 * The numbered divisions a title names anywhere in it, e.g. "Walter Benjamin:
 * Selected Writings, Volume 2: Part 1: 1927-1930" → volume {2}, part {1}.
 * Abbreviations fold together ("Vol. 3" is volume 3). Roman numerals must be
 * uppercase ("Volume IV"), so a word like "mix" after "Book" isn't read as one.
 */
export function titleDivisions(label: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const m of label.normalize("NFKC").matchAll(DIVISION_RE)) {
    // DIVISION_RE is built from DIVISION_WORDS' keys, so the word is one of them.
    const word = DIVISION_WORDS[m[1]!.toLowerCase()]!;
    const tok = m[2]!;
    const num = /^\d+$/.test(tok)
      ? parseInt(tok, 10)
      : tok === tok.toUpperCase()
        ? romanToInt(tok)
        : null;
    if (num === null) continue;
    if (!out.has(word)) out.set(word, new Set());
    out.get(word)!.add(num);
  }
  return out;
}

/**
 * True when the two labels number the same division differently — "The
 * Letters of Henry James, Volume I: 1843-1875" vs "…, Volume IV: 1895-1916".
 * Volumes of one set share a title, publisher, authors and often a scan of the
 * whole set, so they otherwise read as a near-perfect match. Unlike
 * `isSeriesSequelPair` the number may sit anywhere in the label. A division
 * named on only one side says nothing (one item may just be labelled more
 * fully).
 */
export function isDifferentVolumePair(a: Item, b: Item): boolean {
  const da = titleDivisions(bestLabel(a));
  const db = titleDivisions(bestLabel(b));
  for (const [word, na] of da) {
    const nb = db.get(word);
    if (nb && ![...na].some((n) => nb.has(n))) return true;
  }
  return false;
}

/**
 * True when both labels carry a span of years (two or more years, "1843-1875",
 * "March 1787-December 1789") and the spans don't overlap: two volumes of
 * letters, diaries or collected writings covering different periods. Spans
 * that merely differ ("1913-1926" vs "1913-1927") could be one item's typo, so
 * they don't count.
 */
export function isDisjointYearRangePair(a: Item, b: Item): boolean {
  const span = (item: Item): [number, number] | null => {
    const years = [...titleYears(bestLabel(item))].map(Number);
    return years.length >= 2 ? [Math.min(...years), Math.max(...years)] : null;
  };
  const sa = span(a);
  const sb = span(b);
  return !!sa && !!sb && (sa[1] < sb[0] || sb[1] < sa[0]);
}

/** Wikidata "different from" — an explicit statement that two items are distinct. */
export const DIFFERENT_FROM = "P1889";

/** Wikidata "criterion used" — the qualifier saying why a `different from` holds. */
export const CRITERION_USED = "P1013";

/**
 * True when either item carries a `different from` (P1889) statement pointing at
 * the other. Editors add this precisely to stop two look-alike items being
 * confused or merged, so it is authoritative: a declared-different pair is never
 * a duplicate, whatever the other signals say.
 */
export function isDeclaredDifferent(a: Item, b: Item): boolean {
  const points = (from: Item, toId: string) =>
    (from.statements[DIFFERENT_FROM] ?? []).some((v) => v.type === "item" && v.value === toId);
  return points(a, b.id) || points(b, a.id);
}

/** Wikidata "permanent duplicated item" — a known duplicate that can't be merged. */
export const PERMANENT_DUPLICATE = "P2959";

/**
 * True when the pair is marked as permanent duplicates (P2959): either item
 * names the other, or both name the same third item (A → C and B → C make all
 * three permanent duplicates of one another). Editors add it where a wiki keeps
 * a separate page for each (so the sitelinks can never live on one item), and
 * it says outright that the pair must stay separate. Like P1889, it is
 * authoritative.
 */
export function isPermanentDuplicatePair(a: Item, b: Item): boolean {
  const targets = (item: Item) =>
    new Set(
      (item.statements[PERMANENT_DUPLICATE] ?? [])
        .filter((v) => v.type === "item")
        .map((v) => v.value),
    );
  const ta = targets(a);
  const tb = targets(b);
  return ta.has(b.id) || tb.has(a.id) || [...ta].some((q) => tb.has(q));
}

/** Wikidata "edition or translation of" — an edition item naming its work. */
export const EDITION_OF = "P629";
/** Wikidata "has edition or translation" — the inverse, a work naming its editions. */
export const HAS_EDITION = "P747";
/** Wikidata "reissue of" — a re-release (e.g. an album reissue) naming the original. */
export const REISSUE_OF = "P9237";
/** Wikidata "recording or performance of" — a recording naming the composition. */
export const RECORDING_OF = "P2550";

/**
 * True when the pair is explicitly linked as a work and one of its editions:
 * either item's "edition or translation of" (P629), "has edition or
 * translation" (P747), "reissue of" (P9237) or "recording or performance of"
 * (P2550) names the other. An edition is modelled as its own item
 * on purpose (a regional release, a translation, a remaster's disc), so two
 * such items share a title, date and creator by design — yet the link is an
 * editor stating they are distinct. Like P1889, it is authoritative.
 */
export function isWorkEditionPair(a: Item, b: Item): boolean {
  const points = (from: Item, toId: string) =>
    [EDITION_OF, HAS_EDITION, REISSUE_OF, RECORDING_OF].some((pid) =>
      (from.statements[pid] ?? []).some((v) => v.type === "item" && v.value === toId),
    );
  return points(a, b.id) || points(b, a.id);
}

/** Wikidata "has part(s)" — a whole naming its parts. */
export const HAS_PART = "P527";
/** Wikidata "part of" — the inverse, a part naming its whole. */
export const PART_OF = "P361";

/**
 * True when the pair is explicitly linked as a whole and one of its parts:
 * either item's "has part(s)" (P527) or "part of" (P361) names the other — e.g.
 * an album and a same-titled track on it. Nothing is part of itself, so like
 * P629/P747 the link is an editor stating the two are distinct.
 */
export function isPartWholePair(a: Item, b: Item): boolean {
  const points = (from: Item, toId: string) =>
    [HAS_PART, PART_OF].some((pid) =>
      (from.statements[pid] ?? []).some((v) => v.type === "item" && v.value === toId),
    );
  return points(a, b.id) || points(b, a.id);
}

/** Wikidata "follows" — the previous item in a sequence (the prior game in a series). */
export const FOLLOWS = "P155";
/** Wikidata "followed by" — the next item in a sequence. */
export const FOLLOWED_BY = "P156";

/**
 * True when the pair is explicitly linked as consecutive entries: either item's
 * "follows" (P155) or "followed by" (P156) names the other — e.g. two routes of
 * one visual novel released as separate games. Nothing comes before or after
 * itself, so like P527/P361 the link is an editor stating the two are distinct.
 */
export function isSequencedPair(a: Item, b: Item): boolean {
  const points = (from: Item, toId: string) =>
    [FOLLOWS, FOLLOWED_BY].some((pid) =>
      (from.statements[pid] ?? []).some((v) => v.type === "item" && v.value === toId),
    );
  return points(a, b.id) || points(b, a.id);
}

/** Wikidata "based on" — the work this one is derived from (an adaptation, arrangement, remake). */
export const BASED_ON = "P144";
/** Wikidata "derivative work" — the inverse, a work naming what was derived from it. */
export const DERIVATIVE_WORK = "P4969";

/**
 * True when one item is declared derived from the other: either item's "based
 * on" (P144) or "derivative work" (P4969) names the other — e.g. a keyboard
 * piece and the prelude arranged from it, or a game and its remake. They share
 * a title and creator, but nothing is based on itself, so like P155/P156 the
 * link is an editor stating the two are distinct.
 */
export function isDerivativePair(a: Item, b: Item): boolean {
  const points = (from: Item, toId: string) =>
    [BASED_ON, DERIVATIVE_WORK].some((pid) =>
      (from.statements[pid] ?? []).some((v) => v.type === "item" && v.value === toId),
    );
  return points(a, b.id) || points(b, a.id);
}

/** Wikidata "published in" — the larger work (collection, anthology, periodical) carrying this one. */
export const PUBLISHED_IN = "P1433";

/**
 * True when one item is declared published in the other: either item's
 * "published in" (P1433) names the other — e.g. a short story and the
 * same-titled collection it appears in. They share a title, author and often
 * a catalogue id, but nothing is published in itself, so like P527/P361 the
 * link is an editor stating the two are distinct.
 */
export function isPublishedInPair(a: Item, b: Item): boolean {
  const points = (from: Item, toId: string) =>
    (from.statements[PUBLISHED_IN] ?? []).some((v) => v.type === "item" && v.value === toId);
  return points(a, b.id) || points(b, a.id);
}

/** Wikidata "collection" — the museum/library/archive holding an object. */
export const COLLECTION = "P195";
/** Wikidata "inventory number" — the holding collection's accession number. */
export const INVENTORY_NUMBER = "P217";

/**
 * True when both items sit in a shared collection (P195) under different
 * inventory numbers (P217): one collection gives each physical object its own
 * number, so these are two objects — typically sibling leaves of one bound
 * volume or album ("Voyage en Italie en 1822", 1966.218.a … .z), which share
 * a title, creator, date and parent and so otherwise read as a near-perfect
 * match. Numbers are compared ignoring case and punctuation, and any shared
 * number (an item may also carry an old one) means no split.
 */
export function isCollectionSiblingPair(a: Item, b: Item): boolean {
  const collections = (item: Item) =>
    (item.statements[COLLECTION] ?? []).filter((v) => v.type === "item").map((v) => v.value);
  const ca = collections(a);
  if (!collections(b).some((c) => ca.includes(c))) return false;
  const numbers = (item: Item) =>
    (item.statements[INVENTORY_NUMBER] ?? [])
      .filter((v) => v.type === "string" || v.type === "external-id")
      .map((v) => v.value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""))
      .filter((n) => n !== "");
  const na = numbers(a);
  const nb = numbers(b);
  return na.length > 0 && nb.length > 0 && !na.some((n) => nb.includes(n));
}

/** Wikidata "tonality" — the key a musical work is in. */
export const TONALITY = "P826";
/** Wikidata "catalog code" — a work's number in a catalogue (BWV, K., Hob., …). */
export const CATALOG_CODE = "P528";

/**
 * True when both items state a tonality (P826) and share none: a composition
 * has one key, so "Sonata No. 5 in A major" and "No. 6 in B-flat major" are
 * two works. Sibling pieces of one published set (a composer's Op. 20 sonatas)
 * otherwise share a composer, instrumentation, near-identical names and the
 * set's one IMSLP page, and so read as a near-perfect match.
 */
export function isDifferentKeyPair(a: Item, b: Item): boolean {
  const keys = (item: Item) =>
    (item.statements[TONALITY] ?? []).filter((v) => v.type === "item").map((v) => v.value);
  const ka = keys(a);
  const kb = keys(b);
  return ka.length > 0 && kb.length > 0 && !ka.some((k) => kb.includes(k));
}

/**
 * True when both items carry a catalog code (P528) from the same catalogue —
 * judged by the code's letter prefix, "YB 26" vs "YB 25", "BWV 1007" vs "BWV
 * 1008" — with no code in common: a catalogue numbers each work once, so these
 * are two works. Codes are compared ignoring case and punctuation. Prefix-less
 * codes are skipped (a bare "25" names no catalogue), and so are opus numbers,
 * which publishers assigned independently (one set is Preston op. 19 and
 * Hummel op. 20), so two opus numbers can name one work.
 *
 * Only created works count — both items need a composer (P86), author (P50) or
 * creator (P170). Astronomical catalogues give one star several same-catalogue
 * codes (components "WDS J07523-2938A" vs "…AB"), so there a differing code
 * says nothing.
 */
export function isCatalogSiblingPair(a: Item, b: Item): boolean {
  const isWork = (item: Item) => ["P86", "P50", "P170"].some((pid) => item.statements[pid]?.length);
  if (!isWork(a) || !isWork(b)) return false;
  const codes = (item: Item) =>
    (item.statements[CATALOG_CODE] ?? [])
      .filter((v) => v.type === "string" || v.type === "external-id")
      .map((v) => v.value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""))
      .filter((c) => c !== "");
  const ca = codes(a);
  const cb = codes(b);
  if (ca.some((c) => cb.includes(c))) return false;
  const prefix = (c: string) => /^\p{L}+/u.exec(c)?.[0] ?? "";
  const catalogues = (cs: string[]) =>
    new Set(cs.map(prefix).filter((p) => p !== "" && p !== "op" && p !== "opus"));
  const pa = catalogues(ca);
  return [...catalogues(cb)].some((p) => pa.has(p));
}

/** Wikidata "conflation" — an item knowingly covering several distinct subjects. */
export const CONFLATION = "Q14946528";

/**
 * True when either item is an instance of (P31) conflation (Q14946528): an item
 * already known to lump several subjects together (e.g. an anime and its manga
 * in one item). Merging another item into it would only deepen the mess — the
 * conflation needs splitting, not growing — so such an item never pairs.
 */
export function isConflationPair(a: Item, b: Item): boolean {
  const conflated = (item: Item) =>
    (item.statements.P31 ?? []).some((v) => v.type === "item" && v.value === CONFLATION);
  return conflated(a) || conflated(b);
}

/**
 * Four-digit years (1000–2099) in a page title, e.g. 1996 from "忠臣蔵
 * (1996年のテレビドラマ)" or "Doom (2016 video game)". NFKC first so full-width
 * digits (２００４) count too.
 */
export function titleYears(title: string): Set<string> {
  return new Set(title.normalize("NFKC").match(/(?<!\d)(?:1\d|20)\d\d(?!\d)/g) ?? []);
}

/**
 * Wikis where the two items link *different* pages whose titles each carry a
 * year, with no year in common — the wiki disambiguating two subjects by year
 * ("… (1996年のテレビドラマ)" vs "… (2004年のテレビドラマ)"). A redirect on
 * either side is excluded: a page renamed to a corrected year leaves exactly
 * that shape behind for a genuine duplicate.
 */
export function yearDisambiguatedWikis(a: Item, b: Item): string[] {
  return Object.keys(a.sitelinks).filter((wiki) => {
    const ta = a.sitelinks[wiki];
    const tb = b.sitelinks[wiki];
    if (!ta || !tb || ta === tb || isRedirectSitelink(a, wiki) || isRedirectSitelink(b, wiki))
      return false;
    const ya = titleYears(ta);
    const yb = titleYears(tb);
    return ya.size > 0 && yb.size > 0 && ![...ya].some((y) => yb.has(y));
  });
}

/**
 * A page title split into its base and trailing parenthetical disambiguator:
 * "The Crucible (Motorpsycho album)" → "The Crucible" + "Motorpsycho album".
 * A title without one has a null qualifier.
 */
export function splitDisambiguator(title: string): { base: string; qualifier: string | null } {
  const m = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(title);
  return m ? { base: m[1]!, qualifier: m[2]! } : { base: title, qualifier: null };
}

/**
 * Words that say what *kind* of subject a disambiguator names, or where it is
 * from, rather than which one: "(1944 film)" and "(1918 film)", or "(British
 * band)" and "(Australian band)", share a word but are namesakes the wikis are
 * telling apart. Only capitalized words are considered at all (see
 * qualifierNames), so this mostly lists what English capitalizes (demonyms)
 * and German capitalizes (every noun). Lowercase.
 */
const GENERIC_QUALIFIER_WORDS = new Set<string>([
  // English
  "the",
  "and",
  "album",
  "band",
  "film",
  "game",
  "song",
  "single",
  "series",
  "novel",
  "book",
  "video",
  "computer",
  "tv",
  "television",
  "ep",
  "soundtrack",
  "musical",
  "play",
  "opera",
  "manga",
  "anime",
  "comics",
  "comic",
  "character",
  "group",
  "magazine",
  "newspaper",
  "company",
  "ship",
  "software",
  "station",
  "river",
  "american",
  "british",
  "english",
  "scottish",
  "welsh",
  "irish",
  "australian",
  "canadian",
  "japanese",
  "korean",
  "chinese",
  "german",
  "french",
  "italian",
  "spanish",
  "swedish",
  "dutch",
  "russian",
  "polish",
  "brazilian",
  "mexican",
  "indian",
  "new",
  "zealand",
  "us",
  "uk",
  // German
  "der",
  "die",
  "das",
  "computerspiel",
  "videospiel",
  "spiel",
  "lied",
  "roman",
  "fernsehserie",
  "zeitschrift",
  "zeitung",
  "unternehmen",
  "schiff",
  "musikgruppe",
  "sänger",
  "sängerin",
  "schauspieler",
  "schauspielerin",
  "begriffsklärung",
]);

/**
 * The distinctive names in a title's disambiguator: capitalized words (a
 * proper noun — an artist, a place, a franchise) that aren't generic type or
 * nationality words. Years and other numbers never count: the year-gap rules
 * judge dates, and two namesakes often share one.
 */
function qualifierNames(qualifier: string): Set<string> {
  const out = new Set<string>();
  for (const word of qualifier.split(/[^\p{L}\p{N}]+/u)) {
    if (word.length < 3 || !/^\p{Lu}/u.test(word)) continue;
    const lower = word.toLowerCase();
    if (!GENERIC_QUALIFIER_WORDS.has(lower)) out.add(lower);
  }
  return out;
}

/**
 * Whether two disambiguators' names (see qualifierNames) name different
 * things: both have some, and neither's are all among the other's. A shared
 * word alone doesn't make them one name ("United States" / "United Kingdom"),
 * but a subset does ("Herb Abrams" / "Abrams").
 */
function differentNames(x: Set<string>, y: Set<string>): boolean {
  const within = (p: Set<string>, q: Set<string>) => [...p].every((n) => q.has(n));
  return x.size > 0 && y.size > 0 && !within(x, y) && !within(y, x);
}

/**
 * A name the two items' page titles agree on in their disambiguators, under
 * the same base title: enwiki's "The Crucible (Motorpsycho album)" and itwiki's
 * "The Crucible (Motorpsycho)" both say *which* The Crucible — Motorpsycho's.
 * Two wikis independently qualifying a title by the same artist, author or
 * place is the shape of one subject. Generic qualifiers ("(film)", "(American
 * band)") and years don't count (see qualifierNames). Returns the shared name
 * and the two titles that show it, or null.
 */
export function sharedTitleQualifier(
  a: Item,
  b: Item,
): { name: string; titleA: string; titleB: string } | null {
  const qb = qualifiedTitles(b);
  for (const x of qualifiedTitles(a)) {
    for (const y of qb) {
      if (x.base !== y.base || x.title === y.title) continue;
      const name = [...x.names].find((n) => y.names.has(n));
      if (name) return { name, titleA: x.title, titleB: y.title };
    }
  }
  return null;
}

/** An item's disambiguated sitelink titles, with the normalized base and qualifier names. */
function qualifiedTitles(
  item: Item,
): { wiki: string; title: string; base: string; names: Set<string> }[] {
  return Object.entries(item.sitelinks).flatMap(([wiki, title]) => {
    const { base, qualifier } = splitDisambiguator(title);
    return qualifier === null
      ? []
      : [{ wiki, title, base: normalize(base), names: qualifierNames(qualifier) }];
  });
}

/**
 * Wikis where the two items link *different* pages with the same base title,
 * each disambiguated by a different name (see differentNames): ptwiki's "Universal
 * Wrestling Federation (Herb Abrams)" and "… (Bill Watts)", or "Tonight,
 * Tonight, Tonight (Genesis)" and "… (Beat Crusaders)". The wiki is keeping
 * two subjects apart by who or where they belong to. Like
 * yearDisambiguatedWikis it only looks within one wiki, since another
 * language may translate the name ("(Vlaanderen)" / "(Flandre)"), and
 * skips redirects, which a rename leaves behind.
 */
export function nameDisambiguatedWikis(a: Item, b: Item): string[] {
  const qb = new Map(qualifiedTitles(b).map((t) => [t.wiki, t]));
  return qualifiedTitles(a)
    .filter((x) => {
      const y = qb.get(x.wiki);
      return (
        y !== undefined &&
        x.title !== y.title &&
        x.base === y.base &&
        differentNames(x.names, y.names) &&
        !isRedirectSitelink(a, x.wiki) &&
        !isRedirectSitelink(b, x.wiki)
      );
    })
    .map((x) => x.wiki);
}

/**
 * Languages where the two items' labels share a base name but are qualified by
 * different names: "Biocartis (Belgium)" and "Biocartis (Switzerland)", the
 * per-country records GRID/ROR split one company into. Label normalization
 * drops the parenthetical, so without this the pair reads as an identical
 * label. Same rules as nameDisambiguatedWikis: both labels qualified by
 * different names (see differentNames), compared within one language.
 * Returns the first such pair of labels, or null.
 */
export function nameDisambiguatedLabels(
  a: Item,
  b: Item,
): { labelA: string; labelB: string } | null {
  for (const [lang, la] of Object.entries(a.labels)) {
    const lb = b.labels[lang];
    if (!lb || la === lb) continue;
    const x = splitDisambiguator(la);
    const y = splitDisambiguator(lb);
    if (x.qualifier === null || y.qualifier === null) continue;
    if (normalize(x.base) !== normalize(y.base)) continue;
    if (!differentNames(qualifierNames(x.qualifier), qualifierNames(y.qualifier))) continue;
    return { labelA: la, labelB: lb };
  }
  return null;
}

/**
 * Property ids on which either item has a statement whose value *is* the other
 * item — e.g. a game's "part of the series" (P179) naming the series it is being
 * compared against, or "based on" / "followed by" pointing across the pair. An
 * item doesn't reference itself, so any such link means the two are related but
 * distinct subjects. (P1889, P2959, P629/P747/P9237/P2550, P527/P361, P155/P156,
 * P144/P4969 and P1433 are excluded: they are handled, more strongly, by
 * isDeclaredDifferent, isPermanentDuplicatePair, isWorkEditionPair, isPartWholePair,
 * isSequencedPair, isDerivativePair and isPublishedInPair.)
 */
export function crossReferenceProps(a: Item, b: Item): Set<string> {
  const out = new Set<string>();
  const collect = (from: Item, toId: string) => {
    for (const [pid, values] of Object.entries(from.statements)) {
      if (
        pid === DIFFERENT_FROM ||
        pid === PERMANENT_DUPLICATE ||
        pid === EDITION_OF ||
        pid === HAS_EDITION ||
        pid === REISSUE_OF ||
        pid === RECORDING_OF ||
        pid === HAS_PART ||
        pid === PART_OF ||
        pid === FOLLOWS ||
        pid === FOLLOWED_BY ||
        pid === BASED_ON ||
        pid === DERIVATIVE_WORK ||
        pid === PUBLISHED_IN
      )
        continue;
      if (values.some((v) => v.type === "item" && v.value === toId)) out.add(pid);
    }
  };
  collect(a, b.id);
  collect(b, a.id);
  return out;
}

/**
 * Wikidata "identifier shared with" — a qualifier on an external-identifier
 * statement naming other items the same id value also covers.
 */
export const IDENTIFIER_SHARED_WITH = "P4070";

/**
 * Property ids on which either item carries a value that is declared — via the
 * "identifier shared with" (P4070) qualifier — to be shared with the *other*
 * item of the pair. An editor adds that qualifier precisely because one id
 * (e.g. a MusicBrainz release group covering a game and its re-release)
 * legitimately spans several distinct items, so the two items agreeing on it
 * says nothing about whether they are the same subject. Like a Wikidata-
 * mirroring id, such a property is excluded as evidence in either direction.
 * A qualifier pointing at some *third* item does not count: the id is only
 * known to be non-unique with respect to that item, not this pair.
 */
export function sharedIdentifierProps(a: Item, b: Item): Set<string> {
  const out = new Set<string>();
  const collect = (from: Item, otherId: string) => {
    for (const [pid, values] of Object.entries(from.statements)) {
      if (values.some((v) => v.sharedWith?.includes(otherId))) out.add(pid);
    }
  };
  collect(a, b.id);
  collect(b, a.id);
  return out;
}

/**
 * How many statements differ outright between the two items (the comparison's
 * "distinct" statement rows), leaving out properties that are evidence in
 * neither direction: ids that mirror Wikidata (the hardcoded floor, plus
 * `isMirroredIdProp` for the synced set), ids declared shared between the pair
 * (P4070), and library classifications. The evidence ledger mentions the count
 * when it has no signal against the pair. `places` is ScoreOptions.placeContainment.
 */
export function countDistinctStatements(
  a: Item,
  b: Item,
  isMirroredIdProp?: (pid: string) => boolean,
  places?: PlaceContainment,
): number {
  const shared = sharedIdentifierProps(a, b);
  return buildRows(a, b, {}, {}, places).filter(
    (r) =>
      r.kind === "statement" &&
      r.status === "distinct" &&
      !isUncomparedRow(r) &&
      !MIRRORED_ID_PROPS.has(r.key) &&
      !(isMirroredIdProp?.(r.key) ?? false) &&
      !CLASSIFICATION_PROPS.has(r.key) &&
      !shared.has(r.key),
  ).length;
}

export interface CandidateScore {
  /** 0–1 likelihood the two items are the same subject and should be merged. */
  confidence: number;
  /** Human-readable signals that fed the score. */
  reasons: string[];
  /** Whether a real wbmergeitems call would hit a conflict (description / same-wiki sitelink). */
  hasBlocker: boolean;
}

/**
 * Heuristic duplicate-confidence score for a pair of items, built on top of
 * buildRows. Combines a handful of signals — shared external identifiers, same
 * vs. different `instance of` (P31), name similarity/distinctness (labels and
 * aliases, so renames still match), and how much of the shared statements agree
 * — into a 0–1 score. Concrete disagreement subtracts too: a differing release
 * year, developer, or publisher (unless a shared strong per-subject id vouches for
 * the pair — except a *large* publication-year gap, which overrides even that).
 * A near-certain (≈1.0) score is *reserved*: it takes a very similar name plus
 * strong corroboration — two or more shared external ids, or an id plus agreeing
 * discriminative properties — and minimal differences. A lone shared id with a
 * matching name is strong but not conclusive and is capped below 1.0; any
 * concrete difference (differing developer/publisher, a year gap, or a single
 * conflicting per-subject id like two different Steam pages) caps it further.
 * Two strong negatives can effectively disqualify a pair: clearly-different
 * names, and many external identifiers that are present on both items yet all
 * differ. More narrowly, two or more differing *per-subject* identifiers (Steam,
 * PCGamingWiki, MobyGames, IGDB, itch.io, Giant Bomb, MyAnimeList, AniList) point at distinct
 * store/database pages and cap the score hard, overriding even a shared id.
 * Identifiers that mirror Wikidata itself (vglist, GamerProfiles) are
 * ignored as evidence in either direction, as is any identifier one item
 * declares "shared with" (P4070) the other — Wikidata's own way of saying one
 * id covers both items. Two people whose native-script names (P1559, and a
 * Japanese or Korean citizen's ja/ko label) differ once spacing and variant
 * kanji are folded are penalized as likely namesakes. Blockers (conflicting descriptions or same-wiki
 * sitelinks) are surfaced via `hasBlocker` but do not by themselves sink the
 * score: real duplicates routinely have conflicting descriptions.
 */
export interface ScoreOptions {
  /**
   * Predicate for whether a property id is a genuine external *identifier*
   * (Wikidata datatype = ExternalId). Value-shape classification can't tell a
   * real id from a bare-literal non-id like `review score` (P444) or a rating,
   * whose values ("71/100") collide across unrelated games. When supplied, only
   * matching properties count toward the shared-identifier signal. When omitted
   * (e.g. properties aren't synced yet), every external-id-shaped value counts,
   * as before.
   */
  isIdentifierProp?: (pid: string) => boolean;
  /**
   * Predicate for whether a property mirrors Wikidata — an authority-control id
   * whose service sources its ids *from* Wikidata (P31 = Q24075706: vglist,
   * VNDB, MusicBrainz, …). Such ids are minted per Wikidata item, so a shared
   * value is circular and a differing value is not evidence of distinct
   * subjects: they count neither for a match nor against one. Unioned with the
   * hardcoded MIRRORED_ID_PROPS (which also covers services Wikidata hasn't
   * tagged, e.g. GamerProfiles). Supplied by the hunt from the synced
   * `properties.mirrors_wikidata`; omitted before the first property sync.
   */
  isMirroredIdProp?: (pid: string) => boolean;
  /**
   * Predicate for whether a property's subject type constraints rule the item
   * out, such as a BVMC *person* ID (P2799) copied from the author onto a
   * literary work. When they rule out both items, the id is a misplaced copy
   * rather than evidence about either, and counts neither for a match nor
   * against one. Built by the hunt from the synced constraints and class
   * ancestors (makeInapplicableIdCheck in subject-types.ts), which fails open
   * on anything not synced yet; omitted before the first sync.
   */
  isInapplicableId?: (pid: string, item: Item) => boolean;
  /**
   * Whether one place lies inside another along P131+ (src/lib/places.ts),
   * so a place property given as Akasaka on one item and Tokyo on the other
   * agrees instead of differing; a city inside the other's country is
   * neither agreement nor disagreement (Row.broad). Built by the hunt from
   * the synced `place_ancestors`; omitted before the first sync, when places
   * compare by QID alone.
   */
  placeContainment?: PlaceContainment;
  /**
   * How many items in the mirror share this pair's label block (the same
   * blocking key and primary type) when both items are in it, or undefined
   * when they aren't or the caller doesn't know. A name held by many people
   * is weak evidence, so the hunt passes it to weigh an occupation conflict
   * (see COMMON_NAME_MIN).
   */
  labelBlockSize?: number;
  /**
   * Filled in with every hard cap and the confidence ceiling that lowered the
   * score, and the score each one found, so an audit can tell which rule
   * dropped a pair (the reasons alone don't say what it would have scored).
   */
  trace?: ScoreTrace;
}

/** The rules that pulled a pair's score down, in the order they applied (see ScoreOptions.trace). */
export interface ScoreTrace {
  /** Hard caps (and the zeroing rules) that lowered the score: the rule and the score before it. */
  caps: { rule: string; before: number }[];
  /** The confidence ceiling, when it lowered the score. */
  ceiling?: { limit: number; before: number };
}

export function scoreCandidate(a: Item, b: Item, opts: ScoreOptions = {}): CandidateScore {
  const rows = buildRows(a, b, {}, {}, opts.placeContainment);
  const reasons: string[] = [];
  let score = 0;
  const trace = opts.trace;
  /** Hold the score at or below `limit`, noting the rule in the trace when it bites. */
  const cap = (rule: string, limit: number): void => {
    if (trace && score > limit) trace.caps.push({ rule, before: score });
    score = Math.min(score, limit);
  };

  // Shared external identifiers are the strongest single signal — but only
  // genuine per-subject identifiers. Restrict to real ExternalId properties when
  // we can (opts.isIdentifierProp), which drops non-id lookalikes like review
  // scores, then further split out account/franchise ids (WEAK_ID_PROPS) that a
  // game shares with its whole series.
  const isId = opts.isIdentifierProp;
  // A property mirrors Wikidata if it's in the hardcoded floor OR the synced set
  // (P31 = Q24075706) says so. Such ids are excluded as evidence in both
  // directions — neither a shared value nor a differing one means anything.
  const isMirrored = (pid: string): boolean =>
    MIRRORED_ID_PROPS.has(pid) || (opts.isMirroredIdProp?.(pid) ?? false);
  // An id either item declares shared with the other (the P4070 qualifier) is
  // likewise non-evidence: the editor is telling us one id covers both items.
  const sharedWithOther = sharedIdentifierProps(a, b);
  // So is an id whose subject type constraint fits neither item's class.
  const inapplicable = opts.isInapplicableId;
  const isInapplicable = (pid: string): boolean =>
    inapplicable !== undefined && inapplicable(pid, a) && inapplicable(pid, b);
  const isNonEvidence = (pid: string): boolean =>
    isMirrored(pid) ||
    CLASSIFICATION_PROPS.has(pid) ||
    sharedWithOther.has(pid) ||
    isInapplicable(pid);
  // Disagreement is judged more broadly: an id misplaced under a property meant
  // for another kind of subject (a recording's ISRC on a musical work) still
  // names one distinct thing per item, so two different values — two
  // recordings, two authors — still tell the items apart. Only ids that are
  // circular or declared shared are ignored as evidence against.
  const isNonEvidenceAgainst = (pid: string): boolean =>
    isMirrored(pid) || CLASSIFICATION_PROPS.has(pid) || sharedWithOther.has(pid);
  const sharedExtIds = rows.filter(
    (r) =>
      r.kind === "statement" &&
      r.status === "identical" &&
      r.a.some((v) => v.type === "external-id") &&
      !isNonEvidence(r.key) &&
      (isId ? isId(r.key) : true),
  );
  // An id whose value carries a `#section` anchor names one section of a page
  // (a studio wiki's "Members" list, say), which several subjects can share:
  // two colleagues both pointing at `Trioskaz#Members` aren't one person.
  const isSectionId = (r: Row): boolean =>
    r.a.every((v) => v.type !== "external-id" || v.value.includes("#"));
  const isWeakId = (r: Row): boolean =>
    WEAK_ID_PROPS.has(r.key) || CONFLATED_AGGREGATOR_ID_PROPS.has(r.key) || isSectionId(r);
  const strongIds = sharedExtIds.filter((r) => !isWeakId(r));
  const weakIds = sharedExtIds.filter((r) => isWeakId(r));
  if (strongIds.length > 0) {
    score += 0.6;
    reasons.push(`shares external identifier: ${strongIds.map((r) => r.key).join(", ")}`);
  } else if (weakIds.length > 0) {
    score += 0.1;
    const pids = weakIds.map((r) => r.key).join(", ");
    reasons.push(
      weakIds.every((r) => CONFLATED_AGGREGATOR_ID_PROPS.has(r.key))
        ? `shares an often-conflated aggregator identifier: ${pids}`
        : weakIds.every(isSectionId)
          ? `shares an identifier naming a page section: ${pids}`
          : `shares account/social identifier: ${pids}`,
    );
  }
  // Explain the ids we deliberately ignored: a value the pair agrees on but
  // that Wikidata itself says is shared between exactly these two items.
  const declaredShared = rows.filter(
    (r) => r.kind === "statement" && r.status === "identical" && sharedWithOther.has(r.key),
  );
  if (declaredShared.length > 0) {
    reasons.push(
      `identifier declared shared between the two items (P4070), not counted: ${declaredShared
        .map((r) => r.key)
        .join(", ")}`,
    );
  }
  // And a value the pair agrees on under a property meant for another kind of
  // subject: worth fixing on Wikidata, so say which.
  const misplaced = rows.filter(
    (r) =>
      r.kind === "statement" &&
      r.status === "identical" &&
      r.a.some((v) => v.type === "external-id") &&
      !sharedWithOther.has(r.key) &&
      isInapplicable(r.key),
  );
  if (misplaced.length > 0) {
    reasons.push(
      `identifier whose subject type constraint excludes both items, not counted: ${misplaced
        .map((r) => r.key)
        .join(", ")}`,
    );
  }

  // Instance of (P31): agreement is necessary but far from sufficient — nearly
  // every in-scope pair shares it (all video games are P31=Q7889), so it barely
  // distinguishes anything and gets only a token boost. Disagreement, on the
  // other hand, strongly opposes a merge.
  const p31 = rows.find((r) => r.key === "P31");
  if (p31) {
    if (p31.status === "identical") {
      score += 0.1;
      reasons.push("same instance of (P31)");
    } else if (p31.status === "distinct") {
      score -= 0.45;
      reasons.push("different instance of (P31)");
    }
  }

  // Name agreement/distinctness — the single strongest distinguisher between a
  // real duplicate and two different games that merely share a type and a couple
  // of properties. It both rewards matches and *penalises* clearly-distinct
  // names. Aliases count on both sides, so a rename (label differs but matches
  // the other item's alias) still reads as a match; comparing labels-only lets
  // us tell an outright identical label from an alias-only match in the reason.
  const nameSim = bestNameSimilarity(a, b);
  const namePct = Math.round(nameSim * 100);
  // Labels alone, when an alias might be what lifted the names to a match.
  const labelSim = nameSim >= 0.75 ? bestNameSimilarity(a, b, false) : nameSim;
  if (nameSim >= 0.995) {
    score += 0.35;
    reasons.push(labelSim >= 0.995 ? "identical label" : "label matches the other item's alias");
  } else if (nameSim >= 0.75) {
    score += 0.2;
    reasons.push(`very similar names (${namePct}%)`);
  } else if (nameSim >= 0.5) {
    score += 0.05;
    reasons.push(`loosely similar names (${namePct}%)`);
  } else {
    score -= 0.35;
    reasons.push(`different names (${namePct}%)`);
  }

  // Descriptions, compared within each shared language. Informational only —
  // no score change: two different subjects often share a boilerplate
  // description ("video game", "1977 short story") and real duplicates often
  // word theirs differently, so it's shown to the reviewer but not weighed.
  // Word overlap counts alongside edit distance, so an inserted word ("1977
  // short story" vs "1977 short story collection") still reads as similar.
  // An identical match outside English names its language, since a reviewer
  // reading the English descriptions would otherwise not see it. English goes
  // first so it wins a tie.
  let descSim = 0;
  let descLang = "";
  const descLangs = Object.keys(a.descriptions).sort(
    (x, y) => Number(x !== "en") - Number(y !== "en"),
  );
  for (const lang of descLangs) {
    const da = a.descriptions[lang];
    const db = b.descriptions[lang];
    if (!da || !db) continue;
    const sim = Math.max(stringSimilarity(da, db), wordOverlap(da, db));
    if (sim > descSim) {
      descSim = sim;
      descLang = lang;
    }
  }
  if (descSim >= 0.995) {
    reasons.push(
      descLang === "en" ? "identical description" : `identical description (${descLang})`,
    );
  } else if (descSim >= 0.75) reasons.push(`similar descriptions (${Math.round(descSim * 100)}%)`);

  // How much of the shared statement set agrees, over *discriminative* properties
  // only (P31 counted above; low-entropy props like genre/game mode/country
  // excluded, since agreeing on "single-player" says nothing about sameness).
  // "Different from" (P1889) is excluded too: both items naming the same third
  // item as distinct only says editors confused each with it, not that the pair
  // is one subject (two unrelated bands called Halo both point at a third Halo).
  // "Permanent duplicated item" (P2959) is handled on its own below, and
  // musical notation isn't compared at all (isUncomparedRow). Nor is a place
  // only inside the other's country (Row.broad): it neither agrees nor differs.
  const stmtRows = rows.filter(
    (r) =>
      r.kind === "statement" &&
      !r.broad &&
      r.key !== "P31" &&
      r.key !== DIFFERENT_FROM &&
      r.key !== PERMANENT_DUPLICATE &&
      !LOW_ENTROPY_PROPS.has(r.key) &&
      !sharedWithOther.has(r.key) &&
      !isUncomparedRow(r),
  );
  const agreeing = stmtRows.filter((r) => r.status === "identical" || r.status === "similar");
  if (stmtRows.length > 0 && agreeing.length > 0) {
    score += 0.2 * (agreeing.length / stmtRows.length);
    reasons.push(`${agreeing.length} of ${stmtRows.length} shared statements agree`);
  }

  // The same day of birth or death: any day-precision value the two share.
  // Wikibase day precision fills month and day (`+1948-05-21T…`); coarser
  // precisions zero them.
  const dayDates = (item: Item, pid: string): string[] =>
    (item.statements[pid] ?? [])
      .filter((v) => v.type === "time" && /^[+-]?\d+-(?!00)\d\d-(?!00)\d\d/.test(v.value))
      .map((v) => v.value);
  for (const { pid, bonus, what } of DAY_MATCH_DATES) {
    const bDates = dayDates(b, pid);
    const shared = dayDates(a, pid).find((d) => bDates.includes(d));
    if (shared) {
      score += bonus;
      reasons.push(`same ${what} (${shared.replace(/^\+/, "").slice(0, 10)})`);
    }
  }

  // Publication-year disagreement. Take the closest pair of release years across
  // the two items, so a re-release date listed on one side doesn't trip it.
  // Inception (P571) and date of birth (P569) count alongside publication date
  // (P577): they are the equivalent date for bands, companies and people.
  // Start of work period (P2031) counts too, except for people. Wikibase times
  // are signed (`+1993-08-31T00:00:00Z`), so read the year up to its first dash
  // rather than a fixed four characters. A decade or century has no one year
  // ("20th century" is stored as 1901), so it's left out.
  const statementYears = (item: Item, pids: readonly string[]): number[] =>
    pids
      .flatMap((pid) => item.statements[pid] ?? [])
      .filter((v) => v.type === "time" && !isCoarseTime(v))
      .map((v) => parseInt(/^[+-]?\d+/.exec(v.value)?.[0] ?? "", 10))
      .filter((n) => Number.isFinite(n));
  const closestGap = (xs: number[], ys: number[]): number => {
    let gap = Infinity;
    for (const x of xs) for (const y of ys) gap = Math.min(gap, Math.abs(x - y));
    return gap;
  };
  const years = (item: Item): number[] =>
    statementYears(item, [...YEAR_GAP_PROPS, ...(isHuman(item) ? [] : [WORK_PERIOD_START])]);
  let ya = years(a);
  let yb = years(b);
  // A stub with no date statement often still has one in its description
  // ("1995 EP by Twila Paris"). Use it against the other item's *statements*
  // only: two descriptions' years are too loose to compare, since real
  // duplicates' descriptions disagree on the year ("2022 video game" / "2017
  // video game"), and an item's own statement beats its description. A person's
  // description gives a birth year instead ("football player (born 1989)"):
  // the bulk-imported namesake often has no date of birth but that.
  const yearFromDescription = (item: Item): number[] => {
    const y = isHuman(item)
      ? descriptionBirthYear(item.descriptions.en)
      : descriptionYear(item.descriptions.en);
    return y === null ? [] : [y];
  };
  let describedYear: Item | null = null;
  if (ya.length === 0 && yb.length > 0) {
    ya = yearFromDescription(a);
    if (ya.length > 0) describedYear = a;
  } else if (yb.length === 0 && ya.length > 0) {
    yb = yearFromDescription(b);
    if (yb.length > 0) describedYear = b;
  }
  const yearSource = describedYear ? ` (${describedYear.id}'s year from its description)` : "";
  const yearGap = closestGap(ya, yb);
  // Date of death (P570) is compared on its own, closest pair to closest pair:
  // against a birth or release year its gap would mean nothing.
  const deathGap = closestGap(statementYears(a, ["P570"]), statementYears(b, ["P570"]));

  // A large gap is strong evidence of different subjects. Without a shared
  // strong identifier it is near-conclusive: cap below the persistence floor so
  // the pair never surfaces. A shared id makes it a genuine contest — the id may
  // be stale or mis-entered (two unrelated "Meltdown" games, 1986 vs. 2014,
  // colliding on a catalogue id), or the pair may be a real duplicate whose
  // items carry an original and a re-release date (Blade & Sword, 2004 / 2022) —
  // so it is a heavy penalty plus a ceiling (below) that keeps the pair well
  // off near-certain, rather than a cap.
  //
  // A person has one birth date and one death date, so for two people a
  // shared id excuses neither a large gap (it's still a cap) nor a modest one
  // (still a penalty, below), as it does a game's re-release date. Here the id
  // is the likelier slip: a name-derived slug (Film.ru's "hans-wahlgren")
  // lands on both namesakes. No real merge in the eval set has life dates 2+
  // years apart.
  const lifeDatesUnexcused = isHuman(a) && isHuman(b);
  const largeYearGap = Number.isFinite(yearGap) && yearGap >= LARGE_YEAR_GAP;
  const largeDeathGap = Number.isFinite(deathGap) && deathGap >= LARGE_YEAR_GAP;
  const largeGaps = [
    ...(largeYearGap
      ? [`publication/inception/birth years differ by ${yearGap}${yearSource}`]
      : []),
    ...(largeDeathGap ? [`death years differ by ${deathGap}`] : []),
  ];
  if (largeGaps.length > 0 && strongIds.length > 0 && !lifeDatesUnexcused) {
    score -= 0.3;
    reasons.push(...largeGaps);
  } else if (largeGaps.length > 0) {
    reasons.unshift(...largeGaps.map((r) => `${r}, almost certainly different subjects`));
    cap("large-year-gap", 0.1);
  }

  // Concrete disagreements on discriminative facts. Computed unconditionally (a
  // shared strong id suppresses the *penalties* below but these differences still
  // feed the confidence ceiling, so "minimal differences" is required to reach the
  // very top of the range).
  const itemValues = (item: Item, pid: string): string[] =>
    (item.statements[pid] ?? []).filter((v) => v.type === "item").map((v) => v.value);
  const disjoint = (pid: string): boolean => {
    const va = itemValues(a, pid);
    const vb = itemValues(b, pid);
    return va.length > 0 && vb.length > 0 && !va.some((v) => vb.includes(v));
  };
  const diffDeveloper = disjoint("P178");
  const diffPublisher = disjoint("P123");
  // Country of origin and citizenship are low-entropy as *agreement* (half the
  // mirror is American or Japanese), but a disagreement is telling: namesake
  // bands and people from two countries (The Professionals, US / UK). No real
  // merge in the eval set differs on either; ~1 in 6 non-duplicate pairs with
  // P495 on both sides does, and half of those with P27. Country (P17) is left
  // out: it is noisier on organisations (a French institute placed in
  // Luxembourg on one side of a real merge).
  const diffCountries = COUNTRY_PROPS.filter((pid) => disjoint(pid));
  const diffCreators = CREATOR_PROPS.filter((pid) => disjointCreators(a, b, pid));
  const modestYearGap = Number.isFinite(yearGap) && yearGap >= 2 && yearGap < LARGE_YEAR_GAP;
  const modestDeathGap = Number.isFinite(deathGap) && deathGap >= 2 && deathGap < LARGE_YEAR_GAP;
  const modestGapPenalty = (gap: number): number => Math.min(0.35, 0.25 + (gap - 2) / 30);
  if (modestYearGap && strongIds.length > 0 && lifeDatesUnexcused) {
    score -= modestGapPenalty(yearGap);
    reasons.push(`birth years differ by ${yearGap}${yearSource}`);
  }
  if (modestDeathGap && (strongIds.length === 0 || lifeDatesUnexcused)) {
    score -= modestGapPenalty(deathGap);
    reasons.push(`death years differ by ${deathGap}`);
  }

  // Lesser disagreement penalties. A shared strong per-subject identifier is near-
  // conclusive for these, so when we have one we trust it and skip the *penalties*
  // (a small release-date or renamed-studio mismatch shouldn't sink a genuine
  // duplicate). Otherwise, concrete disagreement — a modest release-year gap, the
  // developer, the publisher — is strong evidence of two different games that
  // merely share a title.
  if (strongIds.length === 0) {
    if (modestYearGap) {
      score -= modestGapPenalty(yearGap);
      reasons.push(`publication/inception/birth years differ by ${yearGap}${yearSource}`);
    }
    if (diffDeveloper) {
      score -= 0.25;
      reasons.push("different developer");
    }
    if (diffPublisher) {
      score -= 0.2;
      reasons.push("different publisher");
    }
  }

  // Like a different creator, a different country isn't excused by a shared
  // id: two namesake bands pick up each other's library authority records
  // (VIAF, ISNI) far more often than a real duplicate disagrees on its country.
  if (diffCountries.length > 0) {
    score -= 0.2;
    reasons.push(
      `different ${diffCountries.map((pid) => `${COUNTRY_PROP_LABELS[pid]} (${pid})`).join(", ")}`,
    );
  }

  // Coordinate locations. For two point places (a museum, a station) they
  // pin the place down, so the distance between them is strong evidence
  // either way, like the year gap: a few hundred metres is one place, several
  // kilometres is two that share a name ("Central Station", "City Museum").
  // For anything else one subject's coordinates can sit far apart (see
  // FAR_COORDINATES_M), so only a continent apart counts, and only as a nudge
  // that holds the pair off near-certain.
  const coordinateGap = nearestCoordinateDistance(a, b);
  const gapText = coordinateGap === null ? "" : formatMeters(coordinateGap);
  const places = coordinateGap !== null && isPointPlace(a) && isPointPlace(b);
  const nearPlaces = places && coordinateGap <= NEAR_COORDINATES_M;
  const distantPlaces = places && coordinateGap >= DISTANT_PLACES_M;
  const separatePlaces = places && !distantPlaces && coordinateGap >= SEPARATE_PLACES_M;
  const farCoordinates = !places && coordinateGap !== null && coordinateGap >= FAR_COORDINATES_M;
  if (nearPlaces) {
    score += 0.15;
    reasons.push(`nearby coordinate locations (P625), ${gapText} apart`);
  } else if (distantPlaces && strongIds.length > 0) {
    // As with the year gap, a shared id makes it a contest, not a cap: the id
    // may be a copy, or one side's point may be wrong.
    score -= 0.3;
    reasons.push(`coordinate locations (P625) are ${gapText} apart, likely different places`);
  } else if (distantPlaces) {
    reasons.unshift(
      `coordinate locations (P625) are ${gapText} apart, almost certainly different places`,
    );
    cap("distant-places", 0.1);
  } else if (separatePlaces) {
    score -= 0.15;
    reasons.push(`coordinate locations (P625) are ${gapText} apart, likely different places`);
  } else if (farCoordinates) {
    score -= 0.1;
    reasons.push(`coordinate locations (P625) are ${gapText} apart`);
  }

  // One item in use and the other decommissioned, demolished or permanently
  // closed is the shape of a place and its predecessor on (nearly) the same
  // spot under the same name: the 1845 Stalybridge station, in use, and the
  // one closed in 1917, 90 m away. Not a cap, as a stale state of use on a
  // real duplicate is possible; the ceiling below keeps it well off certain.
  const goneState = stateOfUseClash(a, b);
  if (goneState) {
    score -= 0.3;
    reasons.push(`different state of use (P5817): in use vs. ${goneState}`);
  }

  // A different author/performer/composer/director is the classic shape of two
  // works that merely share a title ("Imagine" the novel vs. the non-fiction
  // book, two albums called "The Collection", cover recordings of one song).
  // Unlike developer/publisher (studios get renamed, ports change hands) a
  // shared id does *not* excuse it: here the id is far more often a
  // collection-level or mis-entered value than the creator is wrong. Without a
  // shared id the penalty drops a title-only pair below the persistence floor;
  // with one, the ceiling below holds it well off near-certain.
  if (diffCreators.length > 0) {
    score -= 0.3;
    reasons.push(
      `different ${diffCreators.map((pid) => `${CREATOR_PROP_LABELS[pid]} (${pid})`).join(", ")}`,
    );
  }
  // The same disagreement, read from the English descriptions when the
  // statements don't show it: a stub item often has only its type and a
  // description ("2019 single by Måns Zelmerlöw") to say whose work it is.
  const descCreators = diffCreators.length === 0 ? differingDescriptionCreators(a, b) : null;
  if (descCreators) {
    score -= 0.3;
    reasons.push(`descriptions name different creators (${descCreators.join(" / ")})`);
  }

  // Two people whose native-script names differ (髙野綾 vs タカノ綾) are usually
  // namesakes who only collide once romanized. Not a hard cap: one person can
  // carry several real names (a stage or pen name, a legal name, a maiden
  // name) and two items may each record a different one, so a shared id can
  // still outweigh it. Without one, the penalty drops a label-only pair below
  // the persistence floor, and the ceiling below keeps it off near-certain.
  const nativeNameDiff = differingNativeNames(a, b);
  if (nativeNameDiff) {
    score -= 0.3;
    reasons.push(`different names in native script (${nativeNameDiff.join(" / ")})`);
  }

  // Each person having their own handle on the same site hints at namesakes.
  // Only a nudge (a renamed or second account is common), a little more when
  // two or more sites disagree.
  const accountDiffs = differingPersonalAccounts(a, b);
  if (accountDiffs.length > 0) {
    score -= accountDiffs.length >= 2 ? 0.25 : 0.15;
    reasons.push(`different social-media accounts (${accountDiffs.join(", ")})`);
  }

  // Conflicts the merge flow handles itself (a differing description, a
  // redirect sitelink to the partner's page) don't count: they never block a
  // merge the tool performs, so they aren't surfaced or flagged on the candidate.
  const blockers = rows.filter((r) => isMergeBlocker(r, a, b));
  if (blockers.length > 0) {
    reasons.push(
      `${blockers.length} conflict${blockers.length > 1 ? "s" : ""} would block the merge`,
    );
  }
  // A page badged as a redirect that the resolve-sitelinks job hasn't checked
  // yet: neither a blocker nor (until it's known to be the partner's page)
  // evidence, just said so.
  const uncheckedRedirectWikis = rows.filter(
    (r) => r.kind === "sitelink" && r.blocker && pendingRedirectSitelink(a, b, r.label),
  );
  if (uncheckedRedirectWikis.length > 0) {
    reasons.push(
      `sitelink is a redirect, likely to the other item's page, on ${uncheckedRedirectWikis.map((r) => r.label).join(", ")}`,
    );
  }

  // Two different pages on the same wiki usually means two subjects — a wiki
  // has one article per subject — but often one of them is a redirect to the
  // other item's page, the classic duplicate shape. Redirects are only known
  // from badges (often missing) and, for pairs the resolve-sitelinks job has
  // already seen, from the wiki itself; so this is only a modest penalty, not
  // near-conclusive evidence. A redirect known to point at some third page (or
  // a section) still leaves two distinct pages, so it keeps the penalty.
  const sitelinkClash = blockers.some(
    (r) => r.kind === "sitelink" && !clashExplainedByRedirect(a, b, r.label),
  );
  if (sitelinkClash) score -= 0.1;

  // The reverse: a wiki whose page for one item redirects to its page for the
  // other is that wiki's editors saying the two are one subject.
  const redirectWikis = rows.filter(
    (r) =>
      r.kind === "sitelink" &&
      r.blocker &&
      (redirectsToPartner(a, b, r.label) || redirectsToPartner(b, a, r.label)),
  );
  if (redirectWikis.length > 0) {
    score += 0.2;
    reasons.push(
      `sitelink redirects to the other item's page on ${redirectWikis.map((r) => r.label).join(", ")}`,
    );
  }

  // Complementary Wikipedia articles: each item has its own article, on wikis
  // where the other has none (a French article on one, an English one on the
  // other), and neither is a redirect. An item is often created from one
  // language's article without finding the existing item for another's, so
  // this is the usual shape of a cross-language duplicate. Only a nudge:
  // namesakes can each have an article in their own language too.
  const wikipedias = (item: Item): string[] =>
    Object.keys(item.sitelinks).filter((w) => sitelinkHost(w)?.endsWith(".wikipedia.org"));
  const articles = (item: Item): string[] =>
    wikipedias(item).filter((w) => !isRedirectSitelink(item, w));
  const articlesA = articles(a);
  const articlesB = articles(b);
  if (
    articlesA.length > 0 &&
    articlesB.length > 0 &&
    !wikipedias(a).some((w) => w in b.sitelinks)
  ) {
    score += 0.1;
    reasons.push(
      `Wikipedia articles in different languages, none on the same wiki (${articlesA.join(", ")} / ${articlesB.join(", ")})`,
    );
  }

  // Page titles that disambiguate the same base title by the same name —
  // "The Crucible (Motorpsycho album)" / "The Crucible (Motorpsycho)" — are two
  // wikis each saying which subject it is, and naming the same one. Sparse
  // items (a stub created from one article) often carry little else to agree on.
  const titleQualifier = sharedTitleQualifier(a, b);
  if (titleQualifier) {
    score += 0.15;
    reasons.push(
      `page titles are disambiguated by the same name ("${titleQualifier.titleA}" / "${titleQualifier.titleB}")`,
    );
  }

  // Many external identifiers held by *both* items with entirely different
  // values are near-conclusive evidence of two distinct subjects: a single game
  // has one Steam/GOG/MobyGames/etc. page, so if each item carries its own set of
  // store/database ids and none of them agree, they are almost certainly not the
  // same game. Only real ExternalId properties count (when we can tell), so a
  // shared non-id literal like a review score never trips this.
  const distinctExtIdRows = rows.filter(
    (r) =>
      r.kind === "statement" &&
      r.status === "distinct" &&
      r.a.some((v) => v.type === "external-id") &&
      r.b.some((v) => v.type === "external-id") &&
      !isNonEvidenceAgainst(r.key) &&
      (isId ? isId(r.key) : true),
  );
  // A few differing ids are a real but softer signal: a duplicate sometimes
  // carries one mis-entered or stale id. Name them so they show as evidence
  // against, dock a little per id, and (via the ceiling below) hold the pair
  // further off near-certain the more of them disagree. Account/franchise and
  // section ids are low-signal, and per-subject page ids get their own reason
  // below, so neither is listed here.
  const otherDistinctIds = distinctExtIdRows.filter(
    (r) => !isWeakId(r) && !SUBJECT_PAGE_ID_PROPS.has(r.key),
  );
  if (distinctExtIdRows.length > 6) {
    reasons.unshift(
      `${distinctExtIdRows.length} external identifiers differ across the pair, almost certainly different subjects`,
    );
    cap("many-differing-ids", 0.05);
  } else if (otherDistinctIds.length > 0) {
    score -= Math.min(0.2, 0.05 * otherDistinctIds.length);
    const pids = otherDistinctIds.map((r) => r.key).join(", ");
    reasons.push(
      otherDistinctIds.length === 1
        ? `an external identifier differs (${pids})`
        : `${otherDistinctIds.length} external identifiers differ (${pids})`,
    );
  }

  // Many wikis each holding a *separate* article for the two items means those
  // communities treat them as different subjects (e.g. a game and its series,
  // each with its own page on enwiki and kowiki). A clash where either
  // side is a badged redirect is the classic duplicate shape, so it doesn't
  // count. Cap below the persistence floor, overriding even a shared id.
  const separateArticleWikis = rows.filter(
    (r) =>
      r.kind === "sitelink" &&
      r.blocker &&
      !isRedirectSitelink(a, r.label) &&
      !isRedirectSitelink(b, r.label),
  );
  if (separateArticleWikis.length >= MANY_SITELINK_CLASHES) {
    reasons.unshift(
      `${separateArticleWikis.length} wikis have a separate article for each item, almost certainly different subjects`,
    );
    cap("many-sitelink-clashes", 0.1);
  } else {
    // On Wikisource a single such clash is already near-conclusive. A page
    // there is one specific text, and same-titled texts (a poem series, the
    // same title by two poets, "Arte (I)" / "Arte (II)") get their own pages
    // disambiguated by first line, author or number, not redirects to each
    // other. So two different non-redirect pages are two texts.
    const wikisourceClashes = separateArticleWikis.filter((r) => isWikisource(r.label));
    if (wikisourceClashes.length > 0) {
      reasons.unshift(
        `each item links a different page on ${wikisourceClashes.map((r) => r.label).join(", ")}, almost certainly different texts`,
      );
      cap("wikisource-clash", 0.1);
    }
  }

  // A page that redirects to a section of the other item's page: the wiki
  // treats the item as part of the other's subject (Cave Story+ in Cave
  // Story's article, a station's original building in the station's). Every
  // such pair in the eval set is distinct, but it's one wiki's editorial
  // choice, so it caps at a judgement call rather than ruling the pair out.
  const sectionRedirectWikis = rows.filter(
    (r) =>
      r.kind === "sitelink" &&
      r.blocker &&
      (redirectsToPartnerSection(a, b, r.label) !== undefined ||
        redirectsToPartnerSection(b, a, r.label) !== undefined),
  );
  if (sectionRedirectWikis.length > 0) {
    reasons.unshift(
      `a page redirects to a section of the other item's page on ${sectionRedirectWikis.map((r) => r.label).join(", ")}, likely a part or version of it`,
    );
    cap("section-redirect", 0.5);
  }

  // Two or more *per-subject* identifiers (Steam, MobyGames, Discogs, IMDb, …; see
  // SUBJECT_PAGE_ID_PROPS) present on both items with differing values means the
  // pair points at two distinct store/database pages — near-conclusive that they
  // are different subjects. Ids that mirror Wikidata are skipped: a differing
  // value there only means one side hasn't been re-synced. Cap hard, below the
  // persistence floor, overriding even a shared id. (Ids present on only one side
  // are "one-sided", not "distinct", and don't count.)
  const distinctSubjectPageIds = rows.filter(
    (r) =>
      r.kind === "statement" &&
      r.status === "distinct" &&
      SUBJECT_PAGE_ID_PROPS.has(r.key) &&
      !isNonEvidenceAgainst(r.key),
  );
  if (distinctSubjectPageIds.length >= 2) {
    reasons.unshift(
      `${distinctSubjectPageIds.length} per-subject identifiers differ (${distinctSubjectPageIds
        .map((r) => r.key)
        .join(", ")}), almost certainly different subjects`,
    );
    cap("differing-subject-page-ids", 0.1);
  } else if (distinctSubjectPageIds[0]) {
    // A single differing per-subject id (e.g. two different Steam or itch.io pages)
    // is a real discrepancy — usually different games, occasionally a data slip
    // when a stronger id still agrees. Dock it modestly and (via the ceiling
    // below) hold the pair well off a near-certain score, but keep the nudge
    // small so a genuine duplicate with one mis-entered id stays a candidate.
    score -= 0.1;
    reasons.push(
      `a per-subject identifier differs (${distinctSubjectPageIds[0].key}), so it points at a different store/database page`,
    );
  }

  // Slug ids that differ only by a number (IGDB "bug-attack" vs
  // "bug-attack--1", likewise IsThereAnyDeal and Lutris; Sports Reference
  // "mike-williams-8" vs "mike-williams-11") are the database itself telling
  // two same-named entries apart. Cap below the persistence floor,
  // overriding even a shared id.
  const suffixSplitIds = rows.filter(
    (r) =>
      r.kind === "statement" &&
      r.status === "distinct" &&
      !isNonEvidenceAgainst(r.key) &&
      r.a.some((x) => r.b.some((y) => isSlugSuffixSplit(x, y))),
  );
  if (suffixSplitIds.length > 0) {
    reasons.unshift(
      `${suffixSplitIds.map((r) => r.key).join(", ")} lists the two as separate same-named entries (numbered slugs), not a duplicate`,
    );
    cap("slug-suffix-split", 0.1);
  }

  // A wiki that titles the two items' pages with different years has two
  // articles for two subjects (a 1996 and a 2004 drama of the same name). The
  // wiki's own disambiguation is authoritative, overriding even a shared id —
  // which in this shape is usually one item's data copied from the other.
  const yearWikis = yearDisambiguatedWikis(a, b);
  if (yearWikis.length > 0) {
    reasons.unshift(
      `sitelinks on ${yearWikis.join(", ")} are disambiguated by different years, not a duplicate`,
    );
    cap("year-disambiguated-sitelinks", 0.1);
  }
  // Likewise a wiki that tells the two pages apart by different names: the
  // artist ("(Genesis)" / "(Beat Crusaders)"), the founder, the country.
  const nameWikis = nameDisambiguatedWikis(a, b);
  if (nameWikis.length > 0) {
    reasons.unshift(
      `sitelinks on ${nameWikis.join(", ")} are disambiguated by different names, not a duplicate`,
    );
    cap("name-disambiguated-sitelinks", 0.1);
  }
  // And labels qualified the same way, which is how per-country records of one
  // company are named ("Aquinox Pharmaceuticals (United States)" / "… (United
  // Kingdom)"). They share the company-level ids (Crunchbase, the website), so
  // this too overrides a shared id.
  const nameLabels = nameDisambiguatedLabels(a, b);
  if (nameLabels) {
    reasons.unshift(
      `labels are disambiguated by different names ("${nameLabels.labelA}" / "${nameLabels.labelB}"), not a duplicate`,
    );
    cap("name-disambiguated-labels", 0.1);
  }

  // One item referencing the other (a game's "part of the series" naming the
  // series it's paired with, "based on", "followed by", …) means the two are
  // related but distinct subjects — an item never points at itself.
  const crossRefs = crossReferenceProps(a, b);
  if (crossRefs.size > 0) {
    score -= 0.25;
    const pids = rows.filter((r) => crossRefs.has(r.key)).map((r) => r.key);
    reasons.push(`one item references the other (${pids.join(", ")})`);
  }

  // A sequel is not a duplicate. Different entries in the same series share a
  // developer, genre, platforms and often an account-level id, so they'd
  // otherwise score very high — cap them below the persistence floor so they
  // never surface as candidates.
  if (isSeriesSequelPair(a, b)) {
    reasons.unshift("different entries in a series (sequel), not a duplicate");
    cap("series-sequel", 0.1);
  }
  // Likewise a "Plus" / "+" re-release of a title ("Cave Story" / "Cave Story+").
  if (isPlusEditionPair(a, b)) {
    reasons.unshift('one title is the other\'s "Plus" / "+" re-release, not a duplicate');
    cap("plus-edition", 0.1);
  }

  // Volumes of one set (letters, collected writings) share a title, publisher,
  // authors and often a scan of the whole set. A different volume or part
  // number, or year spans that don't overlap, say they are separate books.
  if (isDifferentVolumePair(a, b)) {
    reasons.unshift("different volume or part numbers in the titles, not a duplicate");
    cap("different-volume", 0.1);
  }
  if (isDisjointYearRangePair(a, b)) {
    reasons.unshift("titles cover different, non-overlapping year ranges, not a duplicate");
    cap("disjoint-year-range", 0.1);
  }

  // One person active before the other was born, or after they died. Without
  // a shared strong id that settles it; with one it's a contest, since a
  // description's span or a work period can be mis-entered too.
  const activity = activityConflicts(a, b);
  if (activity.length > 0 && strongIds.length > 0) {
    score -= 0.3;
    reasons.push(...activity);
  } else if (activity.length > 0) {
    reasons.unshift(...activity.map((r) => `${r}, almost certainly different people`));
    cap("activity-outside-lifespan", 0.1);
  }

  // One person male and the other female. The same contest with a shared
  // strong id: either side's P21 can be mis-entered.
  const sex = sexConflict(a, b);
  if (sex && strongIds.length > 0) {
    score -= 0.3;
    reasons.push(sex);
  } else if (sex) {
    reasons.unshift(`${sex}, almost certainly different people`);
    cap("different-sex", 0.1);
  }

  // A common name with no occupation in common: namesakes. Enough to take a
  // bare name match, even one lifted by sitelinks on different wikis, below
  // the floor, but not a pair with real corroboration, and never one with a
  // shared strong id. A rare name is left alone: one person's items can
  // record different careers.
  const occupation = occupationConflict(a, b);
  if (
    occupation &&
    strongIds.length === 0 &&
    opts.labelBlockSize !== undefined &&
    opts.labelBlockSize >= COMMON_NAME_MIN
  ) {
    score -= 0.2;
    reasons.push(`${occupation}, and ${opts.labelBlockSize} items share the name`);
  }

  // A work and its edition (P629 / P747 / P9237 / P2550 linking the pair) are distinct items by
  // design: they share a title, date and creator, so everything else reads as a
  // near-perfect match. The link says otherwise — cap below the persistence
  // floor so the pair never surfaces, overriding even shared ids.
  if (isWorkEditionPair(a, b)) {
    reasons.unshift(
      "linked as a work and its edition, reissue or recording on Wikidata (P629/P747/P9237/P2550), not a duplicate",
    );
    cap("work-edition", 0.1);
  }

  // An id one item declares "shared with" (P4070) the other is an editor saying
  // one identifier legitimately covers two distinct items (a company and its
  // successor, a game and its re-release), which is precisely the shape of a
  // pair that looks like a duplicate. It's already ignored as evidence above;
  // the declaration also says they are separate, so cap below the persistence
  // floor like the other explicit links.
  if (sharedWithOther.size > 0) {
    reasons.unshift(
      `an identifier is declared shared between the two items (P4070), which are distinct: ${[
        ...sharedWithOther,
      ].join(", ")}`,
    );
    cap("shared-with-p4070", 0.1);
  }

  // A whole and one of its parts (P527 / P361 linking the pair) — e.g. an
  // album and its title track — share a label, date and often an id, but
  // nothing is part of itself. Cap below the persistence floor, like editions.
  if (isPartWholePair(a, b)) {
    reasons.unshift("linked as a whole and its part on Wikidata (P527/P361), not a duplicate");
    cap("part-whole", 0.1);
  }

  // One item following the other (P155 / P156 linking the pair) — e.g. two
  // routes of a visual novel sold as separate games, sharing a store listing —
  // are consecutive entries, and nothing follows itself. Cap below the
  // persistence floor, overriding even shared ids.
  if (isSequencedPair(a, b)) {
    reasons.unshift(
      "linked as consecutive entries on Wikidata (follows / followed by, P155/P156), not a duplicate",
    );
    cap("sequenced-p155-p156", 0.1);
  }

  // One item derived from the other (P144 / P4969 linking the pair) — a piece
  // and its arrangement, a game and its remake — shares a title and creator,
  // but nothing is based on itself. Cap below the persistence floor.
  if (isDerivativePair(a, b)) {
    reasons.unshift(
      "linked as a work and its derivative on Wikidata (based on / derivative work, P144/P4969), not a duplicate",
    );
    cap("derivative-p144-p4969", 0.1);
  }

  // One item published in the other (P1433 linking the pair) — a short story
  // and the same-titled collection it appears in — shares a title, author and
  // catalogue ids, but nothing is published in itself. Cap below the
  // persistence floor.
  if (isPublishedInPair(a, b)) {
    reasons.unshift(
      "one item is published in the other on Wikidata (published in, P1433), not a duplicate",
    );
    cap("published-in-p1433", 0.1);
  }

  // Two objects in one collection under different inventory numbers are two
  // physical objects (sibling leaves of an album, volumes of a set), however
  // much else they share. Cap below the persistence floor.
  if (isCollectionSiblingPair(a, b)) {
    reasons.unshift(
      "different inventory numbers (P217) in the same collection (P195), separate objects",
    );
    cap("collection-sibling-p217", 0.1);
  }

  // Sibling works of one published set (sonatas 1–6 of an opus) share a
  // composer, instrumentation, near-identical names and the set's IMSLP page.
  // Different catalogue numbers or different keys say they are separate works.
  if (isCatalogSiblingPair(a, b)) {
    reasons.unshift("different catalog codes (P528) in the same catalogue, not a duplicate");
    cap("catalog-sibling-p528", 0.1);
  }
  if (isDifferentKeyPair(a, b)) {
    reasons.unshift("different tonality (P826), separate musical works, not a duplicate");
    cap("different-key-p826", 0.1);
  }

  // A conflation (P31 = Q14946528) already mixes several subjects; merging
  // anything into it compounds the problem, so the pair never surfaces.
  if (isConflationPair(a, b)) {
    reasons.unshift("one item is marked as a conflation (Q14946528), not a merge target");
    cap("conflation", 0);
  }

  // A "different from" (P1889) statement is an editor explicitly declaring the
  // two items distinct — the source of truth. It overrides every other signal:
  // force the score to zero so the pair can never surface as a candidate.
  if (isDeclaredDifferent(a, b)) {
    reasons.unshift('marked "different from" on Wikidata (P1889), not a duplicate');
    cap("different-from-p1889", 0);
  }

  // A "permanent duplicated item" (P2959) link — direct, or via a shared third
  // item — says the two are the same subject but must stay separate items
  // (usually because a wiki has a page for each). Wikidata would refuse the
  // merge anyway, so the pair can never be acted on: force it to zero.
  if (isPermanentDuplicatePair(a, b)) {
    reasons.unshift('marked "permanent duplicated item" on Wikidata (P2959), can\'t be merged');
    cap("permanent-duplicate-p2959", 0);
  }

  // Confidence ceiling. A near-certain (≈1.0) score is reserved for pairs with a
  // very similar name AND strong, corroborated agreement — two or more shared
  // external identifiers, or an identifier plus agreeing discriminative
  // properties (developer, publisher, date, …) — and *minimal* differences. A
  // single shared identifier with a matching name is strong but not conclusive
  // (that lone id could be stale or mis-entered), so it is capped well below 1.0;
  // any concrete disagreement — a differing developer/publisher, a release-year
  // gap, or a conflicting per-subject id — caps it further. Corroborating signals
  // are the shared strong ids plus the discriminative statements (non-id) that
  // agree, plus a wiki redirecting one item's page to the other's, plus page
  // titles disambiguated by the same name. This clamp only ever lowers a
  // score; it cannot make a non-duplicate look like one.
  const propAgreement = stmtRows.filter(
    (r) => r.status === "identical" && !r.a.some((v) => v.type === "external-id"),
  ).length;
  // Two nearby places corroborate like an agreeing statement, unless their
  // points are identical and propAgreement already counted them.
  const nearPlaceSignal =
    nearPlaces && !stmtRows.some((r) => r.key === "P625" && r.status === "identical");
  const strongSignals =
    strongIds.length +
    propAgreement +
    (redirectWikis.length > 0 ? 1 : 0) +
    (titleQualifier ? 1 : 0) +
    (nearPlaceSignal ? 1 : 0);
  let ceiling: number;
  if (strongSignals >= 3) ceiling = 1;
  else if (strongSignals === 2) ceiling = 0.93;
  else if (strongSignals === 1) ceiling = 0.85;
  else ceiling = 0.72;
  // Names that only loosely match can't be near-certain however much else
  // agrees: batch-created siblings (a set of genealogy volumes sharing a set
  // ISBN, a game's characters copied from one template) agree on everything
  // *except* the name. Corroboration can't lift them past the "no corroboration"
  // tier, and clearly different names sit lower still.
  const looseName = nameSim < 0.75;
  if (looseName) ceiling = Math.min(ceiling, nameSim >= 0.5 ? 0.72 : 0.6);
  // A match that holds only through an alias, with labels that on their own
  // would be loose or different, gets the loose-name cap too: siblings often
  // share an alias (the series or set name on every volume, episode or single),
  // which made "…Tome 2" / "Human Personality Types" pairs read as the same
  // name. A genuine rename lands here as well, and stays in the queue at 0.72.
  const aliasOnlyName = !looseName && labelSim < 0.75;
  if (aliasOnlyName) ceiling = Math.min(ceiling, 0.72);
  const hasConcreteDifference =
    sitelinkClash ||
    diffCreators.length > 0 ||
    descCreators !== null ||
    diffDeveloper ||
    diffPublisher ||
    diffCountries.length > 0 ||
    modestYearGap ||
    largeYearGap ||
    modestDeathGap ||
    largeDeathGap ||
    distinctSubjectPageIds.length > 0 ||
    distinctExtIdRows.length > 0 ||
    nativeNameDiff !== null ||
    accountDiffs.length > 0 ||
    farCoordinates ||
    separatePlaces ||
    distantPlaces ||
    goneState !== null;
  if (hasConcreteDifference) ceiling = Math.min(ceiling, 0.9);
  if (distinctSubjectPageIds.length === 1) ceiling = Math.min(ceiling, 0.8);
  // Several ordinary ids disagreeing is more than a stray data slip.
  if (otherDistinctIds.length >= 4) ceiling = Math.min(ceiling, 0.7);
  else if (otherDistinctIds.length >= 2) ceiling = Math.min(ceiling, 0.8);
  if (largeYearGap || largeDeathGap || distantPlaces || goneState) ceiling = Math.min(ceiling, 0.6);
  if (nativeNameDiff) ceiling = Math.min(ceiling, 0.6);
  // Two separate (non-redirect) pages on one wiki usually mean two subjects,
  // and the merge can't go through without resolving it anyway — never
  // near-certain, even though the score penalty above is small.
  if (sitelinkClash) ceiling = Math.min(ceiling, 0.85);
  if (diffCreators.length > 0 || descCreators) ceiling = Math.min(ceiling, 0.5);
  // Namesakes from two countries that share a library authority record
  // (Bamboo, Sweden / Philippines, on one VIAF cluster) stay a judgement call.
  if (diffCountries.length > 0) ceiling = Math.min(ceiling, 0.6);
  if (score > ceiling) {
    if (trace) trace.ceiling = { limit: ceiling, before: score };
    score = ceiling;
    // Only explain the clamp when the ceiling actually held the pair *below*
    // near-certain. A ceiling of 1.0 (very similar name + 3+ corroborating
    // signals, no differences) means the pair earned the top of the range and
    // we're just clamping the raw additive sum — the ordinary `Math.min(1, …)`
    // below — so no "held back" reason applies.
    if (ceiling < 1) {
      reasons.push(
        looseName && !hasConcreteDifference
          ? "held below near-certain: the names only loosely match"
          : aliasOnlyName && !hasConcreteDifference
            ? "held below near-certain: the names match only through an alias"
            : strongSignals <= 1 && !hasConcreteDifference
              ? "held below near-certain: only one strong corroborating signal"
              : "held below near-certain: a difference remains or corroboration is thin",
      );
    }
  }

  const confidence = Math.max(0, Math.min(1, score));
  return { confidence, reasons, hasBlocker: blockers.length > 0 };
}
