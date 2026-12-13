"""Bank file parsers (ports of the BankImport*.bas macros) + duplicate detection."""
import csv, fnmatch, glob, io, os, re, datetime as dt
from collections import Counter

MONTHS = [("jan", 1), ("fév", 2), ("fev", 2), ("feb", 2), ("mar", 3), ("avr", 4), ("apr", 4), ("mai", 5), ("may", 5),
          ("juin", 6), ("jun", 6), ("juil", 7), ("jul", 7), ("aoû", 8), ("aou", 8), ("aug", 8), ("sep", 9),
          ("oct", 10), ("nov", 11), ("déc", 12), ("dec", 12)]


def to_date(s):
    if isinstance(s, (dt.datetime, dt.date)):
        return (s.date() if isinstance(s, dt.datetime) else s).isoformat()
    s = str(s).strip()
    s = s.split(" ")[0] if re.match(r"^\d{4}-\d\d-\d\d[ T]", s) else s
    m = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})", s)
    if m:
        return dt.date(int(m[1]), int(m[2]), int(m[3])).isoformat()
    m = re.match(r"^(\d{1,2})[/.](\d{1,2})[/.](\d{2,4})$", s)
    if m:
        y = int(m[3]); y += 2000 if y < 100 else 0
        return dt.date(y, int(m[2]), int(m[1])).isoformat()
    m = re.match(r"^(\d{1,2}) (\w+)\.? (\d{4})$", s)
    if m:
        low = m[2].lower()
        for k, v in MONTHS:
            if low.startswith(k):
                return dt.date(int(m[3]), v, int(m[1])).isoformat()
    raise ValueError(f"unrecognised date: {s!r}")


def to_amount(x):
    if isinstance(x, (int, float)):
        return float(x)
    s = str(x).strip().replace(" ", "").replace(" ", "").replace("'", "").replace("€", "").replace("−", "-")
    if s.endswith("-"):
        s = "-" + s[:-1]
    if "," in s and "." in s:
        s = s.replace(",", "") if s.rfind(".") > s.rfind(",") else s.replace(".", "").replace(",", ".")
    else:
        s = s.replace(",", ".")
    return float(s)


# ------------------------------------------------------------- description cleanup
def delete_duplicate_sepa(desc):
    idstr = "PRLV SEPA "
    if desc.startswith(idstr):
        i = desc.find(":")
        if i > 0:
            emitter = desc[len(idstr): i - 1]
            j = desc.find(" DE " + emitter)
            if j > 0:
                return desc[:j]
    return desc


def unquote(s):
    """Text without the double quotes around it: Yuh puts quotes in the text itself, on top of the ones of the CSV format"""
    s = s.strip()
    if len(s) >= 2 and s.startswith('"') and s.endswith('"'):
        return s[1:-1].strip()
    return s


def simplify(desc, subs):
    s = delete_duplicate_sepa(str(desc).strip())
    for pat, rep in subs:
        if pat:
            s = s.replace(pat, rep or "", 1)
    return s


# ------------------------------------------------------------- file -> rows
def _byte_chars(low, high):
    """The characters a byte of this range becomes when read as Latin-1 or as Windows-1252"""
    raw = bytes(range(low, high + 1))
    return "".join(sorted(set(raw.decode("latin-1") + raw.decode("cp1252", errors="ignore"))))


# an accented letter (or any non ASCII character) whose UTF-8 bytes were read one by one: a first byte then the following ones
_NEXT = "[" + re.escape(_byte_chars(0x80, 0xBF)) + "]"
MOJIBAKE = re.compile(f"[Â-ß]{_NEXT}|[à-ï]{_NEXT}{{2}}|[ð-ô]{_NEXT}{{3}}")


def _byte(char):
    return char.encode("latin-1") if ord(char) < 256 else char.encode("cp1252")


def _repaired(match):
    try:
        return b"".join(_byte(c) for c in match[0]).decode("utf-8")
    except UnicodeError:
        return match[0]   # it was not that after all


def fix_accents(text):
    """Text with its accents back when an export encoded it twice ("RenÃ©" -> "René"); a correct text is left as it is"""
    return MOJIBAKE.sub(_repaired, text)


def decode(b):
    for enc in ("utf-8-sig", "cp1252"):
        try:
            return b.decode(enc)
        except UnicodeDecodeError:
            pass
    return b.decode("latin-1")


def rows_from_upload(filename, data):
    if filename.lower().endswith((".xlsx", ".xlsm")):
        import openpyxl
        wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        return [["" if v is None else v for v in r] for r in wb.worksheets[0].iter_rows(values_only=True)]
    if filename.lower().endswith(".xls"):
        raise ValueError("Format .xls non supporté : enregistrez le fichier en .xlsx ou .csv")
    text = fix_accents(decode(data))
    first = text.splitlines()[0] if text.splitlines() else ""
    delim = ";" if first.count(";") >= first.count(",") else ","
    return list(csv.reader(io.StringIO(text), delimiter=delim))


