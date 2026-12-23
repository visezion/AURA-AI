"""Deterministic content QA (policy ``content-qa/2026.12-v1``) plus an advisory LLM review.

Deterministic checks decide ``pass|warn|fail``; ``fail`` blocks approval. The optional LLM
review (agent ``content.reviewer``) can only add warnings and never changes a fail or pass
into anything stricter than ``warn``. All inputs are treated as untrusted text.
"""

import hashlib
import re
import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

QA_POLICY_VERSION = "content-qa/2026.12-v1"
THREAD_SEPARATOR = "\n\n"

CHANNEL_LIMITS = {"mastodon": 500, "bluesky": 300}  # bluesky counts graphemes
LONG_FORM_LIMIT = 20_000
GENERIC_POST_LIMIT = 3_000
SHORTENERS = frozenset(
    {
        "bit.ly", "t.co", "tinyurl.com", "goo.gl", "ow.ly", "is.gd", "buff.ly", "rebrand.ly",
        "cutt.ly", "t.ly", "shorturl.at", "rb.gy", "lnkd.in", "tiny.cc", "s.id", "v.gd",
    }
)  # fmt: skip
SHINGLE = 5
NEAR_DUPLICATE_WARN = 0.7
NEAR_DUPLICATE_FAIL = 0.9

_URL = re.compile(r"(?i)\b(?:https?://|www\.)[^\s<>\"')]+|\b(?:javascript|data|file|ftp):[^\s]+")
_HASHTAG = re.compile(r"(?<!\w)#\w+")
_NUMBER_CLAIM = re.compile(
    r"(?i)\b\d[\d,.]*\s?(?:%|percent|x\b|times\b|k\+|\+)|\b\d{2,}[\d,.]*\+?\s+"
    r"(?:customers|users|clients|companies|teams|businesses|downloads|reviews)\b"
)
_BANNED: tuple[tuple[str, re.Pattern[str], str], ...] = (
    (
        "fake_testimonial",
        re.compile(
            r"(?i)\b(?:customers?|users?|clients?)\s+(?:say|said|love|rave|tell us)\b"
            r"|\bas seen on\b|[★⭐]{3,}|\b(?:5|five)[- ]star\s+(?:review|rating)s?\b"
            r"|[\"“][^\"”]{10,}[\"”]\s*[-—–]\s*[A-Z][a-z]+"
        ),
        "Possible testimonial or review without a verifiable source",
    ),
    (
        "guaranteed_results",
        re.compile(
            r"(?i)\bguarantee[sd]?\b|\brisk[- ]free\b|\bno risk\b|\bdouble your\b"
            r"|\bget rich\b|\b100%\s+(?:safe|effective|success)\b"
        ),
        "Guaranteed or risk-free outcome claim",
    ),
    (
        "impersonation",
        re.compile(
            r"(?i)\b(?:official (?:account|statement|spokesperson) of|speaking on behalf of"
            r"|i am (?:the )?(?:ceo|founder) of (?!our|this))\b"
        ),
        "Possible impersonation of a person or organization",
    ),
)


@dataclass(frozen=True)
class QACheck:
    key: str
    status: str  # pass | warn | fail
    message: str

    def as_dict(self) -> dict[str, str]:
        return {"key": self.key, "status": self.status, "message": self.message}


@dataclass(frozen=True)
class ClaimInfo:
    text: str
    status: str  # supported | unsupported | needs_review


@dataclass(frozen=True)
class QAPolicy:
    version: str = QA_POLICY_VERSION
    unsupported_claims_fail: bool = False


@dataclass(frozen=True)
class QAReport:
    status: str
    checks: tuple[QACheck, ...]
    policy_version: str = QA_POLICY_VERSION

    def as_dicts(self) -> list[dict[str, str]]:
        return [check.as_dict() for check in self.checks]


# --------------------------------------------------------------------------- text utilities
def normalize_text(value: str) -> str:
    folded = unicodedata.normalize("NFKC", value).casefold()
    return re.sub(r"[^\w]+", " ", folded).strip()


def normalized_hash(value: str) -> str:
    return hashlib.sha256(normalize_text(value).encode()).hexdigest()


def body_hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def shingles(value: str, size: int = SHINGLE) -> set[str]:
    normalized = normalize_text(value)
    if len(normalized) <= size:
        return {normalized} if normalized else set()
    return {normalized[i : i + size] for i in range(len(normalized) - size + 1)}


def jaccard(left: set[str], right: set[str]) -> float:
    if not left or not right:
        return 0.0
    return len(left & right) / len(left | right)


