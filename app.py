#!/usr/bin/env python3
"""CardStudio — a tiny local flashcard studio.

The app is intentionally dependency-free: a small Python HTTP server serves the
browser UI, proxies dictionary lookups, and caches results in a local SQLite
database. Run `python3 app.py` to start it.
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import os
import re
import sqlite3
import sys
import threading
import time
import traceback
import unicodedata
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, unquote, urlparse
from urllib.request import Request, urlopen

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DATA_DIR = BASE_DIR / "data"
SETTINGS_PATH = DATA_DIR / "settings.json"
CACHE_DB_PATH = DATA_DIR / "lookups.sqlite3"

FREE_DICT_URL = "https://freedictionaryapi.com/api/v1/entries/en/{word}"
FALLBACK_DICT_URL = "https://api.dictionaryapi.dev/api/v2/entries/en/{word}"
DATAMUSE_URL = "https://api.datamuse.com/words"
DATAMUSE_SUG_URL = "https://api.datamuse.com/sug"
MW_URL = "https://dictionaryapi.com/api/v3/references/collegiate/json/{word}"
MW_THESAURUS_URL = "https://dictionaryapi.com/api/v3/references/thesaurus/json/{word}"
MW_TEST_WORD = "happy"

USER_AGENT = "CardStudio/1.0 (local flashcard studio)"
MAX_RESPONSE_BYTES = 6 * 1024 * 1024
CACHE_VERSION = 1
CACHE_TTL_SECONDS = 30 * 24 * 60 * 60
VALID_SOURCES = {"auto", "wiktionary", "mw"}

CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
LETTER_RE = re.compile(r"[^\W\d_]", re.UNICODE)
STRUCTURAL_PREFIXES = (
    "alternative form of",
    "alternative spelling of",
    "misspelling of",
    "obsolete form of",
    "obsolete spelling of",
    "archaic form of",
    "nonstandard spelling of",
    "nonstandard form of",
    "rare spelling of",
    "rare form of",
    "dialectal form of",
    "dialectal spelling of",
    "plural of",
    "simple past of",
    "past tense of",
    "past participle of",
    "present participle of",
    "third-person singular of",
    "third-person singular simple present indicative of",
    "simple present indicative of",
    "inflection of",
    "synonym of",
    "clipping of",
    "abbreviation of",
    "initialism of",
    "acronym of",
    "romanization of",
    "eye dialect of",
    "gerund of",
    "comparative of",
    "superlative of",
)
NEGATIVE_TAGS = {
    "obsolete": 3,
    "archaic": 3,
    "nonstandard": 2,
    "rare": 2,
    "dialectal": 2,
    "dated": 1,
}


class ApiError(Exception):
    """An error that should be shown to the client as a JSON response."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        *,
        suggestions: Optional[Sequence[str]] = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.suggestions = list(suggestions or [])


class RemoteError(Exception):
    """A failure while talking to a third-party service."""

    def __init__(self, message: str, *, status: Optional[int] = None) -> None:
        super().__init__(message)
        self.message = message
        self.status = status


class DictionaryNotFound(Exception):
    """The dictionary service had no usable entry for the requested word."""


# ---------------------------------------------------------------------------
# Small text helpers
# ---------------------------------------------------------------------------


