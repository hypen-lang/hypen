# Test-only TLS certificate

`localhost.cert.der` / `localhost.key.der` are a **self-signed certificate
and its private key, committed on purpose**. They exist so the
`hypen-runtime` deferred-HTTP client can be tested against an HTTPS server
on the loopback interface (`src/bin/hypen_runtime/http.rs`, the TLS tests):
one test trusts this certificate as its only root and expects the request to
complete, another uses the default roots and expects the `network` failure.

The key protects nothing. It is not a secret, is trusted by no build of the
runtime (production roots are `webpki-roots`), and must never be used for
anything else.

- ECDSA P-256, `CA:FALSE`, `serverAuth`
- subject alternative names: `DNS:localhost`, `IP:127.0.0.1`
- valid for 100 years from the day it was generated

Regenerate (any time; nothing pins the bytes):

```bash
cat > /tmp/tls.cnf <<'CNF'
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = hypen-runtime test server (not a secret)
[ext]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost, IP:127.0.0.1
CNF
openssl ecparam -name prime256v1 -genkey -noout -out /tmp/ec.pem
openssl pkcs8 -topk8 -nocrypt -in /tmp/ec.pem -outform DER -out localhost.key.der
openssl req -new -x509 -key /tmp/ec.pem -sha256 -days 36500 -config /tmp/tls.cnf \
    -outform DER -out localhost.cert.der
```
