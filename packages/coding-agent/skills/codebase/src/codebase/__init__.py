"""Codebase memory: an incrementally-updated, cached symbol + lexical index of
the current project, queryable from the IPython kernel instead of the model
re-reading/re-grepping the whole tree from scratch every session.

v1 scope (see UPGRADE_SPECS.md #2): git-ls-files-backed file discovery (falls
back to a plain walk outside a git repo) + a lightweight regex symbol
extractor + a dependency-free TF-IDF lexical ranker. This is intentionally
*not* a neural embedding model -- it is a cheap, fully local approximation
that is good enough to stop from-scratch re-reads, per the "don't
over-engineer" guidance in the spec. It can be swapped for a real embedding
backend later without changing the `codebase.search(...)` call contract.

Cache: `<project_root>/.prime/agent/codebase-index.json`, keyed by a content
hash (file path + mtime + size for every indexed file). Rebuilds are
incremental: only files whose mtime/size changed since the cached index are
re-parsed; unchanged files are reused as-is.
"""

from __future__ import annotations

import json
import math
import os
import re
import subprocess
import time
from collections import Counter
from dataclasses import asdict, dataclass, field
from pathlib import Path

__all__ = ["run", "search", "stats", "refresh"]

_TEXT_EXTENSIONS = {  # allowlist keeps binary/asset files out of the index
	".py", ".pyi", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rs",
	".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".cc", ".cs", ".rb", ".php",
	".swift", ".scala", ".sh", ".bash", ".zsh", ".md", ".mdx", ".txt",
	".json", ".yaml", ".yml", ".toml", ".sql", ".proto", ".vue", ".svelte",
}

_DEFAULT_IGNORE_DIRS = {
	".git", "node_modules", "dist", "build", "out", "target", "__pycache__",
	".venv", "venv", ".mypy_cache", ".pytest_cache", ".next", ".turbo", ".prime",
}

_MAX_FILE_BYTES = 512_000  # skip pathologically large files (lockfiles, generated code, ...)
_MAX_INDEXED_FILES = 20_000
_CACHE_VERSION = 1
_MIN_UPDATE_INTERVAL_SECONDS = 0.5

_SYMBOL_PATTERNS: list[tuple[str, "re.Pattern[str]"]] = [
	("function", re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)")),
	("class", re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)")),
	("interface", re.compile(r"^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)")),
	("type", re.compile(r"^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=")),
	("const", re.compile(r"^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=")),
	("py_def", re.compile(r"^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(")),
	("py_class", re.compile(r"^\s*class\s+([A-Za-z_]\w*)\s*[:\(]")),
	("go_func", re.compile(r"^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(")),
	("rust_fn", re.compile(r"^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)\s*[\(<]")),
]

_TOKEN_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]{1,}")

# Small ranking nudge so a canonical definition (class/interface/function) beats
# a same-named local variable/const on an otherwise tied score.
_SYMBOL_KIND_TIEBREAK: dict[str, float] = {
	"class": 0.5,
	"py_class": 0.5,
	"interface": 0.4,
	"function": 0.3,
	"py_def": 0.3,
	"go_func": 0.3,
	"rust_fn": 0.3,
	"type": 0.2,
}


@dataclass
class Symbol:
	name: str
	kind: str
	line: int


@dataclass
class FileEntry:
	path: str
	mtime: float
	size: int
	symbols: list[Symbol] = field(default_factory=list)
	term_counts: dict[str, int] = field(default_factory=dict)
	total_terms: int = 0


@dataclass
class SearchHit:
	file: str
	line: int
	score: float
	kind: str
	snippet: str


def _tokenize(text: str) -> list[str]:
	return [t.lower() for t in _TOKEN_RE.findall(text)]


