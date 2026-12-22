# pi-tsp

**Pi coding agent in a Tern-native Surface Protocol UI.**

`pi-tsp` runs [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) (`pi --mode rpc`) behind a frontend built with [`@oh-my-pi/pi-tui`](https://www.npmjs.com/package/@oh-my-pi/pi-tui). Inside [Tern](https://github.com/stencil-hq/tern), the program sends the `ESC_tsp;…` hello and Tern draws the whole interface natively — the same retained-node surface protocol and `omp.*` role vocabulary that omp uses. Outside Tern, `pi` still runs Pi's original CLI.

![pi-tsp splash](docs/screenshots/splash.png)

## Features

- **Native Tern surface** — splash (`pi` wordmark + version), centered glass composer, context hairline, model pill, effort ring, send/stop control. No terminal-row fallback inside Tern.
- **Real Pi RPC backend** — streams text and thinking, renders tool calls (Bash/Read/Edit/Write/Grep/Find/List/…), refreshs usage and context on `agent_settled`.
- **omp-style transcript** — user bubbles (`omp.user`), assistant replies (`omp.assistant`), collapsible thinking, tool cards (`omp.tool.<name>`) and Tern's work fold (`Worked for 0.1s ›`) for turns with tool calls.
- **Expandable thinking** — a thought-only answer (like a plain "hi") shows its reasoning as its own collapsible `Thought` section: click the head to expand or fold the full reasoning. Turns with tool calls keep the omp-style `Worked` fold with the thought inline.
- **Model Hub** — clicking the model chip or `/model` opens an omp-style picker sheet over Pi's configured models: provider scope rail (`All models`, `Recent`, each provider), search, `Recent` / `All models` groups, context / max-output / price columns, per-model thinking-level chips, a side preview (provider, context, output, price, input modalities, reasoning, available thinking levels) and a thinking-effort slider. `↑/↓` + `Enter` switches models, `Esc` returns focus to the composer.
- **Thinking slider (as in omp's model picker)** — the slider at the foot of the sheet steps the highlighted model's own levels with `←`/`→` (mouse drag or click a step works too); the ring sits in the glass chip with the level and `provider/id` after it. The chosen level is pending until you `Enter`/Switch, or kept when you close on the current model. Models without effort levels show the frozen ladder with the reason in its tooltip. A brain icon stands in for the "Thinking" label, with the key hints in the tooltip.
- **Thinking level** — an effort ring inside the model chip opens the thinking picker or cycles via `/thinking`.
- **Slash commands** — `/model [pattern]`, `/thinking [level]`, `/new`, `/compact [instructions]`, `/abort`, `/export`, `/session`, `/name <name>`, `/help`, `/quit`; unknown `/…` go to Pi (extension commands). `!command` runs a shell command through Pi's `bash` RPC.
- **History and exit codes** — `pi -c` restores the previous session; `pi --version`, `-p/--print`, `--help`, subcommands, `@file` and unknown flags pass straight through to the original Pi CLI.
- **Extension UI over RPC** — `select` / `confirm` / `input` / `editor` dialogs, `notify` toasts, status/widgets and `set_editor_text`.

| Chat | Tool call |
|---|---|
| ![chat](docs/screenshots/chat.png) | ![tool call](docs/screenshots/tool.png) |

| Model Hub | Model Hub search |
|---|---|
| ![model hub](docs/screenshots/model-hub.png) | ![model hub search](docs/screenshots/model-hub-search.png) |

| Thinking slider (`←` steps to Low) |
|---|
| ![model hub thinking](docs/screenshots/model-hub-thinking.png) |

| Thought-only answer (folded) | Expanded on click |
|---|---|
| ![thought folded](docs/screenshots/thought-folded.png) | ![thought expanded](docs/screenshots/thought-expanded.png) |

## How it works

```
pi-tsp.exe (Bun)
 ├─ @oh-my-pi/pi-tui  ── TSP frames (ESC_tsp;…) ──▶  Tern native surface (Renderer/theme/folding)
 └─ JSONL stdin/stdout ──▶  pi --mode rpc  (models, sessions, tools, extensions)
```

- `src/rpc.ts` — minimal LF-framed JSONL client: correlated `response`s, session events, `extension_ui_request`, child lifecycle. Resolves the real Pi package on `PATH` (`node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`) so it never loops through the `pi` dispatcher.
- `src/args.ts` — passes interactive flags (`-c`, `--model`, `--thinking`, …) to `pi --mode rpc`; a positional prompt is sent as the first `prompt` command. Non-interactive modes and subcommands run Pi directly.
- `src/index.tsx` — entry point: Tern pane detection (`TERM_PROGRAM=tern`, `TERN_TSP!=0`, not under tmux/screen/zellij) or direct `pi` passthrough.
- `src/app.tsx` — signals + retained TSP tree. Uses Tern's `omp.session` role and `omp.*` / `composerPart` / `chatPart` capabilities so Tern's built-in chat sheets style the surface automatically.

## Requirements

- Windows x64 for the included dispatcher (`shim\`) and prebuilt `.exe`; the TypeScript source itself is portable.
- [Bun](https://bun.sh) ≥ 1.4.4 to build/run from source (compiled with 1.5.0).
- [Tern](https://github.com/stencil-hq/tern) 1.0.1 or newer.
- Pi installed globally (`pi --version` works) and at least one model configured in Pi (`~/.pi/agent`).

## Quick start

### Prebuilt (Windows x64)

Download [`pi-tsp.exe`](https://github.com/keke4444/pi-tsp/releases/download/v0.1.3/pi-tsp.exe) from the [v0.1.3 release](https://github.com/keke4444/pi-tsp/releases/tag/v0.1.3) and save it as `dist\pi-tsp.exe`, then run `install-shim.ps1` below. No Bun needed at runtime.

### From source

```powershell
# from this directory
bun install
bun run src/index.tsx        # inside Tern, opens the native UI for this session
bun run build                # optional: dist\pi-tsp.exe (standalone, no Bun needed at runtime)
```

### Make `pi` open the native UI inside Tern

```powershell
powershell -ExecutionPolicy Bypass -File .\install-shim.ps1
```

The script:

1. Finds the npm `pi` shims (`Get-Command pi.ps1`, fallback `D:\tools\nodejs`) and backs up the originals to `shim\originals\`.
2. Writes dispatchers that run `dist\pi-tsp.exe` only when `TERM_PROGRAM=tern` (and TSP is enabled), otherwise delegating to the original `node … cli.js`.
3. Adds `"pi"` to `agents.keep_tui` in `%APPDATA%\Tern\settings.json` (backed up once), so Tern runs `pi` as typed instead of opening its ACP chat. Use `-NoSettings` to skip this step.

Then type `pi` in any Tern shell. To switch back to Tern's ACP chat, turn on **Settings › Agents › Pi › Open Pi as an ACP chat**, or restore the backups:

```powershell
$piDir = Split-Path -Parent (Get-Command pi.ps1).Source
Copy-Item .\shim\originals\pi, .\shim\originals\pi.cmd, .\shim\originals\pi.ps1 $piDir -Force
Copy-Item .\shim\originals\tern-settings.json "$env:APPDATA\Tern\settings.json" -Force
```

## CLI behaviour

| Invocation | Behaviour |
|---|---|
| `pi` (in Tern) | Native TSP UI, new session |
| `pi -c` / `pi --continue` | Native TSP UI, restores the most recent session |
| `pi --model provider/id`, `pi --thinking high`, `pi --session <id>` | Forwarded to `pi --mode rpc` |
| `pi "do something"` | Opens the UI and sends the prompt once ready |
| `pi --version`, `pi --help`, `pi -p …`, `pi auth …`, `@file` | Original Pi CLI (passthrough) |
| `pi` outside Tern / with `TERN_TSP=0` / under tmux | Original Pi CLI (passthrough) |

Keyboard: `Enter` sends (or steers while running), `Esc` stops a run, `Ctrl+C` stops a run, `Ctrl+D` on an empty draft quits, `Shift+Enter` / `Ctrl+Enter` inserts a newline.

## Limitations

- `pi --mode rpc` has no interactive `@file` completion and Pi's built-in TUI-only slash commands are not available; extension commands, prompt templates and skills work through `prompt`.
- Tool output is rendered from `tool_execution_end` (no partial streaming yet).
- `custom()` extension components are not available in RPC mode (`ctx.ui.custom()` returns `undefined` in Pi itself).
- The Windows dispatcher targets the npm `pi.cmd`/`pi.ps1`/`pi` trio; re-running `npm install -g @earendil-works/pi-coding-agent` overwrites them — run `install-shim.ps1` again afterwards.

## Development

```powershell
bun install
bun run src/index.tsx
bun run build
```

`examples/hello.tsx` is the minimal TSP program (`startHost` + `createSurface`) that proves Tern takes over a pane.

## Credits

- [`@oh-my-pi/pi-tui`](https://github.com/can1357/oh-my-pi) — TSP-first terminal UI used as the rendering library (MIT).
- [Tern](https://github.com/stencil-hq/tern) — Surface Protocol host, chat sheets and `omp.*` roles.
- [Pi](https://github.com/earendil-works/pi) — coding agent, RPC mode and JSONL protocol.

## License

MIT
