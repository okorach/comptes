"""Merges accounts in one currency each into a multi-currency account, and reconciles it with a bank statement.

    python -m comptes.merge_accounts --into NAME --currency CHF [--statement FILE] "First account" "Second account" [--apply]

The transactions are moved (with their categories), not imported again. With a statement, the lines it has and the account
lacks are added; the lines of the account that are not in it are only listed. Without --apply everything is done on a
temporary copy of the database, to see the result; with --apply the database is backed up next to itself, then changed
(stop the application first). The database is the one of COMPTES_DB, else the one of the application.
"""
import argparse
import contextlib
import datetime as dt
import os
import sqlite3
import tempfile
from collections import Counter

from . import bankimport, calc, interest, ops, rates
from .db import connect, DEFAULT_DB


def _sources(con: sqlite3.Connection, names: list[str]) -> list[sqlite3.Row]:
    """The accounts to merge, ValueError for one that cannot be"""
    out = []
    for name in dict.fromkeys(names):
        a = con.execute("SELECT * FROM accounts WHERE id=?", (name,)).fetchone()
        if not a:
            raise ValueError(f"Compte inconnu : {name}")
        if a["mode"] != "flow":
            raise ValueError(f"Seuls les comptes dont on saisit les montants peuvent être fusionnés : {name}")
        if con.execute("SELECT 1 FROM transactions WHERE account=? AND fx_currency IS NOT NULL", (name,)).fetchone():
            raise ValueError(f"{name} a des écritures avec un montant d'origine dans une autre devise : fusion impossible")
        out.append(a)
    if not out:
        raise ValueError("Aucun compte à fusionner")
    return out


def merge(con: sqlite3.Connection, into: str, currency: str, names: list[str]) -> int:
    """Creates the multi-currency account `into` (its total in `currency`) with the transactions and deposits of the accounts,
    which are removed. Its other attributes are the ones of the first account. Returns the number of transactions moved."""
    sources = _sources(con, names)
    if con.execute("SELECT 1 FROM accounts WHERE id=?", (into,)).fetchone():
        raise ValueError(f"Le compte {into} existe déjà")
    first = sources[0]
    columns = ("number", "bank", "type", "in_budget", "tax", "website", "availability")
    ops.create_account(con, {**{c: first[c] for c in columns}, "id": into, "currency": currency, "multi": True})
    fx = calc.Fx(con)
    moved = 0
    for a in sources:
        if a["default_category"]:   # it applied to all the transactions of this account only: they keep it as their own
            con.execute("UPDATE transactions SET subcategory=? WHERE account=?", (a["default_category"], a["id"]))
        moved += con.execute("UPDATE transactions SET account=?, currency=? WHERE account=?", (into, a["currency"], a["id"])).rowcount
        # the deposits are in the currency of the account: converted into the one of the new account
        for d in con.execute("SELECT id,date,amount_main FROM deposits WHERE account=?", (a["id"],)).fetchall():
            con.execute("UPDATE deposits SET account=?, native_amount=? WHERE id=?",
                        (into, d["amount_main"] * fx.rate(currency, d["date"]), d["id"]))
        ops.delete_account(con, a["id"])
    calc.recompute_account(con, into)
    if interest.has_interests(first["type"]):
        interest.recalc(con, into)
    con.commit()
    return moved


def compare(con: sqlite3.Connection, account: str, parsed: list[dict]) -> tuple[list[dict], list[dict]]:
    """(lines of the statement the account lacks, transactions of the account the statement lacks over the period it covers).
    Lines are the same when they have the same date, currency and amount: descriptions may have been rewritten."""
    key = lambda date, currency, amount: (date[:10], currency, round(amount or 0.0, 2))
    if not parsed:
        return [], []
    start, end = min(p["date"] for p in parsed), max(p["date"] for p in parsed)
    rows = [dict(r) for r in con.execute("SELECT date,currency,native_amount,description FROM transactions WHERE account=? ORDER BY date,id",
                                         (account,))]
    known = Counter(key(r["date"], r["currency"], r["native_amount"]) for r in rows)
    missing = []
    for p in parsed:
        k = key(p["date"], p.get("currency"), p["amount"])
        if known[k] > 0:
            known[k] -= 1
        else:
            missing.append(p)
    extra = []
    for r in reversed(rows):
        k = key(r["date"], r["currency"], r["native_amount"])
        if known[k] > 0 and start <= r["date"][:10] <= end:
            known[k] -= 1
            extra.append(r)
    return missing, extra[::-1]