def _g(r, i):
    return r[i] if i < len(r) and r[i] is not None else ""


BANK_FORMATS = ("BoursoBank", "ING", "LCL", "UBS", "Revolut", "Yuh")   # the banks whose export file we can read
GENERIC_FORMAT = "generic"                                                # the export of this application


def import_format(bank: str | None) -> str | None:
    """Format of the file to import for an account of this bank: the bank itself when we can read its export, else None
    (the user then has to choose the format)"""
    return bank if bank in BANK_FORMATS else None


EXPORT_FILES = {"BoursoBank": "export-operations-*.csv"}   # the names the banks give to the files they export (the ones we can find alone)


def downloads_folder() -> str:
    """Where the browser puts the downloaded files (COMPTES_DOWNLOADS to change it)"""
    return os.environ.get("COMPTES_DOWNLOADS") or os.path.join(os.path.expanduser("~"), "Downloads")


def latest_export(bank, account, subs, name=None, folder=None, scanned=10):
    """(file name, content) of the export of the bank to import: the file called `name` if given, else the newest one of the downloads
    folder that has transactions of this account (the exports of the accounts of a bank are named alike). ValueError when there is none."""
    pattern = EXPORT_FILES.get(bank)
    if not pattern:
        raise ValueError("Pas de recherche automatique de l'export pour cette banque")
    folder = folder or downloads_folder()
    if name:
        if os.path.basename(name) != name or not fnmatch.fnmatch(name, pattern):
            raise ValueError("Nom de fichier d'export invalide")
        with open(os.path.join(folder, name), "rb") as f:
            return name, f.read()
    newest = sorted(glob.glob(os.path.join(folder, pattern)), key=os.path.getmtime, reverse=True)[:scanned]
    for path in newest:
        with open(path, "rb") as f:
            data = f.read()
        if parse(bank, account, os.path.basename(path), data, subs):
            return os.path.basename(path), data
    raise ValueError(f"Aucun export {bank} de ce compte trouvé dans {folder}")


REVERTED_STATES = ("REVERTED", "RENVOY")   # Revolut: the transaction was given back (English and French exports)


def _revolut(rows, add, cur, multi, subs):
    """A Revolut statement has all the currencies: an account in one currency only takes its own"""
    for r in rows[1:]:
        tcur = str(_g(r, 7)).strip().upper() or cur
        if tcur != cur and not multi:
            continue
        try:
            d = to_date(str(_g(r, 2)).split(" ")[0]); amt = to_amount(_g(r, 5))
        except ValueError:
            continue
        desc, comment = str(_g(r, 0)).strip(), str(_g(r, 4)).strip()
        if str(_g(r, 8)).strip().startswith(REVERTED_STATES):
            comment += f" REVERTED: Original amount {amt}"
            amt = 0.0
        else:
            fee = to_amount(_g(r, 6)) if str(_g(r, 6)).strip() else 0.0
            if fee:
                amt -= fee
                comment += f" (including fee of {fee} {tcur})"
        add(d, amt, simplify(f"{desc} {comment}".strip(), subs), tcur)


def _yuh(rows, add, cur, multi, subs):
    """A Yuh export has all the currencies; an exchange has a debit in one and a credit in another one, on the same line"""
    for r in rows[1:]:
        if str(_g(r, 1)) == "REWARD_RECEIVED":
            continue
        sides = [(str(_g(r, k)).strip(), str(_g(r, k + 1)).strip()) for k in (3, 5)]   # debit, then credit: (amount, currency)
        fee = str(_g(r, 11)).strip()
        for value, tcur in [(v, c) for v, c in sides if v and (multi or c == cur)]:
            try:
                d = to_date(_g(r, 0)); amt = to_amount(value)
            except ValueError:
                continue
            desc = unquote(str(_g(r, 2)))
            if fee and abs(to_amount(fee)) != 0:
                desc += f" (including fee of {abs(to_amount(fee))} {tcur})"
                fee = ""   # once per line
            add(d, amt, simplify(desc, subs), tcur)


