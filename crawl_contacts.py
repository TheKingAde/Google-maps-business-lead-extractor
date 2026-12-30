#!/usr/bin/env python3
"""
crawl_contacts.py - find emails and social profiles for every business in an .xlsx file.

Reads the "Website" column of your Google Maps export, crawls each site (home page plus
its contact / about / team style pages) and writes what it finds to a new "Contacts" sheet.

    pip install -r requirements.txt
    python crawl_contacts.py google-maps-2026-12-11-04-10.xlsx

Open-source stack only: httpx (async HTTP), BeautifulSoup + lxml (HTML parsing), openpyxl (xlsx).

What it finds
    Emails (several per business, best first): mailto: links, plain text, Cloudflare-protected
    addresses, "name [at] site [dot] com" style obfuscation, JSON-LD / script data.
    Socials: Facebook, Instagram, X/Twitter, LinkedIn, YouTube, TikTok.

Output
    <input>_with_contacts.xlsx   copy of your workbook + a new "Contacts" sheet (original sheet untouched)
    --separate                   also writes <input>_contacts.xlsx containing only the Contacts sheet
"""
import argparse
import asyncio
import html as htmllib
import json
import re
import sys
import time
from collections import Counter
from pathlib import Path
from urllib import robotparser
from urllib.parse import unquote, urldefrag, urljoin, urlparse

import httpx
import openpyxl
from bs4 import BeautifulSoup
from openpyxl.styles import Alignment, Font
from openpyxl.utils import get_column_letter

try:
    from curl_cffi.requests import AsyncSession as CurlSession   # optional: Chrome-impersonating client
except ImportError:
    CurlSession = None

try:
    import lxml  # noqa: F401
    PARSER = "lxml"
except ImportError:  # works without lxml, just slower
    PARSER = "html.parser"

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
BROWSER_HEADERS = {
    "User-Agent": UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate",
    "Upgrade-Insecure-Requests": "1",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
}
MAX_BYTES = 2_000_000          # never read more than this from one page
SOCIALS = ["Facebook", "Instagram", "Twitter/X", "LinkedIn", "YouTube", "TikTok"]

# --------------------------------------------------------------------------- emails
EMAIL_RE = re.compile(
    r"[A-Za-z0-9._%+\-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9\-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}")
BAD_TLDS = {"png", "jpg", "jpeg", "gif", "svg", "webp", "avif", "bmp", "ico", "css", "js", "json",
            "woff", "woff2", "ttf", "eot", "otf", "mp4", "mp3", "pdf", "map", "php", "html", "htm"}
JUNK_DOMAINS = ("example.com", "example.org", "example.net", "domain.com", "yourdomain.com",
                "yoursite.com", "yourwebsite.com", "email.com", "test.com", "mysite.com",
                "sentry.io", "wixpress.com", "schema.org", "w3.org")
JUNK_LOCAL = {"name", "email", "your", "you", "yourname", "user", "username", "firstname",
              "lastname", "john.doe", "johndoe", "jane.doe", "someone", "example", "test", "sample"}
JUNK_LOCAL_RE = re.compile(r"^(no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer-daemon|postmaster)$", re.I)
FREE_MAIL = {"gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "outlook.com", "hotmail.com",
             "live.com", "msn.com", "aol.com", "icloud.com", "me.com", "protonmail.com",
             "proton.me", "gmx.com", "mail.com", "comcast.net", "att.net", "sbcglobal.net",
             "verizon.net", "bellsouth.net", "cox.net"}
AT_RE = re.compile(r"\s*[\[\(\{<]\s*at\s*[\]\)\}>]\s*", re.I)
DOT_RE = re.compile(r"\s*[\[\(\{<]\s*dot\s*[\]\)\}>]\s*", re.I)


def valid_email(e):
    e = e.strip().strip(".,;:'\"<>()[]").lower()
    if e.startswith("mailto:"):
        e = e[7:]
    if not EMAIL_RE.fullmatch(e) or len(e) > 254:
        return None
    local, domain = e.rsplit("@", 1)
    if domain.rsplit(".", 1)[-1] in BAD_TLDS:
        return None
    if any(domain == d or domain.endswith("." + d) for d in JUNK_DOMAINS):
        return None
    if local in JUNK_LOCAL or JUNK_LOCAL_RE.match(local):
        return None
    if local.startswith(".") or local.endswith(".") or ".." in local:
        return None
    return e


