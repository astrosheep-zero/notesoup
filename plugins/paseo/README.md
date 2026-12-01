# Notesoup Paseo plugin

Client-only renderers: last-word sticky cards and paper cards for notes_read/notes_write/notes_update tool calls. See [OVERVIEW.md](OVERVIEW.md) for behavior and the upstream live-event limitation.

```sh
cd plugins/paseo
npm install --ignore-scripts --package-lock=false
npm run typecheck
npm test
```

Install this directory with `paseo plugin install /absolute/path/to/plugins/paseo`. Source changes require `paseo plugin reload notesoup`; no daemon restart is needed.

## Markdown maintenance

Markdown parsing and block/inline rendering come from `@astrosheep/paseo-ui/markdown`,
shared across Paseo plugins. `client/markdown.tsx` owns only Notesoup's warm paper palette
tokens and `<NoteMarkdown />` / `<NoteInline />` wrappers.

The shared renderer handles inline nesting, block structure, selectable text, safe `http(s)`/`mailto`
link presses, and horizontal code/table scrolling. Images render as alt text or `[image]`;
this is not the full Paseo assistant renderer. Verify wrapping, selection and scrolling on iOS
before claiming visual or gesture correctness.