def _list_candidate_files(root: Path) -> list[Path]:
	"""Prefer `git ls-files` (respects .gitignore, fast); fall back to a walk."""
	try:
		out = subprocess.run(
			["git", "ls-files", "-co", "--exclude-standard"],
			cwd=root,
			capture_output=True,
			text=True,
			timeout=15,
			check=False,
		)
		if out.returncode == 0:
			files = [root / line for line in out.stdout.splitlines() if line.strip()]
			if files:
				return [f for f in files if f.suffix in _TEXT_EXTENSIONS][:_MAX_INDEXED_FILES]
	except Exception:
		pass

	found: list[Path] = []
	for dirpath, dirnames, filenames in os.walk(root):
		dirnames[:] = [d for d in dirnames if d not in _DEFAULT_IGNORE_DIRS and not d.startswith(".")]
		for name in filenames:
			p = Path(dirpath) / name
			if p.suffix in _TEXT_EXTENSIONS:
				found.append(p)
				if len(found) >= _MAX_INDEXED_FILES:
					return found
	return found


def _extract_symbols(lines: list[str]) -> list[Symbol]:
	symbols: list[Symbol] = []
	for lineno, line in enumerate(lines, start=1):
		for kind, pattern in _SYMBOL_PATTERNS:
			match = pattern.match(line)
			if match:
				symbols.append(Symbol(name=match.group(1), kind=kind, line=lineno))
				break
	return symbols


def _index_one_file(root: Path, path: Path) -> FileEntry | None:
	try:
		file_stat = path.stat()
	except OSError:
		return None
	if file_stat.st_size > _MAX_FILE_BYTES:
		return None
	try:
		text = path.read_text(encoding="utf-8", errors="ignore")
	except OSError:
		return None
	rel_path = str(path.relative_to(root))
	lines = text.splitlines()
	terms = _tokenize(text)
	return FileEntry(
		path=rel_path,
		mtime=file_stat.st_mtime,
		size=file_stat.st_size,
		symbols=_extract_symbols(lines),
		term_counts=dict(Counter(terms)),
		total_terms=len(terms),
	)


