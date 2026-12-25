# pi-dynamic-title

Automatic, dynamic session titles for [pi](https://pi.dev).

- Names an unnamed session after its first real user turn.
- After each user turn settles, asks a **decision model** (classifier, e.g. TypeSafe's Jev) whether the work moved on to a different task; only then regenerates the title.
- Manual names (`/name`, `--name`) are never overwritten.
- Titles are generated with a normal chat model. The session id is passed with every title request, so providers that require a session routing header (e.g. `opencode-go`) work out of the box.
- Works with Chinese/mixed-language prompts (no whitespace word-count gate).
- Runs in interactive and RPC modes only; never blocks a turn.

## Install

From npm:

```bash
pi install npm:pi-dynamic-title
```

From git:

```bash
pi install git:github.com/ZhizhenZhou/pi-dynamic-title
```

Run `/reload` after installing (or restart pi).

## Model configuration (optional)

Create `~/.pi/agent/configs/auto-title.json` (or `$PI_CODING_AGENT_DIR/configs/auto-title.json`). See `auto-title.example.json`.

```json
{
  "titleModel": "opencode-go/hy4-flash",
  "classifierModel": "opencode-go/jev-1.16"
}
```

Both fields are optional:

| Field | Default | Meaning |
|---|---|---|
| `titleModel` | `null` | Chat model used to write titles, as `provider/model`. `null` uses the current session model. Falls back to the session model if the configured model fails. |
| `classifierModel` | `"auto"` | Decision (`type: "classifier"`) model that judges whether the topic changed. `"auto"` prefers the highest-version available Jev, then any available classifier. |

Credentials come from pi's normal provider auth (`auth.json`, `models.json`, or env vars). No extra keys are needed.

## Behavior

- **First naming**: after the first settled user turn, one short title call generates the session name.
- **Topic drift**: on every settled user turn, the classifier compares the current name with recent user prompts and the latest assistant reply (probability threshold 0.85). If it says the task changed, the title is regenerated and the session renamed.
- **Manual override**: running `/name <title>` or starting with `--name` locks the session; automatic renaming stops for it.
- **Persistence**: auto-set titles are recorded in the session as `auto-title` custom entries, so resumed sessions are still recognized as auto-titled (not manual).
- **Failures**: title/classifier errors are silent and non-blocking; the previous title is kept.

## Notes

- Decision models do not appear in `/model`; pi lists them under the `classifier` model type. See pi's model docs for providers that offer Jev/Clef/decision models.
- The extension is auto-discovered from `~/.pi/agent/extensions/` when loaded as a single file, or declared via `pi.extensions` in this package.

## License

MIT
