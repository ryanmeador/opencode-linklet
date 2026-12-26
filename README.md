# Linklet for OpenCode

When you have several [OpenCode](https://opencode.ai/) sessions working at once,
you shouldn't have to relay every question, finding, or rebase request between
tabs. Linklet lets your agents find other sessions, start independent work,
and message each other across projects on the same OpenCode server.

## Install

Use OpenCode **2.6.6 or later**.

On the machine hosting your OpenCode sessions, install the
[npm package](https://www.npmjs.com/package/opencode-linklet) through OpenCode:

```sh
opencode plugin add opencode-linklet
```

OpenCode installs the plugin and adds it to your global configuration. If you
previously installed from GitHub, replace the existing
`github:ryanmeador/opencode-linklet` entry rather than keeping both.

If you run `opencode serve` or use `--standalone`, also
[configure the server URL](#standalone-servers). OpenCode's managed service
doesn't need this step.

> **Approval prompts:** Linklet asks before discovering other projects or
> creating a worktree in another project. It can also ask before sending a
> message between different agents. See [Permissions](#permissions).

## Use Linklet

Try asking your agent:

> Can you check in with the other sessions working on this repo and see what's
> ready to merge?

> Spin up a session in a new backend worktree to find out why the tests are so
> slow.

> Share what we found with the review session. No need to wake it up.

An independent session starts with fresh context and uses the destination's
default agent and model unless you specify them. For self-contained tasks with
automatic result delivery, use OpenCode's native subagents.

See the [tool reference](https://github.com/ryanmeador/opencode-linklet/blob/main/docs/tool-reference.md)
for tool parameters, delivery modes, and behavior details.

## Permissions

Linklet discovers sessions without reading their conversations. It asks for
additional approval to discover other projects or create a worktree there.
Starting a session in a checkout already registered with OpenCode doesn't
require worktree approval. Looking up the project can still require discovery
approval.

Messaging a different agent ID usually requires approval the first time.
Messages to the `plan` agent are exempt from that extra check. Once an authorized
message is accepted, the same pair of sessions and agents can reply without
another cross-agent prompt. Creating a session alone doesn't open that channel.
OpenCode's **Allow always** is scoped to the current project; explicit denials
and OpenCode policies still apply.

## Configuration

For a project-only install, add `"opencode-linklet"` to `plugins` in the
project's `opencode.jsonc`. Use `opencode-linklet@0.1.2` in the install command
or config to pin that version. Run `opencode plugin check` to check for updates
and `opencode plugin update opencode-linklet` to update an unpinned install.

### Standalone servers

OpenCode's managed service needs no connection settings. If you use
`opencode serve` or `--standalone`, Linklet needs the URL of that same server
for project discovery and saved approvals. Sessions on different servers can't
communicate through Linklet.

Replace the plugin's string entry in `opencode.jsonc` with:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{
    "package": "opencode-linklet",
    "options": {
      "server": {
        "url": "http://127.0.0.1:4096",
        "usernameEnv": "OPENCODE_SERVER_USERNAME",
        "passwordEnv": "OPENCODE_SERVER_PASSWORD",
      },
    },
  }],
}
```

Use your server's actual URL. The credential settings refer to environment
variables already available to the server process. Omit them for an
unauthenticated server, or use `tokenEnv` in place of `usernameEnv` and
`passwordEnv` for Bearer authentication.

## Develop from a checkout

With Node.js 22.19.0 or later:

```sh
git clone https://github.com/ryanmeador/opencode-linklet.git
cd opencode-linklet
npm ci
npm run check
```

Add the checkout's absolute directory to `plugins` in `opencode.jsonc` in place
of the npm package name. Re-run `npm run build` after changing the source.

`npm run test:host` checks the checkout against the installed OpenCode.
`npm run test:package` packs the plugin, installs that tarball, and checks the
installed build. Both use an isolated config and server under `/tmp/opencode`
and make no model requests.

## License

[MIT](https://github.com/ryanmeador/opencode-linklet/blob/main/LICENSE).
Linklet is an independent community plugin.
