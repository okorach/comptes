"""Share prices retrieved from the internet (Yahoo Finance chart service, no key needed).

A share account (mode "shares") that has a ticker gets a new entry every Saturday: the last closing price of the week, with the number
of shares of the previous entry. The entries made by hand are never touched: a week that already has an entry is left alone. The
Saturdays missed (application not running) are caught up at the next update. The balance of the account is then computed as usual
(number of shares x price).
"""
import datetime as dt
import json
import os
import re
import sqlite3
import threading
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable

from . import ops
from .db import connect
from .rates import monday

API = "https://query1.finance.yahoo.com/v8/finance/chart/"
TIMEOUT = 15  # seconds
DISABLE_ENVS = ("COMPTES_NO_PRICE_UPDATE", "COMPTES_NO_FX_UPDATE")  # set to anything to never go on the internet
PERIOD = 12 * 3600  # seconds between two updates while the application runs
TICKER = re.compile(r"[A-Za-z0-9.^=-]{1,15}")
SUBUNITS = {"GBp": ("GBP", 100.0), "GBX": ("GBP", 100.0), "ZAc": ("ZAR", 100.0)}  # quoted in pence, cents...
Fetch = Callable[[str, dt.date, dt.date], tuple[str, dict[str, float]]]


class PricesError(Exception):
    """The service answered, but not with the prices (unknown ticker, other currency...), or there is nothing to price"""


def disabled() -> bool:
    return any(os.environ.get(name) for name in DISABLE_ENVS)


def parse_chart(data: dict) -> tuple[str, dict[str, float]]:
    """(currency, {date: closing price}) of the answer of the service; the prices are in the main unit of the currency"""
    chart = data.get("chart") or {}
    if chart.get("error"):
        raise PricesError(chart["error"].get("description") or "erreur du service")
    result = (chart.get("result") or [None])[0]
    if not result:
        raise PricesError("aucune donnée")
    meta = result.get("meta") or {}
    currency, divisor = SUBUNITS.get(meta.get("currency"), (meta.get("currency"), 1.0))
    offset = meta.get("gmtoffset") or 0   # dates are the ones of the exchange
    closes = ((result.get("indicators") or {}).get("quote") or [{}])[0].get("close") or []
    series = {}
    for stamp, close in zip(result.get("timestamp") or [], closes):
        if close is not None:
            series[dt.datetime.fromtimestamp(stamp + offset, dt.timezone.utc).date().isoformat()] = round(close / divisor, 4)
    if not series:
        raise PricesError("aucun cours")
    return currency, series


def fetch_prices(ticker: str, start: dt.date, end: dt.date) -> tuple[str, dict[str, float]]:
    """Daily closing prices from start to end. OSError when the internet is not reachable."""
    if not TICKER.fullmatch(ticker):
        raise PricesError(f"symbole invalide : {ticker}")
    epoch = lambda day: int(dt.datetime(day.year, day.month, day.day, tzinfo=dt.timezone.utc).timestamp())
    url = f"{API}{urllib.parse.quote(ticker)}?period1={epoch(start)}&period2={epoch(end + dt.timedelta(days=1))}&interval=1d"
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (comptes-web)"})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            return parse_chart(json.load(response))
    except urllib.error.HTTPError as e:
        raise PricesError(f"HTTP {e.code}") from e


def _add(con: sqlite3.Connection, acc: str, saturday: dt.date, series: dict[str, float], qty: float | None = None) -> int:
    """The entry of a Saturday: the last closing price up to that day, the number of shares of the previous entry (or `qty`).
    1 if it was written, 0 when there is no price or no number of shares to apply it to."""
    first, last = (saturday - dt.timedelta(days=6)).isoformat(), saturday.isoformat()
    days = [d for d in series if first <= d <= last]
    if not days:   # the market was closed all the week
        return 0
    entry = {"date": saturday.isoformat(), "price": series[max(days)]}
    if qty is not None:
        entry["qty"] = str(qty)
    try:
        tid = ops.add_transaction(con, acc, entry)
    except ValueError:   # no number of shares to apply the price to
        return 0
    con.execute("UPDATE transactions SET auto_price=1 WHERE id=?", (tid,))
    con.commit()
    return 1