class CodebaseIndex:
	"""Incrementally-updated symbol + lexical index for one project root."""

	def __init__(self, root: str | os.PathLike[str] | None = None) -> None:
		self.root = Path(root or os.getcwd()).resolve()
		self.files: dict[str, FileEntry] = {}
		self.built_at: float = 0.0
		self._loaded_from_cache = False
		self._last_update_at: float = 0.0

	@property
	def _cache_path(self) -> Path:
		return self.root / ".prime" / "agent" / "codebase-index.json"

	def _load_cache(self) -> None:
		if self._loaded_from_cache:
			return
		self._loaded_from_cache = True
		try:
			raw = json.loads(self._cache_path.read_text(encoding="utf-8"))
		except (OSError, ValueError):
			return
		if raw.get("version") != _CACHE_VERSION or raw.get("root") != str(self.root):
			return
		files: dict[str, FileEntry] = {}
		for entry in raw.get("files", []):
			try:
				symbols = [Symbol(**s) for s in entry.get("symbols", [])]
				files[entry["path"]] = FileEntry(
					path=entry["path"],
					mtime=entry["mtime"],
					size=entry["size"],
					symbols=symbols,
					term_counts=entry.get("term_counts", {}),
					total_terms=entry.get("total_terms", 0),
				)
			except (KeyError, TypeError):
				continue
		self.files = files
		self.built_at = raw.get("built_at", 0.0)

	def _save_cache(self) -> None:
		try:
			self._cache_path.parent.mkdir(parents=True, exist_ok=True)
			payload = {
				"version": _CACHE_VERSION,
				"root": str(self.root),
				"built_at": self.built_at,
				"files": [
					{
						"path": f.path,
						"mtime": f.mtime,
						"size": f.size,
						"symbols": [asdict(s) for s in f.symbols],
						"term_counts": f.term_counts,
						"total_terms": f.total_terms,
					}
					for f in self.files.values()
				],
			}
			tmp_path = self._cache_path.with_suffix(".json.tmp")
			tmp_path.write_text(json.dumps(payload), encoding="utf-8")
			tmp_path.replace(self._cache_path)
		except OSError:
			pass  # Best-effort cache; a read-only project dir must not break search.

	def update(self, force: bool = False) -> dict[str, int]:
		"""Incrementally (re)build the index. Returns a small stats dict for logging."""
		self._load_cache()
		if force:
			self.files = {}
			self._last_update_at = 0.0
		# Debounce: repeated searches within the same turn (or a tight loop of
		# calls) reuse the just-checked state instead of re-stat'ing every
		# candidate file again a few hundred milliseconds later.
		now = time.time()
		if not force and self.files and (now - self._last_update_at) < _MIN_UPDATE_INTERVAL_SECONDS:
			return {"files_indexed": len(self.files), "reused": len(self.files), "reindexed": 0, "removed": 0}
		candidates = _list_candidate_files(self.root)
		seen_paths: set[str] = set()
		reused = 0
		reindexed = 0
		for path in candidates:
			try:
				file_stat = path.stat()
			except OSError:
				continue
			rel_path = str(path.relative_to(self.root))
			seen_paths.add(rel_path)
			cached = self.files.get(rel_path)
			if cached is not None and cached.mtime == file_stat.st_mtime and cached.size == file_stat.st_size:
				reused += 1
				continue
			entry = _index_one_file(self.root, path)
			if entry is not None:
				self.files[rel_path] = entry
				reindexed += 1
		# Drop entries for files that no longer exist / are no longer candidates.
		removed = [p for p in self.files if p not in seen_paths]
		for p in removed:
			del self.files[p]
		self._last_update_at = time.time()
		if reindexed or removed or not self.built_at:
			self.built_at = self._last_update_at
			self._save_cache()
		return {
			"files_indexed": len(self.files),
			"reused": reused,
			"reindexed": reindexed,
			"removed": len(removed),
		}

	def _document_frequency(self) -> dict[str, int]:
		df: dict[str, int] = {}
		for entry in self.files.values():
			for term in entry.term_counts:
				df[term] = df.get(term, 0) + 1
		return df

	def search(self, query: str, limit: int = 10) -> list[SearchHit]:
		self.update()
		query_terms = _tokenize(query)
		if not query_terms:
			return []
		n_files = max(len(self.files), 1)
		df = self._document_frequency()

		symbol_hits: list[SearchHit] = []
		lowered_query = query.strip().lower()
		for entry in self.files.values():
			for symbol in entry.symbols:
				name_lower = symbol.name.lower()
				if name_lower == lowered_query:
					bonus = 10.0
				elif lowered_query and lowered_query in name_lower:
					bonus = 6.0
				elif len(query_terms) > 1 and all(t in name_lower for t in query_terms):
					# Multi-word query: only reward a symbol containing *every* term,
					# not any one of them -- otherwise a common word like "auth" floods
					# the results and crowds out more relevant lexical (text) hits.
					bonus = 5.0
				elif len(query_terms) == 1 and query_terms[0] in name_lower:
					bonus = 3.0
				else:
					continue
				# Tie-break: a type/class/interface definition is a more canonical
				# "where is X" answer than a local variable of the same name reused
				# across many call sites, so nudge it just ahead on score ties.
				bonus += _SYMBOL_KIND_TIEBREAK.get(symbol.kind, 0.0)
				symbol_hits.append(
					SearchHit(file=entry.path, line=symbol.line, score=bonus, kind=f"symbol:{symbol.kind}", snippet=symbol.name)
				)

		lexical_scores: dict[str, float] = {}
		for term in query_terms:
			file_freq = df.get(term, 0)
			idf = math.log((n_files + 1) / (file_freq + 1)) + 1.0
			for entry in self.files.values():
				count = entry.term_counts.get(term)
				if not count:
					continue
				tf = count / max(entry.total_terms, 1)
				lexical_scores[entry.path] = lexical_scores.get(entry.path, 0.0) + tf * idf

		# Snippet extraction re-reads each candidate file, so only do it for the
		# top-scoring candidates instead of every file with a nonzero score --
		# a common term can otherwise match hundreds of files in a large repo.
		top_lexical_paths = sorted(lexical_scores, key=lambda p: lexical_scores[p], reverse=True)[: max(limit * 5, 50)]
		lexical_hits: list[SearchHit] = []
		for path in top_lexical_paths:
			snippet_line, line_no = _best_snippet_line(self.root / path, query_terms)
			lexical_hits.append(
				SearchHit(file=path, line=line_no, score=lexical_scores[path], kind="text", snippet=snippet_line)
			)

		combined = symbol_hits + lexical_hits
		combined.sort(key=lambda h: h.score, reverse=True)

		deduped: list[SearchHit] = []
		seen_files: set[str] = set()
		for hit in combined:
			key = hit.file
			if key in seen_files and hit.kind == "text":
				continue  # keep at most one text hit per file once a symbol hit exists
			if hit.kind == "text" and key in seen_files:
				continue
			deduped.append(hit)
			seen_files.add(key)
			if len(deduped) >= limit:
				break
		return deduped[:limit]

	def stats(self) -> dict[str, object]:
		self.update()
		total_symbols = sum(len(f.symbols) for f in self.files.values())
		return {
			"root": str(self.root),
			"files_indexed": len(self.files),
			"symbols_indexed": total_symbols,
			"built_at": self.built_at,
			"cache_path": str(self._cache_path),
		}


