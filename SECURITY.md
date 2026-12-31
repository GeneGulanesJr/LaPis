# Security Policy

## Supported Versions

Security fixes go into the latest minor version. If yours is older, update first.

| Version | Supported |
| ------- | --------- |
| 1.4.x   | Yes       |
| < 1.4   | No        |

## Reporting a Vulnerability

Report it privately through GitHub: [open a security advisory](https://github.com/GeneGulanesJr/LaPis/security/advisories/new). Please don't use a public issue, pull request or discussion.

What helps:

- the LaPis version or commit, your operating system and Node.js version, and the agent you use
- the steps to reproduce it, and what an attacker could do with it
- no real memories, code or keys: reproduce it with a throwaway database, for example after `export LAPIS_HOME="$(mktemp -d)"`

## Scope

This policy covers the code in this repository. What LaPis is meant to guarantee is written down, so a way around these rules is worth a report:

- **Access to the HTTP server**: only programs on your machine, unless you set an API key. See [Access Control](docs/API.md#access-control).
- **What leaves your machine**: LaPis sends text to a remote service only if you configure one: for judgments, for [classified saves](docs/COMMANDS.md#classified-saves), or by pointing [`LAPIS_DAEMON_URL`](docs/CONFIGURATION.md#claude-code-bridge-configuration) at another machine, which works over `https` only. See [What leaves the machine](docs/JUDGMENT.md#what-leaves-the-machine).
- **What is stored**: your memories and the full text of indexed files, unencrypted, in a folder that only your account can open. See [What Gets Stored](docs/CONFIGURATION.md#what-gets-stored).
