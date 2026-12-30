"""Google translation for Leaf. Keep all cached results in this process only."""
from collections import OrderedDict
from concurrent.futures import Future, TimeoutError as FutureTimeout
import re
from threading import Lock
from time import monotonic, sleep

import requests


_PUBLIC = "https://translate.googleapis.com/translate_a/single"
_CLOUD = "https://translation.googleapis.com/language/translate/v2"
_TIME_BUDGET = 20.0
_CACHE_SECONDS = 300
_CACHE_LIMIT = 128
_PART_LEN = 1200
_cache = OrderedDict()
_pending = {}
_lock = Lock()


def _parts(text):
    """Prefer paragraph and sentence boundaries near the end of each part."""
    while len(text) > _PART_LEN:
        window = text[:_PART_LEN]
        cut = _PART_LEN
        for boundary in (r"\n+", r"[。！？；]|[.!?;](?=\s)", r"\s+"):
            ends = [m.end() for m in re.finditer(boundary, window) if m.end() >= _PART_LEN * .65]
            if ends:
                cut = ends[-1]
                break
        part, rest = text[:cut].rstrip(), text[cut:].lstrip()
        gap = text[len(part):len(text)-len(rest)]
        yield part, gap
        text = rest
    if text:
        yield text, ""


def _decode(response, cloud):
    try:
        obj = response.json()
        if cloud:
            result = obj["data"]["translations"][0]["translatedText"]
        else:
            rows = obj[0]
            if not isinstance(rows, list) or not all(isinstance(r, list) for r in rows):
                raise ValueError()
            result = "".join(r[0] for r in rows)
        if isinstance(result, str) and result.strip():
            return result.strip()
    except (ValueError, KeyError, IndexError, TypeError):
        pass
    raise ValueError("Google 返回了无法识别的译文，请稍后重试或使用网页版。")


def _request(session, text, lang, key, deadline):
    # Keep the default system proxy settings. Never send text or an API key to
    # a redirect destination. Don't replay potentially billable Cloud requests.
    params = {"client": "gtx", "sl": "auto", "tl": lang, "dt": "t"}
    fallback = False
    for attempt in range(1 if key else 3):
        if attempt:
            sleep(0.3 * attempt)
        remaining = deadline - monotonic()
        if remaining < 0.5:
            raise ValueError("Google 翻译等待超时，请重试或缩短选文。")
        options = {"timeout": (min(4, remaining*.4), min(8, remaining*.6)),
                   "allow_redirects": False}
        try:
            if key:
                r = session.post(_CLOUD, headers={"X-Goog-Api-Key": key},
                                 json={"q": [text], "target": lang, "format": "text"}, **options)
            elif fallback:
                r = session.get(_PUBLIC, params={**params, "q": text}, **options)
            else:
                r = session.post(_PUBLIC, params=params, data={"q": text}, **options)
        except requests.exceptions.SSLError:
            raise ValueError("Google 安全连接验证失败，请检查系统时间及代理设置。") from None
        except requests.exceptions.ProxyError:
            error = "无法连接代理，请检查本机代理是否正在运行。"
        except requests.Timeout:
            error = "Google 翻译响应超时，请稍后重试或缩短选文。"
        except (requests.ConnectionError, requests.exceptions.ChunkedEncodingError):
            error = "Google 翻译连接中断，请检查网络或代理后重试。"
        except requests.RequestException:
            raise ValueError("Google 翻译请求失败，请检查网络或代理。") from None
        else:
            code = r.status_code
            if code == 200:
                return _decode(r, bool(key))
            if code in (401, 403):
                reason = "检查 Cloud 密钥、服务权限和配额" if key else "稍后再试或使用网页版"
                raise ValueError(f"Google 拒绝请求（{code}），请{reason}。")
            if code == 429:
                raise ValueError("Google 请求受限（429），请稍后重试或检查配额。")
            if code == 407:
                raise ValueError("代理要求身份验证（407），请检查本机代理设置。")
            if code in (400, 404, 405, 411) and not key and not fallback and attempt < 2:
                fallback = True
                continue
            error = f"Google 翻译服务暂时不可用（{code}），请稍后重试。"
            if code not in (408, 500, 502, 503, 504) or r.headers.get("Retry-After"):
                break
    raise ValueError(error)


def _cached(session, text, lang, key, deadline):
    # Coalesce simultaneous requests from different windows. Never cache errors.
    cache_key = (bool(key), lang, text)
    with _lock:
        now = monotonic()
        while _cache and next(iter(_cache.values()))[0] <= now:
            _cache.popitem(last=False)
        if cache_key in _cache:
            return _cache[cache_key][1]
        if cache_key in _pending:
            future, owner = _pending[cache_key], False
        else:
            future, owner = Future(), True
            _pending[cache_key] = future
    if not owner:
        try:
            return future.result(timeout=max(0, deadline-monotonic()))
        except FutureTimeout:
            raise ValueError("Google 翻译等待超时，请稍后再试。") from None
    try:
        result = _request(session, text, lang, key, deadline)
        with _lock:
            _cache[cache_key] = (monotonic()+_CACHE_SECONDS, result)
            if len(_cache) > _CACHE_LIMIT:
                _cache.popitem(last=False)
        future.set_result(result)
        return result
    except Exception as exc:
        future.set_exception(exc)
        raise
    finally:
        with _lock:
            del _pending[cache_key]


def translate_google(text, lang, key=""):
    text = text.strip()
    if not 0 < len(text) <= 5000 or lang not in ("zh-CN", "en"):
        raise ValueError("请选取 1 到 5000 个字符并选择中文或英文。")
    deadline = monotonic()+_TIME_BUDGET
    result = []
    # Cloud accepts the whole selection. Keep a single request for context.
    parts = [(text, "")] if key else _parts(text)
    with requests.Session() as session:
        for part, gap in parts:
            translated = _cached(session, part, lang, key, deadline)
            if result and lang == "en" and not result[-1][-1:].isspace():
                result.append(" ")
            result.append(translated + gap)
    return "".join(result)
