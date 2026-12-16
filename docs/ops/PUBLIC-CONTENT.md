# Public content — what GitHub-bound text may say

The repo is public. Everything that reaches GitHub passes this one gate: code, docs, tests, fixtures, comments, commit messages, PR titles and bodies, and report text pasted into a PR — and what never waits for a PR (_Also public_, below). Hard identifiers (name, mailbox, paths, account ids) and their regex guard live in [IDENTIFIERS.md](IDENTIFIERS.md); this doc is the judgment half. The `code-reviewer` agent screens every diff against it, and the author scans the branch before its first push (before every push once review follows it, as with `gate:fast --remote`), then the PR title, body and report before `open-pr` (_What enforces it_).

## Never

| Category                          | Look for                                                                  | Bad (synthetic)                                    | Good                                                      |
| --------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------- |
| Life stage or bio, first person   | school or year, job or internship plans, personal stress, self-assessment | "I'm a <year> student and always under-scope"      | "for someone who under-scopes"                            |
| Real money                        | amounts, balances, budget numbers, account or card digits, store numbers  | "<bill> <amount> from the account ending <digits>" | "a fixed monthly bill"; fixtures: `12.34`, mask `0000`    |
| School identifiers                | course codes, term calendar, LMS name, professors                         | "the <course code> problem set, due on <LMS>"      | "a problem set"; `School` as the area                     |
| Family, roommates, relationships  | who pays, who lives where, who someone is to the maintainer               | "my <relation>'s half of the bill"                 | "a shared bill"                                           |
| Verbatim quotes of the maintainer | quote marks beside an attribution; first-person fragments                 | an attribution and date, then a quoted sentence    | paraphrase, keep the date: `(the maintainer, YYYY-MM-DD)` |
| Home path, projects folder        | see IDENTIFIERS.md                                                        | —                                                  | `<mac-repo>`, `~/<other-project>`                         |
| Real people's names               | anyone not a cited author or public figure                                | "asked a named friend to test it"                  | "a tester"; fixtures: `Alex Example`                      |
| Usage and cost numbers            | `pnpm usage` output: QU, meter %, k, a lane's or PR's estimate or actual  | "PR <n> took <x> QU, <y>% of the week"             | "the usage estimate"; fixtures: invented numbers          |

`pnpm board eta`'s lanes view prints the same usage numbers: the meter's %, its 100% moment, each lane's QU
estimate. Its job ETAs and `scripts/board/eta-model.json` are machine timings, not usage, and so are a lane's minutes (`eta-lane`, `eta-score`), so they are fine to publish
(docs/ops/BOARD-ETA.md).

## Write it this way

- **Product voice, not first person.** Describe who a feature is for, not who asked.
- **Paraphrase, not quotes.** A decision keeps its date and its reason, not its wording.
- **Obviously synthetic fixtures.** The Plaid sandbox bank, round or patterned amounts, generic stores ("Grocery Store"), `example.com` addresses. A value that could be real reads as real.

## Also public, the moment it's pushed or dispatched

No PR has to exist. The Never list covers these too:

- **Branch names and commit text**: public on the first `pnpm bot push`; an amend or force-push doesn't recall them.
- **Run names**: `deploy-dev <sha> <key>` and `dev-logs <key>`; the key starts with the branch name (sanitised and cut to 60 characters; `logs` from a detached checkout).
- **Dispatch inputs**: `pnpm bot logs` sends `--groups`, `--filter` and `--query` as workflow inputs, and the run shows them. Dev logs hold test-user data only, but the filter string is the author's: never a real name, mailbox or amount. The CLI refuses a personal identifier in them and in the key, and sends `--start`/`--end` as ISO ([IDENTIFIERS.md](IDENTIFIERS.md) → _The checks_).
- **Lock-tag messages**: `refs/locks/dev` and `refs/locks/devb` are annotated tags anyone can fetch; the message carries the branch name.
- **Artifact names**: `dev-logs-<key>`. The artifact itself is downloadable by any signed-in user for its 1 day ([INFRA.md](../arch/INFRA.md) §9 → _Public repo_).

## Fine as is (decided 2026-11-14 — don't scrub, don't flag)

Device names, models and viewport sizes · Flux's exercise framing and wording · the finances doc's Plaid and bank technical notes (account types, history depth, dates) · exact timestamps in incident and handoff docs · the identifiers in `identifiers.json` (name, the Gmail as contact and alerts, domain) · the `parents_pay` stored key · `School` and `Recruiting` as area names · the AWS ids as IDENTIFIERS.md places them.

## A finding

`path:line — <category> — <what to write instead>`. Never repeat the offending text: findings get pasted into reports and PRs. A commit message or PR body is cited as `commit <sha7> subject` or `localNotes/pr-<branch>.md:line`. A Never hit in a commit message needs the commit reworded before the push, since a branch's history is public from its first push: `git commit --amend -m …` for the last commit; an older one needs a rebase, then `pnpm bot push --after-rebase` (IDENTIFIERS.md → the push recipe). Lines the diff didn't add are out of scope; at most one "pre-existing" note.

## What enforces it

The regex guard (IDENTIFIERS.md → _The checks_) blocks only the hard identifiers. Course-code, card-digit and dated-quote shapes were measured on 2026-11-14 and left to review: the first two match HTTP, RFC, ISO and test tokens far more often than real values, and the quote shape catches one form of many. A session that skips the reviewer skips this screen, so the author scans twice: **before a branch's first push** — its name, every commit message and the diff, since a push publishes and an amend doesn't recall it — and at phase 10, the PR title, body and report (FEATURE-WORKFLOW.md → phases 8, 10). **A lane that pushes before review ends** (`pnpm gate:fast --remote`, FEATURE-WORKFLOW.md → phase 5) scans before **every** `pnpm bot push`, over what that push would publish (`origin/<branch>..HEAD`, or `origin/main..HEAD` the first time), since no review has seen those commits yet. A finding after a push is fixed forward and sent to the hub as `[info]`.