def update_account(con: sqlite3.Connection, acc: str, today: dt.date | None = None, fetch: Fetch | None = None) -> int:
    """Adds the entries of the Saturdays since the week of its last entry. Returns the number of entries written.
    PricesError when there is nothing to do it with (no ticker, other currency...)."""
    fetch = fetch or fetch_prices
    today = today or dt.date.today()
    a = con.execute("SELECT ticker,currency,mode FROM accounts WHERE id=?", (acc,)).fetchone()
    ticker = ((a["ticker"] if a else None) or "").strip()
    if not a or a["mode"] != "shares" or not ticker:
        raise PricesError("pas de symbole boursier")
    last = con.execute("SELECT date FROM transactions WHERE account=? ORDER BY date DESC, id DESC LIMIT 1", (acc,)).fetchone()
    # an account without any entry holds no share yet: it starts with the latest price, for none
    currency, series = fetch(ticker, monday(dt.date.fromisoformat(last["date"][:10])) if last else today - dt.timedelta(days=14), today)
    if currency != a["currency"]:
        raise PricesError(f"{ticker} est coté en {currency} et le compte est en {a['currency']}")
    if not last:
        saturday = today - dt.timedelta(days=(today.weekday() - 5) % 7)   # the latest one
        return _add(con, acc, saturday, series, 0)
    added = 0
    week = monday(dt.date.fromisoformat(last["date"][:10]))
    while week + dt.timedelta(days=5) <= today:   # each Saturday that has come
        saturday = week + dt.timedelta(days=5)
        has_entry = con.execute("SELECT 1 FROM transactions WHERE account=? AND date>=? AND date<=?",
                                (acc, week.isoformat(), (week + dt.timedelta(days=6)).isoformat() + "~")).fetchone()
        if not has_entry:
            added += _add(con, acc, saturday, series)
        week += dt.timedelta(days=7)
    return added


def refresh(con: sqlite3.Connection, today: dt.date | None = None, fetch: Fetch | None = None) -> dict:
    """Updates every open share account that has a ticker. Returns {added, accounts: {account: n}, errors: [...], offline: bool}."""
    result: dict = {"added": 0, "accounts": {}, "errors": [], "offline": False}
    for a in con.execute("SELECT id FROM accounts WHERE mode='shares' AND status='Open' AND TRIM(COALESCE(ticker,''))<>'' ORDER BY id").fetchall():
        try:
            n = update_account(con, a["id"], today, fetch)
        except PricesError as e:
            result["errors"].append(f"{a['id']} : {e}")
            continue
        except OSError:
            result["offline"] = True
            break
        if n:
            result["accounts"][a["id"]] = n
            result["added"] += n
    return result


def describe(result: dict) -> str:
    """One line for the console / the account page"""
    if result["offline"]:
        return "Pas de connexion Internet : cours non mis à jour"
    text = f"{result['added']} cours ajoutés" if result["added"] else "Cours à jour"
    if result["accounts"]:
        text += " (" + ", ".join(f"{acc} : {n}" for acc, n in sorted(result["accounts"].items())) + ")"
    return text + "".join(f" ; {e}" for e in result["errors"])


def _loop(db_path: str, stop: threading.Event) -> None:
    """Body of the background thread: update now, then every PERIOD, and report on the console, whatever happens"""
    while not stop.is_set():
        con = connect(db_path)
        try:
            print(describe(refresh(con)), flush=True)
        except Exception as e:  # never let a failure of the update stop the application  # pylint: disable=broad-exception-caught
            print(f"Mise à jour des cours impossible : {e}", flush=True)
        finally:
            con.close()
        stop.wait(PERIOD)


def update_in_background(db_path: str) -> threading.Thread | None:
    """Retrieves the prices without delaying the start of the application. Does nothing if the updates are disabled."""
    if disabled():
        return None
    thread = threading.Thread(target=_loop, args=(db_path, threading.Event()), name="price-update", daemon=True)
    thread.start()
    return thread