def clean_text(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    text = html.unescape(value)
    text = text.replace("­", "")
    text = re.sub(r"\s+", " ", text).strip()
    return text


def normalize_word(raw: Any) -> str:
    if not isinstance(raw, str):
        raise ApiError(400, "invalid_word", "Enter a word to look up.")
    word = unicodedata.normalize("NFKC", raw).strip()
    word = word.strip("\"'“”‘’ \t\r\n")
    word = re.sub(r"\s+", " ", word)
    if not word:
        raise ApiError(400, "invalid_word", "Enter a word to look up.")
    if len(word) > 64:
        raise ApiError(400, "invalid_word", "Words must be 64 characters or fewer.")
    if CONTROL_RE.search(word) or "<" in word or ">" in word:
        raise ApiError(400, "invalid_word", "That word contains characters we can't look up.")
    if not LETTER_RE.search(word):
        raise ApiError(400, "invalid_word", "That doesn't look like a word.")
    return word


def wrap_ipa(text: str) -> str:
    text = text.strip()
    if not text:
        return ""
    if not (text.startswith("/") or text.startswith("[")):
        return f"/{text}/"
    return text


def word_key(value: str) -> str:
    return unicodedata.normalize("NFKC", value).casefold()


def as_string_list(value: Any, *, limit: int = 40) -> List[str]:
    """Flatten a (possibly nested) list of strings, preserving order."""
    out: List[str] = []
    seen = set()

    def visit(item: Any) -> None:
        if len(out) >= limit:
            return
        if isinstance(item, str):
            text = clean_text(item).strip(" \t\r\n.,;:!?\"“”")
            if (
                text
                and len(text) <= 48
                and len(text.split()) <= 4
                and not CONTROL_RE.search(text)
                and LETTER_RE.search(text)
            ):
                key = word_key(text)
                if key not in seen:
                    seen.add(key)
                    out.append(text)
        elif isinstance(item, (list, tuple)):
            for child in item:
                visit(child)

    if isinstance(value, (list, tuple)):
        for item in value:
            visit(item)
    return out


def dedupe_words(*groups: Iterable[str], exclude: Iterable[str] = (), limit: int = 6) -> List[str]:
    seen = {word_key(word) for word in exclude}
    out: List[str] = []
    for group in groups:
        for word in group:
            text = clean_text(word).strip(" \t\r\n.,;:!?\"“”")
            if not text or len(text) > 48:
                continue
            key = word_key(text)
            if key in seen or not LETTER_RE.search(text):
                continue
            seen.add(key)
            out.append(text)
            if len(out) >= limit:
                return out
    return out


def is_bad_gloss(definition: str) -> bool:
    text = definition.casefold().lstrip()
    # Ignore leading parenthetical labels such as "(obsolete)".
    text = re.sub(r"^\([^)]{0,60}\)\s*", "", text)
    if any(text.startswith(prefix) for prefix in STRUCTURAL_PREFIXES):
        return True
    if re.match(r"^(?:form|spelling|tense|participle|singular|plural) of\b", text):
        return True
    return False


def sense_penalty(tags: Sequence[str], definition: str) -> int:
    penalty = 0
    for tag in tags:
        penalty += NEGATIVE_TAGS.get(tag.casefold(), 0)
    lowered = definition.casefold()
    if lowered.startswith("(obsolete") or lowered.startswith("(archaic"):
        penalty += 2
    if lowered.startswith("(nonstandard") or lowered.startswith("(rare"):
        penalty += 1
    if is_bad_gloss(definition):
        penalty += 6
    return penalty


def pick_example(examples: Any) -> str:
    if not isinstance(examples, (list, tuple)):
        return ""
    candidates: List[str] = []
    for item in examples:
        text = clean_text(item)
        if not text or len(text) < 12 or len(text) > 180:
            continue
        lowered = text.casefold()
        if lowered.startswith(("quotations", "see also", "synonyms")):
            continue
        # Wiktionary examples sometimes start with a bibliographic citation
        # rather than a usable sentence. Prefer clean usage examples.
        if re.match(r"^(?:\d{3,4}|c\.\s*\d{3,4})\b", text):
            continue
        if re.search(r"\b(?:p\.|pp\.|ISBN|OCLC|Press|Publisher|London:|New York:)\b", text):
            continue
        candidates.append(text)
    return candidates[0] if candidates else ""


def pick_pronunciation(pronunciations: Any) -> str:
    if not isinstance(pronunciations, (list, tuple)):
        return ""
    candidates: List[Tuple[int, int, str]] = []
    for index, item in enumerate(pronunciations):
        if not isinstance(item, dict):
            continue
        text = clean_text(item.get("text") or item.get("ipa") or "")
        if not text:
            continue
        tags = {str(tag).casefold() for tag in (item.get("tags") or [])}
        penalty = 3 if tags & {"nonstandard", "dialectal", "obsolete", "rare"} else 0
        candidates.append((penalty, index, text))
    if not candidates:
        return ""
    candidates.sort(key=lambda candidate: (candidate[0], candidate[1]))
    return wrap_ipa(candidates[0][2])


def flatten_strings(value: Any) -> List[str]:
    out: List[str] = []
    if isinstance(value, str):
        out.append(value)
    elif isinstance(value, (list, tuple)):
        for item in value:
            out.extend(flatten_strings(item))
    return out


def clean_mw_markup(value: Any) -> str:
    text = clean_text(value)
    if not text:
        return ""
    text = re.sub(r"\{sx\|([^|{}]+)\|[^{}]*\}", r"\1", text)
    text = re.sub(r"\{(?:a_link|d_link)\|([^|{}]+)(?:\|[^{}]*)?\}", r"\1", text)
    text = re.sub(r"\{bc\}", ": ", text)
    text = re.sub(r"\{[^{}]*\}", "", text)
    text = text.replace("{", "").replace("}", "")
    text = re.sub(r"\s+", " ", text).strip()
    text = re.sub(r"\s+([,.;:!?])", r"\1", text)
    return text


# ---------------------------------------------------------------------------
# Local cache and settings
# ---------------------------------------------------------------------------


def ensure_data_dir() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(DATA_DIR, 0o700)
    except OSError:
        pass


class LookupCache:
    def __init__(self, path: Path) -> None:
        ensure_data_dir()
        self._lock = threading.Lock()
        self._connection = sqlite3.connect(str(path), check_same_thread=False, timeout=15)
        self._connection.execute("PRAGMA journal_mode=WAL")
        self._connection.execute("PRAGMA synchronous=NORMAL")
        self._connection.execute(
            """
            CREATE TABLE IF NOT EXISTS lookups (
                cache_key TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                fetched_at REAL NOT NULL
            )
            """
        )
        self._connection.commit()

    @staticmethod
    def _key(source: str, word: str) -> str:
        return f"v{CACHE_VERSION}:{source}:{word_key(word)}"

    def get(self, source: str, word: str) -> Optional[Dict[str, Any]]:
        key = self._key(source, word)
        with self._lock:
            row = self._connection.execute(
                "SELECT payload, fetched_at FROM lookups WHERE cache_key = ?", (key,)
            ).fetchone()
        if not row:
            return None
        payload, fetched_at = row
        if time.time() - float(fetched_at) > CACHE_TTL_SECONDS:
            return None
        try:
            data = json.loads(payload)
        except (TypeError, ValueError):
            return None
        return data if isinstance(data, dict) else None

    def put(self, source: str, word: str, payload: Dict[str, Any]) -> None:
        key = self._key(source, word)
        encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        with self._lock:
            self._connection.execute(
                """
                INSERT INTO lookups (cache_key, payload, fetched_at)
                VALUES (?, ?, ?)
                ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload,
                    fetched_at = excluded.fetched_at
                """,
                (key, encoded, time.time()),
            )
            self._connection.commit()

    def count(self) -> int:
        with self._lock:
            row = self._connection.execute("SELECT COUNT(*) FROM lookups").fetchone()
        return int(row[0]) if row else 0

    def clear(self) -> None:
        with self._lock:
            self._connection.execute("DELETE FROM lookups")
            self._connection.commit()


CACHE = LookupCache(CACHE_DB_PATH)


def load_saved_settings() -> Dict[str, Any]:
    defaults: Dict[str, Any] = {
        "default_source": "auto",
        "mw_api_key": "",
        "mw_thesaurus_api_key": "",
    }
    try:
        data = json.loads(SETTINGS_PATH.read_text("utf-8"))
    except (OSError, ValueError):
        return defaults
    if not isinstance(data, dict):
        return defaults
    source = data.get("default_source", "auto")
    if source not in VALID_SOURCES:
        source = "auto"
    key = data.get("mw_api_key", "")
    if not isinstance(key, str):
        key = ""
    thesaurus_key = data.get("mw_thesaurus_api_key", "")
    if not isinstance(thesaurus_key, str):
        thesaurus_key = ""
    return {
        "default_source": source,
        "mw_api_key": key.strip(),
        "mw_thesaurus_api_key": thesaurus_key.strip(),
    }


def save_settings(settings: Dict[str, Any]) -> None:
    ensure_data_dir()
    temp_path = SETTINGS_PATH.with_suffix(".tmp")
    serialized = json.dumps(settings, ensure_ascii=False, indent=2)
    with open(temp_path, "w", encoding="utf-8") as handle:
        handle.write(serialized)
    try:
        os.chmod(temp_path, 0o600)
    except OSError:
        pass
    os.replace(temp_path, SETTINGS_PATH)


def _effective_key(saved_field: str, env_names: Sequence[str]) -> Tuple[str, str]:
    for env_name in env_names:
        env_key = os.environ.get(env_name, "").strip()
        if env_key:
            return env_key, "environment"
    saved_key = load_saved_settings().get(saved_field, "").strip()
    if saved_key:
        return saved_key, "saved"
    return "", "none"


def effective_mw_key() -> Tuple[str, str]:
    """Return (dictionary key, source) where source is environment, saved, or none."""
    return _effective_key("mw_api_key", ("MW_API_KEY",))


def effective_mw_thesaurus_key() -> Tuple[str, str]:
    """Return (thesaurus key, source), supporting two common env var names."""
    return _effective_key("mw_thesaurus_api_key", ("MW_THESAURUS_API_KEY", "MW_THESAURUS_KEY"))


def _mw_key_status(key: str, source: str) -> Dict[str, Any]:
    return {
        "configured": bool(key),
        "source": source if key else "none",
        "hint": f"••••{key[-4:]}" if key else "",
    }


def public_settings(cache: LookupCache) -> Dict[str, Any]:
    saved = load_saved_settings()
    key, key_source = effective_mw_key()
    thesaurus_key, thesaurus_source = effective_mw_thesaurus_key()
    return {
        "defaultSource": saved.get("default_source", "auto"),
        "mw": {
            # Keep these two convenience flags for simple UI checks.
            "configured": bool(key),
            "thesaurusConfigured": bool(thesaurus_key),
            "dictionary": _mw_key_status(key, key_source),
            "thesaurus": _mw_key_status(thesaurus_key, thesaurus_source),
        },
        "cacheCount": cache.count(),
    }


def _validated_key(raw_key: Any) -> str:
    key = str(raw_key or "").strip()
    if not key:
        return ""
    if len(key) > 200 or re.search(r"\s", key):
        raise ApiError(400, "invalid_key", "That doesn't look like a valid API key.")
    return key


def update_settings(payload: Dict[str, Any], cache: LookupCache) -> Dict[str, Any]:
    saved = load_saved_settings()
    if "defaultSource" in payload:
        source = str(payload.get("defaultSource", "auto"))
        if source not in VALID_SOURCES:
            raise ApiError(400, "invalid_source", "Unknown dictionary source.")
        saved["default_source"] = source

    keys_changed = False
    if payload.get("clearMwKeys") is True:
        if saved["mw_api_key"] or saved["mw_thesaurus_api_key"]:
            keys_changed = True
        saved["mw_api_key"] = ""
        saved["mw_thesaurus_api_key"] = ""
    if payload.get("clearMwKey") is True:
        if saved["mw_api_key"]:
            keys_changed = True
        saved["mw_api_key"] = ""
    if payload.get("clearMwThesaurusKey") is True:
        if saved["mw_thesaurus_api_key"]:
            keys_changed = True
        saved["mw_thesaurus_api_key"] = ""

    incoming_dictionary_key = _validated_key(payload.get("mwApiKey"))
    incoming_thesaurus_key = _validated_key(payload.get("mwThesaurusApiKey"))
    if incoming_dictionary_key and incoming_dictionary_key != saved["mw_api_key"]:
        saved["mw_api_key"] = incoming_dictionary_key
        keys_changed = True
    if incoming_thesaurus_key and incoming_thesaurus_key != saved["mw_thesaurus_api_key"]:
        saved["mw_thesaurus_api_key"] = incoming_thesaurus_key
        keys_changed = True

    save_settings(saved)
    # Definitions and thesaurus data are cached. A changed key should take effect
    # immediately instead of serving results produced before the key was added.
    if keys_changed:
        cache.clear()
    result = public_settings(cache)
    result["cacheCleared"] = keys_changed
    return result


# ---------------------------------------------------------------------------
# Third-party requests and parsing
# ---------------------------------------------------------------------------


def fetch_json(url: str, *, timeout: float = 16.0, label: str) -> Any:
    request = Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
        },
    )
    try:
        with urlopen(request, timeout=timeout) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1)
            if len(raw) > MAX_RESPONSE_BYTES:
                raise RemoteError(f"{label} returned an unexpectedly large response.")
            if not raw:
                raise RemoteError(f"{label} returned an empty response.")
            try:
                return json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, ValueError) as exc:
                hint = raw.decode("utf-8", errors="replace")[:300]
                error = RemoteError(f"{label} returned an unexpected response.")
                error.body_hint = hint
                raise error from exc
    except HTTPError as exc:
        try:
            exc.read(4096)
        except Exception:
            pass
        raise RemoteError(f"{label} returned HTTP {exc.code}.", status=exc.code) from exc
    except URLError as exc:
        reason = getattr(exc, "reason", exc)
        raise RemoteError(f"Could not reach {label}: {reason}") from exc
    except TimeoutError as exc:
        raise RemoteError(f"{label} took too long to respond.") from exc


