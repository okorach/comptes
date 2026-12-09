import datetime as dt
import os
import shutil
import tempfile
import time
import unittest

from helpers import make_db
from comptes import bankimport as bi, calc


class ParsingTest(unittest.TestCase):
    def test_to_date(self):
        self.assertEqual(bi.to_date("2024-03-05"), "2024-03-05")
        self.assertEqual(bi.to_date("2024-03-05 10:11:12"), "2024-03-05")
        self.assertEqual(bi.to_date("05/03/2024"), "2024-03-05")
        self.assertEqual(bi.to_date("5.3.24"), "2024-03-05")
        self.assertEqual(bi.to_date("5 mars 2024"), "2024-03-05")
        self.assertEqual(bi.to_date(dt.datetime(2024, 3, 5, 1, 2)), "2024-03-05")
        self.assertEqual(bi.to_date(dt.date(2024, 3, 5)), "2024-03-05")
        with self.assertRaises(ValueError):
            bi.to_date("not a date")

    def test_to_amount(self):
        self.assertEqual(bi.to_amount(3), 3.0)
        self.assertEqual(bi.to_amount("-12,50"), -12.5)
        self.assertEqual(bi.to_amount("1 234,56 €"), 1234.56)
        self.assertEqual(bi.to_amount("1,234.56"), 1234.56)
        self.assertEqual(bi.to_amount("1.234,56"), 1234.56)
        self.assertEqual(bi.to_amount("5-"), -5.0)
        self.assertEqual(bi.to_amount("1'000.50"), 1000.5)

    def test_simplify(self):
        desc = "PRLV SEPA ACME : FACTURE 123 DE ACME REF 1"
        self.assertEqual(bi.delete_duplicate_sepa("CARTE X"), "CARTE X")
        self.assertTrue(len(bi.delete_duplicate_sepa(desc)) < len(desc))
        self.assertEqual(bi.simplify("  PAIEMENT PAR CARTE SHOP ", [("PAIEMENT PAR CARTE ", ""), ("", "x")]), "SHOP")

    def test_decode(self):
        self.assertEqual(bi.decode("é".encode("utf-8")), "é")
        self.assertEqual(bi.decode("é".encode("latin-1")), "é")


class YuhTest(unittest.TestCase):
    def test_the_quotes_yuh_puts_around_the_descriptions_are_removed(self):
        text = ('DATE;ACTIVITY TYPE;ACTIVITY NAME;DEBIT;DEBIT CURRENCY;CREDIT;CREDIT CURRENCY;CARD NUMBER;LOCALITY;RECIPIENT;SENDER;FEES/COMMISSION\n'
                '19/10/2026;PAYMENT_TRANSACTION_IN;"""Transfert de ACME""";;;1344.00;CHF;;;;"""ACME""";0\n'
                '27/10/2026;CARD_TRANSACTION_OUT;"""Gym""";-588.00;CHF;;;;;"""Gym""";;1.5\n'
                '28/10/2026;CARD_TRANSACTION_OUT;Le "Pub";-5.00;CHF;;;;;;;0\n')
        parsed = bi.parse("Yuh", {"currency": "CHF"}, "ACTIVITIES_REPORT.CSV", text.encode(), [])
        self.assertEqual([p["description"] for p in parsed],
                         ["Transfert de ACME", "Gym (including fee of 1.5 CHF)", 'Le "Pub"'])   # quotes inside a text stay


class AccentsTest(unittest.TestCase):
    def test_accents_encoded_twice_are_repaired(self):
        for text in ("René", "HÉLÈNE à\xa0: Zoë", "Prix 5 € – l’été", "Ça va"):
            for wrong in ("latin-1", "cp1252"):
                try:
                    broken = text.encode("utf-8").decode(wrong)
                except UnicodeDecodeError:
                    continue
                self.assertEqual(bi.fix_accents(broken), text, (text, wrong))

    def test_a_correct_text_is_left_as_it_is(self):
        for text in ("René à Genève", "SÃO PAULO", "Château Â", "10 € ©", ""):
            self.assertEqual(bi.fix_accents(text), text)

    def test_the_import_repairs_the_accents_of_the_file(self):
        text = "Type,Product,Started,Completed,Description,Amount,Fee,Currency,State,Balance\nVirement,x,2024-01-02 10:00:00,,À : Valérie,-5,0,CHF,TERMINÉ,1\n"
        broken = text.encode("utf-8").decode("latin-1").encode("utf-8")
        parsed = bi.parse("Revolut", {"currency": "CHF"}, "a.csv", broken, [])
        self.assertEqual([p["description"] for p in parsed], ["Virement À : Valérie"])