def decode_cfemail(hexstr):
    """Cloudflare 'email protection': first byte is an XOR key for the rest."""
    try:
        key = int(hexstr[:2], 16)
        return "".join(chr(int(hexstr[i:i + 2], 16) ^ key) for i in range(2, len(hexstr), 2))
    except ValueError:
        return ""


def extract_emails(raw_html, soup):
    """Returns {email: from_mailto(bool)} in order of discovery."""
    found = {}

    def add(e, mailto=False):
        e = valid_email(e)
        if e:
            found[e] = found.get(e, False) or mailto

    # mailto: links (may hold several recipients and ?subject=...)
    for a in soup.select('a[href^="mailto:" i]'):
        target = unquote(a["href"][7:]).split("?")[0]
        for part in re.split(r"[;,]", target):
            add(part, mailto=True)
    # Cloudflare protected addresses
    for tag in soup.select("[data-cfemail]"):
        add(decode_cfemail(tag.get("data-cfemail", "")), mailto=tag.name == "a")
    for a in soup.select('a[href*="email-protection#"]'):
        add(decode_cfemail(a["href"].split("#", 1)[1]), mailto=True)
    # plain text anywhere in the HTML (also catches JSON-LD / inline scripts)
    raw = re.sub(r"\\u00([0-9a-fA-F]{2})", lambda m: chr(int(m.group(1), 16)), raw_html)
    raw = htmllib.unescape(raw)
    for m in EMAIL_RE.finditer(raw):
        add(m.group(0))
    # "name [at] site [dot] com" in the visible text
    text = DOT_RE.sub(".", AT_RE.sub("@", soup.get_text(" ")))
    for m in EMAIL_RE.finditer(text):
        add(m.group(0))
    return found


# --------------------------------------------------------------------------- socials
SOCIAL_RE = {
    "Facebook": re.compile(r"https?://(?:[a-z0-9\-]+\.)?facebook\.com/[^\s\"'<>\\)\]}]+", re.I),
    "Instagram": re.compile(r"https?://(?:www\.)?instagram\.com/[^\s\"'<>\\)\]}]+", re.I),
    "Twitter/X": re.compile(r"https?://(?:www\.|mobile\.)?(?:twitter|x)\.com/[^\s\"'<>\\)\]}]+", re.I),
    "LinkedIn": re.compile(r"https?://(?:[a-z]{2,3}\.)?linkedin\.com/[^\s\"'<>\\)\]}]+", re.I),
    "YouTube": re.compile(r"https?://(?:www\.|m\.)?youtube\.com/[^\s\"'<>\\)\]}]+", re.I),
    "TikTok": re.compile(r"https?://(?:www\.)?tiktok\.com/[^\s\"'<>\\)\]}]+", re.I),
}
SOCIAL_HOSTS = {"facebook.com": "Facebook", "instagram.com": "Instagram", "twitter.com": "Twitter/X",
                "x.com": "Twitter/X", "linkedin.com": "LinkedIn", "youtube.com": "YouTube",
                "tiktok.com": "TikTok"}
FB_BAD = {"sharer", "sharer.php", "share", "share.php", "dialog", "plugins", "tr", "login", "login.php",
          "policies", "privacy", "help", "events", "watch", "marketplace", "l.php", "flx", "groups",
          "hashtag", "public", "home.php", "careers", "about", "business", "ads", "legal", "recover",
          "reg", "photo.php", "photo", "permalink.php", "story.php", "video.php", "videos", "search",
          "gaming", "stories", "reel", "reels", "fbml", "notes", "settings", "security", "cookies",
          "communitystandards"}
IG_BAD = {"p", "reel", "reels", "explore", "accounts", "tv", "stories", "direct", "about", "developer",
          "legal", "web", "privacy", "challenge", "directory", "oauth", "embed.js"}
TW_BAD = {"share", "intent", "home", "search", "hashtag", "i", "widgets.js", "settings", "privacy",
          "tos", "login", "explore", "messages", "notifications", "compose", "about", "download"}