def fetch_free_dictionary(word: str) -> Tuple[Any, str]:
    """Fetch a free Wiktionary-backed entry, with a secondary service as fallback."""
    encoded = quote(word, safe="")
    try:
        payload = fetch_json(
            FREE_DICT_URL.format(word=encoded),
            timeout=16,
            label="FreeDictionaryAPI.com",
        )
        return payload, "freedictionaryapi"
    except RemoteError as primary_error:
        if primary_error.status == 404:
            raise
        try:
            payload = fetch_json(
                FALLBACK_DICT_URL.format(word=encoded),
                timeout=16,
                label="dictionaryapi.dev",
            )
            return payload, "dictionaryapi"
        except RemoteError:
            raise primary_error


def fetch_datamuse(word: str, relationship: str, limit: int) -> List[str]:
    url = f"{DATAMUSE_URL}?{relationship}={quote(word, safe='')}&max={limit}"
    payload = fetch_json(url, timeout=12, label="Datamuse")
    if not isinstance(payload, list):
        return []
    items = [item for item in payload if isinstance(item, dict) and item.get("word")]
    if relationship == "ml":
        tagged_synonyms = [
            item
            for item in items
            if isinstance(item.get("tags"), list) and "syn" in item["tags"]
        ]
        if tagged_synonyms:
            items = tagged_synonyms
    words: List[str] = []
    for item in items:
        text = clean_text(item.get("word"))
        if not text:
            continue
        text = text.strip(" \t\r\n.,;:!?\"“”")
        if (
            not text
            or len(text) > 48
            or len(text.split()) > 4
            or CONTROL_RE.search(text)
            or not LETTER_RE.search(text)
            or word_key(text) == word_key(word)
        ):
            continue
        words.append(text)
    return words


