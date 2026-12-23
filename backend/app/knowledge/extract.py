"""Text extraction: HTML (stdlib parser), PDF (pypdf), plain text/markdown/CSV.

Output is verbatim page text with markdown-style headings. It is stored as untrusted data;
nothing here interprets or executes content.
"""

import io
import re
import unicodedata
from dataclasses import dataclass, field
from html.parser import HTMLParser
from urllib.parse import urljoin

HTML_EXTRACTOR = "html-1"
PDF_EXTRACTOR = "pdf-1"
TEXT_EXTRACTOR = "text-1"
MAX_PDF_PAGES = 200
MAX_LINKS = 500

_SKIP_TAGS = frozenset(
    {"script", "style", "nav", "footer", "aside", "noscript", "svg", "template", "iframe", "form"}
)
_BLOCK_TAGS = frozenset(
    {"p", "div", "section", "article", "main", "header", "li", "ul", "ol", "tr", "table",
     "blockquote", "pre", "br", "hr", "dl", "dt", "dd", "figure", "figcaption", "details"}
)  # fmt: skip
_HEADINGS = {f"h{i}": i for i in range(1, 7)}
_ASSET_EXTENSIONS = (
    ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico", ".css", ".js", ".zip", ".gz",
    ".tar", ".mp3", ".mp4", ".mov", ".avi", ".woff", ".woff2", ".ttf", ".xml", ".json",
    ".exe", ".dmg", ".pdf",
)  # fmt: skip
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


class ExtractionError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclass
class ExtractedPage:
    text: str
    title: str | None = None
    links: list[str] = field(default_factory=list)
    noindex: bool = False


class _TextExtractor(HTMLParser):
    def __init__(self, base_url: str | None) -> None:
        super().__init__(convert_charrefs=True)
        self._base = base_url
        self._skip = 0
        self._heading: int | None = None
        self._in_title = False
        self.parts: list[str] = []
        self.title_parts: list[str] = []
        self.links: list[str] = []
        self.noindex = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = dict(attrs)
        if tag == "a" and values.get("href") and self._base and len(self.links) < MAX_LINKS:
            self.links.append(urljoin(self._base, values["href"] or ""))
        if tag == "meta" and (values.get("name") or "").lower() in {"robots", "aurabot"}:
            content = (values.get("content") or "").lower()
            self.noindex = self.noindex or "noindex" in content or "none" in content
        if tag == "title":
            self._in_title = True
        if tag in _SKIP_TAGS:
            self._skip += 1
            return
        if self._skip:
            return
        if tag in _HEADINGS:
            self._heading = _HEADINGS[tag]
            self.parts.append("\n\n" + "#" * self._heading + " ")
        elif tag in _BLOCK_TAGS:
            self.parts.append("\n")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in _SKIP_TAGS:
            return
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag: str) -> None:
        if tag == "title":
            self._in_title = False
        if tag in _SKIP_TAGS:
            self._skip = max(0, self._skip - 1)
            return
        if self._skip:
            return
        if tag in _HEADINGS:
            self._heading = None
            self.parts.append("\n\n")
        elif tag in _BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self.title_parts.append(data)
            return
        if self._skip:
            return
        self.parts.append(re.sub(r"\s+", " ", data) if self._heading else data)


def normalize_text(value: str) -> str:
    value = unicodedata.normalize("NFC", value).replace("\r\n", "\n").replace("\r", "\n")
    value = _CONTROL.sub("", value)
    lines = [re.sub(r"[ \t\f\v]+", " ", line).strip() for line in value.split("\n")]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def decode_bytes(data: bytes) -> str:
    for encoding in ("utf-8-sig", "utf-16"):
        try:
            return data.decode(encoding)
        except UnicodeError:
            continue
    return data.decode("latin-1")


def extract_html(raw: bytes | str, base_url: str | None = None) -> ExtractedPage:
    html = raw if isinstance(raw, str) else decode_bytes(raw)
    parser = _TextExtractor(base_url)
    try:
        parser.feed(html)
        parser.close()
    except Exception as exc:  # html.parser is lenient; anything else is a malformed document
        raise ExtractionError("html_parse_failed") from exc
    title = normalize_text(" ".join(parser.title_parts)) or None
    return ExtractedPage(
        text=normalize_text("".join(parser.parts)),
        title=title[:300] if title else None,
        links=parser.links,
        noindex=parser.noindex,
    )


def crawlable_links(links: list[str]) -> list[str]:
    out = []
    for link in links:
        path = link.split("#", 1)[0].split("?", 1)[0].lower()
        if path.endswith(_ASSET_EXTENSIONS):
            continue
        out.append(link)
    return out


def extract_pdf(data: bytes) -> ExtractedPage:
    try:
        from pypdf import PdfReader
    except ImportError as exc:  # pragma: no cover - dependency is pinned
        raise ExtractionError("pdf_unsupported") from exc
    try:
        reader = PdfReader(io.BytesIO(data), strict=False)
        if reader.is_encrypted:
            raise ExtractionError("pdf_encrypted")
        pages = [page.extract_text() or "" for page in reader.pages[:MAX_PDF_PAGES]]
        info = reader.metadata
        title = str(info.title).strip() if info and info.title else None
    except ExtractionError:
        raise
    except Exception as exc:
        raise ExtractionError("pdf_extract_failed") from exc
    return ExtractedPage(
        text=normalize_text("\n\n".join(pages)), title=title[:300] if title else None
    )


def extract_plain(data: bytes | str) -> ExtractedPage:
    text = data if isinstance(data, str) else decode_bytes(data)
    normalized = normalize_text(text)
    title = None
    first = next((line for line in normalized.split("\n") if line.strip()), "")
    if first.startswith("#"):
        title = first.lstrip("# ").strip()[:300] or None
    return ExtractedPage(text=normalized, title=title)


def extract_by_content_type(
    content_type: str, data: bytes, base_url: str | None = None
) -> tuple[ExtractedPage, str]:
    """Returns (page, extractor_version)."""
    if content_type in {"text/html", "application/xhtml+xml"}:
        return extract_html(data, base_url), HTML_EXTRACTOR
    if content_type == "application/pdf":
        return extract_pdf(data), PDF_EXTRACTOR
    if content_type in {"text/plain", "text/markdown", "text/x-markdown", "text/csv"}:
        return extract_plain(data), TEXT_EXTRACTOR
    raise ExtractionError("content_type_not_supported")


@dataclass(frozen=True)
class SourceDocument:
    """One extracted document ready to be chunked (``uri`` is unique within a source)."""

    uri: str
    title: str | None
    text: str
    extractor_version: str