def canon_social(platform, raw):
    """Turn a raw URL into a clean profile URL, or None if it's a share button / post / etc."""
    raw = htmllib.unescape(raw.replace("\\/", "/")).rstrip(".,;)'\"\\")
    p = urlparse(raw)
    segs = [unquote(s) for s in p.path.split("/") if s]
    if not segs:
        return None
    first = segs[0].lower()
    if platform == "Facebook":
        if first == "pg" and len(segs) > 1:
            segs, first = segs[1:], segs[1].lower()
        if first in FB_BAD or first.endswith(".php") and first != "profile.php" \
                or re.fullmatch(r"v\d+(\.\d+)?", first):
            return None
        if first == "profile.php":
            m = re.search(r"id=(\d+)", p.query)
            return f"https://www.facebook.com/profile.php?id={m.group(1)}" if m else None
        if first in ("pages", "people"):
            return "https://www.facebook.com/" + "/".join(segs[:3]) if len(segs) >= 3 else None
        if first == "p":
            return "https://www.facebook.com/" + "/".join(segs[:2]) if len(segs) >= 2 else None
        return "https://www.facebook.com/" + segs[0]
    if platform == "Instagram":
        if first in IG_BAD or not re.fullmatch(r"[A-Za-z0-9._]+", segs[0]) or first.endswith(".js"):
            return None
        return f"https://www.instagram.com/{segs[0]}/"
    if platform == "Twitter/X":
        if first in TW_BAD or not re.fullmatch(r"[A-Za-z0-9_]{1,15}", segs[0]):
            return None
        return f"https://x.com/{segs[0]}"
    if platform == "LinkedIn":
        if first in ("company", "in", "school", "showcase") and len(segs) >= 2:
            return f"https://www.linkedin.com/{first}/{segs[1]}/"
        return None
    if platform == "YouTube":
        if segs[0].startswith("@"):
            return f"https://www.youtube.com/{segs[0]}"
        if first in ("channel", "c", "user") and len(segs) >= 2:
            return f"https://www.youtube.com/{first}/{segs[1]}"
        return None
    if platform == "TikTok":
        return f"https://www.tiktok.com/{segs[0]}" if segs[0].startswith("@") and len(segs[0]) > 1 else None
    return None


def extract_socials(raw_html):
    raw = htmllib.unescape(raw_html.replace("\\/", "/"))
    out = {}
    for platform, rx in SOCIAL_RE.items():
        for m in rx.finditer(raw):
            c = canon_social(platform, m.group(0))
            if c:
                out.setdefault(platform, []).append(c)
    return out


# --------------------------------------------------------------------------- urls
SKIP_EXT = re.compile(r"\.(?:pdf|jpe?g|png|gif|svg|webp|zip|docx?|xlsx?|pptx?|mp[34]|avi|mov|css|js|xml|ico)$", re.I)
KEYWORDS = [("contact", 10), ("get-in-touch", 9), ("getintouch", 9), ("reach-us", 9), ("about", 6),
            ("team", 4), ("staff", 4), ("location", 4), ("support", 3), ("quote", 3), ("estimate", 3),
            ("book", 2), ("privacy", 2), ("terms", 1), ("faq", 1)]
FALLBACK_PATHS = ["/contact", "/contact-us", "/contact-us/", "/about", "/about-us"]


def normalize_start(url):
    url = str(url).strip()
    if not url:
        return None
    if not re.match(r"^[a-z][a-z0-9+.\-]*://", url, re.I):
        url = "https://" + url
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        return None
    return f"{p.scheme}://{p.netloc}{p.path or '/'}"


def host_key(url):
    h = (urlparse(url).hostname or "").lower()
    return h[4:] if h.startswith("www.") else h


def reg_domain(host):
    """Rough registrable domain (good enough for ranking emails)."""
    parts = host.split(".")
    if len(parts) >= 3 and parts[-1].__len__() == 2 and parts[-2] in {"co", "com", "org", "net", "gov", "ac"}:
        return ".".join(parts[-3:])
    return ".".join(parts[-2:])


def page_id(url):
    p = urlparse(url)
    return f"{(p.hostname or '').lower().removeprefix('www.')}{p.path.rstrip('/')}" + (f"?{p.query}" if p.query else "")


def candidate_links(soup, base_url, site_host):
    scored, seen = [], set()
    for order, a in enumerate(soup.find_all("a", href=True)):
        href = a["href"].strip()
        if href.lower().startswith(("mailto:", "tel:", "javascript:", "#", "sms:")):
            continue
        url, _ = urldefrag(urljoin(base_url, href))
        p = urlparse(url)
        if p.scheme not in ("http", "https") or host_key(url) != site_host or SKIP_EXT.search(p.path):
            continue
        if p.query and not re.fullmatch(r"(page_id|p)=\d+", p.query):
            continue
        pid = page_id(url)
        if pid in seen:
            continue
        seen.add(pid)
        target = f"{p.path} {a.get_text(' ', strip=True)}".lower()
        s = sum(w for k, w in KEYWORDS if k in target)
        if s > 0:
            scored.append((-s, order, url))
    scored.sort()
    return [u for _, _, u in scored]


# --------------------------------------------------------------------------- crawling
class HttpError(Exception):
    def __init__(self, status):
        super().__init__(f"HTTP {status}")
        self.status = status


