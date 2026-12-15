// Minimal SPARQL client for Wikidata, talking to WMF's QLever-backed query
// service (query-next.wikidata.org) by default (see CLAUDE.md: QLever, never
// Blazegraph WDQS). DOM-free and dependency-free — uses only global `fetch`,
// so it runs in Cloudflare Workers, crons/queues, and Node.
//
// QLever, unlike WDQS, requires every prefix to be declared on each query and
// does not support Blazegraph extensions (the label service, named subqueries).
// PREFIXES below covers the vocabulary these queries use.

import { chunk } from "./chunk.ts";
import {
  RELATION_QIDS,
  SUBJECT_TYPE_CONSTRAINT,
  type SubjectTypeConstraint,
} from "./subject-types.ts";
import { COUNTRY_CLASSES } from "./places.ts";

export const DEFAULT_SPARQL_ENDPOINT = "https://query-next.wikidata.org/sparql";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * A failed SPARQL request. `status` is the HTTP status, or null when the
 * request never got a response (DNS, connection reset, timeout).
 * `retryAfterMs` is how long the server asked us to wait before retrying
 * (a Retry-After header, or QLever's "Please retry in 227s"), or null.
 */
export class SparqlError extends Error {
  readonly status: number | null;
  readonly retryAfterMs: number | null;
  /**
   * The query ran out of time. QLever answers its own query timeout with a
   * 429 ("Operation timed out."): a query too heavy for the endpoint's time
   * limit (60 s on query-next), not a spent budget, so waiting won't help.
   */
  readonly timedOut: boolean;
  constructor(
    message: string,
    status: number | null,
    options?: ErrorOptions & { retryAfterMs?: number | null; timedOut?: boolean },
  ) {
    super(message, options);
    this.name = "SparqlError";
    this.status = status;
    this.retryAfterMs = options?.retryAfterMs ?? null;
    this.timedOut = options?.timedOut ?? false;
  }

  /**
   * Worth retrying: no response at all, a 429 (QLever's rate-limit / overload
   * signal — see CLAUDE.md: "back off on 429"), or a 5xx. QLever reports its own
   * memory pressure as a 500 ("Tried to allocate 250 kB, but only 39542 B were
   * available"), which clears once the concurrent load does. A 4xx other than
   * 429 is a bad query and would fail the same way again.
   */
  get transient(): boolean {
    return this.status === null || this.status === 429 || this.status >= 500;
  }

  /**
   * The server is rate limiting us (a 429, or any response naming a wait):
   * the endpoint is up, we've just spent our budget, so waiting is the fix.
   * A 429 for a query timeout isn't one: it's retried with the ordinary,
   * bounded backoff, so a chunked lookup can give up on it (or split it).
   */
  get rateLimited(): boolean {
    if (this.retryAfterMs !== null) return true;
    return this.status === 429 && !this.timedOut;
  }
}

/**
 * How long a rate-limited response asks us to wait, in ms, or null when it
 * doesn't say. Reads the Retry-After header (seconds or an HTTP date), then
 * the body: QLever's budget message ends "Please retry in 227s".
 */
export function parseRetryAfter(
  header: string | null,
  body: string,
  now: number = Date.now(),
): number | null {
  if (header) {
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
    const at = Date.parse(trimmed);
    if (!Number.isNaN(at)) return Math.max(0, at - now);
  }
  const m =
    /retry\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?|m|min|mins|minutes?)\b/i.exec(
      body,
    );
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  if (unit === "ms") return n;
  if (unit.startsWith("m")) return n * 60_000;
  return n * 1000;
}

export interface RetryOptions {
  /** Total attempts at a failing (non-rate-limited) request, including the first. */
  tries?: number;
  /** Delay before the first retry; doubles each retry. */
  baseDelayMs?: number;
  /**
   * Longest single wait a rate limit can impose. A requested wait above this
   * is clamped to it (QLever's budget window is an hour).
   */
  maxRetryAfterMs?: number;
  /**
   * Wait used for a 429 that doesn't say how long to wait (a bare nginx 429,
   * a per-minute request cap).
   */
  rateLimitFallbackMs?: number;
  /**
   * Total time one request may spend waiting out rate limits before it gives
   * up and throws the last 429.
   */
  maxRateLimitWaitMs?: number;
}

