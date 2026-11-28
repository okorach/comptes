"""The category given to a transaction directly in the table"""
import os
import unittest

from helpers import make_db
from comptes import ops


class InlineCategoryTest(unittest.TestCase):
    def setUp(self):
        self.con, self.path = make_db()
        ops.set_general_category(self.con, "Courses", "Vie courante")
        ops.add_transaction(self.con, "Suisse", {"date": "2024-01-01", "native_amount": "-10", "description": "Coop"})
        self.tid = self.con.execute("SELECT MAX(id) FROM transactions").fetchone()[0]

    def tearDown(self):
        self.con.close()
        os.remove(self.path)

    def row(self):
        return dict(self.con.execute("SELECT * FROM transactions WHERE id=?", (self.tid,)).fetchone())

    def test_only_the_category_changes(self):
        before = self.row()
        self.assertTrue(ops.set_transaction_category(self.con, self.tid, " Courses "))
        self.assertEqual(self.row(), {**before, "subcategory": "Courses"})

    def test_a_category_used_by_transactions_is_known_even_without_a_general_category(self):
        self.con.execute("UPDATE transactions SET subcategory='Divers' WHERE id=?", (self.tid,))
        ops.add_transaction(self.con, "Suisse", {"date": "2024-01-02", "native_amount": "-1"})
        other = self.con.execute("SELECT MAX(id) FROM transactions").fetchone()[0]
        self.assertTrue(ops.set_transaction_category(self.con, other, "Divers"))

    def test_an_unknown_or_empty_category_is_refused(self):
        for name in ("Inconnue", "", None):
            with self.assertRaises(ValueError):
                ops.set_transaction_category(self.con, self.tid, name)
        self.assertIsNone(self.row()["subcategory"])

    def test_a_transaction_that_does_not_exist(self):
        self.assertFalse(ops.set_transaction_category(self.con, 999999, "Courses"))


if __name__ == "__main__":
    unittest.main()
