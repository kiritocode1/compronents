import { matchesDateRange, parseTimeQuery } from "../search-time.ts";
import { resourceText, seedCatalog } from "./catalog.ts";
import { getInspirationDatabase, type InspirationDatabase } from "./db.ts";
import {
  analyzeQuery,
  candidateText,
  constraintTsQuery,
  correctQuery,
  coverage,
  meetsConstraints,
  nearbyCoverage,
  type QueryAnalysis,
  queryTerms,
} from "./query.ts";
import type { RerankClient } from "./rerank.ts";
import {
  effectivePreferences,
  feedbackScores,
  importCatalog,
  logMiss,
  passagesFor,
  preferences,
} from "./store.ts";
import {
  InspirationError,
  type Passage,
  type PersonalPreference,
  type Resource,
  type RetrievalHit,
  type RetrievalRequest,
  type RetrievalResult,
  type Viewer,
} from "./types.ts";
import { parseRetrieval } from "./validation.ts";

let dictionary:
  | { known: Map<string, Set<number>>; titles: Set<string> }
  | undefined;
function spellingDictionary() {
  if (dictionary) return dictionary;
  const known = new Map<string, Set<number>>();
  for (const [index, resource] of seedCatalog().entries()) {
    const words = queryTerms(resourceText(resource));
    for (const word of words) {
      const context = known.get(word) ?? new Set<number>();
      context.add(index);
      known.set(word, context);
    }
  }
  dictionary = {
    known,
    titles: new Set(
      seedCatalog().flatMap((resource) =>
        queryTerms(
          [resource.title, ...resource.stack, ...resource.useFor].join(" "),
        ),
      ),
    ),
  };
  return dictionary;
}

function normalized(text: string) {
  return text.toLowerCase().trim().replace(/\s+/g, " ");
}

/** True when the resource is the type and size the query asked for (typeIntent). */
function fitsIntent(resource: Resource, query: QueryAnalysis) {
  const types = resource.type ?? [];
  if (query.types.length && !types.some((type) => query.types.includes(type)))
    return false;
  return !query.small || resource.size === "small";
}

function exactResource(resource: Resource, query: string) {
  const q = normalized(query);
  return (
    q === normalized(resource.title) ||
    q === normalized(resource.href) ||
    q === resource.id ||
    resource.aliases.includes(q)
  );
}

interface Dependencies {
  db?: InspirationDatabase | null;
  /** Injectable so a test can force the degraded path without a database error. */
  semantic?: (db: InspirationDatabase, query: string) => Promise<string[]>;
  /** Gateway rerank and expansion. Absent by default; tests inject a stub. */
  rerank?: RerankClient;
}

/**
 * Nearest neighbours by cosine distance over the HNSW index. `embedding_for_query`
 * is the query-side counterpart to `embedding_for_passage`: bge models prefix the
 * two differently, so using the passage function here would quietly rank worse.
 */
async function semanticCandidates(
  db: InspirationDatabase,
  text: string,
): Promise<string[]> {
  const rows = await db.query<{ id: string }>(
    `SELECT id FROM inspiration_resources
     WHERE active AND embedding IS NOT NULL
     ORDER BY embedding <=> rag_bge_small_en_v15.embedding_for_query($1)
     LIMIT 40`,
    [text],
  );
  return rows.map((row) => row.id);
}