TRANSIENT = {429, 500, 502, 503, 504, 520, 521, 522, 523, 524}   # worth retrying
BLOCKED = {401, 403, 406, 451} | TRANSIENT                       # worth trying as "Chrome" (curl_cffi)


def decode_body(buf, charset):
    for enc in (charset, "utf-8"):
        if enc:
            try:
                return bytes(buf).decode(enc, errors="replace")
            except LookupError:
                continue
    return bytes(buf).decode("utf-8", errors="replace")


class Fetcher:
    """httpx first (with retries); if the site blocks us, retry as a real Chrome (curl_cffi)."""

    def __init__(self, args):
        self.args = args
        limits = httpx.Limits(max_connections=args.concurrency * 2, max_keepalive_connections=args.concurrency)
        # verify=False: many small-business sites have expired / misconfigured certificates
        self.client = httpx.AsyncClient(headers=BROWSER_HEADERS, follow_redirects=True,
                                        timeout=httpx.Timeout(args.timeout), limits=limits, verify=False)
        self.curl = None
        self.curl_hosts = set()      # hosts that only worked through curl_cffi: use it straight away

    async def close(self):
        await self.client.aclose()
        if self.curl is not None:
            await self.curl.close()

    async def httpx_get(self, url):
        async with self.client.stream("GET", url) as r:
            if r.status_code >= 400:
                raise HttpError(r.status_code)
            ctype = r.headers.get("content-type", "").lower()
            if ctype and not any(t in ctype for t in ("html", "xml", "text")):
                return str(r.url), ""
            buf = bytearray()
            async for chunk in r.aiter_bytes():
                buf += chunk
                if len(buf) > MAX_BYTES:
                    break
            return str(r.url), decode_body(buf, r.charset_encoding)

    async def curl_get(self, url):
        if self.curl is None:
            self.curl = CurlSession(impersonate="chrome", timeout=self.args.timeout,
                                    verify=False, allow_redirects=True)
        r = await self.curl.get(url)
        if r.status_code >= 400:
            raise HttpError(r.status_code)
        ctype = r.headers.get("content-type", "").lower()
        if ctype and not any(t in ctype for t in ("html", "xml", "text")):
            return str(r.url), ""
        m = re.search(r"charset=([\w\-]+)", ctype)
        return str(r.url), decode_body(r.content[:MAX_BYTES], m.group(1) if m else None)

    async def get(self, url):
        host = host_key(url)
        if CurlSession is not None and host in self.curl_hosts:
            try:
                return await self.curl_get(url)
            except HttpError:
                raise
            except Exception:  # noqa: BLE001
                pass                      # fall through to the normal path
        last = None
        for attempt in range(3):
            try:
                return await self.httpx_get(url)
            except HttpError as e:
                last = e
                if e.status not in TRANSIENT:
                    break
            except (httpx.RemoteProtocolError, httpx.ReadError, httpx.WriteError) as e:
                last = e                  # server hung up on us: retry
            if attempt < 2:
                await asyncio.sleep(1.5 * (attempt + 1))
        if CurlSession is not None and (isinstance(last, httpx.TransportError) or
                                        (isinstance(last, HttpError) and last.status in BLOCKED)):
            try:
                result = await self.curl_get(url)
                self.curl_hosts.add(host)
                return result
            except HttpError as e:
                raise e
            except Exception:  # noqa: BLE001
                pass
        raise last


def short_error(e):
    if isinstance(e, HttpError):
        return str(e)
    if isinstance(e, (httpx.TimeoutException, asyncio.TimeoutError)):
        return "timeout"
    if isinstance(e, httpx.ConnectError):
        return "could not connect"
    if isinstance(e, httpx.RemoteProtocolError):
        return "server closed the connection"
    m = re.search(r"net::(ERR_\w+)", str(e))          # browser network errors
    if m:
        return m.group(1)
    if type(e).__name__ == "TimeoutError":              # playwright's TimeoutError
        return "timeout"
    return type(e).__name__


async def load_robots(fetcher, start_url):
    p = urlparse(start_url)
    rp = robotparser.RobotFileParser()
    try:
        _, body = await fetcher.httpx_get(f"{p.scheme}://{p.netloc}/robots.txt")
        rp.parse(body.splitlines())
    except Exception:
        rp.parse([])  # no robots.txt (or unreadable) means everything is allowed
    return rp


