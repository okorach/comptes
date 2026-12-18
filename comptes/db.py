import sqlite3, os

DEFAULT_DB = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "comptes.db")

SCHEMA = """
CREATE TABLE IF NOT EXISTS accounts(
  id TEXT PRIMARY KEY, number TEXT, bank TEXT, availability INTEGER DEFAULT 0,
  status TEXT DEFAULT 'Open', currency TEXT DEFAULT 'EUR', type TEXT DEFAULT 'Courant',
  in_budget INTEGER DEFAULT 0, tax REAL DEFAULT 0, website TEXT,
  mode TEXT DEFAULT 'flow'  -- flow | multi (flow in several currencies) | snapshot | shares | static
);
CREATE TABLE IF NOT EXISTS account_types(name TEXT PRIMARY KEY, interest_period INTEGER, tax REAL);
CREATE TABLE IF NOT EXISTS categories(subcategory TEXT PRIMARY KEY, category TEXT);
CREATE TABLE IF NOT EXISTS substitutions(id INTEGER PRIMARY KEY, pattern TEXT, replacement TEXT);
CREATE TABLE IF NOT EXISTS fx_rates(currency TEXT, date TEXT, rate REAL, PRIMARY KEY(currency,date));
CREATE TABLE IF NOT EXISTS params(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS transactions(
  id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(id),
  date TEXT NOT NULL, amount_main REAL, balance_main REAL,  -- amounts in the master currency of the application
  native_amount REAL, native_balance REAL,  -- amounts in the currency of the account
  description TEXT, subcategory TEXT, in_budget REAL, qty REAL, price REAL,
  fx_currency TEXT, fx_amount REAL,         -- original amount, when the transaction is in a currency other than the one of the account
  fx_auto INTEGER DEFAULT 0,                -- 1: native_amount is converted from fx_amount, 0: it was entered
  not_duplicate INTEGER DEFAULT 0,          -- 1: the user said it is not a duplicate of a transaction with the same date, amount and description
  currency TEXT,                            -- multi-currency accounts: currency of native_amount and native_balance (the balance in it)
  account_balance REAL                      -- multi-currency accounts: balance of all the currencies, in the currency of the account
);
CREATE INDEX IF NOT EXISTS ix_tr_acc ON transactions(account, date);
CREATE TABLE IF NOT EXISTS deposits(
  id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(id),
  date TEXT NOT NULL, amount_main REAL, native_amount REAL
);
CREATE INDEX IF NOT EXISTS ix_dep_acc ON deposits(account, date);
CREATE TABLE IF NOT EXISTS interests(
  account TEXT PRIMARY KEY, calc_date TEXT, y1 REAL, y2 REAL, y3 REAL, y4 REAL, y5 REAL, y8 REAL, y_all REAL,
  n1 REAL, n2 REAL, n3 REAL, n4 REAL, n5 REAL, n8 REAL, n_all REAL  -- same yields in the currency of the account (without the exchange rate effect)
);
"""


NATIVE_INTEREST_COLUMNS = ("n1", "n2", "n3", "n4", "n5", "n8", "n_all")
LATER_PERIODS = ("y2", "y4")   # periods added later: the yields stored before do not have them
# Columns introduced after the first version of the database: table -> {column: definition}
ADDED_COLUMNS = {
    "accounts": {"default_category": "TEXT", "ticker": "TEXT"},   # ticker: where a share account gets its prices
    "interests": dict.fromkeys(LATER_PERIODS + NATIVE_INTEREST_COLUMNS, "REAL"),
    "transactions": {"fx_currency": "TEXT", "fx_amount": "REAL", "fx_auto": "INTEGER DEFAULT 0",
                     "not_duplicate": "INTEGER DEFAULT 0", "currency": "TEXT", "account_balance": "REAL",
                     "auto_price": "INTEGER DEFAULT 0"},   # a share price retrieved from the internet, not typed
}


# Columns renamed when the master currency of the application became configurable (they used to be in EUR): table -> {old: new}
RENAMED_COLUMNS = {
    "transactions": {"amount_eur": "amount_main", "balance_eur": "balance_main"},
    "deposits": {"amount_eur": "amount_main"},
}


def _migrate(con: sqlite3.Connection) -> None:
    """Brings a database created by an older version up to date: renamed and added columns"""
    for table, renamed in RENAMED_COLUMNS.items():
        cols = {r[1] for r in con.execute(f"PRAGMA table_info({table})")}
        for old, new in renamed.items():
            if old in cols and new not in cols:
                con.execute(f"ALTER TABLE {table} RENAME COLUMN {old} TO {new}")
    outdated = not set(LATER_PERIODS) <= {r[1] for r in con.execute("PRAGMA table_info(interests)")}
    for table, added in ADDED_COLUMNS.items():
        cols = {r[1] for r in con.execute(f"PRAGMA table_info({table})")}
        for name, definition in added.items():
            if name not in cols:
                con.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")
    if outdated:   # the yields of the open accounts have to be computed again, even those computed today
        con.execute("UPDATE interests SET calc_date=NULL WHERE account IN (SELECT id FROM accounts WHERE status='Open')")
        con.commit()


def connect(path=None):
    con = sqlite3.connect(path or DEFAULT_DB)
    con.row_factory = sqlite3.Row
    con.executescript(SCHEMA)
    _migrate(con)
    return con
