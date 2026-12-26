# AgentsOnly changes need evals

rule: Before merging a PR that adds, removes, or changes instructions in an `<AgentsOnly>` block, link eval results comparing the base and proposed versions on the same representative tasks.

severity: escalate (strong), with no waiver, for every author. Withhold automated approval and request review from an area owner even when the evals pass. Report missing evidence to the owner.

## Signs in review

- An `<AgentsOnly>` block is added or removed. Within an existing block, look for changed commands, conditions, or steps. A wording fix that leaves the instructions intact does not trigger this rule.
- The PR links a run of the proposed version only, or the comparison changes the tasks or setup. The results should show what agents do differently and any effect on task outcomes, time, or cost.

## Example

Bad: tells agents to run Request Insights after editing a route and links only a passing run where the prompt already asks the agent to investigate slowness. That doesn't show what changes during routine edits.

Good: links results for the same route editing tasks with and without the note. The tasks include a slow route and a route that needs no diagnosis. Report whether agents spot the slow request, finish the task, and spend extra time or tool calls checking healthy routes. An area owner decides whether the tradeoff is worthwhile.
