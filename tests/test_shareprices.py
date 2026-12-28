"""Share prices retrieved weekly from the internet, and the number of shares that holds until it changes"""
import datetime as dt
import json
import os
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock

from helpers import UsdDatabaseCase
from comptes import ops, server, shareprices

# 2026-12-07 is a Monday
SERIES = {"2026-12-07": 40.0, "2026-12-08": 41.0, "2026-12-11": 42.5, "2026-12-14": 43.0, "2026-12-18": 44.0}


def fetch_of(series, currency="USD"):
    return lambda ticker, start, end: (currency, {d: p for d, p in series.items() if start.isoformat() <= d <= end.isoformat()})


class ParseTest(unittest.TestCase):
    def chart(self, currency, closes, offset=0):
        stamps = [1765152000 + 86400 * i for i in range(len(closes))]   # 2025-12-08 00:00 UTC and the days after
        return {"chart": {"result": [{"meta": {"currency": currency, "gmtoffset": offset}, "timestamp": stamps,
                                      "indicators": {"quote": [{"close": closes}]}}], "error": None}}

    def test_prices_by_date(self):
        self.assertEqual(shareprices.parse_chart(self.chart("USD", [10.0, None, 12.345678])),
                         ("USD", {"2025-12-08": 10.0, "2025-12-10": 12.3457}))

    def test_prices_in_pence_are_in_pounds(self):
        self.assertEqual(shareprices.parse_chart(self.chart("GBp", [250.0])), ("GBP", {"2025-12-08": 2.5}))

    def test_the_date_is_the_one_of_the_exchange(self):
        self.assertEqual(shareprices.parse_chart(self.chart("USD", [1.0], offset=-18000))[1], {"2025-12-07": 1.0})

    def test_errors_of_the_service(self):
        for data in ({"chart": {"error": {"description": "No data found"}, "result": None}}, {"chart": {"result": []}}, self.chart("USD", [None])):
            with self.assertRaises(shareprices.PricesError):
                shareprices.parse_chart(data)

    def test_a_ticker_is_checked_before_asking_the_service(self):
        with self.assertRaises(shareprices.PricesError):
            shareprices.fetch_prices("A B/../x", dt.date(2026, 1, 1), dt.date(2026, 1, 2))


