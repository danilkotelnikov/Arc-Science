# ArXloit Core (`arc-arxloit`)

Defensive, read-only lookup and redaction plugin for Arc Harness:

- **Fail-closed `R007` secret redaction & `6+4` PAN masking (`redactAndMask`)**: scrubs bearer tokens, API keys (`sk-`, `ghp_`, `AKIA`, `AIza`, `xox`), private key PEM headers, and DPAPI markers, and masks every 12-to-19-digit Luhn payment card identifier strictly to `FIRST6******LAST4`.
- **BIN prefix resolution (`lookupBin`, `searchBins`)**: resolves card brand, type, issuer, country, and currency from the embedded `data/bin.tsv.gz` dataset without ever returning unmasked PAN digits.
- **ITU-T E.164 national numbering lookup (`lookupPhone`, `lookupDialPlan`)**: validates international MSISDN numbers and country dial plans (`ISO`, dial prefix, trunk, NSN length bounds, MCC, timezone) from `data/dialplans.json.gz`.
- **Defensive IOC extraction (`extractIOCs`)**: extracts and defangs URLs (`hxxps://`), domains, IPv4 addresses, SHA-256/SHA-1/MD5 hashes, and CVE identifiers after applying `R007` and `6+4` masking.
