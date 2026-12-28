"""Spending / budget reports (replaces GenBudget + the Budget, Stats, Ventilation, Etude pivots).

Rules (from the VBA GenBudget macro):
  * only accounts flagged in_budget count; a row's own in_budget value: blank -> normal,
    0 -> excluded, integer N>1 -> amount spread over N months (first part on the original
    date, the others on the 1st of the following months), 1 -> normal.
  * spend = -amount (income is negative).  Categories Salaire, Epargne and Impôts are excluded by default
    (this reproduces the workbook's Budget sheet to the cent), as well as Zero (transfers that should cancel each other out).
"""
import datetime as dt
from collections import defaultdict


DEFAULT_EXCLUDE = ("Salaire", "Epargne", "Impôts", "Zero")


def _add_months(y, m, k):
    t = y * 12 + (m - 1) + k
    return t // 12, t % 12 + 1


def spread_rows(con, until=None):
    """Yield (date_iso, account, category, subcategory, spread_amount, raw_amount, description, transaction id)."""
    until = until or dt.date.today().isoformat()
    cats = {r[0]: r[1] for r in con.execute("SELECT subcategory,category FROM categories")}
    q = ("SELECT t.date,t.account,COALESCE(NULLIF(a.default_category,''),t.subcategory),t.amount_main,t.in_budget,t.description,t.id FROM transactions t "
         "JOIN accounts a ON a.id=t.account WHERE a.in_budget=1")
    for d, acc, sub, amt, b, desc, tid in con.execute(q):
        if amt is None or (b is not None and b == 0):
            continue
        cat = cats.get(sub, "(sans catégorie)") if sub else "(sans catégorie)"
        if b is not None and float(b).is_integer() and b > 1:
            n = int(b)
            y, m = int(d[:4]), int(d[5:7])
            for k in range(n):
                if k == 0:
                    dk = d
                else:
                    yy, mm = _add_months(y, m, k)
                    dk = f"{yy:04d}-{mm:02d}-01"
                if dk <= until:
                    yield dk, acc, cat, sub, -amt / n, (-amt if k == 0 else 0.0), desc, tid
        else:
            if d <= until:
                yield d, acc, cat, sub, -amt, -amt, desc, tid


def _period(d, group):
    if group == "year":
        return d[:4]
    if group == "quarter":
        return f"{d[:4]}-T{(int(d[5:7]) + 2) // 3}"
    return d[:7]


def _start(today, months):
    """First day of the window of the last `months` months (the current one included)"""
    y, m = _add_months(today.year, today.month, -(months - 1))
    return f"{y:04d}-{m:02d}-01"


def report(con, group="month", months=36, exclude=DEFAULT_EXCLUDE, today=None):
    today = today or dt.date.today()
    start = _start(today, months)
    spread = defaultdict(float); raw = defaultdict(float)
    cat_tot = defaultdict(float); matrix = defaultdict(lambda: defaultdict(float))
    for d, _acc, cat, _sub, s, r, _desc, _tid in spread_rows(con, today.isoformat()):
        if cat in exclude or d < start:
            continue
        p = _period(d, group)
        spread[p] += s
        cat_tot[cat] += s
        matrix[cat][p] += s
        if d >= start:
            raw[_period(d, group)] += r
    periods = sorted(spread)
    series, vals = [], []
    for p in periods:
        vals.append(spread[p])
        avg = sum(vals[-12:]) / len(vals[-12:])
        series.append({"period": p, "spread": round(spread[p], 2), "raw": round(raw[p], 2), "avg12": round(avg, 2)})
    total = sum(cat_tot.values()) or 1.0
    cats = [{"category": c, "total": round(v, 2), "pct": round(v / total, 4)} for c, v in
            sorted(cat_tot.items(), key=lambda x: x[1])[::-1]]
    return {"group": group, "series": series, "categories": cats,
            "matrix": {c: {p: round(v, 2) for p, v in row.items()} for c, row in matrix.items()},
            "excluded": list(exclude)}


def period_bounds(period):
    """First and last month ("YYYY-MM") of a period (a month, a quarter "YYYY-Tn" or a year), or of a range of periods "first..last" """
    if ".." in period:
        return period_bounds(period.split("..")[0])[0], period_bounds(period.split("..")[1])[1]
    if len(period) == 4:
        return period + "-01", period + "-12"
    year, _, quarter = period.partition("-T")
    if not quarter:
        return period, period
    return f"{year}-{3 * int(quarter) - 2:02d}", f"{year}-{3 * int(quarter):02d}"


def details(con, group, period, category, months=36, today=None, exclude=(), raw=False):  # pylint: disable=unused-argument
    """The transactions behind one amount of the report, the latest first: a period (or a range of periods "first..last") and a general
    category, or all the categories but those of `exclude` when `category` is "*". `counted` is what each one adds to that amount: less than
    its own amount when it is spread over several months, or, with `raw`, the amounts of the dates of the transactions, whole (the
    column "Brutes"). `fixed_category` tells that the account has a default category, which replaces the one of the transaction.
    The periods are those of any grouping: `group` is kept for the callers."""
    today = today or dt.date.today()
    start = _start(today, months)
    first, last = period_bounds(period)
    counted = defaultdict(float)
    for d, _acc, cat, _sub, s, r, _desc, tid in spread_rows(con, today.isoformat()):
        if (cat not in exclude if category == "*" else cat == category) and d >= start and first <= d[:7] <= last:
            if not raw or r:
                counted[tid] += r if raw else s
    q = ("SELECT t.id,t.date,t.account,t.description,t.subcategory,t.in_budget,t.amount_main,"
         "NULLIF(a.default_category,'') AS fixed_category FROM transactions t JOIN accounts a ON a.id=t.account WHERE t.id=?")
    rows = [{**dict(con.execute(q, (tid,)).fetchone()), "counted": round(v, 2)} for tid, v in counted.items()]
    rows.sort(key=lambda r: (r["date"], r["id"]), reverse=True)
    return {"transactions": rows, "total": round(sum(counted.values()), 2)}


def all_categories(con):
    return [r[0] for r in con.execute("SELECT DISTINCT category FROM categories ORDER BY 1")]
