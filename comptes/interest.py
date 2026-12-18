"""Yield calculation. Replaces the Excel Goal Seek on the 'Interests' sheet.

Model (identical to the sheet): find the annual rate r so that
    opening_balance*(1+p)^N + sum(deposit_i*(1+p)^n_i) == closing_balance
where p=(1+r)^(period/365)-1, N=floor((end-start)/period) and for each deposit
n_i=floor((end-date_i [+period if withdrawal])/period); deposits outside (start,end]
are ignored, and those with n_i<=0 are added at face value.
"""
import datetime as dt
import sqlite3
from bisect import bisect_right

from . import calc

# the periods of the yields: name of the rate -> number of years; "y_all" is since the first deposit
PERIOD_YEARS = {"y1": 1, "y2": 2, "y3": 3, "y4": 4, "y5": 5, "y8": 8}
RATE_KEYS = (*PERIOD_YEARS, "y_all")
NATIVE_COLUMNS = tuple("n" + k.removeprefix("y") for k in RATE_KEYS)   # same rates in the currency of the account

EPS = 1e-12


def _days(a, b):
    return (b - a).total_seconds() / 86400.0


def _floor(x):
    return int(x // 1)


def rate_for_period(balances, deposits, start, end, period):
    """balances: sorted [(date, bal)], deposits: [(date, amount)], start/end: datetimes. Returns annual rate or None."""
    if start >= end or not balances:
        return None
    bd = [b[0] for b in balances]
    i_end = bisect_right(bd, end.date().isoformat())
    if not i_end:
        return None
    target = balances[i_end - 1][1]
    i_st = bisect_right(bd, start.date().isoformat())
    opening = balances[i_st - 1][1] if i_st else 0.0
    n_open = _floor(_days(start, end) / period)
    deps = []
    for d, amt in deposits:
        dd = dt.datetime.fromisoformat(d)
        if dd > end or dd <= start:
            deps.append((None, amt, dd))
        else:
            n = _floor((_days(dd, end) + (period if amt < 0 else 0)) / period)
            deps.append((n, amt, dd))

    def fv(r):
        p = (1 + r) ** (period / 365.0) - 1
        tot = opening * (1 + p) ** n_open
        for n, amt, _dd in deps:
            if n is None:
                continue
            tot += amt if n <= 0 else amt * (1 + p) ** n
        return tot

    f = lambda r: fv(r) - target
    lo, hi = -0.99, 50.0
    flo, fhi = f(lo), f(hi)
    if flo == 0: return lo
    if fhi == 0: return hi
    if flo * fhi > 0:
        return None
    for _ in range(200):
        mid = (lo + hi) / 2
        fm = f(mid)
        if abs(fm) < 1e-9:
            return mid
        if flo * fm < 0:
            hi = mid
        else:
            lo, flo = mid, fm
    return (lo + hi) / 2


def _inputs(con: sqlite3.Connection, account: str, native: bool = False) -> tuple[list, list, float]:
    """(balances, deposits, period) the yields of an account are computed from.
    With native=True the amounts are the ones in the currency of the account (no exchange rate effect)."""
    # shares accounts have no stored native balance: it is quantity x price
    # (account_balance: the multi-currency accounts, whose native_balance is the one of a single currency)
    native_columns = ("native_amount", "COALESCE(account_balance, native_balance, qty*price)")
    amount_col, balance_col = native_columns if native else ("amount_main", "balance_main")
    a = con.execute("SELECT a.tax, t.interest_period FROM accounts a LEFT JOIN account_types t ON t.name=a.type "
                    "WHERE a.id=?", (account,)).fetchone()
    period = (a["interest_period"] if a and a["interest_period"] else 1)
    deposits = [(r[0], r[1]) for r in con.execute(
        f"SELECT date,{amount_col} FROM deposits WHERE account=? ORDER BY date", (account,)) if r[1] is not None]
    balances = [(r[0], r[1]) for r in con.execute(
        f"SELECT date,{balance_col} FROM transactions WHERE account=? AND {balance_col} IS NOT NULL ORDER BY date,id", (account,))]
    return balances, deposits, period


def _years_ago(now: dt.datetime, n: int) -> dt.datetime:
    return dt.datetime(now.year - n, now.month, 28 if (now.month == 2 and now.day == 29) else now.day)


def average_rates(inputs: tuple[list, list, float], now: dt.datetime) -> dict:
    """The gross annual rates over the last 1, 2... years up to now (RATE_KEYS), None where the account is too young"""
    balances, deposits, period = inputs
    out = dict.fromkeys(RATE_KEYS)
    if not deposits or not balances:
        return out
    first = dt.datetime.fromisoformat(deposits[0][0])
    nbr_years = int(_days(first, now) // 365) + 1
    for key, n in PERIOD_YEARS.items():
        if nbr_years >= n:
            out[key] = rate_for_period(balances, deposits, _years_ago(now, n), now, period)
    out["y_all"] = rate_for_period(balances, deposits, first - dt.timedelta(days=1), now, period)
    return out


YEAR_BACK = 5   # calendar years shown, before the current one


def year_rates(inputs: tuple[list, list, float], now: dt.datetime) -> dict:
    """The gross annual rates of the last 365 days ("last365"), of the current year so far ("c0") and of each of the YEAR_BACK
    calendar years before ("c1"...). None for a period that began before the first deposit."""
    balances, deposits, period = inputs
    out = dict.fromkeys(("last365", *(f"c{k}" for k in range(YEAR_BACK + 1))))
    if not deposits or not balances:
        return out
    first = dt.datetime.fromisoformat(deposits[0][0])
    spans = {"last365": (now - dt.timedelta(days=365), now)}
    for k in range(YEAR_BACK + 1):
        spans[f"c{k}"] = (dt.datetime(now.year - k - 1, 12, 31), now if k == 0 else dt.datetime(now.year - k, 12, 31))
    for key, (start, end) in spans.items():
        if first <= start + dt.timedelta(days=1):
            out[key] = rate_for_period(balances, deposits, start, end, period)
    return out


def key_interests(con: sqlite3.Connection, account: str, now: dt.datetime | None = None, native: bool = False) -> tuple[dict, int]:
    """Return the gross rates of RATE_KEYS (None where not applicable).
    With native=True the rates are computed on the amounts in the currency of the account (no exchange rate effect)."""
    inputs = _inputs(con, account, native)
    return average_rates(inputs, now or dt.datetime.now()), inputs[2]


def yield_report(con: sqlite3.Connection, account: str, now: dt.datetime | None = None) -> dict:
    """Everything the yield chart of an account shows: {currency, master, foreign, tax, years: [{key,label}], averages: [{key,label}],
    values: {"master"|"native": {"gross"|"net": {key: rate or None}}}}. "native" is None for an account in the master currency."""
    now = now or dt.datetime.now()
    acc = con.execute("SELECT tax, currency FROM accounts WHERE id=?", (account,)).fetchone()
    tax, master = acc["tax"] or 0.0, calc.master_currency(con)
    foreign = acc["currency"] not in (None, master)

    def both(native: bool) -> dict:
        inputs = _inputs(con, account, native)
        gross = {**average_rates(inputs, now), **year_rates(inputs, now)}
        return {"gross": gross, "net": {k: None if v is None else v * (1 - tax) for k, v in gross.items()}}

    years = [{"key": "last365", "label": "365 jours"}, {"key": "c0", "label": f"{now.year} (en cours)"},
             *({"key": f"c{k}", "label": str(now.year - k)} for k in range(1, YEAR_BACK + 1))]
    averages = [{"key": key, "label": f"{n} an" + ("s" if n > 1 else "")} for key, n in PERIOD_YEARS.items()] + [{"key": "y_all", "label": "Depuis le début"}]
    return {"currency": acc["currency"], "master": master, "foreign": foreign, "tax": tax, "years": years, "averages": averages,
            "values": {"master": both(False), "native": both(True) if foreign else None}}


def recalc(con, account, now=None):
    """Compute key yields and store them net of tax (as the Interests sheet does).
    For an account that is not in the master currency of the application, the yields in its own currency are stored too
    (without the exchange rate effect). Returns the yields in the master currency."""
    now = now or dt.datetime.now()
    acc = con.execute("SELECT tax, currency FROM accounts WHERE id=?", (account,)).fetchone()
    tax = acc["tax"] or 0.0

    def net(rates: dict) -> dict:
        """Rates net of the tax of the account"""
        return {k: (None if v is None else v * (1 - tax)) for k, v in rates.items()}  # stored NET, like the workbook

    rates = net(key_interests(con, account, now)[0])
    foreign = acc["currency"] not in (None, calc.master_currency(con))
    native = net(key_interests(con, account, now, native=True)[0]) if foreign else dict.fromkeys(rates)
    columns = ("account", "calc_date", *RATE_KEYS, *NATIVE_COLUMNS)
    values = (account, now.isoformat(timespec="seconds"), *(rates[k] for k in RATE_KEYS), *(native[k] for k in RATE_KEYS))
    con.execute(f"INSERT OR REPLACE INTO interests({','.join(columns)}) VALUES({','.join('?' * len(columns))})", values)
    return rates


YEARLY_TYPES = {"CEL", "LDD", "LDDS", "Livret", "Livret A", "PEL", "Livret Jeune", "Autres"}


def has_interests(acc_type):
    return acc_type not in ("Courant", "Autres", None)


def recalc_outdated(con: sqlite3.Connection, now: dt.datetime | None = None) -> int:
    """Recomputes the yields of the open accounts that have some (whatever their type) and whose last computation is not of today
    (or that were never computed), so that they are always up to date when shown. Returns the number of accounts recomputed."""
    now = now or dt.datetime.now()
    today = now.date().isoformat()
    done = {r["account"]: (r["calc_date"] or "")[:10] for r in con.execute("SELECT account,calc_date FROM interests")}
    n = 0
    for a in con.execute("SELECT id,type FROM accounts WHERE status='Open'").fetchall():
        if has_interests(a["type"]) and done.get(a["id"]) != today:
            recalc(con, a["id"], now)
            n += 1
    con.commit()
    return n


def recalc_all(con, force=False, now=None):
    n = 0
    for a in con.execute("SELECT id,type,status FROM accounts WHERE status='Open'").fetchall():
        if not has_interests(a["type"]):
            continue
        if not force and a["type"] in YEARLY_TYPES:
            continue
        recalc(con, a["id"], now)
        n += 1
    con.commit()
    return n
