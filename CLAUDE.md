<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->

# Mergers & Acquisitions — project notes

Full-stack app for finding, ranking, reviewing, and (eventually) applying
Wikidata merge candidates. Runs on **Wikimedia Toolforge**:
a **Hono** (Node) web server + **Drizzle** on **MariaDB**, with a Vite+ / React 19
SPA client. (Migrated off Void/Cloudflare Workers+D1 — see the `migrate/toolforge`
branch history.)

**Item scope** — it began with video games and is steadily widening toward all
non-scholarly items (PLAN.md roadmap). The mirror holds the `instance of` (P31)
classes listed in `IMPORT_CLASS_GROUPS` (`src/lib/import-classes.ts`), grouped
by WikiProject: video games (games, series, DLC, developers, publishers,
characters, mods), anime & manga, board games / TTRPGs, books and literary
works, comics, companies, fictional characters, film & TV, music (albums,
singles, tracks, groups, labels), podcasts, and point places (museums, railway
stations, stadiums, airports, schools, universities, libraries, hospitals,
church buildings — `pointPlace`, compared by coordinates). Humans (Q5) are
imported **selectively** (`SelectiveImport`: linked from in-scope items, a
listed occupation, or a listed database id). Matching is on the exact class
QID — subclasses are not expanded — so widening scope means adding a class
there; the importer's pre-filter, its P31 check, and the candidates type filter
all read that list. Don't assume an item is a video game: some scorer
heuristics in `compare.ts` are still game-specific, and the eval set
(`eval-data/`) deliberately spans people, companies, works and places.
Still out of scope: scholarly articles, Wikimedia categories/templates/
disambiguations, taxa/genes/astronomy, and settlements/geographic features.

Layout:

- `server/` — the Hono app (`app.ts`, listener in `index.ts`) and its routers
  (`candidates.ts`, `edits.ts` for the Wikidata merge / "different from"
  endpoints; `candidate-summary.ts` holds the
  shared wire shape); the Wikidata Action API edit client
  (`wikidata-client.ts`: token refresh, asserted CSRF token, `maxlag`/`badtoken`
  retries, error mapping) and the per-user edit `rate-limit.ts`; the Drizzle
  handle (`db.ts`) + connection config (`db-config.ts`); the sync write
  paths (`*-sync.ts`); the hunt (`hunt.ts`, scan→score→upsert in one pass); and
  the dump import (`dump-import.ts`: streams the Wikidata entity JSON dump from
  Toolforge's `/public/dumps` NFS mount, pre-filters on the import classes'
  `"numeric-id":` values,
  upserts items + external ids + item values (`item_values`: the P31/P279 and
  place-property QIDs the class/place-ancestor syncs collect) + properties,
  prunes what left the dump);
  `class-ancestors.ts` rebuilds `class_ancestors` (our items' classes →
  ancestors named by subject type constraints) after the weekly property sync.
  `place-ancestors.ts` rebuilds `place_ancestors` (our items' place values →
  their P131+ ancestors, flagged when a country) weekly via
  `jobs/sync-place-ancestors.ts`; `src/lib/places.ts` turns it into the
  `ScoreOptions.placeContainment` check (Akasaka in Tokyo → similar).
- `server/auth/` — Wikimedia OAuth 2.0 login (`oauth.ts` routes), cookie
  sessions + `requireUser` (`session.ts`), encrypted token
  storage + refresh (`tokens.ts`, `crypto.ts`), and the same-origin CSRF guard.
  Config is read from env on each call (`config.ts`); see `.env.example`.
  Every Wikidata edit attempt lands in the `wikidata_edits` audit table.
- `jobs/` — Toolforge scheduled jobs (`hunt.ts`, `import-dump.ts`, `sync-*.ts`),
  run via `node` (native TS type-stripping). Declared in `jobs.yaml`
  (`toolforge jobs load`); `import-dump` needs `mount: all` to see the dump.
- `src/lib/subject-types.ts` — the subject type constraint check behind
  `ScoreOptions.isInapplicableId`: an external id whose constraint excludes both
  items (a person id on two works) is ignored; fails open on unsynced data.
- `src/lib/wikibase.ts` — the Wikibase entity-JSON → `Item` adapter shared by
  the dump import, `scripts/import-items.ts`, and the eval script (datatype-exact
  ids, time precision kept, descriptions/aliases/sitelinks carried).
- `db/` — the MySQL-dialect schema (`schema.ts`) and drizzle-kit migrations
  (`migrations/`, generated via `pnpm db:generate`).