class WeeklyPricesTest(UsdDatabaseCase):
    def setUp(self):
        super().setUp()
        self.con.execute("INSERT INTO accounts(id,bank,currency,type,mode,ticker) VALUES('HPE','B','USD','Actions','shares','HPE')")
        self.con.commit()
        ops.add_transaction(self.con, "HPE", {"date": "2026-11-27", "qty": "100", "price": "38"})

    def entries(self):
        return [(r["date"], r["qty"], r["price"], r["auto_price"], r["native_balance"])
                for r in self.con.execute("SELECT * FROM transactions WHERE account='HPE' ORDER BY date,id")]

    def update(self, today=dt.date(2026, 12, 18), **kwargs):
        return shareprices.update_account(self.con, "HPE", today, fetch_of(SERIES, **kwargs))

    def test_a_new_entry_every_saturday_with_the_last_price_and_the_number_of_shares(self):
        self.assertEqual(self.update(), 1)   # Friday 2026-12-18: the Saturday of the week is not here yet
        self.assertEqual(self.entries(), [("2026-11-27", 100, 38, 0, 3800), ("2026-12-12", 100, 42.5, 1, 4250)])
        self.assertEqual(self.update(), 0)   # nothing new
        self.assertEqual(self.update(today=dt.date(2026, 12, 19)), 1)   # Saturday
        self.assertEqual(self.entries()[-1], ("2026-12-19", 100, 44.0, 1, 4400))
        row = self.con.execute("SELECT description,subcategory FROM transactions WHERE date='2026-12-19'").fetchone()
        self.assertEqual((row["subcategory"], row["description"][:13]), ("Epargne", "100 shares @ "))

    def test_the_saturdays_missed_are_caught_up(self):
        self.update(today=dt.date(2026, 12, 20))
        self.assertEqual([e[0] for e in self.entries()], ["2026-11-27", "2026-12-12", "2026-12-19"])

    def test_a_week_with_an_entry_made_by_hand_is_left_alone(self):
        ops.add_transaction(self.con, "HPE", {"date": "2026-12-09", "price": "41.1"})
        self.update(today=dt.date(2026, 12, 19))
        self.assertEqual([(e[0], e[2], e[3]) for e in self.entries()], [("2026-11-27", 38, 0), ("2026-12-09", 41.1, 0), ("2026-12-19", 44.0, 1)])

    def test_a_week_when_the_market_was_closed_gets_nothing(self):
        series = {"2026-12-07": 40.0}
        self.assertEqual(shareprices.update_account(self.con, "HPE", dt.date(2026, 12, 19), fetch_of(series)), 1)   # 12-12 only
        self.assertEqual([e[0] for e in self.entries()], ["2026-11-27", "2026-12-12"])

    def test_editing_an_automatic_entry_makes_it_the_users_own(self):
        self.update()
        tid = self.con.execute("SELECT id FROM transactions WHERE date='2026-12-12'").fetchone()[0]
        ops.update_transaction(self.con, tid, {"date": "2026-12-12", "qty": "100", "price": "43"})
        self.assertEqual(self.entries()[1][2:4], (43, 0))

    def test_what_cannot_be_priced_is_explained(self):
        with self.assertRaisesRegex(shareprices.PricesError, "coté en GBP"):
            self.update(currency="GBP")
        self.con.execute("UPDATE accounts SET ticker=NULL")
        with self.assertRaisesRegex(shareprices.PricesError, "symbole"):
            self.update()

    def test_an_account_without_entry_starts_with_no_share(self):
        self.con.execute("DELETE FROM transactions")
        self.assertEqual(self.update(), 1)
        self.assertEqual(self.entries(), [("2026-12-12", 0, 42.5, 1, 0)])   # the latest Saturday
        self.assertEqual(self.update(), 0)

    def test_all_the_open_accounts_with_a_ticker(self):
        self.con.execute("INSERT INTO accounts(id,bank,currency,type,mode,ticker) VALUES('Old','B','USD','Actions','shares','OLD')")
        self.con.execute("INSERT INTO accounts(id,bank,currency,type,mode,ticker,status) VALUES('Shut','B','USD','Actions','shares','SHUT','Closed')")
        self.con.execute("INSERT INTO accounts(id,bank,currency,type,mode) VALUES('None','B','USD','Actions','shares')")
        self.con.commit()
        result = shareprices.refresh(self.con, dt.date(2026, 12, 18), fetch_of(SERIES))
        self.assertEqual((result["added"], result["accounts"], result["offline"]), (2, {"HPE": 1, "Old": 1}, False))
        self.assertEqual(result["errors"], [])
        self.assertIn("2 cours ajoutés (HPE : 1, Old : 1)", shareprices.describe(result))

    def test_no_internet(self):
        def offline(*_):
            raise OSError("down")
        result = shareprices.refresh(self.con, dt.date(2026, 12, 18), offline)
        self.assertTrue(result["offline"])
        self.assertIn("Pas de connexion", shareprices.describe(result))

    def test_the_updates_can_be_disabled(self):
        with mock.patch.dict(os.environ, {"COMPTES_NO_PRICE_UPDATE": "1"}):
            self.assertIsNone(shareprices.update_in_background(self.path))


