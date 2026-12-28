"""Write operations: transactions, deposits, accounts."""
import re
import sqlite3
import unicodedata

from . import calc, interest


def _f(x):
    if x in (None, ""):
        return None
    return float(str(x).replace(",", ".").replace(" ", ""))


def _original_amount(con: sqlite3.Connection, acc: str, d: dict) -> tuple[str | None, float | None, int]:
    """(fx_currency, fx_amount, fx_auto) of a transaction made in a currency other than the one of the account.
    Only flow / static accounts take them; without an entered amount in the currency of the account, it is converted."""
    cur = (d.get("fx_currency") or "").strip().upper() or None
    amt = _f(d.get("fx_amount"))
    if cur is None and amt is None:
        return None, None, 0
    if cur is None or amt is None:
        raise ValueError("devise et montant d'origine vont ensemble")
    a = con.execute("SELECT currency,mode FROM accounts WHERE id=?", (acc,)).fetchone()
    if a["mode"] not in ("flow", "static"):
        raise ValueError("montant dans une autre devise impossible sur ce type de compte")
    if cur == a["currency"]:
        raise ValueError("la devise d'origine doit être différente de celle du compte")
    auto = _f(d.get("native_amount")) is None
    if auto:
        calc.Fx(con).rate(cur, d["date"])  # fails early when there is no exchange rate
    return cur, amt, int(auto)


def _transaction_currency(con: sqlite3.Connection, acc: str, d: dict, current: str | None = None) -> str | None:
    """Currency of a transaction of a multi-currency account: the one given, else the current one, else the one of the account
    (None for the other accounts). ValueError when it is not a currency code or has no exchange rate."""
    a = con.execute("SELECT currency,mode FROM accounts WHERE id=?", (acc,)).fetchone()
    if a["mode"] != "multi":
        return None
    code = (d.get("currency") or current or a["currency"]).strip().upper()
    if not re.fullmatch("[A-Z]{3}", code):
        raise ValueError(f"Devise invalide : {code}")
    calc.Fx(con).rate(code, d["date"])
    return code


DEFAULT_CATEGORY = "Epargne"                    # the category of the balances of the life insurances and of the shares
SYMBOLS = {"USD": "$", "GBP": "£", "EUR": "€"}


def _decimal_text(x: float, min_decimals: int, max_decimals: int) -> str:
    """The number the way the descriptions write it: a comma, no useless zeros after min_decimals (28.5 -> '28,50', 1221.739 -> '1221,739')"""
    whole, _, fraction = f"{x:.{max_decimals}f}".partition(".")
    fraction = fraction.rstrip("0").ljust(min_decimals, "0")
    return f"{whole},{fraction}" if fraction else whole


BALANCE_TYPES = ("Assurance Vie", "PER", "PEE", "PEA")   # the accounts whose entries are balances, written like those of a life insurance


def _entry_defaults(con: sqlite3.Connection, acc: str, d: dict) -> dict:
    """What an entry of a life insurance (a balance) or of a share account (a price) gets when not given: the category, the description
    ("Solde au 2026-11-07", "1248,938 shares @ $28,86 / 1,11 (USD vers EUR)") and, for the shares, the number of shares of the previous entry.
    The price is the only thing the shares need. A new dict."""
    a = con.execute("SELECT type,mode,currency FROM accounts WHERE id=?", (acc,)).fetchone()
    kind = (a["type"], a["mode"])
    if kind != ("Actions", "shares") and not (kind[1] == "snapshot" and kind[0] in BALANCE_TYPES):
        return d
    d = dict(d)
    if not (d.get("subcategory") or "").strip():
        d["subcategory"] = DEFAULT_CATEGORY
    if kind[1] == "snapshot":
        if not (d.get("description") or "").strip():
            d["description"] = f"Solde au {d['date']}"
        return d
    if _f(d.get("price")) is None:
        raise ValueError("Prix unitaire requis")
    if _f(d.get("qty")) is None:
        last_qty = con.execute("SELECT qty FROM transactions WHERE account=? AND date<=? AND qty IS NOT NULL ORDER BY date DESC, id DESC LIMIT 1",
                               (acc, d["date"])).fetchone()
        if not last_qty:
            raise ValueError("Nombre de titres requis (aucune écriture précédente)")
        d["qty"] = last_qty["qty"]
    if not (d.get("description") or "").strip():
        price, cur = _f(d["price"]), a["currency"]
        text = f"{_decimal_text(_f(d['qty']), 0, 6)} shares @ {SYMBOLS.get(cur, cur + ' ')}{_decimal_text(price, 2, 4)}"
        master = calc.master_currency(con)
        if cur != master:   # the price in the currency of the account, and the rate that converts it to the currency of the application
            text += f" / {_decimal_text(calc.Fx(con).rate(cur, d['date']), 2, 4)} ({cur} vers {master})"
        d["description"] = text
    return d


