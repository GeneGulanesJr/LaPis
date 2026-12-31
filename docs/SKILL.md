# Memory Layer Skill

[`skills/memory-layer/SKILL.md`](../skills/memory-layer/SKILL.md) is the reference that LaPis gives the agent: CLI commands, search and duplicate rules, what runs by itself, and what to do when something fails.

It ships with the [Pi extension](PI.md). Pi shows the agent the skill's name and description, and the agent reads the file when it needs it. `/skill:memory-layer` loads it by hand.

The other instructions LaPis has for agents:

- [`prompts/memory-layer-protocols.md`](../prompts/memory-layer-protocols.md): the short rules, `/memory-layer-protocols` in Pi.
- [`hermes/SKILL.md`](../hermes/SKILL.md): the skill that `lapis hermes install` copies into [Hermes](HERMES.md).
- A block that `lapis claude-code install` writes into the `CLAUDE.md` of [Claude Code](CLAUDE_CODE.md).

For people: [`COMMANDS.md`](COMMANDS.md) lists every command, [`CONFIGURATION.md`](CONFIGURATION.md) every setting.