/** Extra time on top of a requested wait, so we land after the window resets. */
const RETRY_AFTER_SLACK_MS = 2000;

/**
 * sparqlSelect with retries. A rate-limited response (SparqlError.rateLimited)
 * is waited out for as long as the server asks (capped at maxRetryAfterMs,
 * default 1 h; 60 s when it doesn't say) and doesn't use up a try: the
 * endpoint is up, our budget just ran out. Those waits stop once they add up
 * to maxRateLimitWaitMs (default 2 h). Other transient failures (see
 * SparqlError.transient) get bounded exponential backoff: 5 tries, 2s
 * doubling, ~30s in total. Other errors propagate immediately.
 */
export async function sparqlSelectWithRetry(
  query: string,
  opts?: SparqlOptions & RetryOptions,
): Promise<SparqlBinding[]> {
  const tries = opts?.tries ?? 5;
  const maxRetryAfter = opts?.maxRetryAfterMs ?? 60 * 60_000;
  const fallback = opts?.rateLimitFallbackMs ?? 60_000;
  const maxRateLimitWait = opts?.maxRateLimitWaitMs ?? 2 * 60 * 60_000;
  let delay = opts?.baseDelayMs ?? 2000;
  let attempt = 0;
  let rateLimitWaited = 0;
  for (;;) {
    try {
      return await sparqlSelect(query, opts);
    } catch (err) {
      if (!(err instanceof SparqlError && err.transient)) throw err;
      if (err.rateLimited) {
        const wait =
          err.retryAfterMs === null
            ? fallback
            : Math.min(err.retryAfterMs + RETRY_AFTER_SLACK_MS, maxRetryAfter);
        if (rateLimitWaited + wait > maxRateLimitWait) throw err;
        rateLimitWaited += wait;
        console.warn(
          `SPARQL rate-limited, waiting ${Math.round(wait / 1000)}s` +
            `${err.retryAfterMs === null ? "" : " as asked"}: ${err.message.slice(0, 200)}`,
        );
        await sleep(wait);
        continue;
      }
      if (++attempt >= tries) throw err;
      console.warn(
        `SPARQL attempt ${attempt}/${tries} failed, retrying in ${delay}ms: ${err.message.slice(0, 120)}`,
      );
      await sleep(delay);
      delay *= 2;
    }
  }
}

const PREFIXES = `PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX p: <http://www.wikidata.org/prop/>
PREFIX ps: <http://www.wikidata.org/prop/statement/>
PREFIX pq: <http://www.wikidata.org/prop/qualifier/>
PREFIX wikibase: <http://wikiba.se/ontology#>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX schema: <http://schema.org/>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
`;

const DEFAULT_USER_AGENT =
  "mergers-and-acquisitions/0.1 (https://github.com/connorshea; Wikidata merge tool)";

/** One term binding in a SPARQL JSON result row. */
export interface SparqlTerm {
  type: string;
  value: string;
  datatype?: string;
  "xml:lang"?: string;
}
export type SparqlBinding = Record<string, SparqlTerm | undefined>;

export interface SparqlOptions {
  /** Override the endpoint (defaults to WIKIDATA_SPARQL_ENDPOINT env, then QLever). */
  endpoint?: string;
  userAgent?: string;
}

function resolveEndpoint(opts?: SparqlOptions): string {
  if (opts?.endpoint) return opts.endpoint;
  // process may be undefined in a Worker; guard rather than assume Node.
  const fromEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.WIKIDATA_SPARQL_ENDPOINT;
  return fromEnv ?? DEFAULT_SPARQL_ENDPOINT;
}

/**
 * QLever's 429 for a query that hit its time limit or was cancelled
 * ("Operation timed out.", CancellationException in its Server.cpp).
 */
const QUERY_TIMEOUT_RE = /\btimed?\s?out\b|\bcancell?ed\b/i;