def rewrite_balance_descriptions(con: sqlite3.Connection) -> int:
    """The balances of the life insurances, PER, PEE and PEA used to be described "Delta 2026-11-07" or "Delta Solde 2026-11-07" (the date of the
    previous entry): they are now "Solde au <date of the entry>". Any other description (typed on purpose) is left alone. Returns the number
    of entries changed."""
    marks = ",".join("?" * len(BALANCE_TYPES))
    digits = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]"
    text = "trim(description, ' '||char(9))"   # a space or a tab around the text does not matter
    n = con.execute(
        f"UPDATE transactions SET description='Solde au '||date WHERE account IN (SELECT id FROM accounts WHERE type IN ({marks})) "
        f"AND ({text} GLOB 'Delta {digits}' OR {text} GLOB 'Delta [Ss]olde {digits}')", BALANCE_TYPES).rowcount
    con.commit()
    shares = con.execute(   # the prices: "Delta 2026-12-18: 10 shares @ ..."
        f"UPDATE transactions SET description=substr({text},19) WHERE account IN (SELECT id FROM accounts WHERE type='Actions' AND mode='shares') "
        f"AND {text} GLOB 'Delta {digits}: *'").rowcount
    con.commit()
    return n + shares


def _retarget_shares(con: sqlite3.Connection, acc: str, tid: int, date: str, old_qty: float | None, new_qty: float | None) -> None:
    """A new number of shares holds until the next change: the entries after this one that still have the previous number
    (up to the first that has another one, which is a change made on purpose) get the new one."""
    if old_qty is None or new_qty is None or abs(old_qty - new_qty) < 1e-9:
        return
    for r in con.execute("SELECT id,qty FROM transactions WHERE account=? AND (date>? OR (date=? AND id>?)) ORDER BY date,id",
                         (acc, date, date, tid)).fetchall():
        if r["qty"] is None or abs(r["qty"] - old_qty) >= 1e-9:
            break
        con.execute("UPDATE transactions SET qty=? WHERE id=?", (new_qty, r["id"]))


def add_transaction(con, acc, d):
    d = _entry_defaults(con, acc, d)
    fx_cur, fx_amt, fx_auto = _original_amount(con, acc, d)
    currency = _transaction_currency(con, acc, d)
    mode = con.execute("SELECT mode FROM accounts WHERE id=?", (acc,)).fetchone()["mode"]
    before = con.execute("SELECT qty FROM transactions WHERE account=? AND date<=? AND qty IS NOT NULL ORDER BY date DESC, id DESC LIMIT 1",
                         (acc, d["date"])).fetchone() if mode == "shares" else None
    cur = con.execute(
        "INSERT INTO transactions(account,date,native_amount,native_balance,description,subcategory,in_budget,qty,price,"
        "fx_currency,fx_amount,fx_auto,currency) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (acc, d["date"], _f(d.get("native_amount")), _f(d.get("native_balance")), d.get("description"),
         d.get("subcategory") or None, _f(d.get("in_budget")), _f(d.get("qty")), _f(d.get("price")), fx_cur, fx_amt, fx_auto, currency))
    if before:
        _retarget_shares(con, acc, cur.lastrowid, d["date"], before["qty"], _f(d.get("qty")))
    calc.recompute_account(con, acc)
    con.commit()
    return cur.lastrowid


