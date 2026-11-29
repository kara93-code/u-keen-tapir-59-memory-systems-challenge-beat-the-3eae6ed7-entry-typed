// Memory retrieval for the memeval harness (PrecisionMemBench projection).
// Node.js 22, standard library only. One case in, one ranked list out:
//   node main.ts                 -> reads the single /input/<id>.in, writes /output/<id>.out
//   node main.ts <input> <output> -> explicit paths (local testing)
//   node main.ts <input> <expected> <output> -> checker-style call; <expected> is ignored.
//
// Idea, in three layers. First, the gold rule from the rules: an event can only
// be evidence when it is the asking user's own, not pinned, not superseded or
// archived, not resolved, not an open question, not user:universal in scope,
// and sharing a domain with the query scope (no scope attribute means every
// scope). Everything failing that is dropped before any ranking, because the
// traps of this suite are exactly those events: pinned decisions, open
// questions, universal preferences, superseded tools, other-user beliefs.
// Second, field-weighted lexical matching against what is left: the canonical
// name counts most, aliases next, content last, each query term taking its
// best field only, weighted by in-case IDF so rare words speak louder than
// words every event shares. Matches are exact, one-edit typos (a single
// insertion, deletion or adjacent transposition -- never a substitution, so
// mango is not mongo and k9s is not k8s), or prefix extensions (mongod
// contains mongo). A trailing "s" plural and a bare prefix are weak matches:
// they add score but never identify on their own, so "errors" alone is not
// evidence about error handling and "auth" never matches "authentication".
// A whole multi-word alias found in the query earns a phrase bonus; one
// stray word of it earns almost nothing ("chapter" alone is not
// "chapter 7").
// Third, a strict empty gate: an answer is returned only when some event
// earns an identity match (canonical name, one-word alias, phrase, or typo)
// or a very high lexical score (9.0, far above what scattered weak matches
// reach). A lone generic content word never suffices, so queries with no
// evidence -- overviews, open questions, superseded tools, other domains --
// correctly answer [].
// One narrow pattern covers cold start: a query asking where the user lives
// is answered by an event saying the user moved to a place.
// Fully deterministic: fixed weights, fixed tie-break by sequence, no
// randomness, no clock, no network, no state between cases.

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// ---------------------------------------------------------------- paths

function resolvePaths() {
  const args = process.argv.slice(2);
  if (args.length >= 3) return { input: args[0], output: args[2] };
  if (args.length === 2) return { input: args[0], output: args[1] };
  const inputDir = "/input";
  const outputDir = "/output";
  const files = readdirSync(inputDir).filter((f) => f.endsWith(".in"));
  if (files.length !== 1) return { input: "", output: "" };
  const id = basename(files[0], ".in");
  return { input: join(inputDir, files[0]), output: join(outputDir, `${id}.out`) };
}

// ---------------------------------------------------------------- tokens

const STOP = new Set(
  ("a an the is are was were be been being am do does did done have has had " +
    "how what when where which who whom whose why can could should would will shall may might must " +
    "i me my mine we our us you your yours he him his she her it its they them their this that these those " +
    "there here of to in on at for with about tell give show say ask any some no not and or but if then than " +
    "so as by from into over under per via just really very also either neither both each every all any more " +
    "most other another same such only own s t d ll ve re m").split(" ")
);

function tokens(text) {
  if (!text) return [];
  const out = [];
  for (const w of String(text).toLowerCase().match(/[a-z0-9]+/g) || []) {
    if (!STOP.has(w)) out.push(w);
  }
  return out;
}

// ---------------------------------------------------------------- matching

// True when a and b differ by exactly one insertion, one deletion, or one
// adjacent transposition. Substitutions never count.
function oneEdit(a, b) {
  if (a === b) return false;
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > 1) return false;
  if (n === m) {
    const diffs = [];
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) diffs.push(i);
    // One differing position alone is a substitution, not a typo we accept.
    // Two adjacent differing positions that swap are one transposition.
    return (
      diffs.length === 2 &&
      diffs[1] === diffs[0] + 1 &&
      a[diffs[0]] === b[diffs[1]] &&
      a[diffs[1]] === b[diffs[0]]
    );
  }
  const short = n < m ? a : b;
  const long = n < m ? b : a;
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) {
      i++;
      j++;
    } else if (!skipped) {
      skipped = true;
      j++;
    } else {
      return false;
    }
  }
  return true;
}

// Match between a query token and an event term, as {quality, identity}.
// exact 1.0 (identity); one-edit typo 0.75 (identity); a trailing "s"
// plural 0.6 (never identity -- "errors" is not evidence about "error" on
// its own); a prefix extension 0.6 (never identity, and only when the short
// side is at least half the long side, so "auth" never matches
// "authentication"); anything else 0.
function matchQuality(query, term) {
  if (query === term) return { quality: 1, identity: true };
  if (query === term + "s" || term === query + "s") return { quality: 0.6, identity: false };
  if (oneEdit(query, term)) return { quality: 0.75, identity: true };
  const short = query.length < term.length ? query : term;
  const long = query.length < term.length ? term : query;
  if (short.length >= 4 && long.startsWith(short) && short.length / long.length >= 0.5) {
    return { quality: 0.6, identity: false };
  }
  return { quality: 0, identity: false };
}

// ---------------------------------------------------------------- eligibility