/** Run a SPARQL SELECT and return its result bindings. Throws on a non-2xx. */
export async function sparqlSelect(query: string, opts?: SparqlOptions): Promise<SparqlBinding[]> {
  let res: Response;
  let raw: string;
  try {
    res = await fetch(resolveEndpoint(opts), {
      method: "POST",
      headers: {
        Accept: "application/sparql-results+json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": opts?.userAgent ?? DEFAULT_USER_AGENT,
      },
      body: new URLSearchParams({ query: PREFIXES + query }),
    });
    raw = await res.text();
  } catch (err) {
    // No (complete) response: the connection failed or dropped mid-body.
    const reason = err instanceof Error ? err.message : "unknown error";
    throw new SparqlError(`SPARQL request failed: ${reason}`, null, { cause: err });
  }
  if (!res.ok) {
    // Only a rate limit or an outage names a wait; a bad query's error text
    // could quote anything.
    const retryAfterMs =
      res.status === 429 || res.status === 503
        ? parseRetryAfter(res.headers.get("Retry-After"), raw)
        : null;
    const timedOut = res.status === 429 && retryAfterMs === null && QUERY_TIMEOUT_RE.test(raw);
    throw new SparqlError(
      `SPARQL request failed (${res.status}): ${raw.slice(0, 300)}`,
      res.status,
      { retryAfterMs, timedOut },
    );
  }
  return parseSparqlResults(raw);
}

/**
 * Parse a SPARQL JSON results body into bindings. QLever occasionally emits a
 * raw C0 control character (a stray newline/tab in a label or description)
 * *inside* a JSON string literal, which is invalid JSON and makes a plain
 * JSON.parse throw on the whole (multi-MB) payload. Replace raw control chars
 * with a space first; the response is compact so this only touches in-string
 * junk, and escaped sequences like "\n" are two characters and left intact.
 */
export function parseSparqlResults(raw: string): SparqlBinding[] {
  let json: { results?: { bindings?: SparqlBinding[] } };
  try {
    json = JSON.parse(raw) as typeof json;
  } catch {
    // oxlint-disable-next-line no-control-regex -- stripping raw C0 control chars is the point
    json = JSON.parse(raw.replace(/[\x00-\x1f]/g, " ")) as typeof json;
  }
  return json.results?.bindings ?? [];
}

/** "http://www.wikidata.org/entity/P1733" → "P1733". */
function localName(iri: string): string {
  const cut = Math.max(iri.lastIndexOf("/"), iri.lastIndexOf("#"));
  return cut >= 0 ? iri.slice(cut + 1) : iri;
}

export interface PropertyRow {
  pid: string; // "P1733"
  label: string; // "Steam application ID"
  datatype: string | null; // "ExternalId", "WikibaseItem", …
  formatterUrl: string | null; // P1630 with "$1" placeholder, preferred rank; null if none
  // instance of (P31) Q24075706 — an authority-control property whose service
  // sources its ids *from* Wikidata (vglist, VNDB, MusicBrainz, …). See the
  // properties table / MIRRORED_ID_PROPS: such ids are neither match nor
  // distinctness evidence.
  mirrorsWikidata: boolean;
  // Subject type constraints (P2302 = Q21503250), null when there are none.
  // The hunt ignores an id on an item they rule out (see subject-types.ts).
  subjectTypes: SubjectTypeConstraint[] | null;
}

/**
 * "Wikidata property for authority control, with reciprocal use of Wikidata" —
 * P31 value marking a property whose external service uses Wikidata as its id
 * source. See PropertyRow.mirrorsWikidata.
 */
const RECIPROCAL_WIKIDATA_CLASS = "Q24075706";

/**
 * Fetch every Wikidata property with its English label, datatype, and formatter
 * URL in one query (~12k rows). Used to populate the `properties` table so the
 * UI can show property names instead of bare Pxxx ids and turn external-id
 * values into links.
 *
 * The formatter URL comes from the *truthy* predicate `wdt:P1630`, which returns
 * only the best-rank statement(s) — so when a property carries several formatter
 * URLs (as Steam application ID does) the preferred one wins automatically. A
 * property with two equally-ranked formatters yields duplicate rows; we keep the
 * first and dedupe by pid.
 */
