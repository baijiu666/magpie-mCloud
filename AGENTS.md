# AGENTS.md — magpie-mCloud

Provider plugin for the China Mobile Cloud Disk AI named Lingxi. Read [docs/protocol.md](./docs/protocol.md) before you change protocol code.

## Hard rules

1. Add no comments to code. Leave no block comment and no line comment in `index.mjs`, `src/`, `tests/`, or `tools/`.
2. Give every variable, function, and module a name that shows its purpose. Do not use one-letter names.
3. Write instructions and replies in ASD-STE100 style. Use short sentences. Use one instruction per sentence. Use the active voice. Use one term for one thing.
4. Base every change on evidence. Find the item in `docs/protocol.md` first. Mark unproven behaviour as unverified. Do not invent it.
5. Do not copy code from other projects. Write every line here.
6. Treat this directory as a live plugin directory. A file write starts a hot reload and stops running requests. Make a worktree first. Merge with `git merge --ff-only` after the tests pass.
7. Keep request state in parameters. Modules hold caches only. A new cache must key on the token.
8. Write only confirmed values into capability fields. Keep `limit.context` and `limit.output` at 0. Report no quota that you cannot read.

## Layout

| File | Purpose |
|---|---|
| `index.mjs` | Assemble the plugin: `config`, `auth` (login, usage), `loader` (request entry, SSE output), `provider.models` |
| `src/protocol.mjs` | Read SSE frames. Join text deltas. Report upstream errors. |
| `src/api.mjs` | Send HTTP requests: chat, `config/get`, model switch, `getUser` |
| `src/prompt.mjs` | Split messages into the earlier history and the current turn. Put the system text, the tool manual and the history into `dialogueInput.prompt`. Put the current turn into `dialogue`. |
| `src/tools.mjs` | Render the tool manual. Split the stream without a marker leak. Parse calls. Check arguments. |
| `src/chat.mjs` | Run one turn: budget retry, tool parse, token estimate |
| `src/account.mjs` | Hold userId, model list, and current model with a token-keyed cache |
| `src/models.mjs` | Build magpie model entries and the fallback list |
| `src/usage.mjs` | Read the token quota and format large numbers |
| `src/credential.mjs` | Normalise a pasted token into one Basic value |
| `src/errors.mjs` | Map failures to a status, a code, and a message |
| `src/upload.mjs` | Send images and documents to the user cloud disk |
| `src/cdp-login.mjs` | Open a login window and read the state through CDP |
| `src/icon.mjs` | Hold the plugin icon |
| `tests/helpers/` | Fake upstream |
| `tools/check.mjs` | Delivery checks |
| `tools/gen-package.mjs` | Write `package.json` with the icon |

## Commands

```bash
node --test
node tools/check.mjs
node tools/gen-package.mjs
```

## Limits

- A real token passed these tests on 2026-11-29: browser login, 13 model switches, stream text, reasoning text, a two-round tool loop, the usage card.
- A real token passed these attachment turns on 2026-11-29: a 31 KB screenshot, a 667 byte PDF, and a 948 byte DOCX. Each turn returned the text that was inside the file.
- Upstream frames carry text deltas, not full text. Join them. A full-text join loses characters and breaks tool markers.
- Upstream answers 406 and code `01000002` when a token is invalid. Map that pair to 401. Keep that mapping.
- `dialogueInput.dialogue` accepts at most `maxInputLength` characters for the current model. `dialogueInput.prompt` has no such check. History goes into `prompt` for this reason.
- Upstream rejects a model that is not in the account list with code `01000001`. The account list has 13 entries. The full catalogue has 28 entries.
- A streamed reply starts with status 200. Report a later failure as an SSE error frame with a code and a status.
- The upstream can send an empty stream with no error. Retry the turn two times, after 600 ms and 1500 ms.
- Concurrency: 1, 2, 3, 4, 5 and 6 parallel turns all passed with a real token. The default cap is 20, set by `magpie.maxConcurrency` in `package.json`.
- The plugin declares no options. Web search is always on. Thinking follows the model capability bit `enableSetThinking`.
- The upstream model is account state. A turn that needs a model switch waits in a per-account queue. Same-model turns do not wait.
- The upstream rejects a small or odd PNG with 当前图片格式不支持处理. Map that text to status 400 and code invalid_request.
