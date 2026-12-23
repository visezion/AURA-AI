"""Public GitHub repositories via the unauthenticated REST API (README and docs markdown).

Only ``api.github.com`` is contacted (fixed host, redirects not followed), and only public
repositories can be read without credentials; a private or missing repository looks the same
(404). Rate limits surface as retryable errors carrying the reset delay.
"""

import re
import time
from urllib.parse import quote

import httpx

from app.knowledge.extract import TEXT_EXTRACTOR, SourceDocument, extract_plain
from app.knowledge.safefetch import USER_AGENT, FetchError

API_BASE = "https://api.github.com"
_REPO = re.compile(
    r"^(?:https?://(?:www\.)?github\.com/)?(?P<owner>[A-Za-z0-9][A-Za-z0-9-]{0,38})/"
    r"(?P<repo>[A-Za-z0-9._-]{1,100}?)(?:\.git)?/?$"
)
_DOC_SUFFIXES = (".md", ".mdx", ".markdown", ".txt", ".rst")
MAX_FILE_BYTES = 512 * 1024
MAX_RATE_LIMIT_WAIT = 3600.0
MAX_SUBDIRECTORIES = 5


def parse_repo(uri: str) -> tuple[str, str]:
    match = _REPO.match(uri.strip())
    if not match or match["repo"] in {".", ".."}:
        raise FetchError("invalid_github_repo")
    return match["owner"], match["repo"]


def _raise_for_status(response: httpx.Response) -> None:
    status = response.status_code
    if status < 400:
        return
    remaining = response.headers.get("x-ratelimit-remaining")
    if status in {403, 429} and (remaining == "0" or status == 429):
        reset = response.headers.get("x-ratelimit-reset", "")
        wait = max(0.0, float(reset) - time.time()) if reset.isdigit() else 60.0
        retry_after = response.headers.get("retry-after")
        if retry_after and retry_after.isdigit():
            wait = float(retry_after)
        raise FetchError(
            "github_rate_limited", retryable=True, retry_after=min(wait, MAX_RATE_LIMIT_WAIT)
        )
    if status in {403, 404, 451}:
        raise FetchError("github_not_found")
    raise FetchError(f"github_http_{status}", retryable=status >= 500)


async def _get(client: httpx.AsyncClient, url: str, *, raw: bool) -> httpx.Response:
    if not url.startswith(API_BASE + "/repos/"):
        raise FetchError("ssrf_blocked")
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "application/vnd.github.raw+json" if raw else "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    try:
        response = await client.get(url, headers=headers, follow_redirects=False)
    except httpx.TimeoutException as exc:
        raise FetchError("fetch_timeout", retryable=True) from exc
    except httpx.HTTPError as exc:
        raise FetchError("fetch_transport_error", retryable=True) from exc
    _raise_for_status(response)
    if raw and len(response.content) > MAX_FILE_BYTES:
        raise FetchError("response_too_large")
    return response


def _document(uri: str, title: str, content: str) -> SourceDocument:
    page = extract_plain(content)
    return SourceDocument(uri, (page.title or title)[:300], page.text, TEXT_EXTRACTOR)


async def fetch_github_repo(
    client: httpx.AsyncClient, uri: str, *, max_files: int
) -> list[SourceDocument]:
    owner, repo = parse_repo(uri)
    base = f"{API_BASE}/repos/{quote(owner)}/{quote(repo)}"
    documents = []

    readme = await _get(client, f"{base}/readme", raw=True)
    documents.append(_document(f"https://github.com/{owner}/{repo}#readme", "README", readme.text))

    try:
        listing = (await _get(client, f"{base}/contents/docs", raw=False)).json()
    except FetchError as exc:
        if exc.code != "github_not_found":
            raise
        listing = []
    queue = [i for i in listing if isinstance(i, dict)] if isinstance(listing, list) else []
    visited = 0
    while queue and len(documents) < max_files:
        item = queue.pop(0)
        name, kind, path = item.get("name"), item.get("type"), item.get("path")
        if not isinstance(name, str) or not isinstance(path, str):
            continue
        if kind == "dir" and visited < MAX_SUBDIRECTORIES:
            visited += 1
            sub = (await _get(client, f"{base}/contents/{quote(path)}", raw=False)).json()
            if isinstance(sub, list):
                queue.extend(i for i in sub if isinstance(i, dict) and i.get("type") == "file")
        elif kind == "file" and name.lower().endswith(_DOC_SUFFIXES):
            if int(item.get("size") or 0) > MAX_FILE_BYTES:
                continue
            body = await _get(client, f"{base}/contents/{quote(path)}", raw=True)
            uri_for_file = f"https://github.com/{owner}/{repo}/blob/HEAD/{quote(path)}"
            documents.append(_document(uri_for_file, name, body.text))
    return [d for d in documents if d.text]
