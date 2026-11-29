"""Multi-currency accounts: transactions in several currencies, a balance per currency, and the total in the currency of the account"""
import datetime as dt
import unittest
from unittest import mock

from helpers import UsdDatabaseCase
from comptes import bankimport, calc, interest, ops, rates, search


class MultiAccountTest(UsdDatabaseCase):
    def setUp(self):
        super().setUp()
        ops.create_account(self.con, {"id": "Multi", "bank": "Revolut", "currency": "CHF", "type": "Courant", "multi": True})

    def add(self, date, amount, currency=None, **more):
        return ops.add_transaction(self.con, "Multi", {"date": date, "native_amount": amount, "currency": currency, **more})

    def rows(self):
        return [dict(r) for r in self.con.execute("SELECT * FROM transactions WHERE account='Multi' ORDER BY date,id")]

    def test_a_balance_per_currency_and_their_total(self):
        self.add("2022-01-01", "1000")                 # no currency given: the one of the account
        self.add("2022-01-02", "100", "eur")
        self.add("2022-01-03", "-125", "USD")
        self.add("2022-01-04", "-200", "CHF")
        rows = self.rows()
        self.assertEqual([(r["currency"], r["native_balance"]) for r in rows], [("CHF", 1000), ("EUR", 100), ("USD", -125), ("CHF", 800)])
        # per EUR: CHF 2, USD 1.25 -> 800 CHF + 100 EUR - 125 USD = 400 + 100 - 100 EUR
        self.assertAlmostEqual(rows[-1]["balance_main"], 400.0)
        self.assertAlmostEqual(rows[-1]["account_balance"], 800.0)
        self.assertAlmostEqual(rows[1]["amount_main"], 100.0)
        self.assertAlmostEqual(rows[2]["amount_main"], -100.0)
        balances = calc.currency_balances(self.con, "Multi")
        self.assertEqual([(b["currency"], b["balance"], b["converted"]) for b in balances],
                         [("CHF", 800, 800), ("EUR", 100, 200), ("USD", -125, -200)])
        summary = next(a for a in calc.account_summaries(self.con) if a["id"] == "Multi")
        self.assertEqual((summary["balance_native"], summary["balance_main"]), (800, 400))

    def test_update_keeps_or_changes_the_currency_and_the_balances_follow(self):
        tid = self.add("2022-01-01", "100", "USD")
        ops.update_transaction(self.con, tid, {"date": "2022-01-01", "native_amount": "50"})
        self.assertEqual((self.rows()[0]["currency"], self.rows()[0]["native_balance"]), ("USD", 50))
        ops.update_transaction(self.con, tid, {"date": "2022-01-01", "native_amount": "50", "currency": "EUR"})
        self.assertEqual((self.rows()[0]["currency"], self.rows()[0]["balance_main"]), ("EUR", 50))

    def test_invalid_or_unknown_currencies_are_refused(self):
        for extra in ({"currency": "E1"}, {"currency": "JPY"}, {"fx_currency": "USD", "fx_amount": "3"}):
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                ops.add_transaction(self.con, "Multi", {"date": "2022-01-01", "native_amount": "1", **extra})
        self.assertEqual(self.rows(), [])

    def test_the_other_accounts_have_no_currency_on_their_transactions(self):
        ops.add_transaction(self.con, "Suisse", {"date": "2022-01-01", "native_amount": "5", "currency": "USD"})
        row = self.con.execute("SELECT currency,account_balance,native_balance FROM transactions WHERE account='Suisse'").fetchone()
        self.assertEqual(tuple(row), (None, None, 5))

    def test_closing_needs_every_balance_at_zero(self):
        self.add("2022-01-01", "100", "CHF")
        self.add("2022-01-02", "-50", "EUR")       # the total is zero, not the balances
        with self.assertRaisesRegex(ValueError, "100,00 CHF ; -50,00 EUR"):
            ops.set_status(self.con, "Multi", "Closed")
        self.add("2022-01-03", "-100", "CHF")
        self.add("2022-01-03", "50", "EUR")
        ops.set_status(self.con, "Multi", "Closed")

    def test_search_gives_the_currency_of_the_transaction(self):
        self.add("2022-01-01", "5", "USD", description="taxi")
        self.assertEqual(search.run(self.con, {"text": "taxi"})["rows"][0]["currency"], "USD")

    def test_yields_in_the_currency_of_the_account_use_the_total_balance(self):
        self.add("2022-01-01", "1000", "CHF")
        self.add("2022-01-02", "100", "EUR")
        ops.add_deposit(self.con, "Multi", "2022-01-01", "1000")
        with mock.patch.object(interest, "rate_for_period", return_value=0.0) as rate:
            interest.key_interests(self.con, "Multi", dt.datetime(2022, 6, 1), native=True)
        self.assertEqual([b[1] for b in rate.call_args.args[0]], [1000, 1200])

    def test_import_twice_finds_the_duplicates_per_currency(self):
        text = ("Type,Product,Started,Completed,Description,Amount,Fee,Currency,State,Balance\n"
                "Pay,x,2022-01-02 10:00:00,,Same,-5,0,EUR,TERMINÉ,1\nPay,x,2022-01-02 10:00:00,,Same,-5,0,CHF,TERMINÉ,1\n")
        account = self.con.execute("SELECT * FROM accounts WHERE id='Multi'").fetchone()
        parsed = bankimport.parse("Revolut", account, "a.csv", text.encode(), [])
        new, _ = bankimport.split_new(self.con, "Multi", parsed)
        bankimport.commit_new(self.con, "Multi", new)
        self.assertEqual([(r["currency"], r["native_balance"]) for r in self.rows()], [("EUR", -5), ("CHF", -5)])
        new, duplicates = bankimport.split_new(self.con, "Multi", parsed)
        self.assertEqual((new, len(duplicates)), ([], 2))

    def test_the_export_restores_the_currencies(self):
        text = "ExportDate=2024-01-01,NbrTransactions=2\n2022-03-01,100,100,A,,,,,,,USD\n2022-03-02,-1,-1,B,,,,,,\n"
        account = self.con.execute("SELECT * FROM accounts WHERE id='Multi'").fetchone()
        parsed = bankimport.parse("generic", account, "a.csv", text.encode(), [])
        self.assertEqual([p["currency"] for p in parsed], ["USD", "CHF"])