def spelling_suggestions(word: str) -> List[str]:
    try:
        payload = fetch_json(
            f"{DATAMUSE_SUG_URL}?s={quote(word, safe='')}&max=6",
            timeout=8,
            label="Datamuse",
        )
    except RemoteError:
        return []
    if not isinstance(payload, list):
        return []
    suggestions: List[str] = []
    for item in payload:
        if not isinstance(item, dict):
            continue
        suggestion = clean_text(item.get("word"))
        if (
            suggestion
            and len(suggestion) <= 64
            and word_key(suggestion) != word_key(word)
            and suggestion not in suggestions
        ):
            suggestions.append(suggestion)
        if len(suggestions) >= 4:
            break
    return suggestions


def parse_freedictionary(
    payload: Any, query_word: str, via: str
) -> Dict[str, Any]:
    if not isinstance(payload, dict):
        raise DictionaryNotFound
    entries = payload.get("entries")
    if not isinstance(entries, list) or not entries:
        raise DictionaryNotFound

    term = clean_text(payload.get("word")) or query_word
    phonetic = ""
    senses: List[Dict[str, Any]] = []

    for entry_index, entry in enumerate(entries[:6]):
        if not isinstance(entry, dict):
            continue
        language = entry.get("language") or {}
        if isinstance(language, dict):
            language_code = str(language.get("code") or "").casefold()
            if language_code and language_code not in {"en", "eng"}:
                continue
        part_of_speech = clean_text(entry.get("partOfSpeech"))
        if not phonetic:
            phonetic = pick_pronunciation(entry.get("pronunciations"))
        entry_synonyms = as_string_list(entry.get("synonyms"))
        entry_antonyms = as_string_list(entry.get("antonyms"))

        raw_senses = entry.get("senses")
        if not isinstance(raw_senses, list):
            continue
        for sense_index, sense in enumerate(raw_senses[:16]):
            if not isinstance(sense, dict):
                continue
            definition = clean_text(sense.get("definition"))
            if not definition:
                continue
            tags = [clean_text(tag) for tag in (sense.get("tags") or []) if clean_text(tag)]
            example = pick_example(sense.get("examples"))
            senses.append(
                {
                    "partOfSpeech": part_of_speech,
                    "definition": definition,
                    "example": example,
                    "tags": tags,
                    "synonyms": as_string_list(sense.get("synonyms")),
                    "antonyms": as_string_list(sense.get("antonyms")),
                    "entrySynonyms": entry_synonyms,
                    "entryAntonyms": entry_antonyms,
                    "penalty": sense_penalty(tags, definition),
                    "_entry": entry_index,
                    "_sense": sense_index,
                }
            )

    if not senses:
        raise DictionaryNotFound

    source_info = payload.get("source") if isinstance(payload.get("source"), dict) else {}
    license_info = (
        source_info.get("license") if isinstance(source_info.get("license"), dict) else {}
    )
    canonical = term.replace(" ", "_")
    source = {
        "id": "wiktionary",
        "label": "Wiktionary",
        "url": clean_text(source_info.get("url"))
        or f"https://en.wiktionary.org/wiki/{quote(canonical, safe='')}",
        "license": clean_text(license_info.get("name")) or "CC BY-SA 4.0",
        "licenseUrl": clean_text(license_info.get("url"))
        or "https://creativecommons.org/licenses/by-sa/4.0/",
        "via": "FreeDictionaryAPI.com" if via == "freedictionaryapi" else "dictionaryapi.dev",
        "viaUrl": "https://freedictionaryapi.com/"
        if via == "freedictionaryapi"
        else "https://dictionaryapi.dev/",
    }
    return {
        "term": term,
        "phonetic": phonetic,
        "senses": senses,
        "source": source,
    }


def parse_dictionaryapi(payload: Any, query_word: str) -> Dict[str, Any]:
    if not isinstance(payload, list) or not payload:
        raise DictionaryNotFound

    term = query_word
    phonetic = ""
    senses: List[Dict[str, Any]] = []
    source_url = ""
    license_name = "CC BY-SA 3.0"
    license_url = "https://creativecommons.org/licenses/by-sa/3.0/"

    for entry_index, entry in enumerate(payload[:5]):
        if not isinstance(entry, dict):
            continue
        entry_word = clean_text(entry.get("word"))
        if entry_word:
            term = entry_word
        if not phonetic:
            phonetic = clean_text(entry.get("phonetic"))
            if phonetic:
                phonetic = wrap_ipa(phonetic)
        if not phonetic:
            raw_phonetics = entry.get("phonetics")
            if isinstance(raw_phonetics, list):
                for item in raw_phonetics:
                    if isinstance(item, dict) and clean_text(item.get("text")):
                        phonetic = wrap_ipa(clean_text(item.get("text")))
                        break
        if not source_url:
            source_urls = entry.get("sourceUrls")
            if isinstance(source_urls, list) and source_urls:
                source_url = clean_text(source_urls[0])
        entry_license = entry.get("license")
        if isinstance(entry_license, dict):
            license_name = clean_text(entry_license.get("name")) or license_name
            license_url = clean_text(entry_license.get("url")) or license_url

        meanings = entry.get("meanings")
        if not isinstance(meanings, list):
            continue
        for meaning_index, meaning in enumerate(meanings[:8]):
            if not isinstance(meaning, dict):
                continue
            part_of_speech = clean_text(meaning.get("partOfSpeech"))
            entry_synonyms = as_string_list(meaning.get("synonyms"))
            entry_antonyms = as_string_list(meaning.get("antonyms"))
            definitions = meaning.get("definitions")
            if not isinstance(definitions, list):
                continue
            for sense_index, item in enumerate(definitions[:16]):
                if not isinstance(item, dict):
                    continue
                definition = clean_text(item.get("definition"))
                if not definition:
                    continue
                example = pick_example([item.get("example")])
                senses.append(
                    {
                        "partOfSpeech": part_of_speech,
                        "definition": definition,
                        "example": example,
                        "tags": [],
                        "synonyms": as_string_list(item.get("synonyms")),
                        "antonyms": as_string_list(item.get("antonyms")),
                        "entrySynonyms": entry_synonyms,
                        "entryAntonyms": entry_antonyms,
                        "penalty": sense_penalty([], definition),
                        "_entry": entry_index,
                        "_sense": meaning_index * 100 + sense_index,
                    }
                )

    if not senses:
        raise DictionaryNotFound

    if not source_url:
        source_url = f"https://en.wiktionary.org/wiki/{quote(term.replace(' ', '_'), safe='')}"
    return {
        "term": term,
        "phonetic": phonetic,
        "senses": senses,
        "source": {
            "id": "wiktionary",
            "label": "Wiktionary",
            "url": source_url,
            "license": license_name,
            "licenseUrl": license_url,
            "via": "dictionaryapi.dev",
            "viaUrl": "https://dictionaryapi.dev/",
        },
    }


