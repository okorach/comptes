# Comptes

Local web app replacing `Comptes.xlsm` (macros: `D:\dev\excel-tools`). Pure Python standard library for the
server; `openpyxl` is only needed for the one-time workbook import and for `.xlsx` bank files.

## Run

```
pip install openpyxl
python -m comptes.import_xlsx "D:\Backup\GDrive\Banque\Comptes.xlsm"   # ONE TIME: creates comptes.db (deletes an existing one!)
python -m comptes.server                                                # then open http://localhost:8000
```

The database is a single SQLite file (`comptes.db`, git-ignored). Back it up like any other file.

## Android app (`android/`)

The same application as an APK: the Python server runs inside the app (Chaquopy) and the pages are shown in a WebView, which adapts to the screen
(phone or tablet). CI builds it (`.github/workflows/android.yml`): download `comptes.apk` from the artifacts of the run of the `Android` workflow,
or from the release of a `v*` tag, and install it (allow installing from this source).

- The database is a separate file (SQLite, like `comptes.db`), kept where you want in the storage of the device or on a SD card. The app asks once
  for its location (or creates a new empty database) and remembers it. As soon as the file is not found (moved, deleted), it asks again.
  The app needs the permission to access all the files, to read and write that file.
- Only the app itself can reach its server (random port, on the loopback, with a token).
- CSV exports are saved in the Downloads folder; the files to import are picked with the file picker of the device.
- The APK is signed with a debug key, which differs from one CI build to the next: to install a new build, uninstall the previous one first
  (the database, being outside of the app, is kept).
- Local build (Android SDK, JDK 17 and Gradle 8.10): `cd android && gradle assembleDebug`.

## What it does

| Workbook | App |
|---|---|
| Account sheets (flow / balance / shares accounts, multi-currency) | Account page: add / edit / delete entries, balances recomputed automatically. Entries of a flow account can be in another currency than the account: the original amount is kept next to the amount in the account currency (entered, or converted at the exchange rate of the day), and the balance is in the account currency. **Multi-currency accounts** (a box when creating the account): each entry is in its own currency, a balance is kept for each currency, and the total balance is given in the currency of the account |
| `Solde`, `Solde par compte` | Overview: net worth over time, totals by bank / availability year / type |
| `Budget`, `Stats`, `Ventilation`, `Etude` pivots, `GenBudget` | **Dépenses** page (month / quarter / year, category matrix, 12-month average, spreading over N months; whole history, the last 3 years shown by default, the sliders of the chart move the period shown; click any amount of the tables (a cell or the total of the matrix, the total of a category, the spread or raw amount of a period) to see its transactions and change their category) |
| (Excel filter on each sheet) | **Recherche** page: finds entries across all the accounts by free text (every word, accents and case ignored), account, category / sub-category, date range and amount range (absolute value, in the master currency, the account currency or the original currency). Each result links to the entry in its own account, which opens on it, highlighted; « Retour à la recherche » finds the search again |
| (desktop only) | **Responsive pages**: they adapt from a wide screen to a phone (header and menu wrap, the panes stack, form fields share the line, wide tables and charts scroll sideways inside their frame instead of the page, bigger touch targets on touchscreens) |
| (system font) | **Fonts**: Roboto for the fixed text (labels, titles, buttons, filters), Roboto Condensed for what comes from the data (numbers, dates, account names, categories, chart labels). Served by the application itself (`static/fonts`, variable fonts from Google Fonts, Apache License 2.0): no internet needed |
| `Interests` sheet + Goal Seek | **Rendements** page, analytic solver (no Excel needed). On the account page, a **chart of the yields** above the table, with one set of toggles for both: net / gross of tax, average up to today (1, 2, 3, 4, 5, 8 years, since the start) / by year (last 365 days, this year, the 5 years before), and, for an account in another currency than the application's, in the one or in the other |
| `BankImport*.bas` (BoursoBank, LCL, ING, UBS, Revolut, Yuh, generic CSV) | Import box on the account page, with preview and **duplicate detection** |
| Export / Import CSV with metadata row | `Exporter CSV` / import « generic » |
| Account creation form, exchange-rate tables | **Administration** page |
| (manual rate tables) | **Exchange rates retrieved from the internet** (ECB reference rates through frankfurter.dev, no key): one rate per week, from the oldest data of each currency, only for the weeks that have none yet. Done in the background each time the app starts (if the internet is reachable, silently skipped otherwise) and with the « Mettre à jour depuis Internet » button; balances and yields are then recomputed. Set `COMPTES_NO_FX_UPDATE=1` to never go online |
| (manual price typing) | **Share prices retrieved from the internet** (Yahoo Finance, no key): a share account (mode shares) has a configurable **ticker** (field on its account page, e.g. `HPE`, `MCRO.L`). Every **Saturday**, without any action (checked at start-up, then every 12 hours while the application runs, or with « Actualiser les cours »; the Saturdays missed while it was stopped are caught up), it gets a new entry dated that Saturday: the last closing price of the week, with the number of shares of the previous entry, so the balance is shares x price. A week that already has an entry (typed by hand, say) gets none. An account without entry starts with 0 share. **Changing the number of shares**: type an entry with the new number, at any date; it holds for the following entries until the next change you made (the entries after it that had the previous number follow). `COMPTES_NO_PRICE_UPDATE` (or `COMPTES_NO_FX_UPDATE`) disables the internet access. |
| (EUR only) | **Master currency** of the application (Administration page, EUR by default): totals, balances and yields of all accounts are computed in it, whatever the currency of each account. Changing it recomputes everything. Exchange rates stay stored as units of currency per EUR, so the master currency needs rates (EUR does not) |

## Merging accounts into a multi-currency account

Accounts in one currency each (one per currency of a bank) can become one multi-currency account, their transactions being
moved with their categories, and be reconciled with a statement of the bank (the missing lines are added):

```
python -m comptes.merge_accounts --into Bank --currency CHF --statement export.csv "Bank CHF" "Bank EUR"
```

This only tries on a temporary copy and prints the result. Stop the application and add `--apply` to change the database,
which is backed up next to itself first.

## Rules reproduced from the workbook

* Account modes: `flow` (you enter amounts), `multi` (amounts in several currencies; the Revolut and Yuh imports take them all),
  `snapshot` (you enter the balance, amount = difference),
  `shares` (quantity x price), `static` (imported EUR values, e.g. PEE Peugeot francs).
* Foreign accounts: EUR = native / rate, rate = last rate on or before the date (rates are "units per 1 EUR").
* Budget: only accounts flagged in budget; row value N > 1 spreads the amount over N months, 0 excludes the row;
  categories Salaire, Epargne, Impôts, Zero excluded by default.

## Tests (`tests/`)

* `verify_recompute.py <db>`: recomputed balances equal the workbook's (64 of 66 accounts exact; the other two
  contain one hand-typed amount each).
* `verify_interest.py <db>`: yields equal the workbook's `Interests` sheet (78 values, max diff 6e-8).
* `smoke_api.py`, `ui_render.js`: API and UI smoke tests.

## Known differences from the workbook

* Overview shows each account's latest balance (at the latest FX rate); the workbook's `Solde par compte`
  pivot sums historical EUR amounts, which differs slightly for CHF accounts.
* 4 BoursoBank Elodie rows had no date in the workbook; they are kept, dated like the previous row (2025-07-18).
* Bank importers were ported from the VBA but only unit-tested on synthetic data: try each bank with a real file.
* The Boursorama card-statement text converter (`bourso_cb.py`) was not ported.
