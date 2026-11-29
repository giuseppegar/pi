# Slash commands

Type `/` in Pi's terminal editor to search the commands available in the current session. This page lists the built-in commands in the current Pi release.

Extensions, prompt templates, and skills can add commands. The command menu in Pi is therefore the exact reference for the resources loaded in your session.

## Models and settings

| Command | Description |
|---|---|
| `/settings` | Open settings |
| `/secrets` | Manage the [encrypted secrets vault](#encrypted-secrets-vault) |
| `/supabase-tables <project-ref>` | List tables in a Supabase project using the vault |
| `/model [provider/model]` | Select a model |
| `/thinking [level]` | Set the thinking level |
| `/scoped-models` | Configure the models used by interactive cycling |
| `/login [provider]` | Add provider authentication |
| `/logout` | Remove provider authentication |
| `/llama` | Manage models on the configured llama.cpp router |

## Sessions and context

| Command | Description |
|---|---|
| `/new` | Start a new session |
| `/resume` | Resume another session |
| `/name [name]` | Set the session display name, or show the current name when omitted |
| `/session` | Show current session information and statistics |
| `/memory [enable\|disable\|list]` | Manage [automatic project memory](sessions.md#automatic-project-memory) |
| `/tree` | Navigate the session tree |
| `/fork` | Create a new session from an earlier user message |
| `/clone` | Duplicate the current session at its current position |
| `/compact [instructions]` | Compact the current context, optionally with custom instructions |
| `/import <path>` | Import a JSONL session, preserving its ID and working directory |

## Export and share

| Command | Description |
|---|---|
| `/copy` | Copy the last assistant message |
| `/export [path]` | Export the session as HTML or JSONL |
| `/share` | Upload the session and return a viewer link |
| `/bug [description]` | Prepare a private bug report for the Pi developers |

Review a session before exporting or sharing it. Sessions can contain prompts, tool arguments, command output, file contents, and credentials exposed during the conversation.

## Runtime and project

| Command | Description |
|---|---|
| `/trust` | Save a project trust decision for future Pi processes |
| `/mcp` | Manage MCP servers: sign in, reconnect, enable or disable, and change exposure |
| `/reload` | Reload keybindings, extensions, skills, templates, themes, and context files |
| `/hotkeys` | Show active keyboard shortcuts |
| `/changelog` | Show changelog entries |
| `/quit` | Quit Pi |

## Encrypted secrets vault

Open `/secrets` in interactive mode and choose **Local only** or **Set up or restore from Git**. Choose a long, unique passphrase and keep it somewhere safe outside the repository. Pi cannot reset it. Add single-line secrets by name using the masked input, not the chat editor. Pi locks the vault when you close the panel. Showing or copying a value exposes it to your terminal or clipboard, which can keep a history.

For Git backup, create a dedicated private repository and configure non-interactive Git authentication for it first. Use an HTTPS URL without credentials or an SSH address such as `git@github.com:owner/repo.git`. Pi stores the remote address locally and pushes only `vault.enc` to the `pi-secrets` branch; secret names and values are encrypted. To restore on another computer without a local vault, choose **Set up or restore from Git**, enter the same URL, and unlock with the same passphrase.

Pi attempts to sync when you open or change a configured vault. If the push fails, the change is still saved locally and **Sync Git backup now** retries it. If two copies have changed independently, Pi keeps the local vault and does not merge the changes or force-push. To reconcile, keep both copies, restore the remote in a separate Pi agent directory, and manually re-enter the changes you want to keep. Old ciphertext remains in Git history; deleting a secret from the vault does not revoke the credential with its provider.

This vault is separate from `/login` and does not hand secrets to models or general-purpose tools. It encrypts credentials at rest, but does not isolate the unlocked Pi process or the clipboard from extensions or other programs running with the same permissions.

Run `/supabase-tables <project-ref>` with the 20-letter reference from your Supabase dashboard URL. If the project does not have a saved database password, Pi opens a masked prompt with a link to the dashboard. Pi saves the password only after a successful connection. The command uses a fixed read-only query and displays at most 100 table names. It requires a trusted installation of `psql` 17 or later on `PATH`, system TLS trust, and connectivity to the direct Supabase database endpoint (typically IPv6). The password is passed only to the `psql` child process, not added to your shell environment or sent to the model. Same-account programs may still be able to inspect the child process. Pooler connections and triggering this command from chat are not supported.

## Commands added by resources

- Extensions can register commands with their own arguments and completion behavior.
- Each prompt template is available under its template name.
- Skills are available as `/skill:name` when skill commands are enabled.

Use `/reload` after adding or changing a discovered command resource. See [Extensions](extensions.md), [Prompt Templates](prompt-templates.md), and [Skills](skills.md) for their loading and naming rules.