def _pick_primary_sense(senses: List[Dict[str, Any]]) -> Dict[str, Any]:
    return min(
        senses,
        key=lambda sense: (
            int(sense.get("penalty", 0)),
            int(sense.get("_entry", 0)),
            int(sense.get("_sense", 0)),
        ),
    )


def enrich_lookup(
    parsed: Dict[str, Any],
    word: str,
    datamuse_synonyms: Sequence[str],
    datamuse_antonyms: Sequence[str],
    datamuse_related: Sequence[str],
) -> Dict[str, Any]:
    raw_senses = [sense for sense in parsed.get("senses", []) if isinstance(sense, dict)]
    if not raw_senses:
        raise DictionaryNotFound

    # Prefer real definitions over "plural of ..." / "alternative spelling of ...".
    usable = [sense for sense in raw_senses if not is_bad_gloss(sense["definition"])]
    if usable:
        raw_senses = usable

    # Deduplicate by definition.
    deduped: List[Dict[str, Any]] = []
    seen_definitions = set()
    for sense in raw_senses:
        key = sense["definition"].casefold()
        if key in seen_definitions:
            continue
        seen_definitions.add(key)
        deduped.append(sense)
    if not deduped:
        raise DictionaryNotFound

    primary = _pick_primary_sense(deduped)
    ordered = [primary] + sorted(
        [sense for sense in deduped if sense is not primary],
        key=lambda sense: (int(sense.get("_entry", 0)), int(sense.get("_sense", 0))),
    )

    final_senses: List[Dict[str, Any]] = []
    for sense in ordered[:12]:
        antonyms = dedupe_words(
            sense.get("antonyms", []),
            sense.get("entryAntonyms", []),
            datamuse_antonyms,
            exclude=[word],
            limit=4,
        )
        synonyms = dedupe_words(
            sense.get("synonyms", []),
            sense.get("entrySynonyms", []),
            datamuse_synonyms,
            exclude=[word, *antonyms],
            limit=6,
        )
        if len(synonyms) < 4:
            synonyms = dedupe_words(
                synonyms,
                datamuse_related,
                exclude=[word, *antonyms],
                limit=6,
            )
        final_senses.append(
            {
                "partOfSpeech": clean_text(sense.get("partOfSpeech")),
                "definition": clean_text(sense.get("definition")),
                "example": clean_text(sense.get("example")),
                "synonyms": synonyms,
                "antonyms": antonyms,
            }
        )

    top = final_senses[0]
    return {
        "term": clean_text(parsed.get("term")) or word,
        "phonetic": clean_text(parsed.get("phonetic")),
        "partOfSpeech": top["partOfSpeech"],
        "definition": top["definition"],
        "example": top["example"],
        "synonyms": top["synonyms"],
        "antonyms": top["antonyms"],
        "senses": final_senses,
        "source": parsed.get("source"),
        "suggestions": [],
        "warnings": [],
    }


def _future_list(future: Any) -> List[str]:
    try:
        return future.result()
    except Exception:
        return []


def lookup_wiktionary(word: str) -> Dict[str, Any]:
    with ThreadPoolExecutor(max_workers=4) as pool:
        dictionary_future = pool.submit(fetch_free_dictionary, word)
        synonyms_future = pool.submit(fetch_datamuse, word, "rel_syn", 12)
        antonyms_future = pool.submit(fetch_datamuse, word, "rel_ant", 8)
        related_future = pool.submit(fetch_datamuse, word, "ml", 10)

        try:
            payload, via = dictionary_future.result()
        except RemoteError as exc:
            if exc.status == 404:
                raise ApiError(
                    404,
                    "not_found",
                    f"No dictionary entry was found for “{word}”.",
                    suggestions=spelling_suggestions(word),
                )
            if exc.status == 429:
                raise ApiError(
                    503,
                    "rate_limited",
                    "The free dictionary's hourly limit was reached. Try again later, or connect a Merriam-Webster key in Dictionary settings.",
                )
            raise ApiError(
                502,
                "dictionary_unavailable",
                "The dictionary service could not be reached. Check your internet connection and try again.",
            )
        except DictionaryNotFound:
            raise ApiError(
                404,
                "not_found",
                f"No dictionary entry was found for “{word}”.",
                suggestions=spelling_suggestions(word),
            )

        datamuse_synonyms = _future_list(synonyms_future)
        datamuse_antonyms = _future_list(antonyms_future)
        datamuse_related = _future_list(related_future)

    try:
        if via == "freedictionaryapi":
            parsed = parse_freedictionary(payload, word, via)
        else:
            parsed = parse_dictionaryapi(payload, word)
    except DictionaryNotFound:
        raise ApiError(
            404,
            "not_found",
            f"No usable definition was found for “{word}”.",
            suggestions=spelling_suggestions(word),
        )

    try:
        return enrich_lookup(
            parsed,
            word,
            datamuse_synonyms,
            datamuse_antonyms,
            datamuse_related,
        )
    except DictionaryNotFound:
        raise ApiError(
            404,
            "not_found",
            f"No usable definition was found for “{word}”.",
            suggestions=spelling_suggestions(word),
        )


