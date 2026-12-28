"""Entry point of the Android application: the server of the web pages, in the process of the application."""
import threading

from comptes import server

_state = {}


def start(db, static, token):
    """Serves the database `db`, and the pages in `static`, to the WebView only (the first page is opened with ?t=<token>).
    Called again when the database changes: the same server then serves the other file. Returns the port."""
    srv = _state.get("server")
    if srv is None:
        server.STATIC = static
        srv = server.make_server(db, 0, require_db=True, token=token)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        _state["server"] = srv
    srv.db_path = db
    return srv.server_address[1]