async def crawl_site(fetcher, start_url, args):
    res = {"emails": [], "socials": {}, "pages": 0, "status": "Done"}
    # --- home page, trying scheme / www variants if the first attempt fails
    p = urlparse(start_url)
    variants = [start_url]
    other = "http" if p.scheme == "https" else "https"
    variants.append(f"{other}://{p.netloc}{p.path}")
    host = p.netloc
    toggled = host[4:] if host.lower().startswith("www.") else "www." + host
    variants.append(f"{p.scheme}://{toggled}{p.path}")
    home = None
    first_err = None
    for v in variants:
        try:
            home = await fetcher.get(v)
            break
        except Exception as e:  # noqa: BLE001
            first_err = first_err or e      # report the error from the URL as given, not a fallback
            if isinstance(e, HttpError):
                break                       # the server answered; other scheme/www variants won't help
    if home is None:
        res["status"] = "Failed: " + short_error(first_err)
        return res

    final_url, html = home
    site_host = host_key(final_url)
    robots = None if args.ignore_robots else await load_robots(fetcher, final_url)
    if robots and not robots.can_fetch("*", final_url):
        res["status"] = "Blocked by robots.txt"
        return res

    email_info = {}                 # email -> {"mailto": bool, "count": int, "order": int}
    social_counts = {s: Counter() for s in SOCIALS}
    visited = {page_id(final_url)}

    def absorb(page_html):
        soup = BeautifulSoup(page_html, PARSER)
        for e, mailto in extract_emails(page_html, soup).items():
            d = email_info.setdefault(e, {"mailto": False, "count": 0, "order": len(email_info)})
            d["mailto"] = d["mailto"] or mailto
            d["count"] += 1
        for platform, urls in extract_socials(page_html).items():
            social_counts[platform].update(urls)
        return soup

    soup = absorb(html)
    res["pages"] = 1

    queue = candidate_links(soup, final_url, site_host)
    base = f"{urlparse(final_url).scheme}://{urlparse(final_url).netloc}"
    queue += [base + path for path in FALLBACK_PATHS]
    attempts = 0
    for url in queue:
        if res["pages"] >= args.max_pages or attempts >= args.max_pages * 2:
            break
        if len(email_info) >= 2 and social_counts["Facebook"] and social_counts["Instagram"]:
            break
        pid = page_id(url)
        if pid in visited:
            continue
        visited.add(pid)
        if robots and not robots.can_fetch("*", url):
            continue
        attempts += 1
        await asyncio.sleep(args.delay)
        try:
            _, page_html = await fetcher.get(url)
        except Exception:  # noqa: BLE001  (404s on guessed paths are normal)
            continue
        if page_html:
            absorb(page_html)
            res["pages"] += 1

    # --- rank emails: same domain as the site, then free-mail, then everything else
    site_reg = reg_domain(site_host)

    def group(e):
        d = e.rsplit("@", 1)[1]
        if reg_domain(d) == site_reg:
            return 0
        return 1 if d in FREE_MAIL else 2

    ranked = sorted(email_info, key=lambda e: (group(e), not email_info[e]["mailto"],
                                               -email_info[e]["count"], email_info[e]["order"]))
    if args.only_site_domain:
        ranked = [e for e in ranked if group(e) == 0]
    res["emails"] = ranked[:args.max_emails]
    res["socials"] = {s: c.most_common(1)[0][0] for s, c in social_counts.items() if c}
    return res


# --------------------------------------------------------------------------- browser pass (Playwright)
CHALLENGE_TITLES = ("just a moment", "attention required", "checking your browser", "verify you are human",
                    "security check", "one more step")


class BrowserFetcher:
    """Same interface as Fetcher, but loads pages in a real headless Chromium (runs JavaScript,
    waits out 'checking your browser' screens)."""

    def __init__(self, browser, args):
        self.browser = browser
        self.nav_timeout = int(max(30, args.timeout * 2) * 1000)
        self.context = None

    async def start(self):
        self.context = await self.browser.new_context(
            user_agent=UA, locale="en-US", viewport={"width": 1366, "height": 768}, ignore_https_errors=True)
        await self.context.add_init_script("Object.defineProperty(navigator, 'webdriver', {get: () => undefined})")

        async def block_heavy(route):
            if route.request.resource_type in ("image", "media", "font"):
                await route.abort()
            else:
                await route.continue_()

        await self.context.route("**/*", block_heavy)

    async def close(self):
        if self.context:
            await self.context.close()

    async def httpx_get(self, url):          # used for robots.txt
        r = await self.context.request.get(url, timeout=self.nav_timeout)
        if r.status >= 400:
            raise HttpError(r.status)
        return url, await r.text()

    async def get(self, url):
        page = await self.context.new_page()
        try:
            resp = await page.goto(url, wait_until="domcontentloaded", timeout=self.nav_timeout)
            status = resp.status if resp else 0
            ctype = (resp.headers.get("content-type", "") if resp else "").lower()
            if ctype and not any(t in ctype for t in ("html", "xml", "text")):
                return page.url, ""
            challenged = False
            for _ in range(15):               # wait up to ~15 s for a bot-check screen to clear itself
                try:
                    title = (await page.title()).lower()
                except Exception:  # noqa: BLE001  (page is navigating)
                    title = CHALLENGE_TITLES[0]
                if not any(t in title for t in CHALLENGE_TITLES):
                    break
                challenged = True
                await page.wait_for_timeout(1000)
            else:
                raise HttpError(403)
            try:
                await page.wait_for_load_state("networkidle", timeout=4000)
            except Exception:  # noqa: BLE001
                pass
            if status >= 400 and not challenged:
                raise HttpError(status)
            return page.url, await page.content()
        finally:
            await page.close()