export async function fetchAllProperties(opts?: SparqlOptions): Promise<PropertyRow[]> {
  const query = `SELECT ?p ?pLabel ?type ?formatter ?mirrors WHERE {
  ?p a wikibase:Property .
  ?p wikibase:propertyType ?type .
  ?p rdfs:label ?pLabel .
  FILTER(lang(?pLabel) = "en")
  OPTIONAL { ?p wdt:P1630 ?formatter . }
  OPTIONAL { ?p wdt:P31 wd:${RECIPROCAL_WIKIDATA_CLASS} . BIND(true AS ?mirrors) }
}`;
  const bindings = await sparqlSelectWithRetry(query, opts);
  const subjectTypes = await fetchSubjectTypes(opts);
  const byPid = new Map<string, PropertyRow>();
  for (const b of bindings) {
    if (!b.p || !b.pLabel) continue;
    const pid = localName(b.p.value);
    if (!/^P\d+$/.test(pid)) continue;
    const mirrors = b.mirrors?.value === "true";
    const existing = byPid.get(pid);
    if (existing) {
      // Same property, extra binding (e.g. a second formatter) — keep the first
      // formatter seen, and OR the mirrors flag across the property's rows.
      if (!existing.formatterUrl && b.formatter) existing.formatterUrl = b.formatter.value;
      if (mirrors) existing.mirrorsWikidata = true;
      continue;
    }
    byPid.set(pid, {
      pid,
      label: b.pLabel.value,
      datatype: b.type ? localName(b.type.value) : null,
      formatterUrl: b.formatter?.value ?? null,
      mirrorsWikidata: mirrors,
      subjectTypes: subjectTypes.get(pid) ?? null,
    });
  }
  return [...byPid.values()];
}

/**
 * Every property tagged P31 = Q24075706 — the set fetchAllProperties flags as
 * `mirrorsWikidata`, on its own for callers without the properties table.
 */
export async function fetchMirroredProps(opts?: SparqlOptions): Promise<Set<string>> {
  const bindings = await sparqlSelectWithRetry(
    `SELECT ?p WHERE { ?p wdt:P31 wd:${RECIPROCAL_WIKIDATA_CLASS} . }`,
    opts,
  );
  const pids = new Set<string>();
  for (const b of bindings) {
    const pid = b.p && localName(b.p.value);
    if (pid && /^P\d+$/.test(pid)) pids.add(pid);
  }
  return pids;
}

const isQid = (id: string): boolean => /^Q\d+$/.test(id);

/**
 * Every property's subject type constraints, keyed by pid: the classes and
 * relation of each non-deprecated constraint statement, then its exceptions
 * in a second query (a property can list hundreds, which one query would
 * multiply by its classes). Matches subjectTypesFromEntity, the dump path.
 */