class NumberOfSharesTest(UsdDatabaseCase):
    def setUp(self):
        super().setUp()
        self.con.execute("INSERT INTO accounts(id,bank,currency,type,mode) VALUES('S','B','USD','Actions','shares')")
        self.con.commit()
        for date, qty in (("2026-01-01", "100"), ("2026-02-01", None), ("2026-03-01", None), ("2026-04-01", "50"), ("2026-05-01", None)):
            ops.add_transaction(self.con, "S", {"date": date, "qty": qty, "price": "10"})

    def quantities(self):
        return [(r["date"][5:7], r["qty"], r["native_balance"]) for r in self.con.execute("SELECT * FROM transactions WHERE account='S' ORDER BY date,id")]

    def test_a_new_number_holds_until_the_next_change(self):
        self.assertEqual([q[1] for q in self.quantities()], [100, 100, 100, 50, 50])
        ops.add_transaction(self.con, "S", {"date": "2026-02-15", "qty": "80", "price": "10"})
        self.assertEqual([q[1] for q in self.quantities()], [100, 100, 80, 80, 50, 50])   # March follows; April was a change of its own
        self.assertEqual([q[2] for q in self.quantities()][3], 800)

    def test_editing_the_number_of_an_entry_changes_the_following_ones(self):
        tid = self.con.execute("SELECT id FROM transactions WHERE date='2026-02-01'").fetchone()[0]
        ops.update_transaction(self.con, tid, {"date": "2026-02-01", "qty": "120", "price": "10"})
        self.assertEqual([q[1] for q in self.quantities()], [100, 120, 120, 50, 50])

    def test_a_price_only_entry_keeps_the_numbers(self):
        ops.add_transaction(self.con, "S", {"date": "2026-02-15", "price": "11"})
        self.assertEqual([q[1] for q in self.quantities()], [100, 100, 100, 100, 50, 50])

    def test_zero_shares(self):
        ops.add_transaction(self.con, "S", {"date": "2026-05-15", "qty": "0", "price": "10"})
        ops.add_transaction(self.con, "S", {"date": "2026-06-01", "price": "12"})
        self.assertEqual(self.quantities()[-2:], [("05", 0, 0), ("06", 0, 0)])


class TickerTest(UsdDatabaseCase):
    def setUp(self):
        super().setUp()
        self.con.execute("INSERT INTO accounts(id,bank,currency,type,mode) VALUES('S','B','USD','Actions','shares')")
        self.con.commit()

    def ticker(self, acc="S"):
        return self.con.execute("SELECT ticker FROM accounts WHERE id=?", (acc,)).fetchone()[0]

    def test_the_ticker_is_configurable(self):
        ops.set_ticker(self.con, "S", " mcro.l ")
        self.assertEqual(self.ticker(), "MCRO.L")
        ops.set_ticker(self.con, "S", "")
        self.assertIsNone(self.ticker())

    def test_only_share_accounts_and_real_tickers(self):
        with self.assertRaises(ValueError):
            ops.set_ticker(self.con, "Courant", "HPE")
        with self.assertRaises(ValueError):
            ops.set_ticker(self.con, "S", "A B")
        ops.set_ticker(self.con, "Courant", "")   # emptying is always fine


class RoutesTest(UsdDatabaseCase):
    def setUp(self):
        super().setUp()
        self.con.execute("INSERT INTO accounts(id,bank,currency,type,mode) VALUES('Sh','B','USD','Actions','shares')")
        self.con.commit()
        srv = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        srv.db_path = self.path
        self.base = f"http://127.0.0.1:{srv.server_address[1]}"
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)

    def call(self, method, path, data=None):
        request = urllib.request.Request(self.base + path, method=method, data=None if data is None else json.dumps(data).encode(),
                                         headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            return {"HTTP": e.code}

    def test_ticker_and_update_of_the_prices(self):
        self.assertEqual(self.call("PUT", "/api/account/Sh", {"ticker": "hpe"}), {"ok": True})
        self.assertEqual(self.call("GET", "/api/account/Sh")["account"]["ticker"], "HPE")
        self.assertEqual(self.call("PUT", "/api/account/Courant", {"ticker": "HPE"})["HTTP"], 400)   # not a share account
        self.call("POST", "/api/account/Sh/transactions", {"date": "2026-11-27", "qty": "10", "price": "5"})
        with mock.patch.object(shareprices, "fetch_prices", return_value=("USD", {"2026-12-11": 6.0})):
            self.assertEqual(self.call("POST", "/api/account/Sh/prices", {})["added"], 1)
        with mock.patch.object(shareprices, "fetch_prices", side_effect=OSError("down")):
            self.assertEqual(self.call("POST", "/api/account/Sh/prices", {})["HTTP"], 400)


if __name__ == "__main__":
    unittest.main()