async def launch_browser(pw, args):
    flags = ["--disable-blink-features=AutomationControlled"]
    attempts = ([{"executable_path": args.browser_path}] if args.browser_path else []) + \
               [{}, {"channel": "chrome"}, {"channel": "msedge"}]      # bundled Chromium, then installed Chrome / Edge
    last = None
    for opts in attempts:
        try:
            return await pw.chromium.launch(headless=True, args=flags, **opts)
        except Exception as e:  # noqa: BLE001
            last = e
    raise last


def browser_pass_in_thread(*pass_args):
    """Playwright must launch its browser from a loop that can start subprocesses (the Proactor loop on
    Windows), while curl_cffi needs the Selector loop there. So the browser pass gets its own thread + loop."""
    loop = asyncio.ProactorEventLoop() if sys.platform.startswith("win") else asyncio.new_event_loop()
    try:
        loop.run_until_complete(browser_pass(*pass_args))
    finally:
        loop.close()


async def browser_pass(keys, targets, done, args, cache_path):
    try:
        from playwright.async_api import async_playwright
    except ImportError:
        print(f"\n{len(keys)} site(s) failed. To retry them automatically in a real browser:\n"
              "    pip install playwright\n    playwright install chromium\n"
              "then run the same command again (finished sites are skipped).")
        return
    print(f"\nRetrying {len(keys)} failed site(s) in a headless browser...")
    async with async_playwright() as pw:
        try:
            browser = await launch_browser(pw, args)
        except Exception as e:  # noqa: BLE001
            print("Could not start a browser (" + type(e).__name__ + "). Run: playwright install chromium\n"
                  "(or point --browser-path at your Chrome / Edge executable).")
            return
        bf = BrowserFetcher(browser, args)
        await bf.start()
        sem = asyncio.Semaphore(args.browser_concurrency)
        counter = {"n": 0}
        cache_f = open(cache_path, "a", encoding="utf-8")

        async def worker(key):
            async with sem:
                try:
                    res = await asyncio.wait_for(crawl_site(bf, targets[key]["url"], args), args.browser_site_timeout)
                    if res["status"] == "Done":
                        res["status"] = "Done (browser)"
                    elif res["status"].startswith("Failed"):
                        res["status"] += " (browser)"
                except Exception as e:  # noqa: BLE001
                    res = {"emails": [], "socials": {}, "pages": 0,
                           "status": "Failed: " + short_error(e) + " (browser)"}
            if not res["status"].startswith("Failed"):
                done[key] = res
                cache_f.write(json.dumps({"key": key, "result": res}) + "\n")
                cache_f.flush()
            else:
                done[key] = res
            counter["n"] += 1
            socials = ",".join(res["socials"]) or "-"
            print(f"[browser {counter['n']}/{len(keys)}] {key}: {len(res['emails'])} email(s), socials: {socials}"
                  f"  ({res['status']})", flush=True)

        try:
            await asyncio.gather(*(worker(k) for k in keys))
        finally:
            cache_f.close()
            await bf.close()
            await browser.close()


# --------------------------------------------------------------------------- workbook io
def find_col(headers, names, override=None):
    if override:
        for i, h in enumerate(headers):
            if h and str(h).strip().lower() == override.strip().lower():
                return i
        sys.exit(f"Column '{override}' not found. Columns: {[h for h in headers if h]}")
    for n in names:
        for i, h in enumerate(headers):
            if h and str(h).strip().lower() == n:
                return i
    for n in names:
        for i, h in enumerate(headers):
            if h and n in str(h).strip().lower():
                return i
    return None


