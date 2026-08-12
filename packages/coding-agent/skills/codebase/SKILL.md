---
name: codebase
description: Query a cached, incrementally-updated symbol and lexical index of the current project (file/symbol search ranked by relevance) instead of re-reading or re-grepping the whole tree from scratch. Use when exploring an unfamiliar or large repo, locating a function/class/export by name or topic, or before reading files wholesale.
---

# Codebase Memory

A persistent, per-project index the kernel builds on first use and keeps
incrementally up to date (only changed files are re-parsed on each call).
Backed by `git ls-files` (falls back to a directory walk outside a git repo),
a lightweight regex symbol extractor (functions/classes/exports across
JS/TS/Python/Go/Rust and more), and a dependency-free TF-IDF lexical ranker.
This is a *lexical*, not neural/semantic, index -- cheap, fully local, zero
setup.

Cache: `<project_root>/.prime/agent/codebase-index.json`.

## Usage

```python
print(await codebase.search("auth flow"))
print(await codebase.search("SessionManager", limit=5))
print(await codebase("parseArgs"))          # same as codebase.search(...)
print(await codebase.stats())               # files/symbols indexed, cache path
print(await codebase.refresh())             # force a full re-index
```

Each hit is `[score] file:line (kind) snippet`. `kind` is `symbol:<function|class|...>`
for a named-symbol match or `text` for a lexical content match.

## When to use

- Before reading a whole file or grepping broadly, check whether the index
  already has a ranked answer.
- Locating "where is X defined/handled" by name or topic across a large repo.
- Subagents that don't share the parent's read history can query the same
  cached index directly instead of re-discovering the codebase from scratch.

## Disabling

Project-wide: set `bundledSkills.codebase: false` in Prime Agent settings
(matches the `websearch` bundled-skill toggle). Useful for very large
monorepos or repos that are mostly non-code assets.
