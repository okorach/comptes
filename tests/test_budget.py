import datetime as dt
import os
import unittest

from helpers import make_db
from comptes import budget, ops


class BudgetTest(unittest.TestCase):
    def setUp(self):
        self.con, self.path = make_db()
        add = lambda d, a, sub, b=None: ops.add_transaction(
            self.con, "Courant", {"date": d, "native_amount": a, "subcategory": sub, "in_budget": b})
        add("2024-01-01", "2000", "Paie")
        add("2024-01-10", "-100", "Courses")
        add("2024-01-15", "-300", "Loisirs", "3")   # spread over 3 months
        add("2024-01-20", "-50", "Courses", "0")    # excluded
        ops.add_transaction(self.con, "Epargne", {"date": "2024-01-10", "native_balance": "999"})  # not in budget

    def tearDown(self):
        self.con.close()
        os.remove(self.path)

    def test_spread_rows(self):
        rows = list(budget.spread_rows(self.con, "2024-12-31"))
        spreads = [r for r in rows if r[3] == "Loisirs"]
        self.assertEqual([r[0] for r in spreads], ["2024-01-15", "2024-02-01", "2024-03-01"])
        self.assertAlmostEqual(sum(r[4] for r in spreads), 300.0)
        self.assertAlmostEqual(sum(r[5] for r in spreads), 300.0)  # raw only on the original row
        self.assertFalse([r for r in rows if r[5] == 50.0])
        self.assertEqual(len(list(budget.spread_rows(self.con, "2024-02-15"))), 4)

    def test_default_category_of_the_account_replaces_the_one_of_its_transactions(self):
        ops.set_default_category(self.con, "Courant", "Maison")
        self.assertEqual({r[3] for r in budget.spread_rows(self.con, "2024-12-31")}, {"Maison"})
        ops.set_default_category(self.con, "Courant", None)
        self.assertIn("Paie", {r[3] for r in budget.spread_rows(self.con, "2024-12-31")})

    def test_report_groups(self):
        today = dt.date(2024, 3, 31)
        month = budget.report(self.con, "month", 3, today=today)
        by = {s["period"]: s for s in month["series"]}
        self.assertAlmostEqual(by["2024-01"]["spread"], 200.0)  # 100 + 300/3, Salaire excluded
        self.assertAlmostEqual(by["2024-02"]["spread"], 100.0)
        quarter = budget.report(self.con, "quarter", 3, today=today)
        self.assertEqual([s["period"] for s in quarter["series"]], ["2024-T1"])
        year = budget.report(self.con, "year", 3, today=today)
        self.assertEqual([s["period"] for s in year["series"]], ["2024"])
        self.assertAlmostEqual(year["series"][0]["spread"], 400.0)

    def test_report_include_everything(self):
        rep = budget.report(self.con, "year", 3, exclude=(), today=dt.date(2024, 3, 31))
        self.assertAlmostEqual(rep["series"][0]["spread"], 400.0 - 2000.0)

    def test_details_of_an_amount_of_the_matrix(self):
        today = dt.date(2024, 3, 31)
        january = budget.details(self.con, "month", "2024-01", "Divers", 3, today=today)
        self.assertEqual([(t["date"], t["amount_main"], t["counted"]) for t in january["transactions"]], [("2024-01-15", -300.0, 100.0)])
        february = budget.details(self.con, "month", "2024-02", "Divers", 3, today=today)   # the part of a spread transaction
        self.assertEqual([t["date"] for t in february["transactions"]], ["2024-01-15"])
        quarter = budget.details(self.con, "quarter", "2024-T1", "Divers", 3, today=today)  # its parts are added up
        self.assertEqual((len(quarter["transactions"]), quarter["total"]), (1, 300.0))

    def test_details_add_up_to_the_amounts_of_the_matrix(self):
        today = dt.date(2024, 3, 31)
        ops.add_transaction(self.con, "Courant", {"date": "2024-02-03", "native_amount": "-12.5"})   # no category
        for group in ("month", "quarter", "year"):
            for months in (2, 3):   # 2 months: January is out of the window, not the parts spread after it
                matrix = budget.report(self.con, group, months, exclude=(), today=today)["matrix"]
                for category, amounts in matrix.items():
                    for period, amount in amounts.items():
                        found = budget.details(self.con, group, period, category, months, today=today)
                        self.assertAlmostEqual(found["total"], amount, msg=(group, months, category, period))

    def test_details_of_a_range_of_periods_and_of_all_the_categories(self):
        today = dt.date(2024, 3, 31)
        ops.add_transaction(self.con, "Courant", {"date": "2024-02-03", "native_amount": "-12.5"})   # no category
        report = budget.report(self.con, "month", 3, today=today)
        total = lambda period, **kw: budget.details(self.con, "month", period, "*", 3, today=today, **kw)["total"]
        for row in report["series"]:   # the amounts of the table by period: the transactions of the period, but the categories left out
            self.assertAlmostEqual(total(row["period"], exclude=report["excluded"]), row["spread"], msg=row["period"])
        for category in report["categories"]:   # the total of a category over the periods shown
            found = budget.details(self.con, "month", "2024-01..2024-03", category["category"], 3, today=today)
            self.assertAlmostEqual(found["total"], category["total"], msg=category["category"])
        self.assertEqual(budget.period_bounds("2024-T2"), ("2024-04", "2024-06"))
        self.assertEqual(budget.period_bounds("2023-11..2024-T1"), ("2023-11", "2024-03"))

    def test_details_of_the_raw_amounts(self):
        today = dt.date(2024, 3, 31)
        report = budget.report(self.con, "month", 3, exclude=(), today=today)
        for row in report["series"]:
            found = budget.details(self.con, "month", row["period"], "*", 3, today=today, raw=True)
            self.assertAlmostEqual(found["total"], row["raw"], msg=row["period"])
        february = budget.details(self.con, "month", "2024-02", "*", 3, today=today, raw=True)
        self.assertEqual(february["transactions"], [])   # the parts of a spread transaction after the first have nothing raw

    def test_details_tell_when_the_account_imposes_its_category(self):
        today = dt.date(2024, 3, 31)
        plain = budget.details(self.con, "month", "2024-01", "Divers", 3, today=today)
        self.assertIsNone(plain["transactions"][0]["fixed_category"])
        ops.set_default_category(self.con, "Courant", "Loisirs")
        fixed = budget.details(self.con, "month", "2024-01", "Divers", 3, today=today)
        self.assertEqual({t["fixed_category"] for t in fixed["transactions"]}, {"Loisirs"})

    def test_zero_is_left_out_by_default(self):
        self.con.execute("INSERT INTO categories VALUES('Virement','Zero')")
        ops.add_transaction(self.con, "Courant", {"date": "2024-01-12", "native_amount": "5000", "subcategory": "Virement"})
        today = dt.date(2024, 3, 31)
        self.assertNotIn("Zero", budget.report(self.con, "year", 3, today=today)["matrix"])
        self.assertAlmostEqual(budget.report(self.con, "year", 3, today=today)["series"][0]["spread"], 400.0)
        self.assertEqual(budget.report(self.con, "year", 3, exclude=(), today=today)["matrix"]["Zero"], {"2024": -5000.0})

    def test_categories(self):
        self.assertIn("Alimentation", budget.all_categories(self.con))


if __name__ == "__main__":
    unittest.main()
