import http.client
import threading
import unittest
from unittest.mock import patch

import relay


class VideoTest(unittest.TestCase):
    def test_rejects_unrelated_hosts(self):
        for value in ("https://sharepoint.com.example.org/x", "https://localhost/x",
                      "http://example.sharepoint.com/x", "https://example.sharepoint.com:8443/x"):
            with self.assertRaises(ValueError):
                relay.target(value)

    def test_credential_isolation_and_range(self):
        server = relay.ThreadingHTTPServer(("127.0.0.1", 0), relay.Video)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        ticket = "payload." + "x"*43
        with patch.object(relay.http.client, "HTTPSConnection") as connection:
            worker, drive = unittest.mock.MagicMock(), unittest.mock.MagicMock()
            connection.side_effect = [worker, drive]
            worker.getresponse.return_value.status = 302
            worker.getresponse.return_value.getheader.return_value = "https://tenant-my.sharepoint.com/download?k=x%20y"
            data = drive.getresponse.return_value
            data.status = 206
            data.getheader.side_effect = {"Content-Range":"bytes 2-4/10","Content-Length":"3","Content-Type":"video/mp4"}.get
            data.read1.side_effect = [b"abc",b""]
            browser = http.client.HTTPConnection(*server.server_address, timeout=4)
            browser.request("GET","/sg-video/"+ticket,headers={"Range":"bytes=2-4","Cookie":"private","Authorization":"private"})
            response = browser.getresponse()
            self.assertEqual(response.status,206)
            self.assertEqual(response.getheader("Content-Range"),"bytes 2-4/10")
            self.assertEqual(response.read(),b"abc")
            worker.request.assert_called_once_with("GET","/api/play-addresses/"+ticket+"?sgResolve=1")
            drive.request.assert_called_once_with("GET","/download?k=x%20y",headers={"Range":"bytes=2-4"})
            browser.close()