class MultiCurrencyImportTest(unittest.TestCase):
    REVOLUT = ("Type,Product,Started,Completed,Description,Amount,Fee,Currency,State,Balance\n"
               "Top-up,x,2024-01-02 10:00:00,,Card,100,0,EUR,TERMINÉ,100\n"
               "Exchange,x,2024-01-03 10:00:00,,To CHF,-50,1,EUR,TERMINÉ,49\n"
               "Exchange,x,2024-01-03 10:00:00,,To CHF,47,0,CHF,TERMINÉ,47\n"
               "Payment,x,2024-01-04 10:00:00,,Taxi,-9,0,CHF,RENVOYÉ,\n")

    def parse(self, bank, account, text):
        return bi.parse(bank, account, "a.csv", text.encode(), [])

    def test_a_multi_currency_account_takes_all_the_currencies_of_a_revolut_statement(self):
        parsed = self.parse("Revolut", {"currency": "CHF", "mode": "multi"}, self.REVOLUT)
        self.assertEqual([(p["currency"], p["amount"]) for p in parsed], [("EUR", 100.0), ("EUR", -51.0), ("CHF", 47.0), ("CHF", 0.0)])

    def test_an_account_in_one_currency_only_takes_its_own(self):
        parsed = self.parse("Revolut", {"currency": "CHF", "mode": "flow"}, self.REVOLUT)
        self.assertEqual([p["amount"] for p in parsed], [47.0, 0.0])
        self.assertNotIn("currency", parsed[0])

    def test_a_yuh_exchange_gives_both_sides_to_a_multi_currency_account(self):
        text = ("DATE;ACTIVITY TYPE;ACTIVITY NAME;DEBIT;DEBIT CURRENCY;CREDIT;CREDIT CURRENCY;CARD NUMBER;LOCALITY;RECIPIENT;SENDER;FEES/COMMISSION\n"
                "19/10/2026;BANK_AUTO_ORDER_EXECUTED;Change;-100.00;CHF;105.00;EUR;;;;;1\n")
        both = self.parse("Yuh", {"currency": "CHF", "mode": "multi"}, text)
        self.assertEqual([(p["currency"], p["amount"], p["description"]) for p in both],
                         [("CHF", -100.0, "Change (including fee of 1.0 CHF)"), ("EUR", 105.0, "Change")])
        self.assertEqual([p["amount"] for p in self.parse("Yuh", {"currency": "EUR"}, text)], [105.0])


class EmptyImportTest(unittest.TestCase):
    def test_the_reason_a_file_gave_nothing_is_explained(self):
        self.assertIn("autre compte", bi.empty_import_reason("BoursoBank", {"number": "00011122233"}))
        self.assertIn("00011122233", bi.empty_import_reason("BoursoBank", {"number": "00011122233"}))
        self.assertIn("Aucune écriture", bi.empty_import_reason("ING", {"number": None}))


class DuplicateTest(unittest.TestCase):
    def setUp(self):
        self.con, self.path = make_db()

    def tearDown(self):
        self.con.close()
        os.remove(self.path)

    def test_split_and_commit(self):
        parsed = [{"date": "2024-01-01", "amount": -5.0, "description": "A", "subcategory": None},
                  {"date": "2024-01-02", "amount": -7.0, "description": "B"}]
        new, dup = bi.split_new(self.con, "Courant", parsed)
        self.assertEqual((len(new), len(dup)), (2, 0))
        bi.commit_new(self.con, "Courant", new)
        summ = {a["id"]: a for a in calc.account_summaries(self.con, "2024-12-31")}
        self.assertEqual(summ["Courant"]["balance_main"], -12.0)
        # same file again: everything is a duplicate; a repeated line counts as one more new row
        new, dup = bi.split_new(self.con, "Courant", parsed + [parsed[0]])
        self.assertEqual((len(new), len(dup)), (1, 2))


if __name__ == "__main__":
    unittest.main()


class LatestExportTest(unittest.TestCase):
    """The export file of the bank, found in the downloads folder"""
    HEAD = ';' * 11 + '\n'   # the header line is skipped

    def setUp(self):
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder)
        self.account = {"number": "00011122233", "currency": "EUR"}

    def put(self, name, number, age=0):
        path = os.path.join(self.folder, name)
        with open(path, "w", encoding="utf-8") as f:
            f.write(self.HEAD + f'2026-11-20;2026-11-20;"CARTE X";X;c;p;-4,30;;{number};"Compte";1.0;N\n')
        os.utime(path, (time.time() - age, time.time() - age))

    def find(self, name=None):
        return bi.latest_export("BoursoBank", self.account, [], name, self.folder)

    def test_the_newest_file_with_transactions_of_the_account_is_found(self):
        self.put("export-operations-old.csv", "00011122233", age=100)
        self.put("export-operations-other-account.csv", "99999", age=10)     # newer, but of another account
        self.put("export-operations-new.csv", "00011122233", age=50)
        self.put("notes.csv", "00011122233", age=0)                           # not named like an export of the bank
        name, data = self.find()
        self.assertEqual(name, "export-operations-new.csv")
        self.assertIn(b"CARTE X", data)

    def test_no_file_for_the_account(self):
        self.put("export-operations-other-account.csv", "99999")
        with self.assertRaises(ValueError):
            self.find()

    def test_a_named_file_must_look_like_an_export_of_the_bank_and_stay_in_the_folder(self):
        self.put("export-operations-a.csv", "00011122233")
        self.assertEqual(self.find("export-operations-a.csv")[0], "export-operations-a.csv")
        for name in ("../export-operations-a.csv", "notes.csv", "sub/export-operations-a.csv"):
            with self.assertRaises(ValueError):
                self.find(name)

    def test_banks_without_a_known_file_name(self):
        with self.assertRaises(ValueError):
            bi.latest_export("ING", self.account, [], None, self.folder)