def update_transaction(con, tid, d):
    row = con.execute("SELECT t.account,t.currency,t.qty,a.mode FROM transactions t JOIN accounts a ON a.id=t.account WHERE t.id=?", (tid,)).fetchone()
    if not row:
        return False
    fx_cur, fx_amt, fx_auto = _original_amount(con, row["account"], d)
    currency = _transaction_currency(con, row["account"], d, row["currency"])
    con.execute(
        "UPDATE transactions SET date=?,native_amount=?,native_balance=?,description=?,subcategory=?,"
        "in_budget=?,qty=?,price=?,fx_currency=?,fx_amount=?,fx_auto=?,currency=?,not_duplicate=0,auto_price=0 WHERE id=?",
        (d["date"], _f(d.get("native_amount")), _f(d.get("native_balance")), d.get("description"),
         d.get("subcategory") or None, _f(d.get("in_budget")), _f(d.get("qty")), _f(d.get("price")), fx_cur, fx_amt, fx_auto, currency, tid))
    if row["mode"] == "shares":
        _retarget_shares(con, row["account"], tid, d["date"], row["qty"], _f(d.get("qty")))
    calc.recompute_account(con, row["account"])
    con.commit()
    return True


def set_not_duplicate(con: sqlite3.Connection, tid: int, value: bool = True) -> bool:
    """Records that a transaction is not a duplicate of another one with the same date, amount and description
    (it is then not flagged any more). Editing the transaction forgets it. False when the transaction does not exist."""
    cur = con.execute("UPDATE transactions SET not_duplicate=? WHERE id=?", (1 if value else 0, tid))
    con.commit()
    return cur.rowcount > 0


def set_transaction_category(con: sqlite3.Connection, tid: int, subcategory: str) -> bool:
    """Puts a transaction in a category that exists, and changes nothing else (amounts and balances do not depend on it).
    False when the transaction does not exist; ValueError for an unknown category."""
    sub = (subcategory or "").strip()
    known = con.execute("SELECT 1 FROM categories WHERE subcategory=? UNION SELECT 1 FROM transactions WHERE subcategory=?", (sub, sub))
    if not sub or not known.fetchone():
        raise ValueError(f"Catégorie inconnue : {sub}")
    cur = con.execute("UPDATE transactions SET subcategory=? WHERE id=?", (sub, tid))
    con.commit()
    return cur.rowcount > 0


def delete_transaction(con, tid):
    row = con.execute("SELECT account FROM transactions WHERE id=?", (tid,)).fetchone()
    if not row:
        return False
    con.execute("DELETE FROM transactions WHERE id=?", (tid,))
    calc.recompute_account(con, row["account"])
    con.commit()
    return True


def add_deposit(con, acc, date, native_amount):
    cur = con.execute("SELECT currency FROM accounts WHERE id=?", (acc,)).fetchone()["currency"]
    amt = _f(native_amount)
    main = amt / calc.Fx(con).rate(cur, date)
    con.execute("INSERT INTO deposits(account,date,amount_main,native_amount) VALUES(?,?,?,?)", (acc, date, main, amt))
    con.commit()


def delete_deposit(con, did):
    con.execute("DELETE FROM deposits WHERE id=?", (did,))
    con.commit()


def create_account(con, d):
    default = "flow" if d.get("type") in (None, "", "Courant") else "snapshot"
    mode = "multi" if d.get("multi") else d.get("mode") or default
    con.execute(
        "INSERT INTO accounts(id,number,bank,availability,status,currency,type,in_budget,tax,website,mode)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        (d["id"], d.get("number"), d.get("bank"), int(d.get("availability") or 0), "Open",
         d.get("currency") or calc.master_currency(con), d.get("type") or "Courant", 1 if d.get("in_budget") else 0,
         _f(d.get("tax")) or 0.0, d.get("website"), mode))
    con.commit()


def delete_account(con: sqlite3.Connection, acc: str) -> dict:
    """Deletes an account with its transactions, deposits and yields. Returns what was deleted. ValueError for an unknown account."""
    if not con.execute("SELECT 1 FROM accounts WHERE id=?", (acc,)).fetchone():
        raise ValueError("compte inconnu")
    deleted = {}
    for table in ("transactions", "deposits", "interests"):
        deleted[table] = con.execute(f"DELETE FROM {table} WHERE account=?", (acc,)).rowcount
    con.execute("DELETE FROM accounts WHERE id=?", (acc,))
    con.commit()
    return deleted


