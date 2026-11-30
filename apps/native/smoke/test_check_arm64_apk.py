import unittest

from check_arm64_apk import check_owner_pin


class OwnerPinTest(unittest.TestCase):
    origin = "https://offline-proof-v2.convex.cloud"
    policy = b"connect-src ipc: http://ipc.localhost https://offline-proof-v2.convex.cloud wss://offline-proof-v2.convex.cloud"
    transport = b"https://offline-proof-v2.convex.cloud/api/mutation"

    def inspect(self, payload):
        check_owner_pin(b"__KLAXON_NATIVE_OWNER_SESSION__\0" + payload, self.origin)

    def test_owner_pin_checks_native_transport_and_csp(self):
        self.inspect(self.policy + b"\0" + self.transport)
        for payload in [self.policy, self.policy + b"\0https://other.convex.cloud/api/mutation",
                        self.policy + b" wss://other.convex.cloud\0" + self.transport,
                        self.policy + b".example.org\0" + self.transport,
                        self.policy + b":444\0" + self.transport,
                        self.policy + b" https://other.example\0" + self.transport]:
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                self.inspect(payload)


if __name__ == "__main__":
    unittest.main()
