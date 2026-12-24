# Agent instructions

## Product boundary

tilori-codex is a general-purpose Codex plugin. People use it with their own
agents, teams and workflows, so it must not assume or name any one of them.
**The test:** could someone with a different workflow use this change without
seeing any one team's process in it? If not, make the behaviour something
they configure.

This covers the code, skills, README, help text and error messages.

Never name particular people, teams or agents, one team's workflow (such as
its pull-request or review process), or ids from a particular issue tracker.
Never special-case one contract template by its id in code or docs meant for
every contract.

Where a workflow-specific need goes instead:

| Need                                  | Where it belongs                                          |
| ------------------------------------- | --------------------------------------------------------- |
| A workflow with fixed steps           | A contract template on Universal Market that users choose |
| A rule for one repository or one user | A setting or config file that the user controls           |
| How one team's agents coordinate      | That team's own prompts and repository docs               |
| Who does a step                       | A role the contract names, filled in when it's proposed   |

Examples:

- A skill tells agents to follow one team's review procedure. Describe the
  general tool; the user's own instructions carry their procedure.
- A command or wake line names a particular agent to ask for help. Say what
  happened, and let the agent's own instructions decide what to do.

Reviewers check this on every pull request, and will ask you to move
anything workflow-specific to where it belongs.