export async function fetchSubjectTypes(
  opts?: SparqlOptions,
): Promise<Map<string, SubjectTypeConstraint[]>> {
  const constraint = `?st ps:P2302 wd:${SUBJECT_TYPE_CONSTRAINT} ; wikibase:rank ?rank .
  FILTER(?rank != wikibase:DeprecatedRank)`;
  const classes = await sparqlSelectWithRetry(
    `SELECT ?p ?st ?cls ?rel WHERE {
  ?p p:P2302 ?st .
  ${constraint}
  ?st pq:P2308 ?cls .
  OPTIONAL { ?st pq:P2309 ?rel . }
}`,
    opts,
  );
  const exceptions = await sparqlSelectWithRetry(
    `SELECT ?st ?exc WHERE {
  ${constraint}
  ?st pq:P2303 ?exc .
}`,
    opts,
  );
  const byStatement = new Map<string, { pid: string; constraint: SubjectTypeConstraint }>();
  for (const b of classes) {
    if (!b.p || !b.st || !b.cls) continue;
    const pid = localName(b.p.value);
    const cls = localName(b.cls.value);
    if (!/^P\d+$/.test(pid) || !isQid(cls)) continue;
    let entry = byStatement.get(b.st.value);
    if (!entry) {
      entry = { pid, constraint: { classes: [], relation: "either", exceptions: [] } };
      byStatement.set(b.st.value, entry);
    }
    const { constraint: c } = entry;
    if (!c.classes.includes(cls)) c.classes.push(cls);
    const relation = b.rel && RELATION_QIDS[localName(b.rel.value)];
    if (relation) c.relation = relation;
  }
  for (const b of exceptions) {
    const c = b.st && byStatement.get(b.st.value)?.constraint;
    const exc = b.exc && localName(b.exc.value);
    if (c && exc && isQid(exc) && !c.exceptions.includes(exc)) c.exceptions.push(exc);
  }
  const byPid = new Map<string, SubjectTypeConstraint[]>();
  for (const { pid, constraint: c } of byStatement.values()) {
    const list = byPid.get(pid);
    if (list) list.push(c);
    else byPid.set(pid, [c]);
  }
  return byPid;
}

/**
 * Chunks given up on in a row before a chunked lookup decides the endpoint is
 * down (SparqlOutageError).
 */
export const MAX_CONSECUTIVE_GIVE_UPS = 3;

/**
 * Thrown by a chunked lookup once MAX_CONSECUTIVE_GIVE_UPS chunks in a row
 * have been given up on. Each give-up is already a run of failed attempts
 * (sparqlSelectWithRetry: five tries over ~30 s of backoff, ~70 s in all when
 * connections time out), so several in a row means the endpoint is down, not
 * that one query is heavy; carrying on would spend hours failing every chunk
 * (~7 h for the weekly place sync's ~360 chunks). Rows written before it stay;
 * the job exits 1 and the next run retries.
 *
 * A rate limit doesn't count: sparqlSelectWithRetry waits out a 429 for as
 * long as the server asks, so a chunk is only given up on over a rate limit
 * after hours of waiting (maxRateLimitWaitMs), which does look like an outage.
 */
export class SparqlOutageError extends Error {
  constructor(name: string, last: SparqlError) {
    super(
      `${name}: ${MAX_CONSECUTIVE_GIVE_UPS} chunks in a row failed, so the SPARQL endpoint ` +
        `looks down; stopping (${last.message.slice(0, 120)})`,
      { cause: last },
    );
    this.name = "SparqlOutageError";
  }
}

/**
 * Tracks a chunked lookup's give-ups in a row: `gaveUp` throws
 * SparqlOutageError at MAX_CONSECUTIVE_GIVE_UPS, and `succeeded` resets the
 * count, so a lone bad chunk is still just skipped.
 */
function outageGuard(name: string): { gaveUp(err: SparqlError): void; succeeded(): void } {
  let inARow = 0;
  return {
    gaveUp(err) {
      if (++inARow >= MAX_CONSECUTIVE_GIVE_UPS) throw new SparqlOutageError(name, err);
    },
    succeeded() {
      inARow = 0;
    },
  };
}

/** Options for the chunked QID lookups (fetchClassAncestors, fetchPlaceAncestors). */
export type ChunkedLookupOptions = SparqlOptions &
  RetryOptions & {
    pauseMs?: number;
    /** Called after each chunk is fetched or skipped, with the ids done so far. */
    onProgress?: (done: number, total: number) => void;
  };

/**
 * Run `query` over the given QIDs (deduplicated) `size` at a time, pausing
 * between chunks, and hand each chunk's bindings to `onChunk`. A chunk that
 * keeps failing transiently is skipped and its QIDs returned, unless it's the
 * MAX_CONSECUTIVE_GIVE_UPS-th in a row (SparqlOutageError); any other error
 * propagates. `onChunk` is awaited before the next chunk. `name` and `unit`
 * label the give-up message ("class ancestors", "classes").
 */