def _best_snippet_line(path: Path, query_terms: list[str]) -> tuple[str, int]:
	try:
		lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
	except OSError:
		return "", 1
	best_line = ""
	best_lineno = 1
	best_hits = -1
	for i, line in enumerate(lines, start=1):
		lowered = line.lower()
		hits = sum(1 for t in query_terms if t in lowered)
		if hits > best_hits:
			best_hits = hits
			best_line = line.strip()
			best_lineno = i
	return best_line[:200], best_lineno


_INDEXES: dict[str, CodebaseIndex] = {}


def _get_index(root: str | None = None) -> CodebaseIndex:
	key = str(Path(root or os.getcwd()).resolve())
	index = _INDEXES.get(key)
	if index is None:
		index = CodebaseIndex(key)
		_INDEXES[key] = index
	return index


def _format_hits(hits: list[SearchHit]) -> str:
	if not hits:
		return "No matches."
	lines = []
	for hit in hits:
		location = f"{hit.file}:{hit.line}"
		lines.append(f"[{hit.score:.2f}] {location} ({hit.kind}) {hit.snippet}")
	return "\n".join(lines)


async def search(query: str, limit: int = 10, root: str | None = None) -> str:
	"""Search the current project's cached symbol + lexical index.

	Returns ranked `file:line (kind) snippet` hits without re-reading the
	whole tree. The index is built on first use and incrementally refreshed
	on every call (only changed files are re-parsed). Not a semantic/neural
	search -- lexical (TF-IDF) + regex-extracted symbol names.
	"""
	index = _get_index(root)
	hits = index.search(query, limit=limit)
	return _format_hits(hits)


async def stats(root: str | None = None) -> str:
	"""Show codebase index stats: files/symbols indexed, cache location, build time."""
	index = _get_index(root)
	data = index.stats()
	return json.dumps(data, indent=2)


async def refresh(root: str | None = None) -> str:
	"""Force a full re-index (ignores the on-disk cache and existing in-memory state)."""
	index = _get_index(root)
	index._loaded_from_cache = True  # skip re-reading the stale cache we are about to replace
	result = index.update(force=True)
	return json.dumps(result, indent=2)


async def run(query: str, limit: int = 10, root: str | None = None) -> str:
	"""Alias for `search()` so the skill is directly callable: `await codebase(query)`."""
	return await search(query, limit=limit, root=root)