def parse_mw(payload: Any, word: str) -> Dict[str, Any]:
    if isinstance(payload, list) and payload and all(isinstance(item, str) for item in payload):
        raise DictionaryNotFound
    if not isinstance(payload, list) or not payload:
        raise DictionaryNotFound

    senses: List[Dict[str, Any]] = []
    phonetic = ""
    term = word

    for entry_index, entry in enumerate(payload[:6]):
        if not isinstance(entry, dict):
            continue
        headword = (entry.get("hwi") or {}).get("hw")
        if isinstance(headword, str) and headword.strip():
            term = clean_mw_markup(headword).replace("*", "").strip()
        part_of_speech = clean_text(entry.get("fl"))
        headword_info = entry.get("hwi")
        if not phonetic and isinstance(headword_info, dict):
            pronunciations = headword_info.get("prs")
            if isinstance(pronunciations, list):
                for pronunciation in pronunciations:
                    if isinstance(pronunciation, dict):
                        text = clean_mw_markup(pronunciation.get("mw"))
                        if text:
                            phonetic = wrap_ipa(text)
                            break
        meta = entry.get("meta") if isinstance(entry.get("meta"), dict) else {}
        mw_synonyms = as_string_list(flatten_strings(meta.get("syns")))
        mw_antonyms = as_string_list(flatten_strings(meta.get("ants")))
        shortdefs = entry.get("shortdef")
        if not isinstance(shortdefs, list):
            continue
        for sense_index, raw_definition in enumerate(shortdefs[:16]):
            definition = clean_mw_markup(raw_definition)
            if not definition:
                continue
            senses.append(
                {
                    "partOfSpeech": part_of_speech,
                    "definition": definition,
                    "example": "",
                    "tags": [],
                    "synonyms": mw_synonyms,
                    "antonyms": mw_antonyms,
                    "entrySynonyms": mw_synonyms,
                    "entryAntonyms": mw_antonyms,
                    "penalty": sense_penalty([], definition),
                    "_entry": entry_index,
                    "_sense": sense_index,
                }
            )

    if not senses:
        raise DictionaryNotFound

    return {
        "term": term,
        "phonetic": phonetic,
        "senses": senses,
        "source": {
            "id": "merriam-webster",
            "label": "Merriam-Webster",
            "url": f"https://www.merriam-webster.com/dictionary/{quote(term, safe='')}",
            "license": "Merriam-Webster API",
            "licenseUrl": "https://dictionaryapi.com/products/api-collegiate-dictionary",
            "via": "Merriam-Webster",
            "viaUrl": "https://dictionaryapi.com/",
        },
    }


def _collect_wd_values(value: Any) -> List[str]:
    """Collect the ``wd`` strings from the nested lists in the MW thesaurus JSON."""
    out: List[str] = []
    if isinstance(value, dict):
        wd = value.get("wd")
        if isinstance(wd, str):
            out.append(wd)
        for child in value.values():
            if isinstance(child, (dict, list)):
                out.extend(_collect_wd_values(child))
    elif isinstance(value, (list, tuple)):
        for child in value:
            out.extend(_collect_wd_values(child))
    return out


def _collect_thesaurus_field(node: Any, field: str) -> List[str]:
    out: List[str] = []
    if isinstance(node, dict):
        for key, value in node.items():
            if key == field:
                out.extend(_collect_wd_values(value))
            else:
                out.extend(_collect_thesaurus_field(value, field))
    elif isinstance(node, (list, tuple)):
        for child in node:
            out.extend(_collect_thesaurus_field(child, field))
    return out


def parse_mw_thesaurus(payload: Any, word: str) -> Tuple[List[str], List[str], bool]:
    """Extract near words and opposites from the Collegiate Thesaurus response."""
    if not isinstance(payload, list) or not payload:
        return [], [], False
    if all(isinstance(item, str) for item in payload):
        return [], [], False

    raw_synonyms: List[str] = []
    raw_antonyms: List[str] = []
    for entry in payload[:6]:
        if not isinstance(entry, dict):
            continue
        meta = entry.get("meta") if isinstance(entry.get("meta"), dict) else {}
        raw_synonyms.extend(as_string_list(flatten_strings(meta.get("syns"))))
        raw_antonyms.extend(as_string_list(flatten_strings(meta.get("ants"))))
        definition = entry.get("def")
        raw_synonyms.extend(as_string_list(_collect_thesaurus_field(definition, "syn_list")))
        raw_antonyms.extend(as_string_list(_collect_thesaurus_field(definition, "ant_list")))

    synonyms = dedupe_words(raw_synonyms, exclude=[word], limit=18)
    antonyms = dedupe_words(raw_antonyms, exclude=[word], limit=10)
    return synonyms, antonyms, bool(synonyms or antonyms)


