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
            self.assertRegex(response.getheader("Server-Timing"), r"sg_resolve;dur=[0-9.]+, sg_drive;dur=[0-9.]+")
            self.assertEqual(response.read(),b"abc")
            worker.request.assert_called_once_with("GET","/api/play-addresses/"+ticket+"?sgResolve=1")
            drive.request.assert_called_once_with("GET","/download?k=x%20y",headers={"Range":"bytes=2-4"})
            browser.close()

    def setUp(self):
        relay.LINKS.clear()
        relay.IDLE.clear()

    def test_ticket_cache_expiry_and_refresh(self):
        import base64
        encoded = base64.urlsafe_b64encode(b'{"exp":105000}').decode().rstrip("=")
        ticket = encoded + "." + "x"*43
        with patch.object(relay, "request") as request, patch.object(relay.time, "time") as clock:
            clock.return_value = 100
            response = unittest.mock.MagicMock(status=302)
            response.getheader.return_value = "https://tenant.sharepoint.com/video"
            request.return_value = (unittest.mock.MagicMock(), response)
            self.assertEqual(relay.location(ticket), relay.location(ticket))
            self.assertEqual(request.call_count, 1)
            relay.location(ticket, True)
            relay.location(ticket + "a")
            self.assertEqual(request.call_count, 3)
            clock.return_value = 106
            response.status = 404
            self.assertIsNone(relay.location(ticket))
            self.assertEqual(request.call_count, 4)

    def test_reuse_and_stale_connection(self):
        with patch.object(relay.http.client, "HTTPSConnection") as factory:
            old = unittest.mock.MagicMock(host="a")
            done = unittest.mock.MagicMock(length=0, will_close=False)
            relay.release(old, done)
            self.assertIs(relay.request("a", "GET", "/")[0], old)
            relay.release(old, done)
            old.getresponse.side_effect = http.client.RemoteDisconnected()
            self.assertIs(relay.request("a", "GET", "/")[0], factory.return_value)
            old.close.assert_called_once()
            factory.assert_called_once()

    def test_read_ahead_and_disconnect(self):
        import io
        data = bytes(range(256))*12000
        class Body(io.BytesIO):
            length = len(data)
            def isclosed(self):
                return False
        output = io.BytesIO()
        relay.stream(Body(data), output)
        self.assertEqual(output.getvalue(), data)
        broken = unittest.mock.Mock()
        broken.write.side_effect = [65536, BrokenPipeError()]
        with self.assertRaises(BrokenPipeError):
            relay.stream(Body(data), broken)