def reconcile(con: sqlite3.Connection, account: str, filename: str, data: bytes) -> tuple[list[dict], list[dict]]:
    """Adds to a multi-currency account the lines of a statement of its bank that it lacks. Returns what `compare` found."""
    a = con.execute("SELECT * FROM accounts WHERE id=?", (account,)).fetchone()
    subs = [(r[0], r[1]) for r in con.execute("SELECT pattern,replacement FROM substitutions ORDER BY id")]
    parsed = bankimport.parse(bankimport.import_format(a["bank"]) or "generic", a, filename, data, subs)
    missing, extra = compare(con, account, parsed)
    rates.ensure_for(con, account, missing)
    bankimport.commit_new(con, account, missing)
    return missing, extra


def _line(date: str, currency: str, amount: float, description: str) -> str:
    return f"  {date[:10]} {currency} {amount:>12.2f}  {description or ''}"


def run(con: sqlite3.Connection, into: str, currency: str, names: list[str], statement: str | None) -> list[str]:
    """Merges and reconciles; returns the report"""
    out = [f"{merge(con, into, currency, names)} écritures déplacées de {', '.join(names)} vers {into}"]
    if statement:
        with open(statement, "rb") as f:
            missing, extra = reconcile(con, into, os.path.basename(statement), f.read())
        out.append(f"Lignes du relevé ajoutées : {len(missing)}")
        out += [_line(p["date"], p["currency"], p["amount"], p["description"]) for p in missing]
        out.append(f"Écritures absentes du relevé sur sa période (conservées) : {len(extra)}")
        out += [_line(r["date"], r["currency"], r["native_amount"], r["description"]) for r in extra]
    balances = calc.currency_balances(con, into)
    out.append("Soldes : " + " ; ".join(f"{b['balance']:.2f} {b['currency']}" for b in balances))
    out.append(f"Total : {sum(b['converted'] for b in balances):.2f} {currency}")
    return out


def _copy(source: str, target: str) -> None:
    """Consistent copy of a database"""
    with contextlib.closing(sqlite3.connect(source)) as src, contextlib.closing(sqlite3.connect(target)) as dst:
        src.backup(dst)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="python -m comptes.merge_accounts", description=__doc__.split("\n", 1)[0])
    parser.add_argument("accounts", nargs="+", help="accounts to merge")
    parser.add_argument("--into", required=True, help="name of the multi-currency account to create")
    parser.add_argument("--currency", required=True, help="currency of its total balance")
    parser.add_argument("--statement", help="statement of the bank to reconcile it with")
    parser.add_argument("--apply", action="store_true", help="change the database (else: a temporary copy of it)")
    args = parser.parse_args(argv)
    db = os.environ.get("COMPTES_DB", DEFAULT_DB)
    if not os.path.isfile(db):
        parser.error(f"database not found: {db}")
    with tempfile.TemporaryDirectory() as folder:
        if args.apply:
            backup = f"{os.path.splitext(db)[0]}.backup-{dt.datetime.now():%Y-%m-%d-%H%M%S}.db"
            _copy(db, backup)
            print(f"Sauvegarde : {backup}")
            target = db
        else:
            target = os.path.join(folder, "copy.db")
            _copy(db, target)
            print("Essai sur une copie : la base n'est pas modifiée (--apply pour l'appliquer)")
        with contextlib.closing(connect(target)) as con:
            print("\n".join(run(con, args.into, args.currency.upper(), args.accounts, args.statement)))


if __name__ == "__main__":
    main()