def grapheme_length(value: str) -> int:
    """Approximate extended grapheme clusters without third-party dependencies."""
    count, joiner, regional = 0, False, 0
    for char in unicodedata.normalize("NFC", value):
        code = ord(char)
        if char == "‍":
            joiner = True
            continue
        extends = (
            unicodedata.combining(char) > 0
            or unicodedata.category(char) in {"Mn", "Me"}
            or 0xFE00 <= code <= 0xFE0F
            or 0x1F3FB <= code <= 0x1F3FF
        )
        if extends:
            continue
        if joiner:
            joiner = False
            continue
        if 0x1F1E6 <= code <= 0x1F1FF:
            regional += 1
            if regional % 2 == 0:
                continue  # second half of a flag pair
        else:
            regional = 0
        count += 1
    return count


def split_thread(body: str) -> list[str]:
    """Thread items are separated by blank lines (console contract) or ``---`` lines."""
    parts = [part.strip() for part in re.split(r"\n\s*\n|\n\s*---+\s*\n", f"\n{body.strip()}\n")]
    return [part for part in parts if part and not re.fullmatch(r"-{3,}", part)]


def canonical_body(format: str, body: str) -> str:  # noqa: A002
    """Threads are stored as items joined by a blank line; other formats are stripped."""
    return THREAD_SEPARATOR.join(split_thread(body)) if format == "thread" else body.strip()


def content_items(format: str, body: str) -> list[str]:  # noqa: A002
    return split_thread(body) if format == "thread" else [body.strip()]


def channel_limit(channel: str, format: str) -> int | None:  # noqa: A002
    if channel in CHANNEL_LIMITS and format in {"post", "thread"}:
        return CHANNEL_LIMITS[channel]
    if format in {"article", "newsletter"}:
        return LONG_FORM_LIMIT
    return GENERIC_POST_LIMIT


def item_length(channel: str, text: str) -> int:
    return grapheme_length(text) if channel == "bluesky" else len(text)


# --------------------------------------------------------------------------- checks
def _check_length(channel: str, format: str, body: str) -> QACheck:  # noqa: A002
    limit = channel_limit(channel, format)
    items = content_items(format, body)
    if not body.strip() or not items:
        return QACheck("length", "fail", "Content is empty")
    if limit is None:
        return QACheck("length", "pass", "No length limit")
    too_long = [i + 1 for i, item in enumerate(items) if item_length(channel, item) > limit]
    if too_long:
        where = f"item(s) {', '.join(map(str, too_long))}" if format == "thread" else "content"
        return QACheck("length", "fail", f"{where} exceed the {limit} character limit")
    return QACheck("length", "pass", f"Within the {limit} character limit")


def _check_claims(claims: Sequence[ClaimInfo], policy: QAPolicy) -> QACheck:
    if not claims:
        return QACheck("claims_evidence", "pass", "No factual claims declared")
    unsupported = [c for c in claims if c.status != "supported"]
    if not unsupported:
        return QACheck("claims_evidence", "pass", "Every claim cites evidence")
    message = f"{len(unsupported)} of {len(claims)} claim(s) lack supporting evidence"
    return QACheck("claims_evidence", "fail" if policy.unsupported_claims_fail else "warn", message)


def _check_banned(body: str, evidence_corpus: str) -> QACheck:
    found = [message for _, pattern, message in _BANNED if pattern.search(body)]
    corpus = normalize_text(evidence_corpus)
    invented = [
        m.group(0) for m in _NUMBER_CLAIM.finditer(body) if normalize_text(m.group(0)) not in corpus
    ]
    if invented:
        found.append("Statistic without supporting evidence")
    if found:
        return QACheck("banned_patterns", "fail", "; ".join(dict.fromkeys(found)))
    return QACheck("banned_patterns", "pass", "No banned patterns")


def _check_spam(body: str, channel: str) -> QACheck:
    hashtags = len(_HASHTAG.findall(body))
    words = [w for w in re.findall(r"[A-Za-z]{3,}", body)]
    caps_ratio = sum(w.isupper() for w in words) / len(words) if len(words) >= 5 else 0.0
    links = len(_URL.findall(body))
    problems: list[tuple[str, str]] = []
    if hashtags > 8:
        problems.append(("fail", f"{hashtags} hashtags"))
    elif hashtags > 4:
        problems.append(("warn", f"{hashtags} hashtags"))
    if caps_ratio > 0.5:
        problems.append(("fail", "mostly capitalized text"))
    elif caps_ratio > 0.25:
        problems.append(("warn", "heavy capitalization"))
    short = channel in CHANNEL_LIMITS
    if links > (5 if not short else 3):
        problems.append(("fail", f"{links} links"))
    elif links > (2 if short else 4):
        problems.append(("warn", f"{links} links"))
    if re.search(r"[!?]{3,}", body):
        problems.append(("warn", "repeated punctuation"))
    if not problems:
        return QACheck("spam_signals", "pass", "No spam signals")
    status = "fail" if any(level == "fail" for level, _ in problems) else "warn"
    return QACheck("spam_signals", status, "Spam signals: " + ", ".join(m for _, m in problems))


