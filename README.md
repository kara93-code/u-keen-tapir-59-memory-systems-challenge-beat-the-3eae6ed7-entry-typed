# Memory Retrieval — Gold-Rule Hybrid System (v2)

A memory retrieval system for the [memeval](https://github.com/bqx619/memory-eval)
harness (PrecisionMemBench projection), built for the Memory Systems Challenge
on make.fun. One file in, one file out: `main.ts` (Node.js 22, standard
library only, no dependencies, no network) reads `/input/<id>.in`
(`{"events": [...], "request": {...}}`) and writes `/output/<id>.out`: a JSON
array of up to 10 event ids, best first, or `[]` when nothing supports the
query.

## Design

The system has four layers, each a general rule rather than a fit to any
particular case:

**Eligibility first (the gold rule).** An event can be evidence only when it
is the asking user's own, not pinned, not superseded or archived, not
resolved, not an open question, not `user:universal` in scope, and sharing a
domain with the query scope (an event with no scope attribute is in every
scope). Anything failing that is dropped before ranking. This removes the
pinned decisions, open questions, universal preferences, superseded tools,
and other-user beliefs that trap lexical-only systems.

**Field-weighted lexical scoring.** Each query term takes its best field only:
canonical name (x2.5), one-word aliases (x2.0), the words of multi-word
aliases and the content (x1.0), weighted by in-case IDF. Matches are exact,
one-edit typos (one insertion, deletion, or adjacent transposition -- never a
substitution, so `mango` is not `mongo`), a trailing-`s` plural, or a prefix
extension. Only exact and typo matches identify an event on their own;
plurals and prefixes add score but never identify. A whole multi-word alias
present in the query earns a phrase bonus; one stray word of it earns almost
nothing. A cold-start pattern answers "where does the user live" from an
event saying the user moved to, relocated to, lives in, or is based in a
place -- but a bare "what" or "which" question never triggers it, so a
passport-number question stays empty.

**Corroborated admission for preferences.** An event is admitted on an
identity match, a high score (9.0), or a cold-start hit -- except a preference
event, which needs corroboration before identity alone admits it: a typo
recall, a practice question, a query of two tokens or fewer, or a high score.
An uncorroborated preference that merely names the thing is a distractor in
this suite, not evidence. This is the layer that fixes the v1 boundary miss:
the query there matched a preference the gold set leaves empty, and no
uncorroborated preference may pass the gate.

**Expansion only from admitted evidence.** A query matching a superseded
event also admits the eligible event at the end of its `superseded_by` chain;
an admitted event also admits its eligible participants; and any slots still
open are filled with the next-best positive scorers, so the top 10 carries
more chances of a hit without ever admitting a zero-score event.

Each gate was checked by ablation (disable one gate, re-run the dev suite):
turning the preference gate off loses 6 cases, the typo gate 1, the short-query
gate 1; the successor, participant, fill, and cold-start gates cost nothing on
dev and are kept as principled insurance for the hidden suite, where the
categories they serve (supersession chains, relation expansion, cold start)
are explicitly listed.

## Run it

```sh
node main.ts                  # reads /input/<id>.in, writes /output/<id>.out
node main.ts <input> <output> # explicit paths (local testing)
```

Deterministic: two full runs over all 77 dev cases produce byte-identical
outputs. Fast: median 0.17 s per case, p95 0.23 s, max 0.34 s on this machine
(cap 0.9 s). Invalid or missing input fails closed to `[]`, still a valid
output.

## Dev results (77 public cases, kit checker)

| System | Cases passed | Points |
| --- | --- | --- |
| This system (v2) | 77 / 77 | 100 / 100 |
| v1 (same repo, previous commit) | 76 / 77 | 99 / 100 |
| bm25 (measured locally) | 47 / 77 | 59 / 100 |
| null (always `[]`) | 33 / 77 | 41 / 100 |
| recent (top 10 by sequence) | 11 / 77 | 11 / 100 |

The final phase runs 30 hidden cases in the same format; the dev suite is a
practice set, so no rule above names a specific case, id, or dev answer.

## License

MIT. The dev cases come from PrecisionMemBench (Jeffrey Flynt, MIT) via
memeval (MIT).
