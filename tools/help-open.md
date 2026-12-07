# Open a sealed Help bundle

Run `node tools/help-open <sealed.age> <private-key-file>` from the reviewed checkout on a team workstation. The first argument is an age v1 file of at most 2 MiB. The second is a small text file containing exactly one native age X25519 identity. Blank lines and age comments are accepted.

The tool authenticates the age file, reads the version 1 Help payload, checks its diagnostic fields again, and prints the reference, triage findings, and next checks. Code guidance comes from [TRIAGE.md](../docs/TRIAGE.md). It exits with status 1 for a missing file, oversized input, unsupported format, incorrect identity, or changed ciphertext.

Use the temporary identity copied from the operator's restricted 1Password item. Remove that temporary copy after use. Delete each sealed bundle and any decrypted copies 30 days after receipt.