async function lexicalCandidates(
  db: InspirationDatabase,
  text: string,
  expanded: string,
  constraints: string,
) {
  const terms = [
    ...new Set(expanded.toLowerCase().match(/[a-z0-9]+/g) ?? []),
  ].slice(0, 96);
  const tsquery = terms.join(" | ");
  return Promise.all([
    db.query<{ id: string }>(
      `SELECT id FROM inspiration_resources WHERE active AND
      ($1 = '' OR search_vector @@ to_tsquery('english', $1))
      ORDER BY ts_rank_cd(search_vector, to_tsquery('english', $1)) DESC, id LIMIT 120`,
      [tsquery],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM inspiration_resources WHERE active AND
      ($1 <% search_text OR lower(document->>'title') = lower($1) OR id = $1 OR canonical_url = $1 OR
       id IN (SELECT resource_id FROM inspiration_aliases WHERE alias = $1))
      ORDER BY (lower(document->>'title') = lower($1) OR id = $1 OR canonical_url = $1) DESC,
        word_similarity($1, search_text) DESC, id LIMIT 60`,
      [text],
    ),
    db.query<{ id: string; resource_id: string }>(
      `SELECT p.id, p.resource_id FROM inspiration_passages p
      JOIN inspiration_resources r ON r.id = p.resource_id AND r.active
      WHERE p.active AND $1 <> '' AND p.search_vector @@ to_tsquery('english', $1)
      ORDER BY ts_rank_cd(p.search_vector, to_tsquery('english', $1)) DESC, p.id LIMIT 60`,
      [tsquery],
    ),
    constraints
      ? db.query<{ id: string }>(
          `SELECT id FROM inspiration_resources WHERE active AND search_vector @@ to_tsquery('english', $1)
      ORDER BY ts_rank_cd(search_vector, to_tsquery('english', $1)) DESC, id LIMIT 120`,
          [constraints],
        )
      : Promise.resolve([]),
  ]);
}

/**
 * One load cycle: lexical passes plus semantic recall into shared RRF, then
 * resource rows for every ranked id. Expansion reruns this with wider text;
 * RRF accumulates across cycles by design, and resources merge by id.
 */
function addRanks(rrf: Map<string, number>, ids: string[], weight = 1) {
  [...new Set(ids)].forEach((id, rank) => {
    rrf.set(id, (rrf.get(id) ?? 0) + weight / (60 + rank + 1));
  });
}

async function loadRows(
  db: InspirationDatabase,
  query: QueryAnalysis,
  text: string,
  terms: string[],
  expandedText: string,
  viewer: Viewer,
  deps: Dependencies,
  result: RetrievalResult,
  rrf: Map<string, number>,
  semanticIds: Set<string>,
): Promise<Resource[]> {
  const [fts, fuzzy, source, constrained] = await lexicalCandidates(
    db,
    query.positive,
    expandedText,
    constraintTsQuery(query),
  );
  addRanks(
    rrf,
    fts.map((row) => row.id),
  );
  addRanks(
    rrf,
    fuzzy.map((row) => row.id),
  );
  addRanks(
    rrf,
    source.map((row) => row.resource_id),
  );
  addRanks(
    rrf,
    constrained.map((row) => row.id),
  );
  // Nearest neighbours over the embedding column, joined by the same addRanks
  // the lexical passes use, so RRF and the BM25 floor are untouched. The
  // catch is the normal path on local PGlite, which has no embedding column.
  // Nearest neighbours always return something, so gibberish would otherwise
  // get a full page of confident-looking noise. Cosine distance cannot tell
  // them apart: measured against this wall, "zzzqqxx wibblefrotz" lands at
  // 0.381 while a real vague question sits at 0.397. Corpus vocabulary can:
  // the same queries score 0.00 and 0.75-1.00. So a query has to name at
  // least one thing this wall knows about before it earns semantic recall.
  const vocabulary = spellingDictionary();
  const grounded = terms.some((term) => vocabulary.known.has(term));
  if (viewer.owner && text && grounded) {
    try {
      const near = await (deps.semantic ?? semanticCandidates)(db, text);
      addRanks(rrf, near);
      for (const id of near) semanticIds.add(id);
      if (near.length) result.provider = "hybrid";
    } catch {
      // Only worth saying when the rows exist but the query could not run.
      if (db.kind === "neon")
        result.notice =
          "Semantic search is unavailable. Showing PostgreSQL matches.";
    }
  }
  const ids = [...rrf.keys()];
  const rows = await db.query<{ document: Resource }>(
    `SELECT document FROM inspiration_resources
        WHERE active AND (id = ANY($1::text[]) OR $2 = '') ORDER BY id`,
    [ids, text],
  );
  return rows.map((row) => row.document);
}

export async function retrieve(
  input: RetrievalRequest,
  viewer: Viewer,
  deps: Dependencies = {},
): Promise<RetrievalResult> {
  const request = parseRetrieval(input);
  const mode = request.mode ?? "search";
  const result: RetrievalResult = {
    query: request.query,
    mode,
    hits: [],
    provider: "postgres",
  };
  if (!request.query && !request.category) return result;
  const parsed = parseTimeQuery(request.query);
  const text = parsed.words.join(" ");
  const query = analyzeQuery(text);
  const vocabulary = spellingDictionary();
  correctQuery(query, vocabulary.known, vocabulary.titles);
  const terms = query.terms;
  let db: InspirationDatabase | null;
  try {
    db = deps.db !== undefined ? deps.db : await getInspirationDatabase();
  } catch {
    db = null;
  }
  if (!db && viewer.owner)
    throw new InspirationError(
      "Personal search is unavailable while the inspiration database is offline.",
      503,
    );

  let resources: Resource[] = [];
  let passages: Passage[] = [];
  const rrf = new Map<string, number>();
  const semanticIds = new Set<string>();
  let personal = new Map<string, PersonalPreference>();
  const adoptedScores = new Map<string, number>();
  if (db) {
    try {
      if (db.kind === "local") {
        const [row] = await db.query<{ count: number }>(
          "SELECT count(*)::integer AS count FROM inspiration_resources",
        );
        if (row.count === 0) await importCatalog(db);
      }
      resources = await loadRows(
        db,
        query,
        text,
        terms,
        candidateText(query),
        viewer,
        deps,
        result,
        rrf,
        semanticIds,
      );
      // Source evidence is only available to the owner or an authenticated read token.
      passages = await passagesFor(
        db,
        resources.map((r) => r.id),
        text,
      );
      personal = viewer.owner
        ? effectivePreferences(
            await preferences(db, request.contextKey ?? ""),
            request.contextKey ?? "",
          )
        : personal;
      // Feedback must never break ranking: a failed aggregation degrades to no nudge.
      try {
        for (const [id, score] of await feedbackScores(db))
          adoptedScores.set(id, score);
      } catch {
        /* no feedback nudge */
      }
    } catch {
      if (viewer.owner)
        throw new InspirationError(
          "Personal search is unavailable. Check database health before retrying.",
          503,
        );
      resources = seedCatalog();
      result.provider = "catalog";
      result.notice = "Database unavailable. Showing catalog text matches.";
    }
  } else {
    resources = seedCatalog();
    result.provider = "catalog";
    result.notice = "Database not connected. Showing catalog text matches.";
  }

  interface ScoreInput {
    resources: Resource[];
    request: RetrievalRequest;
    mode: RetrievalResult["mode"];
    text: string;
    terms: string[];
    analysis: QueryAnalysis;
    semanticIds: Set<string>;
    rrf: Map<string, number>;
    personal: Map<string, PersonalPreference>;
    adoptedScores: Map<string, number>;
    passages: Passage[];
    owner: boolean;
  }

  /** Score every resource against the analyzed query. Pure over loaded rows:
   *  a second call with merged variants rescores without new database passes. */
  function scoreAll(input: ScoreInput): RetrievalHit[] {
    const {
      resources,
      request,
      mode,
      text,
      terms,
      semanticIds,
      rrf,
      personal,
      adoptedScores,
      passages,
    } = input;
    const query = input.analysis;
    const viewer = { owner: input.owner };
    const candidates: RetrievalHit[] = [];
    for (const resource of resources) {
      if (
        request.category &&
        !resource.categories.some((c) =>
          normalized(c).includes(normalized(request.category ?? "")),
        )
      )
        continue;
      if (
        request.kind &&
        !resource.kind.includes(request.kind) &&
        !(resource.type ?? []).some((type) => type === request.kind)
      )
        continue;
      if (
        request.stack &&
        !resource.stack.some(
          (s) => normalized(s) === normalized(request.stack ?? ""),
        )
      )
        continue;
      if (
        request.license &&
        normalized(resource.license ?? "unknown") !==
          normalized(request.license)
      )
        continue;
      if (!matchesDateRange(resource.dateAdded, parsed.date)) continue;
      const pref = personal.get(resource.id);
      const exact =
        exactResource(resource, request.query) || exactResource(resource, text);
      const catalogText = resourceText(resource);
      // Avoid stays discoverable for direct lookup, with an explicit warning.
      if (pref?.preference === "avoid" && !exact) continue;
      const evidence = passages
        .filter((p) => p.resourceId === resource.id)
        .sort(
          (a, b) =>
            coverage(terms, b.text) - coverage(terms, a.text) ||
            a.ordinal - b.ordinal,
        )
        .slice(0, 2);
      const evidenceText = `${catalogText} ${evidence.map((p) => p.text).join(" ")}`;
      if (!exact && !meetsConstraints(query, evidenceText)) continue;
      if (
        !exact &&
        query.style &&
        !resource.categories.some((category) =>
          /design|animation|motion|portfolio|component|ui |icon|skill|frontend/i.test(
            category,
          ),
        )
      )
        continue;
      const directSupport = coverage(terms, evidenceText);
      // reachFor phrases are written in the words of the need, so one phrase
      // covering the terms is the strongest sign this is the pick.
      const reachSupport = terms.length
        ? Math.max(
            0,
            ...(resource.reachFor ?? []).map((phrase) =>
              coverage(terms, phrase),
            ),
          )
        : 0;
      const explicitIntent =
        terms.length > 0 &&
        resource.useFor.some((value) => coverage(terms, value) === 1);
      const localSupport = Math.max(
        0,
        ...[
          resource.title,
          ...resource.useFor,
          resource.description,
          ...evidence.map((p) => p.text),
        ].map((value) => nearbyCoverage(terms, value)),
      );
      // Editorial categories can recover a style intent, but never a capability.
      const expandedSupport = Math.max(
        0,
        ...query.variants.map((variant) =>
          coverage(variant, evidenceText) >= 0.5
            ? coverage(
                variant,
                `${evidenceText} ${resource.categories.join(" ")}`,
              ) * 0.85
            : 0,
        ),
      );
      // The asked-for type counts as one more query term, met when the resource
      // fits it. Before typeIntent, "component" in "modal dialog component" was
      // a term the resource covered; dropping it must not make the rest stricter.
      const intentTerm = query.types.length || query.small ? 1 : 0;
      const intentMet = intentTerm && fitsIntent(resource, query) ? 1 : 0;
      const withIntent = (value: number) =>
        intentTerm
          ? (value * terms.length + intentMet) / (terms.length + 1)
          : value;
      const literalEligible =
        (!(query.style && terms.length === 1) || explicitIntent) &&
        withIntent(Math.min(directSupport, localSupport)) >=
          requiredCoverage(mode, terms.length + intentTerm);
      const support =
        query.style && terms.length === 1 && !explicitIntent
          ? expandedSupport
          : Math.max(directSupport, expandedSupport, reachSupport);
      const titleSupport = terms.length ? coverage(terms, resource.title) : 0;
      const categoryMatch = resource.categories.some(
        (c) => normalized(c) === normalized(text),
      );
      const required = requiredCoverage(mode, terms.length + intentTerm);
      const textEligible =
        exact ||
        categoryMatch ||
        !text ||
        literalEligible ||
        withIntent(reachSupport) >= required ||
        expandedSupport >= 0.8;
      // Semantic candidates now reach recommend too. Whether they are shown there
      // is decided after sorting, once it is known if anything verified exists.
      if (!textEligible && !semanticIds.has(resource.id)) continue;
      // A query that is only an intent ("components", "small libraries") has no
      // topic terms left; it browses its type instead of returning nothing.
      const intentOnly = query.types.length > 0 && fitsIntent(resource, query);
      if (!exact && terms.length === 0 && text && !categoryMatch && !intentOnly)
        continue;
      const related = !textEligible;
      const base =
        (rrf.get(resource.id) ?? 0) * 0.3 +
        support * 0.1 +
        reachSupport * 0.08 +
        titleSupport * 0.06 +
        (categoryMatch ? 0.05 : 0);
      const boost =
        !related && pref && pref.preference !== "avoid"
          ? (pref.preference === "prefer" ? 0.005 : 0) +
            ((pref.rating ?? 3) - 3) * 0.001
          : 0;
      const adopted = adoptedScores.get(resource.id) ?? 0;
      const feedbackBoost =
        !related && adopted !== 0
          ? Math.max(-0.01, Math.min(adopted * 0.002, 0.01))
          : 0;
      candidates.push({
        resource,
        score: base + boost + feedbackBoost,
        match: exact ? "exact" : related ? "related" : "text",
        reasons: [
          exact
            ? "Exact title, URL or citation"
            : related
              ? "Semantic candidate; inspect before recommending"
              : !literalEligible && expandedSupport >= 0.8
                ? "Matching design intent and catalog topic"
                : evidence.some((p) => coverage(terms, p.text) >= required)
                  ? "Matching source passage"
                  : "Matching catalog description",
          ...((query.types.length || query.small) && fitsIntent(resource, query)
            ? [
                `Asked-for type: ${[query.small ? "small" : "", (resource.type ?? []).join(", ")].filter(Boolean).join(" ")}`,
              ]
            : []),
          ...(boost > 0
            ? ["Your preference raised this relevant result"]
            : boost < 0
              ? ["Your rating lowered this relevant result"]
              : []),
          ...(pref?.preference === "avoid"
            ? ["You marked this resource Avoid"]
            : []),
        ],
        ...(pref ? { preference: pref } : {}),
        evidence: viewer.owner ? evidence : [],
      });
    }
    return candidates;
  }

  const scoreInput = {
    resources,
    request,
    mode,
    text,
    terms,
    analysis: query,
    semanticIds,
    rrf,
    personal,
    adoptedScores,
    passages,
    owner: viewer.owner,
  };
  let candidates = scoreAll(scoreInput);
  const verifiedCount = () =>
    candidates.filter((hit) => hit.match !== "related").length;
  // Gateway expansion fires only when verified hits are fewer than 3. The
  // second cycle reruns the database passes with wider text and merges new
  // rows by id; RRF accumulates across cycles by design.
  if (
    (mode === "recommend" || mode === "discover") &&
    deps.rerank &&
    text &&
    db &&
    verifiedCount() < 3
  ) {
    try {
      const extra = await deps.rerank.expand(text);
      const merged = extra
        .map((phrase) => queryTerms(phrase))
        .filter((words) => words.length > 0);
      if (merged.length) {
        const expanded = { ...query, variants: [...query.variants, ...merged] };
        const more = await loadRows(
          db,
          expanded,
          text,
          terms,
          candidateText(expanded),
          viewer,
          deps,
          result,
          rrf,
          semanticIds,
        );
        const seen = new Set(resources.map((r) => r.id));
        for (const resource of more) {
          if (seen.has(resource.id)) continue;
          seen.add(resource.id);
          resources.push(resource);
        }
        passages = await passagesFor(
          db,
          resources.map((r) => r.id),
          text,
        );
        candidates = scoreAll({ ...scoreInput, resources, analysis: expanded });
      }
    } catch {
      /* expansion is best-effort */
    }
  }
  candidates.sort(
    (a, b) =>
      Number(b.match === "exact") - Number(a.match === "exact") ||
      Number(a.match === "related") - Number(b.match === "related") ||
      b.score - a.score ||
      a.resource.id.localeCompare(b.resource.id),
  );
  // Gateway rerank reorders within the verified set. It never promotes related
  // above verified and never relabels: the related contract stays intact.
  if ((mode === "recommend" || mode === "discover") && deps.rerank && text) {
    const orderable = candidates
      .filter((hit) => hit.match !== "related")
      .slice(0, 20);
    if (orderable.length >= 2) {
      try {
        const ordered = await deps.rerank.rerank(
          text,
          orderable.map((hit) => ({
            id: hit.resource.id,
            title: hit.resource.title,
            // Lead with what it is and when to reach for it; the blurb alone
            // says what a resource is, not which task it answers.
            description: [
              (hit.resource.type ?? []).join("/"),
              (hit.resource.reachFor ?? []).slice(0, 3).join("; "),
              hit.resource.description,
            ]
              .filter(Boolean)
              .join(" | "),
            categories: hit.resource.categories,
          })),
        );
        const rank = new Map(ordered.map((id, n) => [id, n]));
        const rest = candidates.filter((hit) => hit.match === "related");
        candidates = [
          ...orderable.toSorted(
            (a, b) =>
              (rank.get(a.resource.id) ?? Infinity) -
              (rank.get(b.resource.id) ?? Infinity),
          ),
          ...rest,
        ];
      } catch {
        if (!result.notice)
          result.notice = "Rerank unavailable. Showing ranked matches.";
      }
    }
  }
  // Asked-for type and size come first, after rerank so a model cannot undo it.
  // Exact title lookups stay on top; order is otherwise kept (stable sort).
  if (query.types.length || query.small) {
    const rank = (hit: RetrievalHit) =>
      hit.match === "exact" ? 0 : fitsIntent(hit.resource, query) ? 1 : 2;
    candidates = candidates.toSorted((a, b) => rank(a) - rank(b));
  }
  if (mode === "discover") {
    const categories = new Map<string, number>();
    const hosts = new Map<string, number>();
    result.hits = candidates
      .filter((hit) => {
        const category = hit.resource.categories[0];
        const host = new URL(hit.resource.href).hostname;
        if ((categories.get(category) ?? 0) >= 3 || (hosts.get(host) ?? 0) >= 2)
          return false;
        categories.set(category, (categories.get(category) ?? 0) + 1);
        hosts.set(host, (hosts.get(host) ?? 0) + 1);
        return true;
      })
      .slice(0, request.limit);
  } else if (mode === "recommend") {
    // Recommend answers with verified matches whenever it has them. When it has
    // none, an approximate answer labelled "related" beats returning nothing to
    // someone who asked a vague question in good faith. Gibberish never reaches
    // here: it fails the vocabulary gate before semantic recall runs at all.
    const verified = candidates.filter((hit) => hit.match !== "related");
    result.hits = (verified.length ? verified : candidates).slice(
      0,
      request.limit,
    );
  } else result.hits = candidates.slice(0, request.limit);
  // A miss is zero verified hits, not zero hits: recommend answers vague
  // questions with related hits on purpose, and those still signal a gap worth
  // curating. Category-only browses are navigation, not queries. Logging never
  // breaks retrieval.
  if (db && text && !result.hits.some((hit) => hit.match !== "related")) {
    try {
      await logMiss(db, {
        query: text,
        mode,
        kind: request.kind ?? "",
        stack: request.stack ?? "",
        verified: 0,
        hits: result.hits.length,
      });
    } catch {
      /* miss logging is best-effort */
    }
  }
  return result;
}

function requiredCoverage(mode: RetrievalResult["mode"], termCount: number) {
  return mode === "discover"
    ? 0.5
    : mode === "recommend"
      ? termCount <= 2
        ? 1
        : 0.65
      : 0.6;
}
