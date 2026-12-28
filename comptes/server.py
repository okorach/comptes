"""Local web server (standard library only).  Run:  python -m comptes.server [port]"""
import base64, contextlib, csv, io, json, os, re, sys, mimetypes, time
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs, unquote
from .db import connect, DEFAULT_DB
from . import calc, ops, budget, interest, bankimport, rates, search, shareprices

EXPORT_VALIDITY = 30 * 60   # seconds: an account is only deleted after an export of its transactions, made in the last 30 minutes
EXPORTED: dict[str, tuple[float, int, int]] = {}   # account -> (when, number of transactions, number of deposits) at its last CSV export

STATIC = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "static")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, body, ctype, code=200, extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8", code)

    def _guard(self, q):
        """With a token (the Android app), only the client that came with it is served. False: refused; else the headers to send (the cookie)."""
        token = getattr(self.server, "token", None)
        if not token:
            return {}
        if q.get("t") == token:
            return {"Set-Cookie": f"t={token}; Path=/; HttpOnly; SameSite=Strict"}
        return {} if f"t={token}" in (self.headers.get("Cookie") or "").split("; ") else False

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def _dispatch(self, method):
        u = urlparse(self.path)
        p = unquote(u.path)
        q = {k: v[0] for k, v in parse_qs(u.query, keep_blank_values=True).items()}
        cookie = self._guard(q)
        if cookie is False:
            return self.send_error(403)
        if getattr(self.server, "require_db", False) and not os.path.isfile(self.server.db_path):
            if p.startswith("/api/"):
                return self._json({"error": "db-missing"}, 503)
            return self._send(b"", "text/plain", 503)
        con = connect(self.server.db_path)
        try:
            if p.startswith("/api/"):
                try:
                    res = self.api(method, p[5:], q, con)
                except (ValueError, KeyError) as e:
                    return self._json({"error": str(e)}, 400)
                except Exception as e:  # sqlite constraint etc.
                    return self._json({"error": f"{type(e).__name__}: {e}"}, 500)
                if isinstance(res, tuple):  # raw (body, ctype, headers)
                    return self._send(res[0], res[1], 200, res[2] if len(res) > 2 else None)
                return self._json(res)
            if method != "GET":
                return self.send_error(405)
            f = os.path.normpath(os.path.join(STATIC, "index.html" if p in ("/", "") else p.lstrip("/")))
            if not f.startswith(STATIC) or not os.path.isfile(f):
                return self.send_error(404)
            with open(f, "rb") as fh:
                data = fh.read()
            self._send(data, (mimetypes.guess_type(f)[0] or "text/plain") + "; charset=utf-8", 200, cookie or None)
        finally:
            con.close()

    do_GET = lambda self: self._dispatch("GET")
    do_POST = lambda self: self._dispatch("POST")
    do_PUT = lambda self: self._dispatch("PUT")
    do_DELETE = lambda self: self._dispatch("DELETE")

    # ------------------------------------------------------------------ API
    def api(self, m, path, q, con):
        parts = path.split("/")
        if path == "accounts":
            if m == "POST":
                d = self._body(); ops.create_account(con, d); return {"ok": True}
            return calc.account_summaries(con)
        if path == "networth":
            return calc.net_worth_series(con, only_open=q.get("open") == "1")
        if path == "meta":
            return {"categories": [dict(r) for r in con.execute("SELECT * FROM categories ORDER BY category,subcategory")],
                    "types": [dict(r) for r in con.execute("SELECT * FROM account_types ORDER BY name")],
                    "currencies": [r[0] for r in con.execute("SELECT DISTINCT currency FROM fx_rates")] + ["EUR"],
                    "master_currency": calc.master_currency(con),
                    "number_format": calc.number_format(con),
                    "banks": [r[0] for r in con.execute("SELECT DISTINCT bank FROM accounts WHERE bank IS NOT NULL ORDER BY 1")]}
        if path == "categories/delete" and m == "POST":
            d = self._body(); return {"moved": ops.delete_category(con, d.get("subcategory"), d.get("replacement"))}
        if path == "categories":
            if m == "POST":
                d = self._body(); ops.set_general_category(con, d.get("subcategory"), d.get("category")); return {"ok": True}
            # every category in use or mapped, with its general category (None while it has none)
            rows = con.execute(
                "SELECT s.subcategory, c.category, (SELECT COUNT(*) FROM transactions t WHERE t.subcategory=s.subcategory) + "
                "(SELECT COUNT(*) FROM accounts a WHERE a.default_category=s.subcategory) AS used "
                "FROM (SELECT subcategory FROM categories UNION "
                "SELECT DISTINCT subcategory FROM transactions WHERE subcategory IS NOT NULL AND subcategory<>'') s "
                "LEFT JOIN categories c ON c.subcategory=s.subcategory ORDER BY s.subcategory").fetchall()
            return [dict(r) for r in rows]
        if path == "search":
            return search.run(con, q)
        if path == "spending":
            ex = tuple(x for x in q.get("exclude", ",".join(budget.DEFAULT_EXCLUDE)).split(",") if x)
            rep = budget.report(con, q.get("group", "month"), int(q.get("months", 36)), ex)
            rep["all_categories"] = budget.all_categories(con)
            return rep
        if path == "spending/transactions":
            exclude = tuple(c for c in q.get("exclude", "").split(",") if c)
            return budget.details(con, q.get("group", "month"), q["period"], q["category"], int(q.get("months", 36)),
                                  exclude=exclude, raw=q.get("raw") == "1")
        if path == "interests":
            interest.recalc_outdated(con)   # the page is always up to date: what was not computed today is computed now
            rows = con.execute(
                "SELECT i.*, a.tax, a.type, a.status, a.currency, "
                "(SELECT MAX(t.date) FROM transactions t WHERE t.account=i.account AND t.date<=date('now')) AS last_date "
                "FROM interests i JOIN accounts a ON a.id=i.account "
                "ORDER BY a.status DESC, i.account").fetchall()
            return [dict(r) for r in rows]
        if path == "interests/recalc" and m == "POST":
            d = self._body()
            if d.get("account"):
                interest.recalc(con, d["account"]); con.commit(); return {"ok": True, "n": 1}
            return {"ok": True, "n": interest.recalc_all(con, force=bool(d.get("force")))}
        if path == "number_format" and m == "POST":
            d = self._body()
            ops.set_number_format(con, d.get("decimal"), d.get("thousands")); return {"ok": True}
        if path == "master_currency" and m == "POST":
            ops.set_master_currency(con, self._body().get("currency")); return {"ok": True}
        if path == "fx/refresh" and m == "POST":
            result = rates.refresh(con)
            return {**result, "message": rates.describe(result)}
        if path == "fx":
            if m == "POST":
                d = self._body(); ops.add_fx(con, d["currency"], d["date"], d["rate"]); return {"ok": True}
            rows = con.execute("SELECT currency,date,rate FROM fx_rates WHERE currency=? ORDER BY date DESC LIMIT 60",
                               (q.get("currency", "CHF"),)).fetchall()
            return [dict(r) for r in rows]
        if parts[0] == "transaction" and len(parts) == 2:
            tid = int(parts[1])
            if m == "PUT":
                return {"ok": self.update_transaction(con, tid, self._body())}
            if m == "DELETE": return {"ok": ops.delete_transaction(con, tid)}
        if parts[0] == "transaction" and len(parts) == 3 and parts[2] == "not_duplicate" and m == "POST":
            return {"ok": ops.set_not_duplicate(con, int(parts[1]))}
        if parts[0] == "transaction" and len(parts) == 3 and parts[2] == "category" and m == "POST":
            return {"ok": ops.set_transaction_category(con, int(parts[1]), self._body().get("subcategory"))}
        if parts[0] == "deposit" and len(parts) == 2 and m == "DELETE":
            ops.delete_deposit(con, int(parts[1])); return {"ok": True}
        if parts[0] == "account" and len(parts) >= 2:
            acc = parts[1]
            a = con.execute("SELECT * FROM accounts WHERE id=?", (acc,)).fetchone()
            if not a:
                raise ValueError("compte inconnu")
            sub = parts[2] if len(parts) > 2 else ""
            if sub == "":
                if m == "DELETE":
                    return {"deleted": self.delete_account(con, acc)}
                if m == "PUT":
                    d = self._body()
                    if "status" in d: ops.set_status(con, acc, d["status"])
                    if "default_category" in d: ops.set_default_category(con, acc, d["default_category"])
                    if "ticker" in d: ops.set_ticker(con, acc, d["ticker"])
                    return {"ok": True}
                dep = con.execute("SELECT * FROM deposits WHERE account=? ORDER BY date DESC", (acc,)).fetchall()
                it = con.execute("SELECT * FROM interests WHERE account=?", (acc,)).fetchone()
                balances = calc.currency_balances(con, acc) if a["mode"] == "multi" else None
                return {"account": dict(a), "deposits": [dict(r) for r in dep], "interests": dict(it) if it else None, "balances": balances,
                        "yields": interest.yield_report(con, acc) if interest.has_interests(a["type"]) else None,
                        "import_format": bankimport.import_format(a["bank"]), "latest_export": a["bank"] in bankimport.EXPORT_FILES,
                        "import_formats": [*bankimport.BANK_FORMATS, bankimport.GENERIC_FORMAT]}
            if sub == "prices" and m == "POST":   # the prices of the ticker, now
                try:
                    added = shareprices.update_account(con, acc)
                except shareprices.PricesError as e:
                    raise ValueError(f"Cours non mis à jour : {e}") from e
                except OSError as e:
                    raise ValueError("Pas de connexion Internet : cours non mis à jour") from e
                return {"added": added}
            if sub == "transactions":
                if m == "POST":
                    d = self._body()
                    rates.ensure_for(con, acc, [d])
                    return {"id": ops.add_transaction(con, acc, d)}
                limit = int(q["limit"]) if q.get("limit") else -1   # all the transactions unless a limit is asked (-1: no limit in SQLite)
                rows = con.execute(
                    "SELECT id,date,amount_main,balance_main,native_amount,native_balance,description,subcategory,in_budget,qty,price,"
                    "fx_currency,fx_amount,fx_auto,not_duplicate,currency,account_balance "
                    "FROM transactions WHERE account=? ORDER BY date DESC, id DESC LIMIT ?",
                    (acc, limit)).fetchall()
                return [dict(r) for r in rows]
            if sub == "deposits" and m == "POST":
                d = self._body(); ops.add_deposit(con, acc, d["date"], d["amount"]); return {"ok": True}
            if sub == "import" and m == "POST":
                d = self._body()
                subs = [(r[0], r[1]) for r in con.execute("SELECT pattern,replacement FROM substitutions ORDER BY id")]
                bank = bankimport.import_format(a["bank"]) or d.get("bank") or a["bank"]   # the format follows the bank when it is known
                if d.get("latest"):   # the file exported from the web site of the bank, found in the downloads folder
                    d["filename"], content = bankimport.latest_export(bank, a, subs, d.get("name"))
                else:
                    content = base64.b64decode(d["data"])
                parsed = bankimport.parse(bank, a, d["filename"], content, subs)
                if not parsed:
                    raise ValueError(bankimport.empty_import_reason(bank, a))
                new, dup = bankimport.split_new(con, acc, parsed)
                if d.get("commit"):
                    rates.ensure_for(con, acc, new)
                    bankimport.commit_new(con, acc, new)
                return {"new": new, "duplicates": len(dup), "committed": bool(d.get("commit")), "filename": d["filename"]}
            if sub == "export.csv":
                return self.export_csv(con, a)
        raise ValueError("route inconnue: " + path)

    @staticmethod
    def update_transaction(con, tid, d):
        row = con.execute("SELECT account,currency FROM transactions WHERE id=?", (tid,)).fetchone()
        if row:
            rates.ensure_for(con, row["account"], [{"date": d.get("date"), "currency": d.get("currency") or row["currency"]}])
        return ops.update_transaction(con, tid, d)

    @staticmethod
    def _counts(con, acc):
        return (con.execute("SELECT COUNT(*) FROM transactions WHERE account=?", (acc,)).fetchone()[0],
                con.execute("SELECT COUNT(*) FROM deposits WHERE account=?", (acc,)).fetchone()[0])

    def delete_account(self, con, acc):
        """Deletes the account, only if its transactions were exported (CSV) shortly before and nothing changed since: the file can restore it"""
        exported = EXPORTED.get(acc)
        if not exported or time.time() - exported[0] > EXPORT_VALIDITY:
            raise ValueError("Exportez d'abord les écritures du compte en CSV (export de moins de 30 minutes) : il permet de le restaurer")
        if exported[1:] != self._counts(con, acc):
            raise ValueError("Le compte a changé depuis son export : exportez-le à nouveau")
        deleted = ops.delete_account(con, acc)
        EXPORTED.pop(acc, None)
        return deleted

    def export_csv(self, con, a):
        acc = a["id"]
        EXPORTED[acc] = (time.time(), *self._counts(con, acc))   # what a deletion of the account needs
        extra = ",currency" if a["mode"] == "multi" else ""
        tr = con.execute("SELECT date,native_amount,native_balance,description,subcategory,fx_currency,fx_amount,qty,price,in_budget"
                         f"{extra} FROM transactions WHERE account=? ORDER BY date,id", (acc,)).fetchall()
        dep = con.execute("SELECT date,native_amount FROM deposits WHERE account=? ORDER BY date", (acc,)).fetchall()
        buf = io.StringIO(); w = csv.writer(buf, lineterminator="\n")
        meta = [f"ExportDate={__import__('datetime').datetime.now():%Y-%m-%d %H:%M:%S}", f"AccountId={acc}",
                f"AccountNumber={a['number'] or ''}", f"Bank={a['bank'] or ''}", f"Availability={a['availability']}",
                f"Currency={a['currency']}", f"Type={a['type']}", f"TaxRate={a['tax']}", f"NbrTransactions={len(tr)}",
                f"Mode={a['mode']}", f"Status={a['status']}", f"InBudget={a['in_budget']}", f"DefaultCategory={a['default_category'] or ''}"]
        if dep: meta.append(f"NbrDeposits={len(dep)}")
        w.writerow(meta)
        # date, amount and balance in the account currency, description, subcategory, original currency and amount, number of shares, price, smoothing
        # (multi-currency accounts: amount and balance in the currency of the transaction, which is one more column)
        for r in tr: w.writerow(list(r))
        for r in dep: w.writerow([r[0], r[1]])
        name = re.sub(r"[^\w.-]+", "_", acc) + ".csv"
        return (buf.getvalue().encode("utf-8"), "text/csv; charset=utf-8",
                {"Content-Disposition": f'attachment; filename="{name}"'})


def make_server(db, port=8000, require_db=False, token=None):
    """The server of the database `db`, ready to serve (`serve_forever`), after the work done in the background at start.
    With `require_db`, a database file that is missing (moved, deleted) is an error, not a new empty database; `token` limits the access to
    the client that opens the first page with ?t=<token>. Port 0: any free port, see `server_address`."""
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    srv.db_path, srv.require_db, srv.token = db, require_db, token
    with contextlib.closing(connect(db)) as con:
        interest.recalc_outdated(con)  # yields not computed today: the account pages show them as stored
    with contextlib.closing(connect(db)) as con:
        ops.rewrite_balance_descriptions(con)   # descriptions of the balances written the former way
    rates.update_in_background(db)  # missing exchange rates, if the internet is reachable
    shareprices.update_in_background(db)  # then the weekly prices of the share accounts
    return srv


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    db = os.environ.get("COMPTES_DB", DEFAULT_DB)
    if not os.path.exists(db):
        sys.exit(f"Database not found: {db}\nRun first: python -m comptes.import_xlsx <path to Comptes.xlsm>")
    srv = make_server(db, port)
    print(f"Comptes running on http://localhost:{port}  (Ctrl+C to stop)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