def lookup_mw(word: str, api_key: str, thesaurus_key: str = "") -> Dict[str, Any]:
    if not api_key:
        raise ApiError(
            400,
            "mw_key_missing",
            "Add a Merriam-Webster Dictionary key in Dictionary settings, or switch the source to Wiktionary.",
        )
    encoded_word = quote(word, safe="")
    url = MW_URL.format(word=encoded_word) + "?key=" + quote(api_key, safe="")
    thesaurus_url = (
        MW_THESAURUS_URL.format(word=encoded_word) + "?key=" + quote(thesaurus_key, safe="")
        if thesaurus_key
        else ""
    )

    with ThreadPoolExecutor(max_workers=5) as pool:
        dictionary_future = pool.submit(fetch_json, url, label="Merriam-Webster Dictionary")
        thesaurus_future = (
            pool.submit(fetch_json, thesaurus_url, label="Merriam-Webster Thesaurus")
            if thesaurus_url
            else None
        )
        synonyms_future = pool.submit(fetch_datamuse, word, "rel_syn", 12)
        antonyms_future = pool.submit(fetch_datamuse, word, "rel_ant", 8)
        related_future = pool.submit(fetch_datamuse, word, "ml", 10)

        try:
            payload = dictionary_future.result()
        except RemoteError as exc:
            hint = str(getattr(exc, "body_hint", "")).casefold()
            if exc.status in {401, 403} or "invalid api key" in hint or "not subscribed" in hint:
                raise ApiError(
                    400,
                    "mw_key_invalid",
                    "Merriam-Webster rejected the Dictionary API key. Check the keys in Dictionary settings.",
                )
            if exc.status == 404:
                raise ApiError(
                    404,
                    "not_found",
                    f"Merriam-Webster has no entry for “{word}”.",
                )
            if exc.status == 429:
                raise ApiError(
                    503,
                    "rate_limited",
                    "Merriam-Webster's request limit was reached. Try again later.",
                )
            raise ApiError(
                502,
                "mw_unavailable",
                "Merriam-Webster could not be reached. Check your key and internet connection, or switch to Wiktionary.",
            )

        datamuse_synonyms = _future_list(synonyms_future)
        datamuse_antonyms = _future_list(antonyms_future)
        datamuse_related = _future_list(related_future)

        thesaurus_payload = None
        if thesaurus_future is not None:
            try:
                thesaurus_payload = thesaurus_future.result()
            except RemoteError:
                thesaurus_payload = None

    if isinstance(payload, list) and payload and all(isinstance(item, str) for item in payload):
        suggestions = [clean_text(item) for item in payload if clean_text(item)][:5]
        raise ApiError(
            404,
            "not_found",
            f"Merriam-Webster has no entry for “{word}”.",
            suggestions=suggestions,
        )

    try:
        parsed = parse_mw(payload, word)
    except DictionaryNotFound:
        raise ApiError(
            404,
            "not_found",
            f"Merriam-Webster has no usable entry for “{word}”.",
        )

    thesaurus_synonyms: List[str] = []
    thesaurus_antonyms: List[str] = []
    thesaurus_used = False
    if thesaurus_payload is not None:
        try:
            thesaurus_synonyms, thesaurus_antonyms, thesaurus_used = parse_mw_thesaurus(
                thesaurus_payload, word
            )
        except Exception:
            thesaurus_used = False

    if thesaurus_used:
        parsed["source"]["thesaurus"] = True
        parsed["source"]["license"] = "Merriam-Webster Dictionary & Thesaurus"
        # The dedicated Thesaurus reference is the authority for near/opposite
        # words, so put its entries ahead of any dictionary metadata.
        for sense in parsed.get("senses", []):
            if not isinstance(sense, dict):
                continue
            sense["synonyms"] = dedupe_words(
                thesaurus_synonyms,
                sense.get("synonyms", []),
                exclude=[word],
                limit=14,
            )
            sense["antonyms"] = dedupe_words(
                thesaurus_antonyms,
                sense.get("antonyms", []),
                exclude=[word],
                limit=10,
            )

    combined_synonyms = dedupe_words(
        thesaurus_synonyms,
        datamuse_synonyms,
        exclude=[word],
        limit=12,
    )
    combined_antonyms = dedupe_words(
        thesaurus_antonyms,
        datamuse_antonyms,
        exclude=[word],
        limit=8,
    )

    return enrich_lookup(
        parsed,
        word,
        combined_synonyms,
        combined_antonyms,
        datamuse_related,
    )


def _mw_cache_namespace(dictionary_key: str, thesaurus_key: str) -> str:
    """A non-reversible namespace fingerprint so new keys don't reuse stale data."""
    digest = hashlib.sha256(f"{dictionary_key}\0{thesaurus_key}".encode("utf-8")).hexdigest()[:16]
    return f"mw-{digest}"


def lookup_word(raw_word: str, requested_source: str, refresh: bool, cache: LookupCache) -> Dict[str, Any]:
    word = normalize_word(raw_word)
    if requested_source not in VALID_SOURCES:
        raise ApiError(400, "invalid_source", "Unknown dictionary source.")

    key, _key_source = effective_mw_key()
    thesaurus_key, _thesaurus_key_source = effective_mw_thesaurus_key()
    if requested_source == "auto":
        effective_source = "mw" if key else "wiktionary"
    elif requested_source == "mw":
        effective_source = "mw"
    else:
        effective_source = "wiktionary"

    if effective_source == "mw" and not key:
        raise ApiError(
            400,
            "mw_key_missing",
            "Add a Merriam-Webster Dictionary key in Dictionary settings, or switch the source to Wiktionary.",
        )

    cache_source = (
        _mw_cache_namespace(key, thesaurus_key) if effective_source == "mw" else effective_source
    )

    if not refresh:
        cached = cache.get(cache_source, word)
        if cached is not None:
            cached["cached"] = True
            cached["requestedSource"] = requested_source
            return cached

    if effective_source == "mw":
        result = lookup_mw(word, key, thesaurus_key)
    else:
        result = lookup_wiktionary(word)

    result["cached"] = False
    result["requestedSource"] = requested_source
    cache.put(cache_source, word, result)
    return result


def test_mw_reference(key: str, url_template: str, label: str, word: str = MW_TEST_WORD) -> Dict[str, Any]:
    """Exercise one Merriam-Webster reference without saving or exposing the key."""
    if not key:
        return {
            "ok": False,
            "code": "missing_key",
            "message": f"No {label} key is connected.",
        }
    url = url_template.format(word=quote(word, safe="")) + "?key=" + quote(key, safe="")
    try:
        payload = fetch_json(url, timeout=14, label=label)
    except RemoteError as exc:
        hint = str(getattr(exc, "body_hint", "")).casefold()
        if exc.status in {401, 403} or "invalid api key" in hint or "not subscribed" in hint:
            return {
                "ok": False,
                "code": "invalid_key",
                "message": f"Merriam-Webster rejected the {label} key.",
            }
        if exc.status == 429:
            return {
                "ok": False,
                "code": "rate_limited",
                "message": f"{label} is rate limited right now. Try again shortly.",
            }
        return {
            "ok": False,
            "code": "unavailable",
            "message": f"Could not reach {label}. Check the internet connection and try again.",
        }
    except Exception:
        return {
            "ok": False,
            "code": "unexpected_response",
            "message": f"{label} returned an unexpected response.",
        }

    if isinstance(payload, list):
        return {
            "ok": True,
            "code": "ok",
            "message": f"Connected to Merriam-Webster {label}.",
        }
    return {
        "ok": False,
        "code": "unexpected_response",
        "message": f"{label} returned an unexpected response.",
    }