def set_status(con: sqlite3.Connection, acc: str, status: str) -> None:
    """Opens or closes an account. An account can only be closed when its balance is zero, in each of its currencies for a
    multi-currency one (ValueError otherwise)."""
    if status == "Closed":
        multi = con.execute("SELECT 1 FROM accounts WHERE id=? AND mode='multi'", (acc,)).fetchone()
        left = [b for b in calc.currency_balances(con, acc) if abs(b["balance"]) >= 0.005] if multi else []
        if left:
            balances = " ; ".join(f"{b['balance']:.2f} {b['currency']}" for b in left)
            raise ValueError(f"Impossible de clôturer {acc} : ses soldes ne sont pas nuls ({balances})".replace(".", ","))
        last = con.execute("SELECT t.balance_main, t.native_balance, a.currency FROM transactions t JOIN accounts a ON a.id=t.account "
                           "WHERE t.account=? AND t.date<=? ORDER BY t.date DESC, t.id DESC LIMIT 1", (acc, calc.today_iso())).fetchone()
        if last and any(abs(v) >= 0.005 for v in (last["balance_main"] or 0, last["native_balance"] or 0)):
            balance = (last["native_balance"] if last["native_balance"] else last["balance_main"]) or 0
            raise ValueError(f"Impossible de clôturer {acc} : son solde n'est pas nul ({balance:.2f} {last['currency']})".replace(".", ","))
    con.execute("UPDATE accounts SET status=? WHERE id=?", (status, acc))
    con.commit()


def add_fx(con, cur, date, rate):
    con.execute("INSERT OR REPLACE INTO fx_rates VALUES(?,?,?)", (cur, date, float(rate)))
    con.commit()


def recompute_everything(con: sqlite3.Connection) -> None:
    """Recomputes, with the current exchange rates and master currency, the balances of all accounts, the deposits and the yields.
    The caller commits."""
    fx = calc.Fx(con)
    for (acc,) in con.execute("SELECT id FROM accounts").fetchall():
        calc.recompute_account(con, acc, fx)
    for d in con.execute("SELECT d.id,d.date,d.native_amount,a.currency FROM deposits d JOIN accounts a ON a.id=d.account").fetchall():
        if d["native_amount"] is not None:
            con.execute("UPDATE deposits SET amount_main=? WHERE id=?", (d["native_amount"] / fx.rate(d["currency"], d["date"]), d["id"]))
    interest.recalc_all(con, force=True)


THOUSANDS_FORBIDDEN = "<>&\"+-"   # markup characters and the signs of a number (the apostrophe is fine: 1'234'567.89)


def set_number_format(con: sqlite3.Connection, decimal: str, thousands: str) -> None:
    """Chooses the decimal separator ("." or ",") and the thousands separator (empty, or any single character that is not a digit,
    a sign, a markup character, a control character or the decimal separator). ValueError otherwise, nothing changes."""
    if decimal not in (".", ","):
        raise ValueError("Le séparateur décimal doit être le point ou la virgule")
    if not isinstance(thousands, str) or len(thousands) > 1:
        raise ValueError("Le séparateur des milliers doit être vide ou un seul caractère")
    if thousands:
        category = unicodedata.category(thousands)
        if thousands.isdigit() or thousands in THOUSANDS_FORBIDDEN or category[0] == "C" or category in ("Zl", "Zp"):
            raise ValueError(f"Caractère interdit comme séparateur des milliers : {thousands!r}")
        if thousands == decimal:
            raise ValueError("Les séparateurs décimal et des milliers doivent être différents")
    con.execute("INSERT OR REPLACE INTO params VALUES('decimal_separator',?)", (decimal,))
    con.execute("INSERT OR REPLACE INTO params VALUES('thousands_separator',?)", (thousands,))
    con.commit()


