# Tech-Summarize

Tech-Summarize is a third-party extension for [SillyTavern](https://github.com/SillyTavern/SillyTavern) that adds a **multi-section summarize tool**.

Instead of keeping one large memory blob, it keeps three focused summaries:

- **Characters**
- **Events & Plot**
- **World & Lore**

These sections can be generated independently, restored from history, and injected into the prompt with a customizable template.

## Features

- Multi-section chat summarization (`characters`, `body`, `lore`)
- One-click **Summarize All** or per-section summarize
- Per-section custom prompts with "restore default" action
- One-click **Reset Prompts** — restore all section prompts and the injection template to defaults
- Restore previous summary value per section from chat history
- Custom summary injection template with placeholders:
  - `{{summary_characters}}`
  - `{{summary_body}}`
  - `{{summary_lore}}`
  - `{{summary}}` (all sections combined)
- Prompt injection controls:
  - Position
  - Depth / role
  - Include in World Info scanning
- Multiple prompt builder modes:
  - Classic (blocking)
  - Raw (blocking)
  - Raw (non-blocking)
  - Connection profile (non-blocking) — summarize on its own model/connection
- **Patch mode** — the model sends only the edits instead of rewriting the whole summary
- **Review diff before applying** — see what changes and accept, pick or discard it
- Optional toggles and limits:
  - Skip WI/AN input (`No WI/AN`)
  - API response length override
  - Raw/Profile mode max messages per request
  - Raw/Profile mode overlap: re-send the last few summarized messages as context
- Per-section "Summarized up to message #" pointer, shown and editable
- Slash command support (`/summarize`)
- Macros for templates and prompts:
  - `{{summary}}`
  - `{{summary_characters}}`
  - `{{summary_body}}`
  - `{{summary_lore}}`

## Installation

Just go in install extensions and paste the githubURL https://github.com/luisbrandao/Tech-Summarize

Disable the build in sumarize!!

## Usage

1. Open **Extensions -> Tech-Summarize**.
2. Use **Summarize All** to refresh all three sections at once.
3. Or use each section button to summarize only one area:
   - Characters
   - Events & Plot
   - World & Lore
4. Expand section settings (gear icon) to edit each section prompt.
5. Open **Summary Settings** to adjust template, placement, and builder mode.

## Patch Mode and Diff Review

Rewriting a section's whole summary on every run is slow on a long summary, and details get lost
each time the text is copied out again. Two checkboxes avoid that. Both are on by default, and they
work together or on their own, with every prompt builder.

**Patch mode.** The model is shown the stored summary and answers with edit blocks only:

```text
<<<<<<< SEARCH
  * role: Owner of the city library.
=======
  * role: Former owner of the city library, now on the run.
>>>>>>> REPLACE
```

The extension applies the blocks to the stored summary; everything else stays byte-for-byte as it
was. An empty `REPLACE` deletes, an empty `SEARCH` appends at the end, and the model can still send
a full replacement (`<<<<<<< REWRITE` … `>>>>>>> END`) or `NO_CHANGES`. A `SEARCH` must match
exactly one place (differences in whitespace and curly quotes are forgiven). When an edit does not
match, the model is told which one and why and gets a chance to fix it. The number of those fix-up
turns and the format instruction itself are under **Summary Settings**. The first summary of a
section is always written in full, since there is nothing to patch yet.

**Review diff before applying.** Nothing is stored until you approve it. A popup lists each edit as
a diff with its own checkbox, plus an editable box with the final text.

- **Apply** stores the result and marks the summarized messages as done, even if you unticked every
  edit.
- **Discard** keeps the current summary; the same messages are summarized again on the next run.

Without review, edits that could not be applied are skipped with a warning.

## Compact Older Days

The Events & Plot log records every scene in detail, so in a long story it becomes the largest part
of the prompt. The compress button on that section condenses the older days: every day except the
most recent ones (two by default) is replaced by a short digest that keeps what later scenes can
depend on, such as decisions, promises, revelations and changes in relationships.

- One request is sent per day, so a long log takes a while the first time. Days already condensed
  are skipped on later runs.
- You always review the result first, with one checkbox per day. Untick a day to keep it in full.
- It is lossy. The log from before the last compaction is kept, and the confirmation toast offers
  an undo.
- A condensed day gets about a third of the words the original had, and never less than 150, so
  a busy day keeps more than a quiet one. Days too short to save much are left alone.
- How many recent days stay in full, the size settings and the instruction itself are under
  **Summary Settings**.

## Slash Command

`/summarize` supports full chat summarization, section-only summarization, and plain text summarization.

Examples:

```text
/summarize
/summarize section=characters
/summarize section=lore quiet=true
/summarize prompt="Summarize this as bullet points" This is the text to summarize.
```

## Connection Profile Builder

The **Connection profile, non-blocking** builder sends the summarization request through its own
Connection Manager profile and completion preset, so summaries can run on a different (e.g. cheaper
or larger-context) model than the main reply — the same pattern used by the Director and Tracker
extensions. It never blocks the chat, since it does not share the main API connection.

It builds its own chat-completion prompt:

```text
system:
  ### Character card             (description + personality + scenario)
  ### Player character: <name>   (persona description, when set)
  ### Author's Note              (at its configured position; skipped when "No WI/AN" is on)
  ### World Info                 (active lorebook entries; skipped when "No WI/AN" is on)
  ### Previous summary           (this section's latest stored summary)
user/assistant: as many unsummarized chat messages as fit the context budget (oldest first)
                (an in-chat positioned Author's Note is spliced in at its configured depth)
user: the section's summarize prompt
```

Settings (under **Summary Settings**, shown when the builder is selected):

- **Connection profile** — `Use current connection` or any Connection Manager profile
- **Completion preset** — `Use connection profile default` or any preset
- **Context size** — token budget for the prompt; `0` = auto (preset's context size, falling back
  to the app's max context). The response length reservation comes from **API response length**
  (`0` = the preset's own value).

The summarize prompt is sent as the final **user** message, so the request works on standard
chat-completion backends (Ollama / llama.cpp / vLLM) as well as remote APIs.

## Default Section Intent

- **Characters**: Main and minor characters, role changes, traits, and important details.
- **Events & Plot**: Chronological event log and scene progression.
- **World & Lore**: Locations, world rules, systems, organizations, and politics.

## Data Model

Summaries are persisted per chat message in `extra.memory` as:

```json
{
  "characters": "...",
  "body": "...",
  "lore": "..."
}
```

Legacy single-string summaries are migrated into the `body` section.

## Project Files

- `manifest.json` - SillyTavern extension manifest
- `index.js` - extension logic, slash command, macros, summarization flow
- `settings.html` - extension UI
- `style.css` - extension styles
- `default-prompt-characters.txt` - default Characters prompt
- `default-prompt-body.txt` - default Events & Plot prompt
- `default-prompt-lore.txt` - default World & Lore prompt

## Author

- **Techmago**

## Repository

- https://github.com/luisbrandao/Tech-Summarize
