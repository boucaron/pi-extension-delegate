# Changelog

## 0.1.12

- Declare `@earendil-works/pi-tui` as a peer dependency: the extension imports from it, and it is a host-provided package the extension loader supplies.
- Add this changelog; point the README install command at npm.

## 0.1.11

- Theme aware: the delegate widget and footer statuses follow the active theme.

## 0.1.10

- `/child-detail` develops the newest child line over up to 14 lines, drawn as a component.

## 0.1.9

- Nested activity relayed into the parent widget one level deeper.

## 0.1.8

- Runs on a stock pi: imports only public exports, carries its own token formatter and usage reader.

## 0.1.7

- Delegation tally reads like the footer (`↑`/`↓` arrows, cached prompt tokens).

## 0.1.6

- Delegation tally counts child spend the way pi's footer does.

## 0.1.5

- Activity panel capped at ten lines, newest last; activity beyond 200 entries dropped.

## 0.1.4

- Parent renders nested delegation levels from its event stream.

## 0.1.3

- Footer status label shows the child depth while a delegation runs.

## 0.1.2

- Docs: synchronous, single-slot design intent.

## 0.1.1

- Child no longer requests the builtin context tool.

## 0.1.0

- Initial release: `delegate` tool, in-process child session, depth bound, activity widget.