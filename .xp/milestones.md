# Milestones

A user-facing goal is measured where users are.

Each Measure is one shell line run from the repository root. It prints the
remaining distance in one line: a cheap read over records or files, never a test
run. A dated source prints its own trend. If no record holds what the Measure
needs, the milestone's first card adds that recording. Candidates are optional
discoveries belonging to this goal; start the next slate there.

## Agents answer product questions
Goal: "build an mcp server ... to allow an agent to look at the analytics"; "who is visiting the website, aggregated by campaign. What journeys are they following as they navigate around. same with the mobile app. You know, things like an Amplitude or whatever would ask and answer"; "link the mcp to claude code in the specific projects that were using beacon, like legacy and vodshorter" (2026-12-22)
Input: .xp/agent-questions.tsv. A question gets an ISO date in `answered` only when Claude Code, in that product's own repo, answered it over MCP from production data. Baseline 2026-12-22: 0 of 10.
Measure: awk -F'\t' 'NR>1 {n++; if ($3 != "") {a++; if ($3 > d) d=$3}} END {printf "distance=%d of %d questions unanswered; last answered %s\n", n-a, n, (d == "" ? "never" : d)}' .xp/agent-questions.tsv
Candidates: VodShorter sends landing-URL UTM values with its first screen_view (its repo); Cordelia's relay sends no visitor token, so signed-out visits cannot be joined into journeys (its repo, a privacy decision); connect Claude Code in both repos; OAuth so claude.ai chat can connect; visitors by campaign per week, with a no-campaign row (VodShorter's first question needs one call per week today).
