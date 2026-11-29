"""Merge of accounts in one currency each into a multi-currency account, and its reconciliation with a statement"""
import contextlib
import glob
import io
import os
import tempfile
import unittest
from unittest import mock

from helpers import UsdDatabaseCase
from comptes import calc, db, merge_accounts, ops

STATEMENT = ("DATE;ACTIVITY TYPE;ACTIVITY NAME;DEBIT;DEBIT CURRENCY;CREDIT;CREDIT CURRENCY;CARD NUMBER;LOCALITY;RECIPIENT;SENDER;FEES/COMMISSION\n"
             "02/01/2022;PAYMENT_TRANSACTION_IN;Salary as written by the bank;;;1000.00;CHF;;;;;0\n"
             "03/01/2022;CARD_TRANSACTION_OUT;Parking;-8.00;EUR;;;;;;;0\n"
             "04/01/2022;CARD_TRANSACTION_OUT;Shop;-5.00;CHF;;;;;;;0\n")


class MergeTest(UsdDatabaseCase):
    def setUp(self):
        super().setUp()
        for name, currency in (("Y CHF", "CHF"), ("Y EUR", "EUR")):
            ops.create_account(self.con, {"id": name, "bank": "Yuh", "currency": currency, "type": "Courant", "in_budget": 1})
        self.add("Y CHF", "2021-06-01", "100", "Before the statement")
        self.add("Y CHF", "2022-01-02", "1000", "My own words", subcategory="Paie", in_budget="2")
        self.add("Y EUR", "2022-01-03", "50", "Not in the statement")

    def add(self, account, date, amount, description, **more):
        ops.add_transaction(self.con, account, {"date": date, "native_amount": amount, "description": description, **more})

    def statement(self, folder):
        path = os.path.join(folder, "ACTIVITIES.CSV")
        with open(path, "w", encoding="utf-8") as f:
            f.write(STATEMENT)
        return path

    def test_the_transactions_are_moved_with_what_they_have(self):
        ids = [r[0] for r in self.con.execute("SELECT id FROM transactions ORDER BY id")]
        self.assertEqual(merge_accounts.merge(self.con, "Y", "CHF", ["Y CHF", "Y EUR"]), 3)
        rows = [dict(r) for r in self.con.execute("SELECT * FROM transactions ORDER BY id")]
        self.assertEqual([r["id"] for r in rows], ids)
        self.assertEqual({r["account"] for r in rows}, {"Y"})
        self.assertEqual([(r["currency"], r["native_balance"]) for r in rows], [("CHF", 100), ("CHF", 1100), ("EUR", 50)])
        self.assertEqual((rows[1]["subcategory"], rows[1]["in_budget"], rows[1]["description"]), ("Paie", 2, "My own words"))
        account = self.con.execute("SELECT * FROM accounts WHERE id='Y'").fetchone()
        self.assertEqual((account["mode"], account["currency"], account["bank"], account["in_budget"]), ("multi", "CHF", "Yuh", 1))
        self.assertIsNone(self.con.execute("SELECT 1 FROM accounts WHERE id LIKE 'Y %'").fetchone())

    def test_default_categories_and_deposits_follow(self):
        ops.set_default_category(self.con, "Y EUR", "Loisirs")
        ops.add_deposit(self.con, "Y EUR", "2022-01-01", "10")
        merge_accounts.merge(self.con, "Y", "CHF", ["Y CHF", "Y EUR"])
        categories = [r[0] for r in self.con.execute("SELECT subcategory FROM transactions ORDER BY id")]
        self.assertEqual(categories, [None, "Paie", "Loisirs"])
        deposit = self.con.execute("SELECT * FROM deposits").fetchone()
        self.assertEqual((deposit["account"], deposit["native_amount"], deposit["amount_main"]), ("Y", 20, 10))   # 2 CHF per EUR

    def test_what_cannot_be_merged_changes_nothing(self):
        self.add("Y EUR", "2022-01-05", "-1", "x", fx_currency="USD", fx_amount="-1")
        for into, names in (("Y", ["Nope"]), ("Y", ["Epargne"]), ("Y", ["Y EUR"]), ("Courant", ["Y CHF"]), ("Y", [])):
            with self.subTest(into=into, names=names), self.assertRaises(ValueError):
                merge_accounts.merge(self.con, into, "CHF", names)
        self.assertEqual(self.con.execute("SELECT COUNT(*) FROM accounts WHERE id IN ('Y CHF','Y EUR','Y')").fetchone()[0], 2)

    def test_reconciliation_adds_what_is_missing_and_lists_what_is_extra(self):
        merge_accounts.merge(self.con, "Y", "CHF", ["Y CHF", "Y EUR"])
        missing, extra = merge_accounts.reconcile(self.con, "Y", "a.csv", STATEMENT.encode())
        # the salary is the same although described otherwise; the line before the period is not "extra"
        self.assertEqual([(p["description"], p["currency"]) for p in missing], [("Parking", "EUR"), ("Shop", "CHF")])
        self.assertEqual([r["description"] for r in extra], ["Not in the statement"])
        balances = {b["currency"]: b["balance"] for b in calc.currency_balances(self.con, "Y")}
        self.assertEqual(balances, {"CHF": 1095, "EUR": 42})
        self.assertEqual(merge_accounts.reconcile(self.con, "Y", "a.csv", STATEMENT.encode())[0], [])
        self.assertEqual(merge_accounts.compare(self.con, "Y", []), ([], []))

    def run_main(self, *args):
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"COMPTES_DB": self.path}), contextlib.redirect_stdout(out):
            merge_accounts.main(["--into", "Y", "--currency", "chf", "Y CHF", "Y EUR", *args])
        return out.getvalue()

    def accounts(self):
        with contextlib.closing(db.connect(self.path)) as con:
            return {r[0] for r in con.execute("SELECT id FROM accounts WHERE id LIKE 'Y%'")}

    def test_the_command_only_tries_on_a_copy_unless_asked_to_apply(self):
        with tempfile.TemporaryDirectory() as folder:
            report = self.run_main("--statement", self.statement(folder))
        self.assertIn("Lignes du relevé ajoutées : 2", report)
        self.assertIn("Soldes : 1095.00 CHF ; 42.00 EUR", report)
        self.assertEqual(self.accounts(), {"Y CHF", "Y EUR"})

    def test_the_command_backs_up_the_database_before_applying(self):
        pattern = os.path.splitext(self.path)[0] + ".backup-*.db"
        try:
            self.assertIn("Sauvegarde", self.run_main("--apply"))
            self.assertEqual(self.accounts(), {"Y"})
            backups = glob.glob(pattern)
            self.assertEqual(len(backups), 1)
            with contextlib.closing(db.connect(backups[0])) as con:
                self.assertEqual(con.execute("SELECT COUNT(*) FROM accounts WHERE id LIKE 'Y %'").fetchone()[0], 2)
        finally:
            for backup in glob.glob(pattern):
                os.remove(backup)

    def test_a_missing_database_is_reported(self):
        with mock.patch.dict(os.environ, {"COMPTES_DB": self.path + ".none"}), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                merge_accounts.main(["--into", "Y", "--currency", "CHF", "Y CHF"])


if __name__ == "__main__":
    unittest.main()