def set_ticker(con: sqlite3.Connection, acc: str, ticker: str | None) -> None:
    """Sets the ticker a share account gets its prices from (empty: none). ValueError when it is not a share account or not a ticker."""
    ticker = (ticker or "").strip().upper()
    mode = con.execute("SELECT mode FROM accounts WHERE id=?", (acc,)).fetchone()["mode"]
    if ticker and mode != "shares":
        raise ValueError("Seuls les comptes d'actions ont un symbole boursier")
    if ticker and not re.fullmatch(r"[A-Z0-9.^=-]{1,15}", ticker):
        raise ValueError(f"Symbole boursier invalide : {ticker}")
    con.execute("UPDATE accounts SET ticker=? WHERE id=?", (ticker or None, acc))
    con.commit()


def set_default_category(con: sqlite3.Connection, acc: str, category: str | None) -> None:
    """Sets the category all the transactions of an account are in (empty: each transaction keeps its own)."""
    con.execute("UPDATE accounts SET default_category=? WHERE id=?", ((category or "").strip() or None, acc))
    con.commit()


def category_usage(con: sqlite3.Connection, subcategory: str) -> int:
    """Number of transactions in a category, plus the accounts that have it as default category"""
    return (con.execute("SELECT COUNT(*) FROM transactions WHERE subcategory=?", (subcategory,)).fetchone()[0]
            + con.execute("SELECT COUNT(*) FROM accounts WHERE default_category=?", (subcategory,)).fetchone()[0])


def delete_category(con: sqlite3.Connection, subcategory: str, replacement: str | None = None) -> int:
    """Removes a category. What is in it (transactions, default category of accounts) moves to the replacement category (empty: no
    category); a category in use needs the replacement to be given explicitly (ValueError if it is None or the category itself).
    Returns the number of transactions and accounts that moved."""
    sub = (subcategory or "").strip()
    used = category_usage(con, sub)
    new = (replacement or "").strip() or None
    if used and replacement is None:
        raise ValueError("Catégorie de remplacement requise")
    if new == sub:
        raise ValueError("La catégorie de remplacement doit être différente")
    if used:
        con.execute("UPDATE transactions SET subcategory=? WHERE subcategory=?", (new, sub))
        con.execute("UPDATE accounts SET default_category=? WHERE default_category=?", (new, sub))
    con.execute("DELETE FROM categories WHERE subcategory=?", (sub,))
    con.commit()
    return used


def set_general_category(con: sqlite3.Connection, subcategory: str, category: str) -> None:
    """Maps a category (the sub-category of the transactions) to a general category; an empty general category removes the mapping."""
    sub = (subcategory or "").strip()
    if not sub:
        raise ValueError("Catégorie requise")
    cat = (category or "").strip()
    if cat:
        con.execute("INSERT OR REPLACE INTO categories VALUES(?,?)", (sub, cat))
    else:
        con.execute("DELETE FROM categories WHERE subcategory=?", (sub,))
    con.commit()


def set_master_currency(con: sqlite3.Connection, currency: str) -> None:
    """Changes the currency of the application: every amount, balance and yield expressed in it is recomputed.
    EUR, or a currency with exchange rates, is required."""
    cur = (currency or "").strip().upper()
    if len(cur) != 3 or not cur.isalpha():
        raise ValueError("devise invalide")
    try:
        # deposits imported without an amount in the currency of their account: keep it, expressed with the current master currency
        old_fx = calc.Fx(con)
        for d in con.execute("SELECT d.id,d.date,d.amount_main,a.currency FROM deposits d JOIN accounts a ON a.id=d.account "
                             "WHERE d.native_amount IS NULL AND d.amount_main IS NOT NULL").fetchall():
            con.execute("UPDATE deposits SET native_amount=? WHERE id=?", (d["amount_main"] * old_fx.rate(d["currency"], d["date"]), d["id"]))
        con.execute("INSERT OR REPLACE INTO params VALUES('master_currency',?)", (cur,))
        calc.Fx(con).per_eur(cur, calc.today_iso())  # fails when there is no exchange rate for this currency
        recompute_everything(con)
    except Exception:
        con.rollback()
        raise
    con.commit()