async function chunkedLookup(
  ids: string[],
  size: number,
  describe: { name: string; unit: string },
  query: (slice: string[]) => string,
  onChunk: (slice: string[], bindings: SparqlBinding[]) => void | Promise<void>,
  opts?: ChunkedLookupOptions,
): Promise<string[]> {
  const unique = [...new Set(ids)].filter(isQid);
  const failed: string[] = [];
  const guard = outageGuard(describe.name);
  let first = true;
  let done = 0;
  for (const slice of chunk(unique, size)) {
    if (!first) await sleep(opts?.pauseMs ?? CHUNK_PAUSE_MS);
    first = false;
    done += slice.length;
    let bindings: SparqlBinding[] | null = null;
    try {
      bindings = await sparqlSelectWithRetry(query(slice), opts);
    } catch (err) {
      if (!(err instanceof SparqlError && err.transient)) throw err;
      console.error(
        `${describe.name}: giving up on ${slice.length} ${describe.unit} (${slice[0]}…): ${err.message.slice(0, 120)}`,
      );
      failed.push(...slice);
      guard.gaveUp(err);
    }
    if (bindings) {
      guard.succeeded();
      await onChunk(slice, bindings);
    }
    opts?.onProgress?.(done, unique.length);
  }
  return failed;
}

export interface ClassAncestorsResult {
  /**
   * Each looked-up class's ancestors along P279* (itself included) that some
   * subject type constraint names. Every class of a chunk that came back has
   * an entry, so a missing class is one whose lookup failed.
   */
  ancestors: Map<string, string[]>;
  /** Classes whose lookup still failed after retries. */
  failed: string[];
}

/** Classes per ancestor lookup; each has a dozen or so constraint-class ancestors. */
const ANCESTOR_CHUNK = 1000;

/**
 * Look up the given classes' ancestors, keeping only those a subject type
 * constraint names: all the scorer's constraint check needs, and a small
 * fraction of each class's full P279* closure. The class itself counts as
 * one of its ancestors (a zero-length path) and is always recorded, so that
 * "looked up, no constraint class above it" is told apart from "not looked
 * up". A chunk that keeps failing is skipped and reported in `failed`.
 */
export async function fetchClassAncestors(
  classes: string[],
  opts?: ChunkedLookupOptions,
): Promise<ClassAncestorsResult> {
  const ancestors = new Map<string, string[]>();
  const failed = await chunkedLookup(
    classes,
    ANCESTOR_CHUNK,
    { name: "class ancestors", unit: "classes" },
    (slice) => `SELECT DISTINCT ?c ?anc WHERE {
  VALUES ?c { ${slice.map((q) => `wd:${q}`).join(" ")} }
  ?c wdt:P279* ?anc .
  ?st ps:P2302 wd:${SUBJECT_TYPE_CONSTRAINT} ; pq:P2308 ?anc .
}`,
    (slice, bindings) => {
      for (const cls of slice) ancestors.set(cls, [cls]);
      for (const b of bindings) {
        if (!b.c || !b.anc) continue;
        const cls = localName(b.c.value);
        const anc = localName(b.anc.value);
        const list = ancestors.get(cls);
        if (list && anc !== cls && isQid(anc)) list.push(anc);
      }
    },
    opts,
  );
  return { ancestors, failed };
}

export interface PlaceAncestorsResult {
  /**
   * Each looked-up place's ancestors along P131+ (itself excluded), each
   * flagged when it is a country (COUNTRY_CLASSES). A place with no ancestors
   * has no entry.
   */
  ancestors: Map<string, { ancestor: string; country: boolean }[]>;
  /** Places whose lookup still failed after retries. */
  failed: string[];
}

/** Places per ancestor lookup; each has a handful of P131 ancestors. */
const PLACE_CHUNK = 1000;

/**
 * Look up the given places' ancestors along "located in the administrative
 * territorial entity" (P131+), and which of them are countries. A chunk that
 * keeps failing is skipped and reported in `failed`.
 *
 * With `onChunk`, each chunk's places and their ancestors are handed to it
 * (awaited before the next chunk) instead of collected, so a caller writing
 * them out never holds them all at once; `ancestors` then comes back empty.
 */