def parse(bank, account, filename, data, subs):
    """account: sqlite Row. Returns list of {date, amount, description}, and the currency for a multi-currency account."""
    rows = rows_from_upload(filename, data)
    out = []
    cur = account["currency"]
    multi = dict(account).get("mode") == "multi"
    if bank == "generic":
        return parse_generic(rows, cur if multi else None)

    def add(date, amount, desc, currency=None):
        entry = {"date": date, "amount": round(float(amount), 6), "description": desc}
        if multi:
            entry["currency"] = currency or cur
        out.append(entry)

    if bank == "BoursoBank":
        acc = str(account["number"] or "").strip()
        norm = lambda s: str(s).strip().lstrip("0")
        for r in rows[1:]:
            tag = str(_g(r, 8)).strip()
            try:
                if norm(tag) == norm(acc):
                    add(to_date(_g(r, 1)), to_amount(_g(r, 6)), simplify(_g(r, 2), subs))
                elif tag == "Relevé différé Carte " + acc:
                    add(to_date(_g(r, 1)), -to_amount(_g(r, 6)), simplify(_g(r, 2), subs))
            except ValueError:
                continue
    elif bank == "ING":
        for r in rows:
            try:
                add(to_date(_g(r, 0)), to_amount(_g(r, 3)), simplify(_g(r, 1), subs))
            except ValueError:
                continue
    elif bank == "LCL":
        for r in rows:
            try:
                d = to_date(_g(r, 0)); amt = to_amount(_g(r, 1))
            except ValueError:
                continue
            typ = str(_g(r, 2))
            if re.fullmatch(r"Ch.que", typ):
                desc = "Cheque " + simplify(_g(r, 3), subs)
            elif typ == "Virement":
                desc = "Virement " + simplify(_g(r, 4), subs)
            else:
                desc = simplify(f"{typ} {_g(r, 4)} {_g(r, 5)}", subs)
            add(d, amt, desc)
    elif bank == "UBS":
        for r in rows[1:]:
            try:
                d = to_date(_g(r, 11))
            except ValueError:
                continue
            if str(_g(r, 12)) == "Solde prix prestations":
                amt = 0.0
            elif str(_g(r, 17)).strip():
                amt = to_amount(_g(r, 17))
            elif str(_g(r, 18)).strip():
                amt = -to_amount(_g(r, 18))
            elif str(_g(r, 19)).strip():
                amt = to_amount(_g(r, 19))
            else:
                amt = 0.0
            add(d, amt, simplify(f"{_g(r, 12)} {_g(r, 13)} {_g(r, 14)}", subs))
    elif bank == "Revolut":
        _revolut(rows, add, cur, multi, subs)
    elif bank == "Yuh":
        _yuh(rows, add, cur, multi, subs)
    else:
        raise ValueError(f"Format d'import non reconnu pour la banque « {bank} »")
    return out


def parse_generic(rows, currency=None):
    """The export of this application. currency: the one of a multi-currency account (None for the others), for the lines without one."""
    meta = {}
    for c in rows[0]:
        if c and "=" in str(c):
            k, v = str(c).split("=", 1); meta[k] = v
    n = int(meta.get("NbrTransactions", len(rows) - 1))
    out = []
    for r in rows[1:1 + n]:
        p = {"date": to_date(_g(r, 0)), "amount": to_amount(_g(r, 1)), "description": str(_g(r, 3)), "subcategory": str(_g(r, 4)) or None}
        # original currency and amount: columns of the export for the transactions in a currency other than the one of the account
        if str(_g(r, 5)).strip() and str(_g(r, 6)).strip():
            p["fx_currency"], p["fx_amount"] = str(_g(r, 5)).strip().upper(), to_amount(_g(r, 6))
        if currency:
            p["currency"] = str(_g(r, 10)).strip().upper() or currency
        out.append(p)
    return out


def empty_import_reason(bank, account):
    """Why a file gave no line for the account"""
    if bank == "BoursoBank":   # one file per account: the lines are recognised by the account number
        return f"Le fichier exporté concerne un autre compte que le compte courant (aucune écriture du compte n° {account['number'] or '?'})"
    return "Aucune écriture reconnue dans ce fichier : vérifiez qu'il s'agit bien de l'export de ce compte"


def split_new(con, account_id, parsed):
    # (descriptions imported before the accents were repaired still match)
    existing = Counter((r[0], round(r[1] or 0.0, 2), fix_accents(r[2] or ""), r[3]) for r in con.execute(
        "SELECT date,native_amount,description,currency FROM transactions WHERE account=?", (account_id,)))
    new, dup = [], []
    for p in parsed:
        key = (p["date"], round(p["amount"], 2), p["description"] or "", p.get("currency"))
        if existing[key] > 0:
            existing[key] -= 1; dup.append(p)
        else:
            new.append(p)
    return new, dup


def commit_new(con, account_id, new):
    for p in new:
        con.execute("INSERT INTO transactions(account,date,native_amount,description,subcategory,fx_currency,fx_amount,currency) "
                    "VALUES(?,?,?,?,?,?,?,?)", (account_id, p["date"], p["amount"], p["description"], p.get("subcategory"),
                                                p.get("fx_currency"), p.get("fx_amount"), p.get("currency")))
    from . import calc
    calc.recompute_account(con, account_id)
    con.commit()