CONTACT_HEADERS = ["Name", "Website", "Emails", "Email 1", "Email 2", "Email 3"] + SOCIALS + \
                  ["Pages Crawled", "Status", "Leads Row"]
LINK_FONT = Font(name="Calibri", size=11, color="0563C1", underline="single")
BASE_FONT = Font(name="Calibri", size=11)
HEAD_FONT = Font(name="Calibri", size=11, bold=True)


def write_contacts_sheet(ws, rows):
    ws.append(CONTACT_HEADERS)
    for c in ws[1]:
        c.font = HEAD_FONT
    for r in rows:
        emails = r["emails"]
        social = r["socials"]
        ws.append([r["name"], r["website"], ", ".join(emails)] +
                  [emails[i] if i < len(emails) else None for i in range(3)] +
                  [social.get(s) for s in SOCIALS] + [r["pages"] or None, r["status"], r["row"]])
    link_cols = [2] + [7 + i for i in range(len(SOCIALS))]  # Website + social columns
    for row in ws.iter_rows(min_row=2):
        for c in row:
            c.font = BASE_FONT
        for col in link_cols:
            cell = row[col - 1]
            if cell.value and str(cell.value).startswith("http"):
                cell.hyperlink = str(cell.value)
                cell.font = LINK_FONT
    widths = [32, 34, 46, 30, 30, 30, 40, 40, 30, 40, 40, 30, 12, 26, 10]
    for i, w in enumerate(widths, 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = ws.dimensions


# --------------------------------------------------------------------------- main
async def run(args):
    src = Path(args.input)
    wb = openpyxl.load_workbook(src)
    ws = wb[args.sheet] if args.sheet else wb.worksheets[0]
    headers = [c.value for c in ws[1]]
    wcol = find_col(headers, ["website", "web site", "url", "site"], args.website_col)
    ncol = find_col(headers, ["name", "business", "title"], args.name_col)
    if wcol is None:
        sys.exit(f"Could not find a website column. Columns: {[h for h in headers if h]}. Use --website-col.")

    out_path = Path(args.output) if args.output else src.with_name(src.stem + "_with_contacts.xlsx")
    cache_path = out_path.with_suffix(".cache.jsonl")

    leads, targets = [], {}      # targets: domain key -> {"url":..., "rows":[...]}
    for r_idx, row in enumerate(ws.iter_rows(min_row=2, values_only=True), start=2):
        if not any(row):
            continue
        name = row[ncol] if ncol is not None else ""
        site = row[wcol] if wcol < len(row) else None
        lead = {"row": r_idx, "name": name, "website": site, "emails": [], "socials": {},
                "pages": 0, "status": "No website"}
        leads.append(lead)
        start = normalize_start(site) if site else None
        if not start:
            continue
        lead["status"] = "Not crawled"
        key = host_key(start)
        social_platform = next((p for h, p in SOCIAL_HOSTS.items() if key == h or key.endswith("." + h)), None)
        if social_platform:       # the "website" is just a social page: record it, nothing to crawl
            c = canon_social(social_platform, start)
            lead["socials"] = {social_platform: c or start}
            lead["status"] = "Social page only"
            continue
        targets.setdefault(key, {"url": start, "leads": []})["leads"].append(lead)
    if args.limit:
        targets = dict(list(targets.items())[:args.limit])

    # resume from cache
    done = {}
    if cache_path.exists() and not args.no_cache:
        for line in cache_path.read_text(encoding="utf-8").splitlines():
            try:
                d = json.loads(line)
                if not str(d["result"].get("status", "")).startswith("Failed"):   # failed sites get retried
                    done[d["key"]] = d["result"]
            except (ValueError, KeyError):
                pass
    todo = [k for k in targets if k not in done]
    print(f"{len(leads)} businesses, {len(targets)} unique websites "
          f"({len(done)} already cached, {len(todo)} to crawl)")

    print("Chrome-impersonation fallback (curl_cffi): " +
          ("enabled" if CurlSession else "not installed - run: pip install curl_cffi"))
    sem = asyncio.Semaphore(args.concurrency)
    counter = {"n": 0}
    cache_f = open(cache_path, "a", encoding="utf-8")
    fetcher = Fetcher(args)

    async def worker(key):
        async with sem:
            try:
                res = await asyncio.wait_for(crawl_site(fetcher, targets[key]["url"], args), args.site_timeout)
            except Exception as e:  # noqa: BLE001
                res = {"emails": [], "socials": {}, "pages": 0, "status": "Failed: " + short_error(e)}
        done[key] = res
        if not res["status"].startswith("Failed"):
            cache_f.write(json.dumps({"key": key, "result": res}) + "\n")
            cache_f.flush()
        counter["n"] += 1
        socials = ",".join(s for s in res["socials"]) or "-"
        print(f"[{counter['n']}/{len(todo)}] {key}: {len(res['emails'])} email(s), socials: {socials}"
              f"  ({res['status']})", flush=True)

    interrupted = False
    try:
        await asyncio.gather(*(worker(k) for k in todo))
    except (KeyboardInterrupt, asyncio.CancelledError):
        interrupted = True
        print("Interrupted - saving what we have so far...")
    finally:
        cache_f.close()
        await fetcher.close()

    # second pass: whatever still failed gets retried in a real browser
    failed = [k for k in todo if done.get(k, {}).get("status", "").startswith("Failed")]
    if failed and not interrupted and not args.no_browser:
        try:
            await asyncio.to_thread(browser_pass_in_thread, failed, targets, done, args, cache_path)
        except Exception as e:  # noqa: BLE001   (never lose the results because the browser step broke)
            print(f"Browser pass stopped ({type(e).__name__}: {e}). Continuing with the results so far.")

    for key, t in targets.items():
        res = done.get(key)
        if not res:
            continue
        for lead in t["leads"]:
            lead.update(emails=res["emails"], socials=res["socials"], pages=res["pages"], status=res["status"])

    if "Contacts" in wb.sheetnames:
        del wb["Contacts"]
    write_contacts_sheet(wb.create_sheet("Contacts"), leads)
    wb.save(out_path)
    print(f"Saved {out_path}")
    if args.separate:
        sep = openpyxl.Workbook()
        sep.active.title = "Contacts"
        write_contacts_sheet(sep.active, leads)
        sep_path = src.with_name(src.stem + "_contacts.xlsx")
        sep.save(sep_path)
        print(f"Saved {sep_path}")
    n_email = sum(1 for l in leads if l["emails"])
    print(f"Done: {n_email}/{len(leads)} businesses have at least one email.")


def main():
    ap = argparse.ArgumentParser(description="Find emails and social links for businesses listed in an .xlsx file.")
    ap.add_argument("input", help="input .xlsx (e.g. your Google Maps export)")
    ap.add_argument("-o", "--output", help="output workbook (default: <input>_with_contacts.xlsx)")
    ap.add_argument("--separate", action="store_true", help="also write <input>_contacts.xlsx with only the Contacts sheet")
    ap.add_argument("--sheet", help="sheet to read (default: first sheet)")
    ap.add_argument("--website-col", help="header of the website column (default: auto-detect)")
    ap.add_argument("--name-col", help="header of the business-name column (default: auto-detect)")
    ap.add_argument("--concurrency", type=int, default=20, help="websites crawled in parallel (default 20)")
    ap.add_argument("--max-pages", type=int, default=5, help="max pages fetched per website (default 5)")
    ap.add_argument("--max-emails", type=int, default=6, help="max emails kept per business (default 6)")
    ap.add_argument("--timeout", type=float, default=15, help="per-request timeout in seconds (default 15)")
    ap.add_argument("--site-timeout", type=float, default=90, help="max seconds spent on one website (default 90)")
    ap.add_argument("--delay", type=float, default=0.5, help="pause between pages of the same site (default 0.5s)")
    ap.add_argument("--only-site-domain", action="store_true", help="keep only emails on the business's own domain")
    ap.add_argument("--ignore-robots", action="store_true", help="do not check robots.txt (default: respect it)")
    ap.add_argument("--no-cache", action="store_true", help="ignore the resume cache and crawl everything again")
    ap.add_argument("--no-browser", action="store_true", help="skip the Playwright browser pass for failed sites")
    ap.add_argument("--browser-path", help="path to a Chrome/Chromium/Edge executable to use for the browser pass")
    ap.add_argument("--browser-concurrency", type=int, default=3, help="sites crawled in parallel in the browser pass (default 3)")
    ap.add_argument("--browser-site-timeout", type=float, default=120, help="max seconds per site in the browser pass (default 120)")
    ap.add_argument("--limit", type=int, default=0, help="only crawl the first N unique websites (for testing)")
    args = ap.parse_args()
    t0 = time.time()
    if sys.platform.startswith("win"):
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    try:
        asyncio.run(run(args))
    except KeyboardInterrupt:
        print("Stopped. Run the same command again to resume from the cache.")
    print(f"Elapsed: {time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()