- `src/` — the React SPA; DOM-free heuristics (comparison + `scoreCandidate`) in
  `src/lib/compare.ts`; the derived DB columns (`primaryLabel`, `externalIdRows`)
  in `src/lib/wikidata.ts`;
  the typed API client in `src/lib/client.ts`.

DB notes: prod is **MariaDB 12.2 on Trove** (Cloud VPS), so check SQL features
against 12.2 (CI's `db` job runs `mariadb:12.2`). MariaDB uses Drizzle's **MySQL
dialect** (`mysql-core` + `mysql2`, `mode: "default"`; drizzle-kit
`dialect: "mysql"`) — there is no `mariadb` dialect.
JSON columns use a custom type that (de)serializes in the ORM layer, because mysql2
returns MariaDB `JSON` (a `LONGTEXT` alias) as a string. `datetime` columns are
`mode: "string"` paired with the driver's `dateStrings: true`. The database is
created with the **`utf8mb4_bin`** collation (all string columns inherit it), so
comparisons are exact/case-sensitive — correct for external identifiers and a
match for SQLite's binary default; candidate search still folds case because it
lowercases both sides explicitly. Local dev DB is Homebrew MariaDB
(`mergers`/`mergers`, `utf8mb4` / `utf8mb4_bin`); see `.env.example`.

## SPARQL: always use QLever, never Blazegraph WDQS

All SPARQL against Wikidata goes through **WMF's QLever-backed query service**,
`https://query-next.wikidata.org/sparql` (WDQS v2, public since 23 Nov 2026).
It is dramatically faster than the Blazegraph Wikidata Query Service, which is
due to be switched off around 30 June 2027. Like WDQS v1 it holds the **main
graph only** (scholarly articles live on `query-scholarly-next`), which is fine
since they're out of scope. Override with the `WIKIDATA_SPARQL_ENDPOINT` env
var; the public QLever mirror (`https://qlever.dev/api/wikidata`, no timeout,
but a 600s-per-hour query-time budget per client) is the fallback. Blazegraph
WDQS (`https://query.wikidata.org/sparql`) is never the default. Limits on
query-next: a 60s backend timeout and roughly 4 queries/s, 240/min per IP or
User-Agent, so keep each chunk well under a minute. Declare every `PREFIX` on
each query (wd/wdt/p/ps/wikibase/rdfs/schema/skos) and don't rely on Blazegraph
extensions (named subqueries, MWAPI; query-next proxies the `wikibase:label`
service, qlever.dev doesn't), so the queries run on either QLever. Send a
descriptive User-Agent, pace requests (~1s apart), and on 429 wait as long as
the server asks (`sparqlSelectWithRetry` does).

## Running tooling inside the Claude Code sandbox

The sandbox blocks writes to the usual global cache dirs, so `vp`, `pnpm`, and
`git commit` (via the pre-commit hook, which runs `vp check --fix`) fail unless
these are redirected into the writable `$TMPDIR` first:

```sh
export npm_config_cache="$TMPDIR/npm-cache" \
       npm_config_devdir="$TMPDIR/node-gyp"
```

Set those before any `git commit`, `pnpm add`, or `vp check/test`. Other sandbox
notes:

- Run the binaries directly (`node_modules/.bin/vp`, `node_modules/.bin/drizzle-kit`),
  not `pnpm run <script>` — pnpm's `prepare`/verify steps try to write to
  `.git/config` and fail under the sandbox.
- `vp dev` / `pnpm dev` and `/usr/bin/time -l` do **not** work in-sandbox (Vite's
  dev watcher exhausts FSEvents; `sysctl` is blocked). They work on the user's
  machine; don't hand them to the user as a sandbox verification step.
- The user's local Homebrew MariaDB **is reachable from the sandbox** over TCP:
  pass `allowed_domains: ["127.0.0.1:3306"]` on the Bash call (unix sockets are
  blocked, and so is starting a sandbox-local `mariadbd`). Never run anything
  destructive against the `mergers` dev DB (the import is expensive). For the
  DB-backed tests use the dedicated `test_mergers` database — the `mergers`
  user may create `test_*` databases itself — via
  `DB_TEST=1 DB_NAME=test_mergers node_modules/.bin/vp test --run`.
  Jobs / `db:migrate` against the real dev DB stay on the user's
  machine or Toolforge.
- `drizzle-kit generate` is offline (diffs the schema against `db/migrations/meta`),
  so it runs in-sandbox with no DB at all; `migrate`/`push`/`studio` need the
  DB (reachable as above, but only ever point them at `test_mergers`).
- macOS has no `timeout`; use `perl -e 'alarm N; exec @ARGV' <cmd>` and redirect
  `< /dev/null` for anything that might prompt.