def _check_links(body: str) -> QACheck:
    problems: list[str] = []
    for raw in _URL.findall(body):
        url = raw.rstrip(".,;:!?")
        if re.match(r"(?i)^(?:javascript|data|file|ftp):", url):
            problems.append("non-http(s) link")
            continue
        parsed = urlparse(url if "://" in url else f"https://{url}")
        host = (parsed.hostname or "").lower().removeprefix("www.")
        if not host or "." not in host:
            problems.append("malformed link")
        elif host in SHORTENERS:
            problems.append(f"URL shortener ({host})")
        elif parsed.scheme == "http":
            problems.append("insecure http link")
    if not problems:
        return QACheck("links", "pass", "Links look sane")
    hard = [p for p in problems if "insecure" not in p]
    return QACheck("links", "fail" if hard else "warn", "; ".join(dict.fromkeys(problems)))


def _check_link_provenance(body: str, evidence_corpus: str, level: str) -> QACheck:
    """Every link must come from the product profile or cited evidence (models invent URLs:
    qwen2.5:3b added "http://example.com/brewbot" on the deployed stack)."""
    corpus = evidence_corpus.lower()
    unknown = []
    for raw in _URL.findall(body):
        url = raw.rstrip(".,;:!?")
        if re.match(r"(?i)^(?:javascript|data|file|ftp):", url):
            continue  # already a hard failure in the links check
        bare = re.sub(r"(?i)^https?://(www\.)?", "", url).rstrip("/").lower()
        if bare and bare not in corpus:
            unknown.append(url)
    if not unknown:
        return QACheck("link_provenance", "pass", "Links come from the profile or evidence")
    shown = ", ".join(dict.fromkeys(unknown))[:300]
    return QACheck(
        "link_provenance", level, f"Link not found in the product profile or evidence: {shown}"
    )


def _check_duplicates(body: str, recent: Sequence[tuple[Any, str]]) -> QACheck:
    own_hash, own_shingles = normalized_hash(body), shingles(body)
    best = 0.0
    for _, other in recent:
        if normalized_hash(other) == own_hash:
            return QACheck("duplicates", "fail", "Duplicate of an existing asset for this product")
        best = max(best, jaccard(own_shingles, shingles(other)))
    if best >= NEAR_DUPLICATE_FAIL:
        return QACheck("duplicates", "fail", f"Near-duplicate of existing content ({best:.0%})")
    if best >= NEAR_DUPLICATE_WARN:
        return QACheck("duplicates", "warn", f"Similar to existing content ({best:.0%})")
    return QACheck("duplicates", "pass", "No duplicate content found")


def combine(checks: Sequence[QACheck]) -> str:
    statuses = {check.status for check in checks}
    return "fail" if "fail" in statuses else "warn" if "warn" in statuses else "pass"


def run_deterministic_qa(
    *,
    channel: str,
    format: str,  # noqa: A002
    body: str,
    claims: Sequence[ClaimInfo],
    recent: Sequence[tuple[Any, str]],
    evidence_corpus: str = "",
    policy: QAPolicy | None = None,
    link_provenance: str = "warn",
) -> QAReport:
    """``recent`` holds ``(asset_id, current_body)`` of the product's other assets;
    ``evidence_corpus`` is the evidence and profile text that statistics and links may be traced
    to. ``link_provenance`` is "fail" for model-written drafts and "warn" for human edits."""
    policy = policy or QAPolicy()
    checks = (
        _check_length(channel, format, body),
        _check_claims(claims, policy),
        _check_banned(body, evidence_corpus),
        _check_spam(body, channel),
        _check_links(body),
        _check_link_provenance(body, evidence_corpus, link_provenance),
        _check_duplicates(body, recent),
    )
    return QAReport(combine(checks), checks, policy.version)


def merge_review(report: QAReport, concerns: Sequence[str]) -> QAReport:
    """Add the advisory LLM review. It can only introduce a warning, never a failure."""
    if concerns:
        check = QACheck("llm_review", "warn", "; ".join(c[:300] for c in concerns[:5]))
    else:
        check = QACheck("llm_review", "pass", "Advisory review found no concerns")
    checks = (*(c for c in report.checks if c.key != "llm_review"), check)
    return QAReport(combine(checks), checks, report.policy_version)