export async function fetchPlaceAncestors(
  places: string[],
  opts?: ChunkedLookupOptions & {
    onChunk?: (places: string[], ancestors: PlaceAncestorsResult["ancestors"]) => Promise<void>;
  },
): Promise<PlaceAncestorsResult> {
  const all: PlaceAncestorsResult["ancestors"] = new Map();
  const countryClasses = COUNTRY_CLASSES.map((q) => `wd:${q}`).join(" ");
  const failed = await chunkedLookup(
    places,
    PLACE_CHUNK,
    { name: "place ancestors", unit: "places" },
    (slice) => `SELECT DISTINCT ?p ?anc ?country WHERE {
  VALUES ?p { ${slice.map((q) => `wd:${q}`).join(" ")} }
  ?p wdt:P131+ ?anc .
  OPTIONAL { ?anc wdt:P31 ?cc . VALUES ?cc { ${countryClasses} } BIND(true AS ?country) }
}`,
    async (slice, bindings) => {
      const ancestors: typeof all = opts?.onChunk ? new Map<string, never[]>() : all;
      for (const b of bindings) {
        if (!b.p || !b.anc) continue;
        const place = localName(b.p.value);
        const anc = localName(b.anc.value);
        if (!isQid(place) || !isQid(anc) || anc === place) continue;
        const country = b.country?.value === "true";
        let list = ancestors.get(place);
        if (!list) ancestors.set(place, (list = []));
        const seen = list.find((e) => e.ancestor === anc);
        if (seen) seen.country ||= country;
        else list.push({ ancestor: anc, country });
      }
      await opts?.onChunk?.(slice, ancestors);
    },
    opts,
  );
  return { ancestors: all, failed };
}

export interface EntityLabelRow {
  qid: string; // "Q744038"
  label: string; // "role-playing video game"
}

/** QIDs per VALUES lookup chunk (labels + descriptions). ~2s per 2000 on QLever. */
const VALUES_CHUNK = 2000;
/**
 * Smallest slice a failing chunk is split down to before its QIDs are given up
 * on (2000 → 1000 → … → 125: at most 4 halvings).
 */
const MIN_SPLIT_CHUNK = 125;
/**
 * Pause between chunks so a many-chunk run stays gentle on QLever. At 300ms a
 * full run (~600 chunks) drew a 429 every few chunks; ~1s is QLever's ask.
 */
const CHUNK_PAUSE_MS = 1000;

export interface EntityLabelsProgress {
  /** QIDs looked up so far (successfully or skipped). */
  done: number;
  /** QIDs to look up in total. */
  total: number;
  /** Labels passed to `onRows` so far. */
  fetched: number;
  /** QIDs skipped so far. */
  failed: number;
}

export interface FetchEntityLabelsOptions extends SparqlOptions, RetryOptions {
  /** Pause between chunk requests (ms). */
  pauseMs?: number;
  /** Called after each chunk (or split slice) is fetched or skipped. */
  onProgress?: (progress: EntityLabelsProgress) => void;
}

export interface FetchEntityLabelsResult {
  /** Labels passed to `onRows` in total. */
  fetched: number;
  /** QIDs whose lookup still failed after retries and splitting. */
  failedQids: string[];
}

/**
 * Fetch English (falling back to `mul`) labels for the given item QIDs — the
 * entities shown by name in the comparison view (genre, platform, developer,
 * instance of, …) — handing each chunk's labels to `onRows` as it arrives so
 * the caller can persist progress incrementally.
 *
 * The caller passes the QID set enumerated from our own `items` (see
 * referencedItemQids + server/entity-labels-sync.ts). The old approach instead
 * asked QLever to *derive* that set with an unbound predicate
 * (`?game ?claim ?v`), which forced it to sort every game statement and
 * reliably timed out. Looking labels up directly with `VALUES ?v` is an index
 * hit per QID (~2s per 2000) and barely loads QLever.
 *
 * Resilient to QLever flakiness: each request retries transient failures with
 * backoff (sparqlSelectWithRetry); a chunk that still fails is split in half
 * and each half retried (a smaller query needs less of QLever's memory), down
 * to MIN_SPLIT_CHUNK. QIDs that fail even then are skipped and returned in
 * `failedQids` rather than aborting the run, unless that's the
 * MAX_CONSECUTIVE_GIVE_UPS-th give-up in a row: then the endpoint looks down
 * and it throws SparqlOutageError. Non-transient errors (a bad query) and
 * errors thrown by `onRows` still propagate.
 *
 * `mul` is Wikidata's language-agnostic label; we prefer `en` and fall back to
 * `mul`, matching primaryLabel().
 */