class MissingRatesTest(UsdDatabaseCase):
    def setUp(self):
        super().setUp()
        ops.create_account(self.con, {"id": "Multi", "currency": "CHF", "multi": True})
        self.asked = []

    def service(self, currency, start, _end):
        self.asked.append((currency, start))
        return {start.isoformat(): 11.0}

    def test_the_rates_of_a_new_currency_are_retrieved_before_it_is_used(self):
        wanted = {"SEK": "2022-02-02", "CHF": "2022-02-02", "EUR": "2022-02-02"}
        self.assertEqual(rates.ensure(self.con, wanted, dt.date(2022, 2, 20), self.service), 1)
        self.assertEqual(self.asked, [("SEK", dt.date(2022, 1, 31))])   # the others have rates already
        ops.add_transaction(self.con, "Multi", {"date": "2022-02-02", "native_amount": "110", "currency": "SEK"})
        row = self.con.execute("SELECT amount_main FROM transactions").fetchone()
        self.assertAlmostEqual(row[0], 10.0)
        self.assertIn("SEK", rates.needed_currencies(self.con))

    def test_without_the_internet_a_currency_without_rate_stays_unusable(self):
        def offline(*_):
            raise OSError("offline")
        self.assertEqual(rates.ensure(self.con, {"SEK": "2022-02-02"}, dt.date(2022, 2, 20), offline), 0)
        with self.assertRaisesRegex(ValueError, "Pas de taux de change pour SEK"):
            ops.add_transaction(self.con, "Multi", {"date": "2022-02-02", "native_amount": "1", "currency": "SEK"})

    def test_only_multi_currency_accounts_ask_for_rates(self):
        with mock.patch.object(rates, "ensure", return_value=0) as ensure:
            rates.ensure_for(self.con, "Suisse", [{"date": "2022-01-01", "currency": "SEK"}])
            rates.ensure_for(self.con, "Multi", [{"date": "2022-03-01", "currency": "sek"}, {"date": "2022-01-01", "currency": "SEK"},
                                                 {"date": "2022-02-01"}, {"date": "2022-02-01", "currency": "x"}])
        ensure.assert_called_once_with(self.con, {"SEK": "2022-01-01", "CHF": "2022-02-01"})


if __name__ == "__main__":
    unittest.main()