def test_mw_keys(dictionary_key: str, thesaurus_key: str) -> Dict[str, Any]:
    with ThreadPoolExecutor(max_workers=2) as pool:
        dictionary_future = pool.submit(
            test_mw_reference,
            dictionary_key,
            MW_URL,
            "Collegiate Dictionary",
        )
        thesaurus_future = pool.submit(
            test_mw_reference,
            thesaurus_key,
            MW_THESAURUS_URL,
            "Collegiate Thesaurus",
        )
        return {
            "dictionary": dictionary_future.result(),
            "thesaurus": thesaurus_future.result(),
        }


# ---------------------------------------------------------------------------
# HTTP server
# ---------------------------------------------------------------------------

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "CardStudio/1.0"

    def log_message(self, fmt: str, *args: Any) -> None:
        if os.environ.get("CARDSTUDIO_DEBUG"):
            super().log_message(fmt, *args)

    def _common_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; img-src 'self' data:; "
            "style-src 'self' 'unsafe-inline'; script-src 'self'; "
            "connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'",
        )

    def send_json(self, status: int, payload: Dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._common_headers()
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, error: ApiError) -> None:
        self.send_json(
            error.status,
            {
                "ok": False,
                "error": error.message,
                "code": error.code,
                "suggestions": error.suggestions,
            },
        )

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/api/health":
            self.send_json(200, {"ok": True, "service": "cardstudio"})
            return
        if path == "/api/lookup":
            params = parse_qs(parsed.query)
            word = (params.get("word") or [""])[0]
            source = (params.get("source") or ["auto"])[0]
            refresh = (params.get("refresh") or ["0"])[0] in {"1", "true", "yes"}
            try:
                result = lookup_word(word, source, refresh, CACHE)
                payload = {"ok": True, **result}
                self.send_json(200, payload)
            except ApiError as error:
                self.send_error_json(error)
            except Exception:
                traceback.print_exc()
                self.send_error_json(
                    ApiError(500, "server_error", "Something went wrong while looking up that word.")
                )
            return
        if path == "/api/settings":
            try:
                self.send_json(200, {"ok": True, **public_settings(CACHE)})
            except Exception:
                traceback.print_exc()
                self.send_error_json(ApiError(500, "server_error", "Could not read settings."))
            return
        if path == "/favicon.ico":
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self._common_headers()
            self.end_headers()
            return
        if path == "/":
            self._serve_static("index.html")
            return
        if path.startswith("/static/"):
            relative = unquote(path[len("/static/") :])
            self._serve_static(relative)
            return
        self.send_error_json(ApiError(404, "not_found", "Not found."))

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path not in {"/api/settings", "/api/cache/clear", "/api/mw-test"}:
            self.send_error_json(ApiError(404, "not_found", "Not found."))
            return
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = 0
        if length > 64 * 1024:
            self.send_error_json(ApiError(413, "payload_too_large", "Request is too large."))
            return
        raw_body = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw_body.decode("utf-8")) if raw_body else {}
        except (UnicodeDecodeError, ValueError):
            self.send_error_json(ApiError(400, "invalid_json", "Invalid request body."))
            return
        if not isinstance(body, dict):
            self.send_error_json(ApiError(400, "invalid_json", "Invalid request body."))
            return
        try:
            if parsed.path == "/api/settings":
                settings = update_settings(body, CACHE)
                self.send_json(200, {"ok": True, **settings})
            elif parsed.path == "/api/mw-test":
                dictionary_key = _validated_key(body.get("dictionaryKey")) or effective_mw_key()[0]
                thesaurus_key = (
                    _validated_key(body.get("thesaurusKey")) or effective_mw_thesaurus_key()[0]
                )
                self.send_json(200, {"ok": True, **test_mw_keys(dictionary_key, thesaurus_key)})
            else:
                CACHE.clear()
                self.send_json(200, {"ok": True, "cacheCount": 0})
        except ApiError as error:
            self.send_error_json(error)
        except Exception:
            traceback.print_exc()
            self.send_error_json(ApiError(500, "server_error", "Something went wrong."))

    def _serve_static(self, relative_path: str) -> None:
        requested = (STATIC_DIR / relative_path).resolve()
        try:
            requested.relative_to(STATIC_DIR.resolve())
        except ValueError:
            self.send_error_json(ApiError(404, "not_found", "Not found."))
            return
        if not requested.is_file():
            self.send_error_json(ApiError(404, "not_found", "Not found."))
            return
        try:
            content = requested.read_bytes()
        except OSError:
            self.send_error_json(ApiError(500, "server_error", "Could not read that file."))
            return
        content_type = MIME_TYPES.get(requested.suffix.casefold(), "application/octet-stream")
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-cache")
        self._common_headers()
        self.end_headers()
        self.wfile.write(content)


class CardStudioServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def create_server(host: str, requested_port: int) -> Tuple[CardStudioServer, int]:
    last_error: Optional[OSError] = None
    for offset in range(20):
        port = requested_port + offset if requested_port else 0
        try:
            server = CardStudioServer((host, port), Handler)
            return server, int(server.server_address[1])
        except OSError as exc:
            last_error = exc
            if requested_port == 0:
                break
            continue
    raise last_error or OSError("Could not find an available port.")


def main() -> int:
    parser = argparse.ArgumentParser(description="Run the CardStudio flashcard studio.")
    parser.add_argument("--host", default="127.0.0.1", help="Host to bind to (default: 127.0.0.1).")
    parser.add_argument("--port", type=int, default=8765, help="Preferred port (default: 8765).")
    parser.add_argument("--no-open", action="store_true", help="Do not open a browser window.")
    args = parser.parse_args()

    ensure_data_dir()
    server, port = create_server(args.host, args.port)
    display_host = args.host
    if display_host in {"0.0.0.0", "::"}:
        display_host = "127.0.0.1"
    url = f"http://{display_host}:{port}/"

    print("")
    print("  CardStudio · flashcard studio")
    print(f"  Running at {url}")
    print("  Press Ctrl-C to stop.")
    print("")

    if not args.no_open:
        threading.Timer(0.55, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n  Stopping CardStudio.")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