export async function fetchEntityLabels(
  qids: string[],
  onRows: (rows: EntityLabelRow[]) => Promise<void>,
  opts?: FetchEntityLabelsOptions,
): Promise<FetchEntityLabelsResult> {
  const unique = [...new Set(qids)].filter((q) => /^Q\d+$/.test(q));
  const pauseMs = opts?.pauseMs ?? CHUNK_PAUSE_MS;
  const result: FetchEntityLabelsResult = { fetched: 0, failedQids: [] };
  // Only a final give-up counts toward an outage: a chunk that fails and is
  // split in half is the expected way past a heavy result.
  const guard = outageGuard("entity labels");
  let first = true;

  async function lookup(slice: string[]): Promise<void> {
    if (!first) await sleep(pauseMs);
    first = false;
    let bindings: SparqlBinding[];
    try {
      bindings = await sparqlSelectWithRetry(entityLabelsQuery(slice), opts);
    } catch (err) {
      if (!(err instanceof SparqlError && err.transient)) throw err;
      if (slice.length > MIN_SPLIT_CHUNK) {
        const mid = Math.ceil(slice.length / 2);
        console.warn(
          `entity labels: ${slice.length}-QID chunk failed, splitting (${err.message.slice(0, 120)})`,
        );
        await lookup(slice.slice(0, mid));
        await lookup(slice.slice(mid));
        return;
      }
      console.error(
        `entity labels: giving up on ${slice.length} QIDs (${slice[0]}…): ${err.message.slice(0, 120)}`,
      );
      result.failedQids.push(...slice);
      reportProgress(slice.length);
      guard.gaveUp(err);
      return;
    }
    guard.succeeded();
    const rows = bestLabels(bindings);
    if (rows.length > 0) await onRows(rows);
    result.fetched += rows.length;
    reportProgress(slice.length);
  }

  let done = 0;
  function reportProgress(sliceLength: number): void {
    done += sliceLength;
    opts?.onProgress?.({
      done,
      total: unique.length,
      fetched: result.fetched,
      failed: result.failedQids.length,
    });
  }

  for (const slice of chunk(unique, VALUES_CHUNK)) await lookup(slice);
  return result;
}

function entityLabelsQuery(qids: string[]): string {
  const values = qids.map((q) => `wd:${q}`).join(" ");
  return `SELECT ?v ?vLabel WHERE {
  VALUES ?v { ${values} }
  ?v rdfs:label ?vLabel .
  FILTER(lang(?vLabel) IN ("en", "mul"))
}`;
}

/** A QID can return both an en and a mul label; keep en, fall back to mul. */
function bestLabels(bindings: SparqlBinding[]): EntityLabelRow[] {
  const best = new Map<string, { en?: string; mul?: string }>();
  for (const b of bindings) {
    if (!b.v || !b.vLabel) continue;
    const qid = localName(b.v.value);
    if (!/^Q\d+$/.test(qid)) continue;
    const entry = best.get(qid) ?? {};
    if (b.vLabel["xml:lang"] === "en") entry.en = b.vLabel.value;
    else if (b.vLabel["xml:lang"] === "mul") entry.mul = b.vLabel.value;
    best.set(qid, entry);
  }
  const rows: EntityLabelRow[] = [];
  for (const [qid, { en, mul }] of best) {
    const label = en ?? mul;
    if (label) rows.push({ qid, label });
  }
  return rows;
}