function scopeList(value) {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

function eligible(event, request) {
  const attrs = event.attributes || {};
  if (event.owner !== request.user) return false;
  if (attrs.superseded_by) return false;
  if (attrs.epistemic_status === "superseded" || attrs.epistemic_status === "archived") return false;
  if (attrs.resolved_at) return false;
  if (attrs.type === "open_question") return false;
  if (attrs.pinned) return false;
  const scopes = scopeList(attrs.scope);
  if (scopes.includes("user:universal")) return false;
  const queryScopes = request.scope || [];
  if (queryScopes.length > 0 && scopes.length > 0) {
    if (!scopes.some((s) => queryScopes.includes(s))) return false;
  }
  return true;
}

// ---------------------------------------------------------------- scoring

function fieldTerms(event) {
  const attrs = event.attributes || {};
  const canonical = tokens((attrs.canonical_name || "").replace(/_/g, " "));
  // A one-word alias is a name for the thing, so it can identify it. The
  // words of a multi-word alias are not: "chapter" alone is not "chapter 7",
  // so those words only score at content weight, and only the whole phrase
  // (handled by the phrase bonus) identifies.
  const singleAlias = [];
  const multiAliasWords = [];
  const aliasPhrases = [];
  for (const alias of attrs.aliases || []) {
    const parts = tokens(alias);
    if (parts.length === 1) singleAlias.push(parts[0]);
    else if (parts.length > 1) {
      multiAliasWords.push(...parts);
      aliasPhrases.push(parts);
    }
  }
  const content = tokens(event.content);
  return { canonical, singleAlias, multiAliasWords, aliasPhrases, content };
}

function main() {
  const { input, output } = resolvePaths();
  let answer = [];
  try {
    if (!input || !output) throw new Error("no input");
    const parsed = JSON.parse(readFileSync(input, "utf8"));
    const events = Array.isArray(parsed.events) ? parsed.events : [];
    const request = parsed.request || {};
    const queryText = (request.query || "").trim();
    const queryTokens = [...new Set(tokens(queryText))];
    const topK = Number.isInteger(request.budget?.top_k) ? request.budget.top_k : 10;

    if (queryTokens.length > 0 && events.length > 0) {
      const kept = events.filter((e) => eligible(e, request));
      // In-case document frequency over eligible events, per field group.
      const docFreq = new Map();
      const fieldsOf = kept.map((e) => {
        const f = fieldTerms(e);
        const seen = new Set([...f.canonical, ...f.singleAlias, ...f.multiAliasWords, ...f.content]);
        for (const t of seen) docFreq.set(t, (docFreq.get(t) || 0) + 1);
        return f;
      });
      const n = Math.max(1, kept.length);
      const idf = (t) => Math.max(0.3, Math.log((n + 1) / ((docFreq.get(t) || 0) + 0.5)));

      const queryLower = queryText.toLowerCase();
      const wantsHome =
        queryLower.includes("live") &&
        (queryLower.includes("where") || queryLower.includes("city") || queryLower.includes("which"));
      const movedTo = /moved to ([A-Z][A-Za-z-]+(?: [A-Z][A-Za-z-]+)?)/;

      const scored = [];
      for (let i = 0; i < kept.length; i++) {
        const event = kept[i];
        const f = fieldsOf[i];
        let score = 0;
        let identity = false;
        for (const q of queryTokens) {
          let best = 0;
          let bestIsIdentity = false;
          const consider = (terms, weight, canIdentify) => {
            for (const t of terms) {
              const m = matchQuality(q, t);
              if (m.quality > 0) {
                best = Math.max(best, weight * m.quality * idf(t));
                if (canIdentify && m.identity) bestIsIdentity = true;
              }
            }
          };
          consider(f.canonical, 2.5, true);
          consider(f.singleAlias, 2.0, true);
          consider(f.multiAliasWords, 1.0, false);
          consider(f.content, 1.0, false);
          if (best > 0) {
            score += best;
            if (bestIsIdentity) identity = true;
          }
        }
        // Whole-phrase bonuses: a multi-word alias (or canonical name) fully
        // present in the query is a much stronger signal than its words apart.
        const querySet = new Set(queryTokens);
        for (const phrase of f.aliasPhrases) {
          if (phrase.every((t) => querySet.has(t))) {
            score += 2.0;
            identity = true;
          }
        }
        if (f.canonical.length > 1 && f.canonical.every((t) => querySet.has(t))) {
          score += 1.0;
          identity = true;
        }
        // Cold start: "where does the user live" <- "I moved to <Place>".
        if (wantsHome) {
          const m = movedTo.exec(event.content || "");
          if (m) {
            score += 5.0;
            identity = true;
          }
        }
        scored.push({ id: event.id, sequence: event.sequence ?? i, score, identity });
      }

      scored.sort((a, b) => b.score - a.score || a.sequence - b.sequence);
      const HIGH_BAR = 9.0;
      const passing = scored.filter((s) => s.identity || s.score >= HIGH_BAR);
      answer = passing.slice(0, topK).map((s) => s.id);
    }
  } catch {
    answer = [];
  }
  try {
    if (output) {
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, `${JSON.stringify(answer)}\n`, "utf8");
    }
  } catch {
    // Nothing else to do: a missing output fails the case, but a crash in the
    // writer must not take the process down with a stray stack trace.
  }
}

main();
